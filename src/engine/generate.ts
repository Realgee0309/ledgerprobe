import { Rng } from "./rng";
import { DAY_MS, SAMPLE_EPOCH, zonedTimeToUtc } from "./time";
import type { BillingCatalog, BillingEvent, ConstraintId, Currency } from "./types";
import { CONSTRAINTS } from "./types";

const TIMEZONES = ["UTC", "America/New_York", "America/Los_Angeles", "Asia/Tokyo", "Pacific/Auckland", "Europe/Berlin"];
const CURRENCIES: Currency[] = ["USD", "EUR", "JPY"];

export interface GenerateContext {
  rng: Rng;
  catalog: BillingCatalog;
  maxEvents: number;
  constraints: string[];
  weights: Record<string, number>;
  adversarialRate: number;
}

function weight(ctx: GenerateContext, id: string, base: number): number {
  return base * (ctx.weights[id] ?? 1) * (ctx.constraints.includes(id) ? 4 : 1);
}

export function generateSequence(ctx: GenerateContext): BillingEvent[] {
  const { rng, catalog } = ctx;
  const events: BillingEvent[] = [];
  const start = pickStart(ctx);
  const timezone = ctx.constraints.includes("timezone_boundary")
    ? rng.pick(["America/Los_Angeles", "Pacific/Auckland", "Asia/Tokyo"])
    : rng.pick(TIMEZONES);
  const currency: Currency =
    catalog.fxToCustomer !== "1" ? (rng.chance(0.7) ? "EUR" : "USD") : catalog.settlementCurrency;

  const taxExempt = ctx.constraints.includes("tax_exempt") || rng.chance(0.08);
  events.push({ type: "signup", at: start, timezone, currency, taxExempt, taxRegion: "US" });

  const planId = ctx.constraints.includes("leap_day")
    ? "annual"
    : rng.weighted([
        { item: "starter", weight: 5 },
        { item: "growth", weight: 3 },
        { item: "scale", weight: 1 },
        { item: "annual", weight: catalog.plans.some((p) => p.id === "annual") ? 1 : 0 },
      ]);
  const plan = catalog.plans.find((p) => p.id === planId) ?? catalog.plans[0]!;

  const subscribeCoupons: string[] = [];
  if (ctx.constraints.includes("full_discount_upgrade") || rng.chance(0.12)) subscribeCoupons.push("FREE");
  else if (ctx.constraints.includes("stacked_coupons") || rng.chance(0.18)) {
    subscribeCoupons.push("STACK60", "SAVE20");
  } else if (catalog.coupons.length > 0 && rng.chance(0.2)) subscribeCoupons.push(rng.pick(catalog.coupons).code);

  let t = start;
  events.push({ type: "subscribe", at: t, planId: plan.id, couponCodes: subscribeCoupons });

  const target = rng.int(8, ctx.maxEvents);
  let archetype = rng.weighted([
    { item: "steady", weight: 6 },
    { item: "upgrader", weight: 3 },
    { item: "coupon", weight: 2 },
    { item: "usage", weight: catalog.usageTiers.length ? 3 : 0 },
    { item: "churn", weight: 2 },
  ]);
  if (ctx.constraints.includes("mid_cycle_upgrade") || ctx.constraints.includes("full_discount_upgrade")) archetype = "upgrader";
  if (ctx.constraints.includes("usage_boundary")) archetype = "usage";
  if (ctx.constraints.includes("stacked_coupons") || ctx.constraints.includes("tax_discount")) archetype = "coupon";
  if (ctx.constraints.includes("included_usage") || ctx.constraints.includes("credit_burn")) archetype = "usage";

  let subscribedPlan = plan.id;
  let paidOnce = false;

  while (events.length < target) {
    const roll = rng.weighted<string>([
      { item: "advance_days", weight: 5 },
      { item: "advance_period", weight: 3 },
      { item: "pay", weight: 4 },
      { item: "usage", weight: archetype === "usage" ? 5 : 1 },
      { item: "upgrade", weight: archetype === "upgrader" ? weight(ctx, "mid_cycle_upgrade", 4) : 1 },
      { item: "coupon", weight: archetype === "coupon" ? weight(ctx, "stacked_coupons", 4) : 0.6 },
      { item: "refund", weight: weight(ctx, "partial_refund", 1.2) },
      { item: "webhook_dup", weight: weight(ctx, "duplicate_webhook", ctx.adversarialRate * 8) },
      { item: "credit", weight: 0.6 },
      { item: "reaffirm", weight: weight(ctx, "noop_split", 0.8) },
      { item: "cancel", weight: archetype === "churn" ? 1.5 : 0.3 },
      { item: "month_end_jump", weight: weight(ctx, "month_end", 0.8) },
      { item: "buy_credits", weight: weight(ctx, "credit_burn", 0.7) },
      { item: "dunning", weight: weight(ctx, "dunning_retry", 0.6) },
      { item: "concurrent", weight: weight(ctx, "concurrent_pay", 0.5) },
    ]);

    if (roll === "advance_days") {
      t += rng.int(1, 6) * DAY_MS + rng.int(0, 6) * 3600000;
      events.push({ type: "advance", at: t });
    } else if (roll === "advance_period") {
      t += (plan.interval === "year" ? rng.int(360, 370) : rng.int(28, 34)) * DAY_MS;
      events.push({ type: "advance", at: t });
    } else if (roll === "month_end_jump") {
      t = nextMonthEnd(t, timezone);
      events.push({ type: "advance", at: t });
    } else if (roll === "pay") {
      events.push({ type: "pay", at: t, idempotencyKey: `pay_${events.length}` });
      paidOnce = true;
    } else if (roll === "usage") {
      const qty = ctx.constraints.includes("usage_boundary") || rng.chance(0.45)
        ? rng.pick([100, 101, 1000, 1001, 1, 99])
        : rng.int(1, 40);
      events.push({ type: "record_usage", at: t, quantity: qty });
    } else if (roll === "upgrade") {
      const next = rng.pick(catalog.plans.filter((p) => p.id !== subscribedPlan && p.interval === "month"));
      if (next) {
        t += rng.int(1, 10) * DAY_MS;
        events.push({ type: "advance", at: t });
        events.push({ type: "change_plan", at: t, planId: next.id });
        subscribedPlan = next.id;
      }
    } else if (roll === "coupon") {
      if (catalog.coupons.length === 0) continue;
      const code = ctx.constraints.includes("stacked_coupons") ? rng.pick(["STACK60", "TENOFF", "SAVE20"]) : rng.pick(catalog.coupons).code;
      events.push({ type: "apply_coupon", at: t, code });
    } else if (roll === "refund") {
      if (!paidOnce) {
        events.push({ type: "pay", at: t, idempotencyKey: `pay_${events.length}` });
        paidOnce = true;
      }
      const amount = rng.pick([100, 250, 500, 1000, 2000]);
      events.push({ type: "refund", at: t, amountMinor: amount });
    } else if (roll === "webhook_dup") {
      const key = `wh_${events.length}`;
      // Leave the invoice partly unpaid so a repeated webhook has room to apply twice.
      events.push({ type: "pay", at: t, idempotencyKey: key, amountMinor: rng.pick([100, 250, 500]) });
      paidOnce = true;
      events.push({
        type: "webhook_payment",
        at: t,
        occurredAt: t - (ctx.constraints.includes("out_of_order_payment") ? DAY_MS : 0),
        idempotencyKey: key,
        amountMinor: rng.pick([500, 2000, 4900]),
      });
      events.push({
        type: "webhook_payment",
        at: t,
        idempotencyKey: key,
        amountMinor: rng.chance(0.5) ? 500 : 1500,
      });
    } else if (roll === "credit") {
      events.push({ type: "issue_credit", at: t, amountMinor: rng.pick([200, 500, 1500]) });
    } else if (roll === "reaffirm") {
      t += rng.int(1, 3) * DAY_MS;
      events.push({ type: "advance", at: t });
      events.push({ type: "reaffirm", at: t });
    } else if (roll === "cancel") {
      events.push({ type: "cancel", at: t });
      t += 35 * DAY_MS;
      events.push({ type: "advance", at: t });
    } else if (roll === "buy_credits") {
      events.push({ type: "buy_credits", at: t, idempotencyKey: `pack_${events.length}` });
    } else if (roll === "dunning") {
      events.push({ type: "fail_payment", at: t });
      events.push({ type: "pay", at: t, idempotencyKey: `dun_pay_${events.length}` });
      events.push({ type: "retry_payment", at: t, idempotencyKey: `dun_retry_${events.length}` });
      paidOnce = true;
    } else if (roll === "concurrent") {
      events.push({
        type: "concurrent",
        at: t,
        events: [
          { type: "pay", at: t, idempotencyKey: `race_a_${events.length}` },
          { type: "pay", at: t, idempotencyKey: `race_b_${events.length}` },
        ],
      });
      paidOnce = true;
    }
  }

  if (ctx.constraints.includes("stacked_coupons") || archetype === "coupon") {
    events.push({ type: "apply_coupon", at: t, code: "STACK60" });
    events.push({ type: "apply_coupon", at: t, code: "TENOFF" });
    t += 32 * DAY_MS;
    events.push({ type: "advance", at: t });
  }
  if (ctx.constraints.includes("leap_day") || plan.interval === "year") {
    t += 370 * DAY_MS;
    events.push({ type: "advance", at: t });
  }
  if (ctx.constraints.includes("partial_refund")) {
    events.push({ type: "pay", at: t, idempotencyKey: `pay_refund_${events.length}` });
    events.push({ type: "refund", at: t, amountMinor: 400 });
    events.push({ type: "refund", at: t, amountMinor: 400 });
    events.push({ type: "refund", at: t, amountMinor: 400 });
  }

  // Close with a payment attempt so unpaid invoices are exercised.
  events.push({ type: "pay", at: t, idempotencyKey: `pay_final_${events.length}` });
  return events.slice(0, ctx.maxEvents + 8);
}

