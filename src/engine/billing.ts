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

const ACCOUNTS = ["cash", "receivable", "revenue", "customer_credit", "refunds"] as const;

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

  constructor(catalog: BillingCatalog) {
    this.catalog = catalog;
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
    const invoice = this.pushInvoice({
      kind,
      periodStart: this.subscription.periodStart,
      periodEnd: this.subscription.periodEnd,
      lines: priced.lines,
      subtotalMinor: settlementPrice,
      discountMinor: discount,
      totalMinor: priced.total,
      coupons: [...this.subscription.coupons],
      usageUnits: 0,
    });
    this.consumeOnceCoupons();
    this.applyCustomerCredit(invoice);
    return invoice;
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
      this.post(this.now, `invoice ${invoice.id}`, "receivable", "revenue", invoice.totalMinor, invoice.currency);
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

  private advanceClock(to: number): void {
    if (to < this.now) return;
    this.now = to;
    this.rollPeriods();
  }

  private rollPeriods(): void {
    if (!this.subscription || !this.customer) return;
    if (this.subscription.status === "canceled" && !this.rules().billAfterCancel) return;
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
    const charge = usageCharge(this.usageUnits, this.catalog.usageTiers, this.rules().tierBound);
    if (charge <= 0) return;
    const lines: InvoiceLine[] = usageLines(this.usageUnits, this.catalog.usageTiers, this.rules().tierBound);
    const priced = this.priceInCustomerCurrency(charge, lines);
    const invoice = this.pushInvoice({
      kind: "usage",
      periodStart: this.subscription.periodStart,
      periodEnd: this.subscription.periodEnd,
      lines: priced.lines,
      subtotalMinor: charge,
      discountMinor: 0,
      totalMinor: priced.total,
      coupons: [],
      usageUnits: this.usageUnits,
    });
    this.applyCustomerCredit(invoice);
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
      const invoice = this.pushInvoice({
        kind: "proration",
        periodStart: this.now,
        periodEnd: this.subscription.periodEnd,
        lines: priced.lines,
        subtotalMinor: Math.max(net, 0),
        discountMinor: 0,
        // A downgrade credit is stored as customer credit. The invoice itself stays at zero
        // so a negative total cannot be mistaken for a discount that created money.
        totalMinor: Math.max(0, priced.total),
        coupons: [],
        usageUnits: 0,
      });
      invoiceId = invoice.id;
      if (creditBack > 0) {
        invoice.status = "paid";
        this.customer.creditMinor += creditBack;
        this.post(this.now, `downgrade credit ${invoice.id}`, "revenue", "customer_credit", creditBack, invoice.currency);
      } else {
        this.applyCustomerCredit(invoice);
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

  private collectPayment(event: BillingEvent, source: "pay" | "webhook"): void {
    if (!this.customer) return;
    const key = event.idempotencyKey ?? `${source}_${event.at}_${event.amountMinor ?? "full"}`;
    const invoice = this.openInvoice(event.invoiceId);
    if (!invoice) return;
    const due = invoice.totalMinor - invoice.amountPaidMinor;
    if (due <= 0) return;
    const amount = event.amountMinor == null ? due : Math.min(due, Math.max(0, event.amountMinor));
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
    if (this.subscription) this.subscription.amountPaidForPeriodMinor += amount;
    this.periodPaidBasis += amount;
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
    this.reaffirmCharges += priced.total;
    const invoice = this.pushInvoice({
      kind: "reaffirm",
      periodStart: this.now,
      periodEnd: this.subscription.periodEnd,
      lines: priced.lines,
      subtotalMinor: total,
      discountMinor: 0,
      totalMinor: priced.total,
      coupons: [],
      usageUnits: 0,
    });
    this.applyCustomerCredit(invoice);
  }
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

export function createSystem(catalog: BillingCatalog): BillingSystem {
  return new LedgerBillingSystem(catalog);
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
