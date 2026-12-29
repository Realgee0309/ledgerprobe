import { DAY_MS, zonedTimeToUtc } from "./time";
import type { BillingCatalog, BillingEvent } from "./types";

/**
 * Constructive schedules for billing edges that random walks reach slowly.
 * Each schedule pins the events and timestamps a constraint needs, then the
 * search mutates around the ones that discover new coverage.
 */
export function solverSchedules(catalog: BillingCatalog, constraints: string[]): BillingEvent[][] {
  const wanted = constraints.length > 0 ? new Set(constraints) : null;
  const schedules: Array<{ id: string; events: BillingEvent[] }> = [];
  const take = (id: string, build: () => BillingEvent[]) => {
    if (!wanted || wanted.has(id)) schedules.push({ id, events: build() });
  };

  const starter = catalog.plans.find((p) => p.id === "starter")?.id ?? catalog.plans[0]!.id;
  const growth = catalog.plans.find((p) => p.id === "growth")?.id ?? catalog.plans[1]?.id ?? starter;
  const annual = catalog.plans.find((p) => p.interval === "year")?.id;

  take("mid_cycle_upgrade", () => {
    const t = zonedTimeToUtc(2024, 3, 4, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "solve_pay" },
      { type: "advance", at: t + 10 * DAY_MS },
      { type: "change_plan", at: t + 10 * DAY_MS, planId: growth },
      { type: "pay", at: t + 10 * DAY_MS, idempotencyKey: "solve_upgrade" },
    ];
  });

  take("full_discount_upgrade", () => {
    const t = zonedTimeToUtc(2024, 3, 4, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter, couponCodes: ["FREE"] },
      { type: "pay", at: t, idempotencyKey: "solve_free" },
      { type: "advance", at: t + 8 * DAY_MS },
      { type: "change_plan", at: t + 8 * DAY_MS, planId: growth },
      { type: "pay", at: t + 8 * DAY_MS, idempotencyKey: "solve_free_up" },
    ];
  });

  take("stacked_coupons", () => {
    const t = zonedTimeToUtc(2024, 2, 6, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter, couponCodes: ["STACK60", "SAVE20", "TENOFF"] },
      { type: "pay", at: t, idempotencyKey: "solve_stack" },
    ];
  });

  take("partial_refund", () => {
    const t = zonedTimeToUtc(2024, 2, 8, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "solve_refund_pay" },
      { type: "refund", at: t, amountMinor: 1500 },
      { type: "refund", at: t, amountMinor: 1500 },
      { type: "refund", at: t, amountMinor: 1500 },
    ];
  });

  take("duplicate_webhook", () => {
    const t = zonedTimeToUtc(2024, 2, 9, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "wh_solve", amountMinor: 250 },
      { type: "webhook_payment", at: t, idempotencyKey: "wh_solve", amountMinor: 2000 },
      { type: "webhook_payment", at: t, idempotencyKey: "wh_solve", amountMinor: 2000 },
    ];
  });

  take("month_end", () => {
    const t = zonedTimeToUtc(2024, 1, 31, 16, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "solve_month" },
      { type: "advance", at: zonedTimeToUtc(2024, 3, 5, 16, 0, 0, "UTC") },
      { type: "pay", at: zonedTimeToUtc(2024, 3, 5, 16, 0, 0, "UTC"), idempotencyKey: "solve_month_2" },
    ];
  });

  if (annual) {
    take("leap_day", () => {
      const t = zonedTimeToUtc(2024, 2, 29, 15, 0, 0, "UTC");
      return [
        { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
        { type: "subscribe", at: t, planId: annual },
        { type: "pay", at: t, idempotencyKey: "solve_leap" },
        { type: "advance", at: t + 370 * DAY_MS },
        { type: "pay", at: t + 370 * DAY_MS, idempotencyKey: "solve_leap_2" },
      ];
    });
  }

  take("usage_boundary", () => {
    const t = zonedTimeToUtc(2024, 2, 2, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "record_usage", at: t, quantity: 100 },
      { type: "record_usage", at: t, quantity: 1 },
      { type: "advance", at: t + 32 * DAY_MS },
      { type: "pay", at: t + 32 * DAY_MS, idempotencyKey: "solve_usage" },
    ];
  });

  take("noop_split", () => {
    const t = zonedTimeToUtc(2024, 2, 3, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: growth },
      { type: "pay", at: t, idempotencyKey: "solve_reaffirm" },
      { type: "advance", at: t + 2 * DAY_MS },
      { type: "reaffirm", at: t + 2 * DAY_MS },
      { type: "pay", at: t + 2 * DAY_MS, idempotencyKey: "solve_reaffirm_2" },
    ];
  });

  take("timezone_boundary", () => {
    const t = zonedTimeToUtc(2024, 1, 31, 7, 30, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "America/Los_Angeles", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "solve_tz" },
      { type: "advance", at: zonedTimeToUtc(2024, 3, 1, 7, 30, 0, "UTC") },
    ];
  });

  take("out_of_order_payment", () => {
    const t = zonedTimeToUtc(2024, 2, 12, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "webhook_payment", at: t + DAY_MS, occurredAt: t, idempotencyKey: "wh_late", amountMinor: 2000 },
      { type: "pay", at: t, idempotencyKey: "wh_late", amountMinor: 2000 },
    ];
  });

  take("tax_discount", () => {
    const t = zonedTimeToUtc(2024, 2, 14, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency, taxRegion: "US" },
      { type: "subscribe", at: t, planId: starter, couponCodes: ["HALF"] },
      { type: "pay", at: t, idempotencyKey: "solve_tax" },
    ];
  });

  take("tax_exempt", () => {
    const t = zonedTimeToUtc(2024, 2, 15, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency, taxExempt: true, taxRegion: "US" },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "solve_exempt" },
    ];
  });

  take("included_usage", () => {
    const t = zonedTimeToUtc(2024, 2, 16, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "record_usage", at: t, quantity: 100 },
      { type: "advance", at: t + 32 * DAY_MS },
      { type: "pay", at: t + 32 * DAY_MS, idempotencyKey: "solve_included" },
    ];
  });

  take("credit_burn", () => {
    const t = zonedTimeToUtc(2024, 2, 17, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "pay", at: t, idempotencyKey: "solve_credit_plan" },
      { type: "buy_credits", at: t, idempotencyKey: "solve_pack" },
      { type: "record_usage", at: t, quantity: 180 },
      { type: "advance", at: t + 32 * DAY_MS },
      { type: "pay", at: t + 32 * DAY_MS, idempotencyKey: "solve_credit_usage" },
    ];
  });

  take("dunning_retry", () => {
    const t = zonedTimeToUtc(2024, 2, 18, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      { type: "fail_payment", at: t },
      { type: "pay", at: t, idempotencyKey: "solve_dun_pay" },
      { type: "retry_payment", at: t, idempotencyKey: "solve_dun_retry" },
    ];
  });

  take("concurrent_pay", () => {
    const t = zonedTimeToUtc(2024, 2, 19, 12, 0, 0, "UTC");
    return [
      { type: "signup", at: t, timezone: "UTC", currency: catalog.settlementCurrency },
      { type: "subscribe", at: t, planId: starter },
      {
        type: "concurrent",
        at: t,
        events: [
          { type: "pay", at: t, idempotencyKey: "solve_race_a" },
          { type: "pay", at: t, idempotencyKey: "solve_race_b" },
        ],
      },
    ];
  });

  const risk = divergentConstraints(catalog);
  schedules.sort((a, b) => rank(a.id, risk) - rank(b.id, risk));
  return schedules.map((item) => item.events);
}

