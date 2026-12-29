import { correctRules } from "./billing";
import type { BillingCatalog, BillingRules, Coupon, Plan, UsageTier } from "./types";

const PLANS: Plan[] = [
  { id: "starter", name: "Starter", priceMinor: 2000, interval: "month" },
  { id: "growth", name: "Growth", priceMinor: 4900, interval: "month" },
  { id: "scale", name: "Scale", priceMinor: 12000, interval: "month" },
  { id: "annual", name: "Annual", priceMinor: 19900, interval: "year" },
];

const COUPONS: Coupon[] = [
  { code: "SAVE20", kind: "percent", value: 20, duration: "forever" },
  { code: "HALF", kind: "percent", value: 50, duration: "once" },
  { code: "FREE", kind: "percent", value: 100, duration: "once" },
  { code: "STACK60", kind: "percent", value: 60, duration: "forever" },
  { code: "TENOFF", kind: "amount", value: 1000, duration: "forever" },
];

const TIERS: UsageTier[] = [
  { from: 1, to: 100, unitPriceMinor: 10 },
  { from: 101, to: 1000, unitPriceMinor: 7 },
  { from: 1001, to: null, unitPriceMinor: 4 },
];

function catalog(
  partial: Omit<BillingCatalog, "plans" | "coupons" | "usageTiers" | "settlementCurrency" | "fxToCustomer" | "intended" | "taxRateBps" | "includedUnits" | "creditPackMinor" | "creditGrantMinor" | "dunningGraceDays"> & {
    rules: BillingRules;
    fxToCustomer?: string;
    settlementCurrency?: BillingCatalog["settlementCurrency"];
    taxRateBps?: number;
    includedUnits?: number;
    creditPackMinor?: number;
    creditGrantMinor?: number;
    dunningGraceDays?: number;
  },
): BillingCatalog {
  return {
    plans: PLANS,
    coupons: COUPONS,
    usageTiers: TIERS,
    settlementCurrency: partial.settlementCurrency ?? "USD",
    fxToCustomer: partial.fxToCustomer ?? "1",
    taxRateBps: partial.taxRateBps ?? 833,
    includedUnits: partial.includedUnits ?? 100,
    creditPackMinor: partial.creditPackMinor ?? 1500,
    creditGrantMinor: partial.creditGrantMinor ?? 1500,
    dunningGraceDays: partial.dunningGraceDays ?? 3,
    intended: correctRules(),
    ...partial,
  };
}

export const SAMPLE_SYSTEMS: BillingCatalog[] = [
  catalog({
    id: "clearwater",
    name: "Clearwater",
    sample: true,
    summary: "Sample reference ledger. Daily proration, sequential coupons, tax on the discounted net, included usage, prepaid credits, dunning grace, and serialized concurrent payments.",
    rules: correctRules(),
  }),
  catalog({
    id: "northstar",
    name: "Northstar",
    sample: true,
    summary: "Sample SaaS ledger. Mid-cycle upgrades charge the full new plan, and a January 31 anchor sticks to the 28th after February.",
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    rules: {
      ...correctRules(),
      proration: "charge_full",
      monthEndAnchor: "clamp_sticky",
    },
  }),
  catalog({
    id: "stackcart",
    name: "Stackcart",
    sample: true,
    summary: "Sample coupon ledger. Percent coupons are each taken off the original subtotal, and partial refunds are not recorded against the invoice.",
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    rules: {
      ...correctRules(),
      couponStacking: "independent",
      capDiscountAtSubtotal: false,
      trackRefunds: false,
    },
  }),
  catalog({
    id: "meterline",
    name: "Meterline",
    sample: true,
    summary: "Sample usage ledger. A unit that lands on a tier ceiling is priced at the next tier, and usage is not cleared when the period renews.",
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    rules: {
      ...correctRules(),
      tierBound: "exclusive_max",
      resetUsageEachPeriod: false,
    },
  }),
  catalog({
    id: "hookledger",
    name: "Hookledger",
    sample: true,
    summary: "Sample payment ledger. A repeated webhook is applied again, and the same idempotency key with a different amount is accepted.",
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    rules: {
      ...correctRules(),
      idempotency: "off",
    },
  }),
  catalog({
    id: "globrate",
    name: "Globrate",
    sample: true,
    summary: "Sample multi-currency ledger. Each line is converted and rounded on its own, a February 29 annual plan renews twice, and reaffirming a plan rebills rounded daily slices.",
    fxToCustomer: "0.92",
    taxRateBps: 0,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    rules: {
      ...correctRules(),
      fxRounding: "convert_each_line",
      leapDay: "double_bill",
      reaffirmRebills: true,
      periodClock: "utc",
    },
  }),
  catalog({
    id: "taxharbor",
    name: "Taxharbor",
    sample: true,
    summary: "Sample tax ledger. Tax is computed on the pre-discount price, and a tax-exempt customer is still charged tax.",
    rules: {
      ...correctRules(),
      taxBasis: "gross",
      taxExemptHonored: false,
    },
  }),
  catalog({
    id: "creditwell",
    name: "Creditwell",
    sample: true,
    summary: "Sample credit and meter ledger. Included units are billed again, and prepaid credits stay on the balance while the usage invoice is collected in cash.",
    rules: {
      ...correctRules(),
      meterIncluded: "bill_all",
      creditBurn: "cash_and_keep",
    },
  }),
  catalog({
    id: "dunnhold",
    name: "Dunnhold",
    sample: true,
    summary: "Sample dunning ledger. A retry charges an invoice that is already paid, and two payments that arrive together both collect the original amount due.",
    rules: {
      ...correctRules(),
      dunningRetry: "charge_again",
      concurrentPay: "race_full",
    },
  }),
];

export function getSample(id: string): BillingCatalog | undefined {
  return SAMPLE_SYSTEMS.find((s) => s.id === id);
}

export function listSamples(): Array<Pick<BillingCatalog, "id" | "name" | "summary" | "sample">> {
  return SAMPLE_SYSTEMS.map(({ id, name, summary, sample }) => ({ id, name, summary, sample }));
}