function pickStart(ctx: GenerateContext): number {
  const { rng } = ctx;
  if (ctx.constraints.includes("leap_day") || rng.chance(0.12)) {
    return zonedTimeToUtc(2024, 2, 29, 15, 0, 0, "UTC");
  }
  if (ctx.constraints.includes("month_end") || rng.chance(0.18)) {
    const day = rng.pick([28, 29, 30, 31]);
    return zonedTimeToUtc(2024, 1, day, 16, 30, 0, "UTC");
  }
  const day = rng.int(1, 27);
  return SAMPLE_EPOCH + (day - 15) * DAY_MS + rng.int(0, 10) * 3600000;
}

function nextMonthEnd(from: number, timeZone: string): number {
  const d = new Date(from);
  // Jump to the last day of the following month in the customer zone, approximated via UTC then corrected by caller clock.
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 2; // next month, 1-based after +1 and +1
  const end = new Date(Date.UTC(year, month, 0, 18, 0, 0));
  void timeZone;
  return end.getTime();
}

export function defaultWeights(): Record<string, number> {
  return Object.fromEntries(CONSTRAINTS.map((c) => [c, 1]));
}

export function bumpWeights(weights: Record<string, number>, sequence: BillingEvent[], constraintsHit: string[]): Record<string, number> {
  const next = { ...weights };
  for (const id of constraintsHit) next[id] = (next[id] ?? 1) + 0.8;
  if (sequence.some((e) => e.type === "change_plan")) next.mid_cycle_upgrade = (next.mid_cycle_upgrade ?? 1) + 0.3;
  if (sequence.some((e) => e.type === "refund")) next.partial_refund = (next.partial_refund ?? 1) + 0.3;
  if (sequence.filter((e) => e.type === "webhook_payment").length >= 2) next.duplicate_webhook = (next.duplicate_webhook ?? 1) + 0.4;
  return next;
}

