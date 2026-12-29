import { convertMinor, mulDivRound, parseRate } from "./money";
import {
  addLocalMonths,
  addLocalYears,
  daysBetweenLocal,
  daysInMonth,
  zonedParts,
  zonedTimeToUtc,
} from "./time";
import type {
  BillingCatalog,
  BillingEvent,
  BillingRules,
  BillingSystem,
  Coupon,
  Currency,
  Invoice,
  InvoiceLine,
  JournalLine,
  Payment,
  Plan,
  PlanChangeRecord,
  Snapshot,
  SubscriptionState,
  UsageTier,
} from "./types";

const ACCOUNTS = ["cash", "receivable", "revenue", "customer_credit", "refunds", "tax_payable", "prepaid_liability"] as const;

export type MutationId =
  | "tax_floor"
  | "included_off_by_one"
  | "prepaid_not_burned"
  | "retry_after_paid"
  | "concurrent_race";

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function correctRules(): BillingRules {
  return {
    proration: "daily",
    couponStacking: "sequential",
    capDiscountAtSubtotal: true,
    trackRefunds: true,
    idempotency: "strict",
    tierBound: "inclusive",
    resetUsageEachPeriod: true,
    monthEndAnchor: "restore",
    leapDay: "feb28",
    fxRounding: "convert_total",
    periodClock: "customer",
    reaffirmRebills: false,
    prorationCreditBasis: "amount_paid",
    billAfterCancel: false,
    taxBasis: "net",
    taxExemptHonored: true,
    meterIncluded: "subtract",
    creditBurn: "before_cash",
    dunningRetry: "settle_once",
    concurrentPay: "serialize",
  };
}

export class LedgerBillingSystem implements BillingSystem {
  readonly catalog: BillingCatalog;
  private now = 0;
  private customer: Snapshot["customer"] = null;
  private subscription: SubscriptionState | null = null;
  private invoices: Invoice[] = [];
  private payments: Payment[] = [];
  private journal: JournalLine[] = [];
  private balances: Record<string, number> = {};
  private usageUnits = 0;
  private cashCollected = 0;
  private cashRefunded = 0;
  private lastPlanChange: PlanChangeRecord | null = null;
  private reaffirmCharges = 0;
  private renewalCountThisBoundary = 0;
  private notes: string[] = [];
  private seq = 0;
  private idempotency = new Map<string, { amountMinor: number; invoiceId: string; paymentId: string }>();
  private anchorMonth = 1;
  private periodPaidBasis = 0;
  private prepaidPurchased = 0;
  private prepaidBurned = 0;
  private taxPosted = 0;
  private readonly mutation?: MutationId;

  constructor(catalog: BillingCatalog, mutation?: MutationId) {
    this.catalog = catalog;
    this.mutation = mutation;
    this.reset();
  }

  reset(): void {
    this.now = 0;
    this.customer = null;
    this.subscription = null;
    this.invoices = [];
    this.payments = [];
    this.journal = [];
    this.balances = Object.fromEntries(ACCOUNTS.map((a) => [a, 0]));
    this.usageUnits = 0;
    this.cashCollected = 0;
    this.cashRefunded = 0;
    this.lastPlanChange = null;
    this.reaffirmCharges = 0;
    this.renewalCountThisBoundary = 0;
    this.notes = [];
    this.seq = 0;
    this.idempotency = new Map();
    this.anchorMonth = 1;
    this.periodPaidBasis = 0;
    this.prepaidPurchased = 0;
    this.prepaidBurned = 0;
    this.taxPosted = 0;
  }

  apply(event: BillingEvent): void {
    if (event.type !== "signup" && !this.customer) return;
    if (event.at < this.now && event.type !== "webhook_payment") {
      // Time only moves forward, except a webhook whose economic time is earlier.
      return;
    }
    if (event.type !== "webhook_payment" && event.at >= this.now) {
      this.advanceClock(event.at);
    } else if (event.type === "webhook_payment" && event.at > this.now) {
      this.advanceClock(event.at);
    }

    switch (event.type) {
      case "signup":
        this.signup(event);
        break;
      case "subscribe":
        this.subscribe(event);
        break;
      case "change_plan":
        this.changePlan(event);
        break;
      case "apply_coupon":
        this.applyCoupon(event);
        break;
      case "record_usage":
        this.recordUsage(event);
        break;
      case "advance":
        break;
      case "pay":
        this.collectPayment(event, "pay");
        break;
      case "webhook_payment":
        this.collectPayment(event, "webhook");
        break;
      case "refund":
        this.refund(event);
        break;
      case "issue_credit":
        this.issueCredit(event);
        break;
      case "cancel":
        this.cancel();
        break;
      case "reaffirm":
        this.reaffirm();
        break;
      case "buy_credits":
        this.buyCredits(event);
        break;
      case "fail_payment":
        this.failPayment();
        break;
      case "retry_payment":
        this.retryPayment(event);
        break;
      case "concurrent":
        this.concurrent(event);
        break;
    }
  }

