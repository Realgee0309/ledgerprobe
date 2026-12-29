/**
 * Adapter from LedgerProbe events onto subscription-engine 0.1.1.
 * The library is a pure state machine. This file owns the clock, the invoices,
 * and the journal the invariant checker reads. It runs only from the CLI.
 */
import {
  decide,
  onChargeSucceeded,
  planChangeInvoice,
  type Plan as EnginePlan,
  type Subscription,
} from "subscription-engine";
import { correctRules } from "../engine/billing";
import type {
  BillingCatalog,
  BillingEvent,
  BillingSystem,
  Currency,
  Invoice,
  JournalLine,
  Payment,
  Snapshot,
} from "../engine/types";

const PLANS: EnginePlan[] = [
  { id: "starter", amountMinor: 2000, currency: "USD", interval: "month" },
  { id: "growth", amountMinor: 4900, currency: "USD", interval: "month" },
  { id: "scale", amountMinor: 12000, currency: "USD", interval: "month" },
  { id: "annual", amountMinor: 19900, currency: "USD", interval: "year" },
];

export function subscriptionEngineCatalog(): BillingCatalog {
  const rules = {
    ...correctRules(),
    // The library prorates by elapsed milliseconds, not by calendar day.
    proration: "none" as const,
  };
  return {
    id: "subscription-engine",
    name: "subscription-engine 0.1.1",
    summary: "Local adapter around the MIT subscription-engine library. Not sample ledger code.",
    sample: false,
    settlementCurrency: "USD",
    fxToCustomer: "1",
    plans: PLANS.map((plan) => ({
      id: plan.id,
      name: plan.id,
      priceMinor: plan.amountMinor,
      interval: plan.interval === "year" ? "year" : "month",
    })),
    coupons: [],
    usageTiers: [],
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    dunningGraceDays: 3,
    rules,
    intended: rules,
  };
}

export function createSystem(): BillingSystem {
  return new SubscriptionEngineSystem();
}

class SubscriptionEngineSystem implements BillingSystem {
  readonly catalog = subscriptionEngineCatalog();
  private now = 0;
  private currency: Currency = "USD";
  private timezone = "UTC";
  private signedUp = false;
  private sub: Subscription | null = null;
  private invoices: Invoice[] = [];
  private payments: Payment[] = [];
  private journal: JournalLine[] = [];
  private balances: Record<string, number> = { cash: 0, receivable: 0, revenue: 0, customer_credit: 0, refunds: 0 };
  private chargedPeriods = new Set<string>();
  private creditMinor = 0;
  private seq = 0;

  reset(): void {
    this.now = 0;
    this.currency = "USD";
    this.timezone = "UTC";
    this.signedUp = false;
    this.sub = null;
    this.invoices = [];
    this.payments = [];
    this.journal = [];
    this.balances = { cash: 0, receivable: 0, revenue: 0, customer_credit: 0, refunds: 0 };
    this.chargedPeriods = new Set();
    this.creditMinor = 0;
    this.seq = 0;
  }

  apply(event: BillingEvent): void {
    if (event.at) this.now = Math.max(this.now, event.at);
    if (event.type === "signup") {
      this.signedUp = true;
      this.timezone = event.timezone ?? "UTC";
      this.currency = event.currency === "EUR" || event.currency === "JPY" ? event.currency : "USD";
      return;
    }
    if (!this.signedUp) return;
    if (event.type === "subscribe" && event.planId) {
      const anchor = new Date(this.now).toISOString();
      this.sub = {
        id: "sub_local",
        planId: event.planId,
        status: "active",
        billingAnchor: anchor,
      };
      this.settleDue();
      return;
    }
    if (!this.sub) return;
    if (event.type === "advance") {
      this.settleDue();
      return;
    }
    if (event.type === "change_plan" && event.planId) {
      this.changePlan(event.planId);
      return;
    }
    if (event.type === "pay" || event.type === "webhook_payment") {
      this.pay(event);
      return;
    }
    if (event.type === "cancel") {
      this.sub = { ...this.sub, cancelAtPeriodEnd: true };
      this.settleDue();
      return;
    }
    if (event.type === "refund") {
      this.refund(event.amountMinor ?? 0);
    }
  }

  snapshot(): Snapshot {
    const plan = PLANS.find((item) => item.id === this.sub?.planId);
    const start = this.sub?.currentPeriodStart ? Date.parse(this.sub.currentPeriodStart) : this.now;
    const end = this.sub?.currentPeriodEnd ? Date.parse(this.sub.currentPeriodEnd) : this.now;
    const anchorDay = this.sub?.billingAnchor ? new Date(this.sub.billingAnchor).getUTCDate() : 1;
    return {
      now: this.now,
      catalogId: this.catalog.id,
      customer: this.signedUp
        ? { id: "cus_local", timezone: this.timezone, currency: this.currency, creditMinor: this.creditMinor, prepaidMinor: 0, taxExempt: false, taxRegion: "US" }
        : null,
      subscription: this.sub
        ? {
            planId: this.sub.planId,
            status: this.sub.status === "canceled" || this.sub.status === "expired" ? "canceled" : "active",
            periodStart: start,
            periodEnd: end,
            anchorDay: new Date(end).getUTCDate(),
            originalAnchorDay: anchorDay,
            coupons: [],
            startedAt: this.sub.billingAnchor ? Date.parse(this.sub.billingAnchor) : start,
            interval: plan?.interval === "year" ? "year" : "month",
            listPriceMinor: plan?.amountMinor ?? 0,
            amountPaidForPeriodMinor: 0,
            graceUntil: 0,
            dunningAttempts: 0,
          }
        : null,
      invoices: structuredClone(this.invoices),
      payments: structuredClone(this.payments),
      journal: structuredClone(this.journal),
      balances: { ...this.balances },
      usageUnits: 0,
      cashCollectedMinor: this.balances.cash ?? 0,
      cashRefundedMinor: this.balances.refunds ?? 0,
      lastPlanChange: null,
      reaffirmChargesMinor: 0,
      renewalCountThisBoundary: 1,
      prepaidPurchasedMinor: 0,
      prepaidBurnedMinor: 0,
      taxPostedMinor: 0,
      notes: ["Adapter snapshot for subscription-engine. Sample clocks are not used."],
    };
  }