export function coverageOf(sequence: BillingEvent[]): string[] {
  const hit: string[] = [];
  if (sequence.some((e) => e.type === "change_plan")) hit.push("mid_cycle_upgrade");
  if (sequence.filter((e) => e.type === "apply_coupon" || (e.couponCodes?.length ?? 0) > 1).length > 0) hit.push("stacked_coupons");
  if (sequence.some((e) => e.type === "refund")) hit.push("partial_refund");
  if (sequence.filter((e) => e.type === "webhook_payment").length >= 2) hit.push("duplicate_webhook");
  if (sequence.some((e) => e.type === "reaffirm")) hit.push("noop_split");
  if (sequence.some((e) => e.type === "record_usage" && [100, 101, 1000, 1001].includes(e.quantity ?? 0))) hit.push("usage_boundary");
  const start = sequence.find((e) => e.type === "signup");
  if (start && start.timezone && start.timezone !== "UTC") hit.push("timezone_boundary");
  const sub = sequence.find((e) => e.type === "subscribe");
  if (sub && sub.planId === "annual") hit.push("leap_day");
  if (sequence.some((e) => (e.couponCodes ?? []).includes("FREE"))) hit.push("full_discount_upgrade");
  if (sequence.some((e) => e.type === "buy_credits")) hit.push("credit_burn");
  if (sequence.some((e) => e.type === "retry_payment" || e.type === "fail_payment")) hit.push("dunning_retry");
  if (sequence.some((e) => e.type === "concurrent")) hit.push("concurrent_pay");
  if (sequence.some((e) => e.taxExempt)) hit.push("tax_exempt");
  if (sequence.some((e) => (e.couponCodes?.length ?? 0) > 0 || e.type === "apply_coupon")) hit.push("tax_discount");
  if (sequence.some((e) => e.type === "record_usage" && (e.quantity ?? 0) >= 100)) hit.push("included_usage");
  return hit;
}

export function isConstraint(value: string): value is ConstraintId {
  return (CONSTRAINTS as readonly string[]).includes(value);
}