function rank(id: string, risk: string[]): number {
  const index = risk.indexOf(id);
  return index === -1 ? risk.length + 1 : index;
}

/** Prefer the constructed schedule for a rule the catalog itself marks as different from the intended rules. */
function divergentConstraints(catalog: BillingCatalog): string[] {
  const risk: string[] = [];
  const rules = catalog.rules;
  const intended = catalog.intended;
  if (rules.idempotency !== intended.idempotency) risk.push("duplicate_webhook");
  if (rules.reaffirmRebills !== intended.reaffirmRebills) risk.push("noop_split");
  if (rules.proration !== intended.proration || rules.prorationCreditBasis !== intended.prorationCreditBasis) risk.push("mid_cycle_upgrade");
  if (rules.couponStacking !== intended.couponStacking || rules.capDiscountAtSubtotal !== intended.capDiscountAtSubtotal) risk.push("stacked_coupons");
  if (rules.trackRefunds !== intended.trackRefunds) risk.push("partial_refund");
  if (rules.monthEndAnchor !== intended.monthEndAnchor) risk.push("month_end");
  if (rules.tierBound !== intended.tierBound || rules.resetUsageEachPeriod !== intended.resetUsageEachPeriod) risk.push("usage_boundary");
  if (rules.leapDay !== intended.leapDay) risk.push("leap_day");
  if (rules.taxBasis !== intended.taxBasis || rules.taxExemptHonored !== intended.taxExemptHonored) risk.push("tax_discount", "tax_exempt");
  if (rules.meterIncluded !== intended.meterIncluded) risk.push("included_usage");
  if (rules.creditBurn !== intended.creditBurn) risk.push("credit_burn");
  if (rules.dunningRetry !== intended.dunningRetry) risk.push("dunning_retry");
  if (rules.concurrentPay !== intended.concurrentPay) risk.push("concurrent_pay");
  return risk;
}

export function mutateSequence(sequence: BillingEvent[], pick: number): BillingEvent[] {
  const next: BillingEvent[] = sequence.map((event) => ({ ...event, couponCodes: event.couponCodes ? [...event.couponCodes] : undefined }));
  if (next.length < 2) return next;
  const index = 1 + (pick % (next.length - 1));
  const event = next[index]!;
  const mode = pick % 4;
  if (mode === 0 && event.amountMinor && event.amountMinor > 1) {
    next[index] = { ...event, amountMinor: Math.max(1, Math.floor(event.amountMinor / 2)) };
  } else if (mode === 1) {
    next[index] = { ...event, at: event.at + DAY_MS };
  } else if (mode === 2 && next.length > 3) {
    next.splice(index, 1);
  } else {
    next.splice(index, 0, { type: "pay", at: event.at, idempotencyKey: `mut_${pick}` });
  }
  return next;
}
