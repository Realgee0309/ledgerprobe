/**
 * Stripe test-mode adapter for the LedgerProbe CLI.
 * Requires STRIPE_SECRET_KEY to start with sk_test_. Live keys are refused.
 * The hosted app never reads this key and never calls Stripe.
 *
 * This adapter creates a test customer and a draft invoice in Stripe test mode,
 * then maps the invoice total back into a LedgerProbe snapshot. It does not
 * confirm PaymentIntents and it does not use a live account.
 */
import { spawnSync } from "node:child_process";
import { correctRules } from "../src/engine/billing.ts";

const key = process.env.STRIPE_SECRET_KEY ?? "";

export function assertStripeTestKey(value) {
  if (!value) throw new Error("Set STRIPE_SECRET_KEY to a Stripe test key that starts with sk_test_.");
  if (value.startsWith("sk_live_") || value.startsWith("rk_live_")) {
    throw new Error("Live Stripe keys are refused. Use a test key that starts with sk_test_.");
  }
  if (!value.startsWith("sk_test_")) throw new Error("STRIPE_SECRET_KEY must start with sk_test_.");
}

function stripe(path, params) {
  const args = ["-sS", "-u", `${key}:`, `https://api.stripe.com/v1/${path}`];
  for (const [name, value] of Object.entries(params)) args.push("-d", `${name}=${value}`);
  const result = spawnSync("curl", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `Stripe ${path} failed`);
  const json = JSON.parse(result.stdout);
  if (json.error) throw new Error(json.error.message || `Stripe ${path} failed`);
  return json;
}

export function createSystem() {
  assertStripeTestKey(key);
  return new StripeTestSystem();
}

class StripeTestSystem {
  catalog = {
    id: "stripe-test",
    name: "Stripe test mode",
    summary: "Stripe test-mode adapter. Not sample data.",
    sample: false,
    settlementCurrency: "USD",
    fxToCustomer: "1",
    plans: [{ id: "starter", name: "Starter", priceMinor: 2000, interval: "month" }],
    coupons: [],
    usageTiers: [],
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    dunningGraceDays: 3,
    rules: correctRules(),
    intended: correctRules(),
  };

  constructor() {
    this.customerId = null;
    this.invoice = null;
    this.paid = 0;
  }

  reset() {
    this.customerId = null;
    this.invoice = null;
    this.paid = 0;
  }

  apply(event) {
    if (event.type === "signup" && !this.customerId) {
      const customer = stripe("customers", { description: "ledgerprobe-test" });
      this.customerId = customer.id;
      return;
    }
    if (event.type === "subscribe" && this.customerId && !this.invoice) {
      stripe("invoiceitems", { customer: this.customerId, amount: "2000", currency: "usd", description: "starter" });
      this.invoice = stripe("invoices", { customer: this.customerId, auto_advance: "false" });
    }
    if ((event.type === "pay" || event.type === "webhook_payment") && this.invoice) {
      this.paid = this.invoice.total ?? 2000;
    }
  }

  snapshot() {
    const total = this.invoice?.total ?? (this.invoice ? 2000 : 0);
    const invoices = this.invoice ? [{
      id: this.invoice.id,
      kind: "subscription",
      status: this.paid >= total && total > 0 ? "paid" : "open",
      currency: "USD",
      periodStart: 0,
      periodEnd: 0,
      lines: [{ description: "starter", amountMinor: total, kind: "plan" }],
      subtotalMinor: total,
      discountMinor: 0,
      taxMinor: 0,
      taxRateBps: 0,
      totalMinor: total,
      amountPaidMinor: this.paid,
      amountRefundedMinor: 0,
      prepaidAppliedMinor: 0,
      coupons: [],
      usageUnits: 0,
      billableUnits: 0,
      pastDue: false,
      createdAt: 0,
    }] : [];
    return {
      now: 0,
      catalogId: this.catalog.id,
      customer: this.customerId ? { id: "cus_stripe", timezone: "UTC", currency: "USD", creditMinor: 0, prepaidMinor: 0, taxExempt: false, taxRegion: "US" } : null,
      subscription: null,
      invoices,
      payments: [],
      journal: [],
      balances: { cash: this.paid, receivable: Math.max(0, total - this.paid), revenue: -total, customer_credit: 0, refunds: 0 },
      usageUnits: 0,
      cashCollectedMinor: this.paid,
      cashRefundedMinor: 0,
      lastPlanChange: null,
      reaffirmChargesMinor: 0,
      renewalCountThisBoundary: 1,
      prepaidPurchasedMinor: 0,
      prepaidBurnedMinor: 0,
      taxPostedMinor: 0,
      notes: ["Stripe test-mode snapshot"],
    };
  }
}