  private settleDue(): void {
    if (!this.sub) return;
    const plan = PLANS.find((item) => item.id === this.sub!.planId);
    if (!plan) return;
    for (let guard = 0; guard < 24; guard++) {
      const action = decide(this.sub, plan, { now: new Date(this.now) });
      if (action.type === "expire") {
        this.sub = { ...this.sub, status: "expired" };
        return;
      }
      if (action.type !== "charge") return;
      const key = `${action.periodStart}:${action.invoice.totalMinor}`;
      if (this.chargedPeriods.has(key)) {
        this.sub = onChargeSucceeded(this.sub, action.periodStart, action.periodEnd);
        continue;
      }
      this.chargedPeriods.add(key);
      const kind = this.invoices.length === 0 ? "subscription" : "renewal";
      this.openInvoice(kind, action.invoice.lines.map((line) => ({
        description: line.description,
        amountMinor: line.amountMinor * line.quantity,
        kind: "plan" as const,
      })), action.invoice.totalMinor, Date.parse(action.invoice.periodStart), Date.parse(action.invoice.periodEnd));
      // Store the period the engine returns, which is what its README tells callers to persist.
      this.sub = onChargeSucceeded(this.sub, action.periodStart, action.periodEnd);
    }
  }

  private changePlan(planId: string): void {
    if (!this.sub) return;
    const from = PLANS.find((item) => item.id === this.sub!.planId);
    const to = PLANS.find((item) => item.id === planId);
    if (!from || !to || from.id === to.id) return;
    const invoice = planChangeInvoice(this.sub, from, to, { at: new Date(this.now) });
    this.openInvoice(
      "proration",
      invoice.lines.map((line) => ({
        description: line.description,
        amountMinor: line.amountMinor,
        kind: line.amountMinor < 0 ? "proration_credit" as const : "proration_charge" as const,
      })),
      invoice.totalMinor,
      Date.parse(invoice.periodStart),
      Date.parse(invoice.periodEnd),
    );
    if (invoice.subtotalMinor < 0) {
      const credit = -invoice.subtotalMinor;
      this.creditMinor += credit;
      this.post(`downgrade credit`, "revenue", "customer_credit", credit);
    }
    this.sub = { ...this.sub, planId };
  }

  private openInvoice(
    kind: Invoice["kind"],
    lines: Invoice["lines"],
    totalMinor: number,
    periodStart: number,
    periodEnd: number,
  ): void {
    this.seq += 1;
    const invoice: Invoice = {
      id: `inv_${this.seq}`,
      kind,
      status: totalMinor === 0 ? "paid" : "open",
      currency: "USD",
      periodStart,
      periodEnd,
      lines,
      subtotalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0),
      discountMinor: 0,
      taxMinor: 0,
      taxRateBps: 0,
      totalMinor,
      amountPaidMinor: 0,
      amountRefundedMinor: 0,
      prepaidAppliedMinor: 0,
      coupons: [],
      usageUnits: 0,
      billableUnits: 0,
      pastDue: false,
      createdAt: this.now,
    };
    this.invoices.push(invoice);
    if (totalMinor > 0) this.post(`invoice ${invoice.id}`, "receivable", "revenue", totalMinor);
  }

  private pay(event: BillingEvent): void {
    const key = event.idempotencyKey ?? `pay_${this.payments.length}`;
    if (this.payments.some((payment) => payment.idempotencyKey === key)) return;
    const open = this.invoices.find((invoice) => invoice.totalMinor > invoice.amountPaidMinor);
    if (!open) return;
    const due = open.totalMinor - open.amountPaidMinor;
    const amount = Math.min(due, event.amountMinor ?? due);
    if (amount <= 0) return;
    open.amountPaidMinor += amount;
    if (open.amountPaidMinor >= open.totalMinor) open.status = "paid";
    this.payments.push({
      id: `pay_${this.payments.length + 1}`,
      invoiceId: open.id,
      amountMinor: amount,
      idempotencyKey: key,
      at: this.now,
      source: event.type === "webhook_payment" ? "webhook" : "pay",
    });
    this.post(`payment ${key}`, "cash", "receivable", amount);
  }

  private refund(amountMinor: number): void {
    const paid = [...this.invoices].reverse().find((invoice) => invoice.amountPaidMinor > invoice.amountRefundedMinor);
    if (!paid || amountMinor <= 0) return;
    const refundable = paid.amountPaidMinor - paid.amountRefundedMinor;
    const amount = Math.min(refundable, amountMinor);
    paid.amountRefundedMinor += amount;
    this.post(`refund ${paid.id}`, "refunds", "cash", amount);
  }

  private post(memo: string, debit: string, credit: string, amountMinor: number): void {
    if (amountMinor <= 0) return;
    this.seq += 1;
    this.journal.push({
      id: `j_${this.seq}`,
      at: this.now,
      memo,
      debit,
      credit,
      amountMinor,
      currency: "USD",
    });
    this.balances[debit] = (this.balances[debit] ?? 0) + amountMinor;
    this.balances[credit] = (this.balances[credit] ?? 0) - amountMinor;
  }
}