  snapshot(): Snapshot {
    return {
      now: this.now,
      catalogId: this.catalog.id,
      customer: clone(this.customer),
      subscription: clone(this.subscription),
      invoices: clone(this.invoices),
      payments: clone(this.payments),
      journal: clone(this.journal),
      balances: { ...this.balances },
      usageUnits: this.usageUnits,
      cashCollectedMinor: this.cashCollected,
      cashRefundedMinor: this.cashRefunded,
      lastPlanChange: clone(this.lastPlanChange),
      reaffirmChargesMinor: this.reaffirmCharges,
      renewalCountThisBoundary: this.renewalCountThisBoundary,
      prepaidPurchasedMinor: this.prepaidPurchased,
      prepaidBurnedMinor: this.prepaidBurned,
      taxPostedMinor: this.taxPosted,
      notes: [...this.notes],
    };
  }

  private rules(): BillingRules {
    return this.catalog.rules;
  }

  private clockZone(): string {
    if (!this.customer) return "UTC";
    return this.rules().periodClock === "utc" ? "UTC" : this.customer.timezone;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  private post(at: number, memo: string, debit: string, credit: string, amountMinor: number, currency: Currency): void {
    if (amountMinor === 0) return;
    const line: JournalLine = {
      id: this.nextId("je"),
      at,
      memo,
      debit,
      credit,
      amountMinor,
      currency,
    };
    this.journal.push(line);
    this.balances[debit] = (this.balances[debit] ?? 0) + amountMinor;
    this.balances[credit] = (this.balances[credit] ?? 0) - amountMinor;
  }

  private signup(event: BillingEvent): void {
    if (this.customer) return;
    const timezone = event.timezone && isSafeTimeZone(event.timezone) ? event.timezone : "UTC";
    const currency = event.currency ?? this.catalog.settlementCurrency;
    this.now = event.at;
    this.customer = {
      id: "cus_sample",
      timezone,
      currency,
      creditMinor: 0,
      prepaidMinor: 0,
      taxExempt: event.taxExempt === true,
      taxRegion: event.taxRegion && /^[A-Z]{2}$/.test(event.taxRegion) ? event.taxRegion : "US",
    };
  }

  private plan(id: string | undefined): Plan | undefined {
    return this.catalog.plans.find((p) => p.id === id);
  }

  private coupon(code: string | undefined): Coupon | undefined {
    return this.catalog.coupons.find((c) => c.code === code);
  }

  private periodEndFrom(start: number, interval: "month" | "year", anchorDay: number): number {
    const zone = this.clockZone();
    if (interval === "year") {
      const startParts = zonedParts(start, zone);
      let year = startParts.year + 1;
      let month = this.anchorMonth;
      let day = anchorDay;
      if (month === 2 && anchorDay === 29 && daysInMonth(year, 2) < 29) {
        if (this.rules().leapDay === "double_bill") {
          // Caller handles the double bill; primary date becomes March 1.
          month = 3;
          day = 1;
        } else {
          day = 28;
        }
      } else {
        day = Math.min(anchorDay, daysInMonth(year, month));
      }
      return zonedTimeToUtc(year, month, day, startParts.hour, startParts.minute, startParts.second, zone);
    }
    return addLocalMonths(start, zone, 1, anchorDay);
  }

  private subscribe(event: BillingEvent): void {
    if (!this.customer || this.subscription) return;
    const plan = this.plan(event.planId) ?? this.catalog.plans[0];
    if (!plan) return;
    const zone = this.clockZone();
    const parts = zonedParts(this.now, zone);
    this.anchorMonth = parts.month;
    const anchorDay = parts.day;
    const coupons = (event.couponCodes ?? []).filter((code) => this.coupon(code));
    this.subscription = {
      planId: plan.id,
      status: "active",
      periodStart: this.now,
      periodEnd: this.periodEndFrom(this.now, plan.interval, anchorDay),
      anchorDay,
      originalAnchorDay: anchorDay,
      coupons,
      startedAt: this.now,
      interval: plan.interval,
      listPriceMinor: plan.priceMinor,
      amountPaidForPeriodMinor: 0,
      graceUntil: 0,
      dunningAttempts: 0,
    };
    this.usageUnits = 0;
    this.periodPaidBasis = 0;
    this.openPlanInvoice("subscription", plan.priceMinor);
  }

  private discountFor(subtotal: number, codes: string[]): number {
    const coupons = codes.map((c) => this.coupon(c)).filter((c): c is Coupon => Boolean(c));
    if (coupons.length === 0) return 0;
    if (this.rules().couponStacking === "independent") {
      let discount = 0;
      for (const coupon of coupons) {
        if (coupon.kind === "percent") discount += mulDivRound(subtotal, coupon.value, 100);
        else discount += coupon.value;
      }
      if (this.rules().capDiscountAtSubtotal) return Math.min(subtotal, discount);
      return discount;
    }
    let remaining = subtotal;
    let discount = 0;
    for (const coupon of coupons) {
      const slice = coupon.kind === "percent" ? mulDivRound(remaining, coupon.value, 100) : Math.min(coupon.value, remaining);
      discount += slice;
      remaining -= slice;
    }
    if (this.rules().capDiscountAtSubtotal) return Math.min(subtotal, discount);
    return discount;
  }

  private priceInCustomerCurrency(settlementMinor: number, lines: InvoiceLine[]): { total: number; lines: InvoiceLine[] } {
    const customer = this.customer!;
    if (customer.currency === this.catalog.settlementCurrency) {
      return { total: settlementMinor, lines };
    }
    const rate = parseRate(this.catalog.fxToCustomer);
    if (this.rules().fxRounding === "convert_each_line") {
      const converted = lines.map((line) => ({
        ...line,
        amountMinor: convertMinor(line.amountMinor, rate),
      }));
      const total = converted.reduce((s, l) => s + l.amountMinor, 0);
      return { total, lines: converted };
    }
    const total = convertMinor(settlementMinor, rate);
    // Keep line amounts in settlement currency; the invoice total is the converted sum.
    return { total, lines };
  }

  private openPlanInvoice(kind: Invoice["kind"], settlementPrice: number): Invoice | null {
    if (!this.customer || !this.subscription) return null;
    const discount = this.discountFor(settlementPrice, this.subscription.coupons);
    const netSettlement = this.rules().capDiscountAtSubtotal
      ? Math.max(0, settlementPrice - discount)
      : settlementPrice - discount;
    const lines: InvoiceLine[] = [
      { description: `${this.subscription.planId} ${kind}`, amountMinor: settlementPrice, kind: "plan" },
    ];
    if (discount !== 0) {
      lines.push({ description: "discount", amountMinor: -discount, kind: "discount" });
    }
    const priced = this.priceInCustomerCurrency(netSettlement, lines);
    const taxed = this.withTax(priced.total, priced.lines, settlementPrice, discount);
    const invoice = this.pushInvoice({
      kind,
      periodStart: this.subscription.periodStart,
      periodEnd: this.subscription.periodEnd,
      lines: taxed.lines,
      subtotalMinor: settlementPrice,
      discountMinor: discount,
      taxMinor: taxed.taxMinor,
      taxRateBps: taxed.taxRateBps,
      totalMinor: taxed.total,
      coupons: [...this.subscription.coupons],
      usageUnits: 0,
      billableUnits: 0,
      pastDue: false,
      prepaidAppliedMinor: 0,
    });
    this.consumeOnceCoupons();
    this.applyCustomerCredit(invoice);
    this.applyPrepaid(invoice);
    return invoice;
  }

  private taxRateBps(): number {
    if (!this.customer) return 0;
    if (this.customer.taxExempt && this.rules().taxExemptHonored && this.mutation !== "tax_floor") return 0;
    if (this.customer.taxExempt && this.rules().taxExemptHonored && this.mutation === "tax_floor") {
      // Floor mutation still honors exemption; the floor bug is rounding only.
      return 0;
    }
    return Math.max(0, this.catalog.taxRateBps ?? 0);
  }

  private taxOn(basis: number, rateBps: number): number {
    if (basis <= 0 || rateBps <= 0) return 0;
    if (this.mutation === "tax_floor") return Math.floor((basis * rateBps) / 10000);
    return mulDivRound(basis, rateBps, 10000);
  }

  private withTax(
    netMinor: number,
    lines: InvoiceLine[],
    subtotalMinor: number,
    discountMinor: number,
  ): { total: number; lines: InvoiceLine[]; taxMinor: number; taxRateBps: number } {
    const rate = this.taxRateBps();
    const basis = this.rules().taxBasis === "gross" ? Math.max(0, subtotalMinor) : Math.max(0, netMinor);
    void discountMinor;
    const taxMinor = this.taxOn(basis, rate);
    const nextLines = taxMinor > 0 ? [...lines, { description: "tax", amountMinor: taxMinor, kind: "tax" as const }] : lines;
    return { total: netMinor + taxMinor, lines: nextLines, taxMinor, taxRateBps: rate };
  }

  private pushInvoice(input: Omit<Invoice, "id" | "status" | "currency" | "amountPaidMinor" | "amountRefundedMinor" | "createdAt">): Invoice {
    const invoice: Invoice = {
      ...input,
      id: this.nextId("in"),
      status: input.totalMinor === 0 ? "paid" : "open",
      currency: this.customer!.currency,
      amountPaidMinor: 0,
      amountRefundedMinor: 0,
      createdAt: this.now,
    };
    this.invoices.push(invoice);
    if (invoice.totalMinor > 0) {
      const tax = Math.max(0, invoice.taxMinor);
      const net = invoice.totalMinor - tax;
      const creditAccount = invoice.kind === "credit_pack" ? "prepaid_liability" : "revenue";
      if (net > 0) this.post(this.now, `invoice ${invoice.id}`, "receivable", creditAccount, net, invoice.currency);
      if (tax > 0) {
        this.post(this.now, `tax ${invoice.id}`, "receivable", "tax_payable", tax, invoice.currency);
        this.taxPosted += tax;
      }
    } else if (invoice.totalMinor < 0) {
      // A negative invoice is booked as a credit to the customer and negative revenue.
      this.post(this.now, `negative invoice ${invoice.id}`, "revenue", "customer_credit", -invoice.totalMinor, invoice.currency);
      this.customer!.creditMinor += -invoice.totalMinor;
    }
    return invoice;
  }

  private consumeOnceCoupons(): void {
    if (!this.subscription) return;
    this.subscription.coupons = this.subscription.coupons.filter((code) => this.coupon(code)?.duration === "forever");
  }

  private applyCustomerCredit(invoice: Invoice): void {
    if (!this.customer || invoice.totalMinor <= 0 || this.customer.creditMinor <= 0) return;
    const applied = Math.min(this.customer.creditMinor, invoice.totalMinor - invoice.amountPaidMinor);
    if (applied <= 0) return;
    this.customer.creditMinor -= applied;
    invoice.amountPaidMinor += applied;
    this.post(this.now, `credit applied ${invoice.id}`, "customer_credit", "receivable", applied, invoice.currency);
    if (invoice.amountPaidMinor >= invoice.totalMinor) invoice.status = "paid";
    if (this.subscription) this.subscription.amountPaidForPeriodMinor += applied;
    this.periodPaidBasis += applied;
  }

  private applyPrepaid(invoice: Invoice): void {
    if (!this.customer || invoice.totalMinor <= 0) return;
    if (this.rules().creditBurn === "cash_and_keep" || this.mutation === "prepaid_not_burned") return;
    const due = invoice.totalMinor - invoice.amountPaidMinor;
    const applied = Math.min(this.customer.prepaidMinor, Math.max(0, due));
    if (applied <= 0) return;
    this.customer.prepaidMinor -= applied;
    this.prepaidBurned += applied;
    invoice.prepaidAppliedMinor += applied;
    invoice.amountPaidMinor += applied;
    this.post(this.now, `prepaid ${invoice.id}`, "prepaid_liability", "receivable", applied, invoice.currency);
    if (invoice.amountPaidMinor >= invoice.totalMinor) invoice.status = "paid";
  }

  private advanceClock(to: number): void {
    if (to < this.now) return;
    this.now = to;
    this.rollPeriods();
  }

  private rollPeriods(): void {
    if (!this.subscription || !this.customer) return;
    if (this.subscription.status === "canceled" && !this.rules().billAfterCancel) return;
    if (this.subscription.status === "suspended") return;
    if (
      this.subscription.status === "past_due" &&
      this.subscription.graceUntil > 0 &&
      this.now > this.subscription.graceUntil &&
      this.invoices.some((inv) => inv.pastDue && inv.status === "open")
    ) {
      this.subscription.status = "suspended";
      this.notes.push("dunning grace expired");
      return;
    }
    let guard = 0;
    while (this.subscription && this.now >= this.subscription.periodEnd && guard < 36) {
      guard += 1;
      this.closePeriodAndRenew();
    }
  }

  private closePeriodAndRenew(): void {
    if (!this.subscription || !this.customer) return;
    this.billUsage();
    if (this.subscription.status === "canceled" && !this.rules().billAfterCancel) return;

    const plan = this.plan(this.subscription.planId);
    if (!plan) return;
    const zone = this.clockZone();
    const endParts = zonedParts(this.subscription.periodEnd, zone);

    let nextAnchor = this.subscription.anchorDay;
    if (plan.interval === "month" && this.rules().monthEndAnchor === "restore") {
      nextAnchor = this.subscription.originalAnchorDay;
    } else if (plan.interval === "month" && this.rules().monthEndAnchor === "clamp_sticky") {
      nextAnchor = Math.min(this.subscription.anchorDay, endParts.day);
      // After a short month, keep the clamped day.
      if (endParts.day < this.subscription.originalAnchorDay) nextAnchor = endParts.day;
    }

    const nextStart = this.subscription.periodEnd;
    this.subscription.periodStart = nextStart;
    this.subscription.anchorDay = nextAnchor;
    this.subscription.periodEnd = this.periodEndFrom(nextStart, plan.interval, nextAnchor);
    this.subscription.listPriceMinor = plan.priceMinor;
    this.subscription.amountPaidForPeriodMinor = 0;
    this.periodPaidBasis = 0;
    if (this.rules().resetUsageEachPeriod) this.usageUnits = 0;

    this.renewalCountThisBoundary = 1;
    this.openPlanInvoice("renewal", plan.priceMinor);

    if (
      plan.interval === "year" &&
      this.rules().leapDay === "double_bill" &&
      this.subscription.originalAnchorDay === 29 &&
      this.anchorMonth === 2
    ) {
      const parts = zonedParts(nextStart, zone);
      if (parts.month === 3 && parts.day === 1) {
        // Second renewal on the leap-day rule failure: also bill February 28 of the renewal year.
        this.renewalCountThisBoundary = 2;
        this.openPlanInvoice("renewal", plan.priceMinor);
        this.notes.push("leap-day renewal billed twice");
      }
    }
  }

  private billUsage(): void {
    if (!this.customer || !this.subscription) return;
    if (this.catalog.usageTiers.length === 0 || this.usageUnits <= 0) return;
    const billable = billableUnits(this.usageUnits, this.includedAllowance(), this.rules().meterIncluded);
    const charge = usageCharge(billable, this.catalog.usageTiers, this.rules().tierBound);
    if (charge <= 0) return;
    const lines: InvoiceLine[] = usageLines(billable, this.catalog.usageTiers, this.rules().tierBound);
    const priced = this.priceInCustomerCurrency(charge, lines);
    const taxed = this.withTax(priced.total, priced.lines, charge, 0);
    const invoice = this.pushInvoice({
      kind: "usage",
      periodStart: this.subscription.periodStart,
      periodEnd: this.subscription.periodEnd,
      lines: taxed.lines,
      subtotalMinor: charge,
      discountMinor: 0,
      taxMinor: taxed.taxMinor,
      taxRateBps: taxed.taxRateBps,
      totalMinor: taxed.total,
      coupons: [],
      usageUnits: this.usageUnits,
      billableUnits: billable,
      pastDue: false,
      prepaidAppliedMinor: 0,
    });
    this.applyCustomerCredit(invoice);
    this.applyPrepaid(invoice);
  }

  private includedAllowance(): number {
    const included = Math.max(0, this.catalog.includedUnits ?? 0);
    if (this.mutation === "included_off_by_one") return Math.max(0, included - 1);
    return included;
  }

  private changePlan(event: BillingEvent): void {
    if (!this.subscription || this.subscription.status !== "active" || !this.customer) return;
    const next = this.plan(event.planId);
    if (!next || next.id === this.subscription.planId) {
      if (next && next.id === this.subscription.planId) this.reaffirm();
      return;
    }
    const current = this.plan(this.subscription.planId);
    if (!current) return;
    const zone = this.clockZone();
    const periodDays = Math.max(1, daysBetweenLocal(this.subscription.periodStart, this.subscription.periodEnd, zone));
    const unusedDays = Math.min(periodDays, daysBetweenLocal(this.now, this.subscription.periodEnd, zone));

    const basisPrice =
      this.rules().prorationCreditBasis === "list_price"
        ? current.priceMinor
        : Math.min(current.priceMinor, Math.max(0, this.periodPaidBasis || this.subscription.amountPaidForPeriodMinor || current.priceMinor));

    let credit = 0;
    let charge = 0;
    if (this.rules().proration === "daily") {
      credit = mulDivRound(basisPrice, unusedDays, periodDays);
      charge = mulDivRound(next.priceMinor, unusedDays, periodDays);
    } else if (this.rules().proration === "charge_full") {
      credit = 0;
      charge = next.priceMinor;
    } else {
      credit = 0;
      charge = 0;
    }

    const net = charge - credit;
    const lines: InvoiceLine[] = [];
    if (credit) lines.push({ description: `unused ${current.id}`, amountMinor: -credit, kind: "proration_credit" });
    if (charge) lines.push({ description: `remaining ${next.id}`, amountMinor: charge, kind: "proration_charge" });
    const priced = this.priceInCustomerCurrency(net, lines.length ? lines : [{ description: "plan change", amountMinor: 0, kind: "plan" }]);

    let invoiceId = "";
    if (net !== 0 || lines.length > 0) {
      const creditBack = priced.total < 0 ? -priced.total : 0;
      const taxed = creditBack > 0 ? { total: 0, lines: priced.lines, taxMinor: 0, taxRateBps: 0 } : this.withTax(Math.max(0, priced.total), priced.lines, Math.max(net, 0), 0);
      const invoice = this.pushInvoice({
        kind: "proration",
        periodStart: this.now,
        periodEnd: this.subscription.periodEnd,
        lines: taxed.lines,
        subtotalMinor: Math.max(net, 0),
        discountMinor: 0,
        taxMinor: taxed.taxMinor,
        taxRateBps: taxed.taxRateBps,
        // A downgrade credit is stored as customer credit. The invoice itself stays at zero
        // so a negative total cannot be mistaken for a discount that created money.
        totalMinor: Math.max(0, taxed.total),
        coupons: [],
        usageUnits: 0,
        billableUnits: 0,
        pastDue: false,
        prepaidAppliedMinor: 0,
      });
      invoiceId = invoice.id;
      if (creditBack > 0) {
        invoice.status = "paid";
        this.customer.creditMinor += creditBack;
        this.post(this.now, `downgrade credit ${invoice.id}`, "revenue", "customer_credit", creditBack, invoice.currency);
      } else {
        this.applyCustomerCredit(invoice);
        this.applyPrepaid(invoice);
      }
    }

    this.lastPlanChange = {
      at: this.now,
      fromPlanId: current.id,
      toPlanId: next.id,
      fromPriceMinor: current.priceMinor,
      toPriceMinor: next.priceMinor,
      unusedDays,
      periodDays,
      creditMinor: credit,
      chargeMinor: charge,
      invoiceId,
      basisPaidMinor: basisPrice,
    };
    this.subscription.planId = next.id;
    this.subscription.listPriceMinor = next.priceMinor;
    this.subscription.interval = next.interval;
  }

  private applyCoupon(event: BillingEvent): void {
    if (!this.subscription || !event.code || !this.coupon(event.code)) return;
    if (this.subscription.coupons.includes(event.code)) return;
    if (this.subscription.coupons.length >= 4) return;
    this.subscription.coupons.push(event.code);
  }

  private recordUsage(event: BillingEvent): void {
    if (!this.subscription || this.subscription.status !== "active") return;
    const qty = event.quantity ?? 0;
    if (!Number.isInteger(qty) || qty <= 0 || qty > 100000) return;
    this.usageUnits += qty;
  }

  private openInvoice(invoiceId?: string): Invoice | undefined {
    if (invoiceId) return this.invoices.find((inv) => inv.id === invoiceId && inv.status === "open");
    return this.invoices.find((inv) => inv.status === "open" && inv.totalMinor > inv.amountPaidMinor);
  }

  private raceDue: number | null = null;

  private collectPayment(event: BillingEvent, source: "pay" | "webhook", allowPaid = false): void {
    if (!this.customer) return;
    const key = event.idempotencyKey ?? `${source}_${event.at}_${event.amountMinor ?? "full"}`;
    const invoice = allowPaid
      ? (event.invoiceId ? this.invoices.find((inv) => inv.id === event.invoiceId) : [...this.invoices].reverse().find((inv) => inv.totalMinor > 0))
      : this.openInvoice(event.invoiceId);
    if (!invoice) return;
    const due = this.raceDue ?? (invoice.totalMinor - invoice.amountPaidMinor);
    if (due <= 0 && !allowPaid) return;
    const amount = event.amountMinor == null ? Math.max(due, allowPaid ? invoice.totalMinor : 0) : Math.min(Math.max(due, 0) || (allowPaid ? invoice.totalMinor : 0), Math.max(0, event.amountMinor));
    if (amount <= 0) return;

    const seen = this.idempotency.get(key);
    if (seen && this.rules().idempotency === "strict") return;
    if (seen && this.rules().idempotency === "key_ignores_payload" && seen.amountMinor === amount) {
      // Same key and same amount is ignored; a different amount falls through and applies again.
      return;
    }

    const payment: Payment = {
      id: this.nextId("pay"),
      invoiceId: invoice.id,
      amountMinor: amount,
      idempotencyKey: key,
      at: this.now,
      source,
    };
    this.payments.push(payment);
    invoice.amountPaidMinor += amount;
    if (invoice.amountPaidMinor >= invoice.totalMinor) invoice.status = "paid";
    this.cashCollected += amount;
    this.post(this.now, `payment ${payment.id}`, "cash", "receivable", amount, invoice.currency);
    if (this.subscription) {
      this.subscription.amountPaidForPeriodMinor += amount;
      if (invoice.status === "paid" && this.subscription.status === "past_due") this.subscription.status = "active";
    }
    if (invoice.kind === "credit_pack" && invoice.status === "paid" && this.customer && invoice.amountPaidMinor - amount < invoice.totalMinor) {
      const grant = this.catalog.creditGrantMinor ?? 0;
      this.customer.prepaidMinor += grant;
      this.prepaidPurchased += grant;
    }
    this.periodPaidBasis += amount;
    if (invoice.status === "paid") invoice.pastDue = false;
    if (!seen) this.idempotency.set(key, { amountMinor: amount, invoiceId: invoice.id, paymentId: payment.id });
  }

  private refund(event: BillingEvent): void {
    if (!this.customer) return;
    const invoice = event.invoiceId
      ? this.invoices.find((inv) => inv.id === event.invoiceId)
      : [...this.invoices].reverse().find((inv) => inv.amountPaidMinor > 0);
    if (!invoice) return;
    const already = this.rules().trackRefunds ? invoice.amountRefundedMinor : 0;
    const refundable = invoice.amountPaidMinor - already;
    const requested = event.amountMinor ?? refundable;
    if (requested <= 0) return;
    if (this.rules().trackRefunds && requested > refundable) return;
    const amount = this.rules().trackRefunds ? requested : Math.min(requested, invoice.amountPaidMinor || requested);
    if (amount <= 0) return;
    if (!this.rules().trackRefunds && amount > invoice.amountPaidMinor) return;
    invoice.amountRefundedMinor += amount;
    this.cashRefunded += amount;
    this.cashCollected -= amount;
    this.post(this.now, `refund ${invoice.id}`, "refunds", "cash", amount, invoice.currency);
  }

  private issueCredit(event: BillingEvent): void {
    if (!this.customer) return;
    const amount = event.amountMinor ?? 0;
    if (!Number.isInteger(amount) || amount <= 0) return;
    this.customer.creditMinor += amount;
    this.post(this.now, "customer credit", "revenue", "customer_credit", amount, this.customer.currency);
  }

  private cancel(): void {
    if (!this.subscription) return;
    this.subscription.status = "canceled";
  }

  private reaffirm(): void {
    if (!this.subscription || this.subscription.status !== "active" || !this.customer) return;
    if (!this.rules().reaffirmRebills) return;
    const zone = this.clockZone();
    const periodDays = Math.max(1, daysBetweenLocal(this.subscription.periodStart, this.subscription.periodEnd, zone));
    const unused = Math.max(1, daysBetweenLocal(this.now, this.subscription.periodEnd, zone));
    // Naive per-day rounding of a no-op split: each remaining day is rounded on its own.
    let total = 0;
    const lines: InvoiceLine[] = [];
    for (let i = 0; i < unused; i++) {
      const dayAmount = mulDivRound(this.subscription.listPriceMinor, 1, periodDays);
      total += dayAmount;
      lines.push({ description: `reaffirm day ${i + 1}`, amountMinor: dayAmount, kind: "plan" });
    }
    const priced = this.priceInCustomerCurrency(total, lines);
    const taxed = this.withTax(priced.total, priced.lines, total, 0);
    this.reaffirmCharges += priced.total;
    const invoice = this.pushInvoice({
      kind: "reaffirm",
      periodStart: this.now,
      periodEnd: this.subscription.periodEnd,
      lines: taxed.lines,
      subtotalMinor: total,
      discountMinor: 0,
      taxMinor: taxed.taxMinor,
      taxRateBps: taxed.taxRateBps,
      totalMinor: taxed.total,
      coupons: [],
      usageUnits: 0,
      billableUnits: 0,
      pastDue: false,
      prepaidAppliedMinor: 0,
    });
    this.applyCustomerCredit(invoice);
    this.applyPrepaid(invoice);
  }

  private buyCredits(event: BillingEvent): void {
    if (!this.customer) return;
    const price = this.catalog.creditPackMinor ?? 0;
    const grant = this.catalog.creditGrantMinor ?? 0;
    if (price <= 0 || grant <= 0) return;
    const invoice = this.pushInvoice({
      kind: "credit_pack",
      periodStart: this.now,
      periodEnd: this.now,
      lines: [{ description: "credit pack", amountMinor: price, kind: "plan" }],
      subtotalMinor: price,
      discountMinor: 0,
      taxMinor: 0,
      taxRateBps: 0,
      totalMinor: price,
      coupons: [],
      usageUnits: 0,
      billableUnits: 0,
      pastDue: false,
      prepaidAppliedMinor: 0,
    });
    this.collectPayment({ type: "pay", at: event.at, invoiceId: invoice.id, idempotencyKey: event.idempotencyKey ?? `pack_${invoice.id}` }, "pay");
    void grant;
  }

  private failPayment(): void {
    if (!this.subscription || !this.customer) return;
    const invoice = this.openInvoice();
    if (!invoice) return;
    invoice.pastDue = true;
    this.subscription.status = "past_due";
    this.subscription.graceUntil = this.now + Math.max(1, this.catalog.dunningGraceDays ?? 3) * 86400000;
    this.subscription.dunningAttempts += 1;
  }

  private retryPayment(event: BillingEvent): void {
    if (!this.customer) return;
    const paid = [...this.invoices].reverse().find((inv) => inv.totalMinor > 0 && inv.amountPaidMinor >= inv.totalMinor);
    if (paid && (this.rules().dunningRetry === "charge_again" || this.mutation === "retry_after_paid")) {
      this.collectPayment({ ...event, invoiceId: paid.id, amountMinor: event.amountMinor ?? paid.totalMinor }, "pay", true);
      return;
    }
    this.collectPayment(event, "pay");
  }

  private concurrent(event: BillingEvent): void {
    const nested = event.events ?? [];
    const race = this.rules().concurrentPay === "race_full" || this.mutation === "concurrent_race";
    if (!race) {
      for (const item of nested) this.apply({ ...item, at: event.at });
      return;
    }
    const invoice = this.openInvoice();
    this.raceDue = invoice ? Math.max(0, invoice.totalMinor - invoice.amountPaidMinor) : 0;
    try {
      for (const item of nested) {
        if (item.type === "pay" || item.type === "webhook_payment") {
          this.collectPayment(
            { ...item, at: event.at, invoiceId: item.invoiceId ?? invoice?.id, amountMinor: item.amountMinor ?? this.raceDue ?? undefined },
            item.type === "pay" ? "pay" : "webhook",
            true,
          );
        } else this.apply({ ...item, at: event.at });
      }
    } finally {
      this.raceDue = null;
    }
  }
}

export function billableUnits(units: number, included: number, mode: BillingRules["meterIncluded"]): number {
  if (mode === "bill_all") return Math.max(0, units);
  return Math.max(0, units - Math.max(0, included));
}

export function usageCharge(units: number, tiers: UsageTier[], bound: BillingRules["tierBound"]): number {
  return usageLines(units, tiers, bound).reduce((s, l) => s + l.amountMinor, 0);
}

export function usageLines(units: number, tiers: UsageTier[], bound: BillingRules["tierBound"]): InvoiceLine[] {
  const lines: InvoiceLine[] = [];
  let remaining = units;
  let cursor = 0;
  for (const tier of tiers) {
    if (remaining <= 0) break;
    const tierStart = tier.from;
    const rawEnd = tier.to ?? Number.POSITIVE_INFINITY;
    // exclusive_max treats the published upper bound as belonging to the next tier.
    const tierEnd = bound === "exclusive_max" && tier.to != null ? tier.to - 1 : rawEnd;
    if (units < tierStart) break;
    const width = tierEnd === Number.POSITIVE_INFINITY ? remaining : Math.max(0, tierEnd - Math.max(cursor, tierStart) + 1);
    const take = Math.min(remaining, width);
    if (take > 0 && units >= tierStart) {
      lines.push({
        description: `usage ${tierStart}-${tier.to ?? "plus"}`,
        amountMinor: take * tier.unitPriceMinor,
        kind: "usage",
      });
      remaining -= take;
      cursor = tierEnd === Number.POSITIVE_INFINITY ? cursor + take : tierEnd;
    }
  }
  if (remaining > 0 && tiers.length > 0) {
    const last = tiers[tiers.length - 1]!;
    lines.push({
      description: "usage overflow",
      amountMinor: remaining * last.unitPriceMinor,
      kind: "usage",
    });
  }
  return lines;
}

export function createSystem(catalog: BillingCatalog, mutation?: MutationId): BillingSystem {
  return new LedgerBillingSystem(catalog, mutation);
}

function isSafeTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function replay(catalog: BillingCatalog, sequence: BillingEvent[]): Snapshot {
  const system = createSystem(catalog);
  system.reset();
  for (const event of sequence) system.apply(event);
  return system.snapshot();
}
