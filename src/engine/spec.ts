import { correctRules } from "./billing";
import type { BillingCatalog, BillingRules, Coupon, Currency, Plan, UsageTier } from "./types";

const RULE_KEYS: Array<keyof BillingRules> = [
  "proration",
  "couponStacking",
  "capDiscountAtSubtotal",
  "trackRefunds",
  "idempotency",
  "tierBound",
  "resetUsageEachPeriod",
  "monthEndAnchor",
  "leapDay",
  "fxRounding",
  "periodClock",
  "reaffirmRebills",
  "prorationCreditBasis",
  "billAfterCancel",
  "taxBasis",
  "taxExemptHonored",
  "meterIncluded",
  "creditBurn",
  "dunningRetry",
  "concurrentPay",
];

export class SpecError extends Error {}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpecError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function asString(value: unknown, label: string, max = 80): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new SpecError(`${label} must be a short string`);
  if (!/^[A-Za-z0-9_.:-]+$/.test(value) && label !== "name" && label !== "summary") {
    throw new SpecError(`${label} contains unsupported characters`);
  }
  return value;
}

function asInt(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new SpecError(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseRules(value: unknown, fallback: BillingRules): BillingRules {
  if (value == null) return { ...fallback };
  const rec = asRecord(value, "rules");
  const rules = { ...fallback };
  for (const key of RULE_KEYS) {
    if (!(key in rec)) continue;
    const v = rec[key];
    switch (key) {
      case "proration":
        if (v !== "daily" && v !== "none" && v !== "charge_full") throw new SpecError("rules.proration is invalid");
        rules.proration = v;
        break;
      case "couponStacking":
        if (v !== "sequential" && v !== "independent") throw new SpecError("rules.couponStacking is invalid");
        rules.couponStacking = v;
        break;
      case "idempotency":
        if (v !== "strict" && v !== "off" && v !== "key_ignores_payload") throw new SpecError("rules.idempotency is invalid");
        rules.idempotency = v;
        break;
      case "tierBound":
        if (v !== "inclusive" && v !== "exclusive_max") throw new SpecError("rules.tierBound is invalid");
        rules.tierBound = v;
        break;
      case "monthEndAnchor":
        if (v !== "restore" && v !== "clamp_sticky") throw new SpecError("rules.monthEndAnchor is invalid");
        rules.monthEndAnchor = v;
        break;
      case "leapDay":
        if (v !== "feb28" && v !== "double_bill") throw new SpecError("rules.leapDay is invalid");
        rules.leapDay = v;
        break;
      case "fxRounding":
        if (v !== "convert_total" && v !== "convert_each_line") throw new SpecError("rules.fxRounding is invalid");
        rules.fxRounding = v;
        break;
      case "periodClock":
        if (v !== "customer" && v !== "utc") throw new SpecError("rules.periodClock is invalid");
        rules.periodClock = v;
        break;
      case "taxBasis":
        if (v !== "net" && v !== "gross") throw new SpecError("rules.taxBasis is invalid");
        rules.taxBasis = v;
        break;
      case "meterIncluded":
        if (v !== "subtract" && v !== "bill_all") throw new SpecError("rules.meterIncluded is invalid");
        rules.meterIncluded = v;
        break;
      case "creditBurn":
        if (v !== "before_cash" && v !== "cash_and_keep") throw new SpecError("rules.creditBurn is invalid");
        rules.creditBurn = v;
        break;
      case "dunningRetry":
        if (v !== "settle_once" && v !== "charge_again") throw new SpecError("rules.dunningRetry is invalid");
        rules.dunningRetry = v;
        break;
      case "concurrentPay":
        if (v !== "serialize" && v !== "race_full") throw new SpecError("rules.concurrentPay is invalid");
        rules.concurrentPay = v;
        break;
      case "prorationCreditBasis":
        if (v !== "amount_paid" && v !== "list_price") throw new SpecError("rules.prorationCreditBasis is invalid");
        rules.prorationCreditBasis = v;
        break;
      default:
        if (typeof v !== "boolean") throw new SpecError(`rules.${key} must be boolean`);
        (rules[key] as boolean) = v;
    }
  }
  return rules;
}

export function parseCatalogSpec(input: unknown): BillingCatalog {
  const rec = asRecord(input, "spec");
  const forbidden = ["url", "endpoint", "webhook", "adapter", "command", "code", "script", "fetch"];
  for (const key of Object.keys(rec)) {
    if (forbidden.includes(key)) throw new SpecError(`spec field ${key} is not allowed`);
  }
  const name = typeof rec.name === "string" ? rec.name.slice(0, 80) : "Uploaded spec";
  const summary = typeof rec.summary === "string" ? rec.summary.slice(0, 280) : "Uploaded billing specification.";
  const currency = (rec.settlementCurrency ?? "USD") as Currency;
  if (currency !== "USD" && currency !== "EUR" && currency !== "JPY") throw new SpecError("settlementCurrency must be USD, EUR, or JPY");
  const fx = typeof rec.fxToCustomer === "string" ? rec.fxToCustomer : "1";
  if (!/^\d+(\.\d{1,6})?$/.test(fx)) throw new SpecError("fxToCustomer must be a decimal string");

  const plansRaw = rec.plans;
  if (!Array.isArray(plansRaw) || plansRaw.length < 1 || plansRaw.length > 12) throw new SpecError("plans must contain 1 to 12 entries");
  const plans: Plan[] = plansRaw.map((item, i) => {
    const p = asRecord(item, `plans[${i}]`);
    const interval = p.interval;
    if (interval !== "month" && interval !== "year") throw new SpecError(`plans[${i}].interval must be month or year`);
    return {
      id: asString(p.id, `plans[${i}].id`, 40),
      name: typeof p.name === "string" ? p.name.slice(0, 60) : String(p.id),
      priceMinor: asInt(p.priceMinor, `plans[${i}].priceMinor`, 0, 10_000_000),
      interval,
    };
  });

  const couponsRaw = rec.coupons ?? [];
  if (!Array.isArray(couponsRaw) || couponsRaw.length > 12) throw new SpecError("coupons must be an array of at most 12");
  const coupons: Coupon[] = couponsRaw.map((item, i) => {
    const c = asRecord(item, `coupons[${i}]`);
    if (c.kind !== "percent" && c.kind !== "amount") throw new SpecError(`coupons[${i}].kind is invalid`);
    if (c.duration !== "once" && c.duration !== "forever") throw new SpecError(`coupons[${i}].duration is invalid`);
    return {
      code: asString(c.code, `coupons[${i}].code`, 24),
      kind: c.kind,
      value: asInt(c.value, `coupons[${i}].value`, 0, c.kind === "percent" ? 100 : 10_000_000),
      duration: c.duration,
    };
  });

  const tiersRaw = rec.usageTiers ?? [];
  if (!Array.isArray(tiersRaw) || tiersRaw.length > 8) throw new SpecError("usageTiers must be an array of at most 8");
  const usageTiers: UsageTier[] = tiersRaw.map((item, i) => {
    const t = asRecord(item, `usageTiers[${i}]`);
    return {
      from: asInt(t.from, `usageTiers[${i}].from`, 0, 1_000_000),
      to: t.to == null ? null : asInt(t.to, `usageTiers[${i}].to`, 0, 1_000_000),
      unitPriceMinor: asInt(t.unitPriceMinor, `usageTiers[${i}].unitPriceMinor`, 0, 1_000_000),
    };
  });

  const intended = parseRules(rec.intended, correctRules());
  const rules = parseRules(rec.rules, intended);
  const id = typeof rec.id === "string" && /^[a-z0-9-]{1,40}$/.test(rec.id) ? rec.id : "uploaded-spec";

  return {
    id,
    name,
    summary,
    sample: false,
    settlementCurrency: currency,
    fxToCustomer: fx,
    plans,
    coupons,
    usageTiers,
    taxRateBps: rec.taxRateBps == null ? 0 : asInt(rec.taxRateBps, "taxRateBps", 0, 5000),
    includedUnits: rec.includedUnits == null ? 0 : asInt(rec.includedUnits, "includedUnits", 0, 1_000_000),
    creditPackMinor: rec.creditPackMinor == null ? 0 : asInt(rec.creditPackMinor, "creditPackMinor", 0, 10_000_000),
    creditGrantMinor: rec.creditGrantMinor == null ? 0 : asInt(rec.creditGrantMinor, "creditGrantMinor", 0, 10_000_000),
    dunningGraceDays: rec.dunningGraceDays == null ? 3 : asInt(rec.dunningGraceDays, "dunningGraceDays", 1, 30),
    rules,
    intended,
  };
}

export function parseCatalogJson(text: string): BillingCatalog {
  if (text.length > 64_000) throw new SpecError("spec is larger than 64 KB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SpecError("spec is not valid JSON");
  }
  return parseCatalogSpec(parsed);
}
