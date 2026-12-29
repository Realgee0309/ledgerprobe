export type Currency = "USD" | "EUR" | "JPY";

export type Interval = "month" | "year";

export interface Plan {
  id: string;
  name: string;
  priceMinor: number;
  interval: Interval;
}

export interface Coupon {
  code: string;
  kind: "percent" | "amount";
  /** Percent points (20 = 20%) or minor units. */
  value: number;
  duration: "once" | "forever";
}

export interface UsageTier {
  /** Inclusive lower bound of units in this tier. */
  from: number;
  /** Inclusive upper bound, or null for unbounded. */
  to: number | null;
  unitPriceMinor: number;
}

export type ProrationMode = "daily" | "none" | "charge_full";
export type CouponStacking = "sequential" | "independent";
export type RoundingMode = "half_up" | "per_line_fx";
export type MonthEndAnchor = "restore" | "clamp_sticky";
export type LeapDayRule = "feb28" | "double_bill";
export type IdempotencyMode = "strict" | "off" | "key_ignores_payload";
export type TierBound = "inclusive" | "exclusive_max";
export type PeriodClock = "customer" | "utc";
export type DiscountCreditBasis = "amount_paid" | "list_price";

export interface BillingRules {
  proration: ProrationMode;
  couponStacking: CouponStacking;
  capDiscountAtSubtotal: boolean;
  trackRefunds: boolean;
  idempotency: IdempotencyMode;
  tierBound: TierBound;
  resetUsageEachPeriod: boolean;
  monthEndAnchor: MonthEndAnchor;
  leapDay: LeapDayRule;
  fxRounding: "convert_total" | "convert_each_line";
  periodClock: PeriodClock;
  reaffirmRebills: boolean;
  prorationCreditBasis: DiscountCreditBasis;
  billAfterCancel: boolean;
}

export interface BillingCatalog {
  id: string;
  name: string;
  summary: string;
  sample: boolean;
  settlementCurrency: Currency;
  /** FX rate from settlement currency into the customer currency, as a decimal string. */
  fxToCustomer: string;
  plans: Plan[];
  coupons: Coupon[];
  usageTiers: UsageTier[];
  rules: BillingRules;
  intended: BillingRules;
}

export type EventType =
  | "signup"
  | "subscribe"
  | "change_plan"
  | "apply_coupon"
  | "record_usage"
  | "advance"
  | "pay"
  | "webhook_payment"
  | "refund"
  | "issue_credit"
  | "cancel"
  | "reaffirm";

export interface BillingEvent {
  type: EventType;
  at: number;
  timezone?: string;
  currency?: Currency;
  planId?: string;
  couponCodes?: string[];
  code?: string;
  quantity?: number;
  invoiceId?: string;
  amountMinor?: number;
  idempotencyKey?: string;
  /** Delivery can lag the economic time; used for out-of-order webhooks. */
  occurredAt?: number;
}

export interface JournalLine {
  id: string;
  at: number;
  memo: string;
  debit: string;
  credit: string;
  amountMinor: number;
  currency: Currency;
}

export interface InvoiceLine {
  description: string;
  amountMinor: number;
  kind: "plan" | "proration_credit" | "proration_charge" | "usage" | "discount" | "fx";
}

export interface Invoice {
  id: string;
  kind: "subscription" | "proration" | "usage" | "renewal" | "reaffirm";
  status: "open" | "paid" | "void";
  currency: Currency;
  periodStart: number;
  periodEnd: number;
  lines: InvoiceLine[];
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
  amountPaidMinor: number;
  amountRefundedMinor: number;
  coupons: string[];
  usageUnits: number;
  createdAt: number;
}

export interface Payment {
  id: string;
  invoiceId: string;
  amountMinor: number;
  idempotencyKey: string;
  at: number;
  source: "pay" | "webhook";
}

export interface SubscriptionState {
  planId: string;
  status: "active" | "canceled";
  periodStart: number;
  periodEnd: number;
  anchorDay: number;
  originalAnchorDay: number;
  coupons: string[];
  startedAt: number;
  interval: Interval;
  listPriceMinor: number;
  amountPaidForPeriodMinor: number;
}

export interface PlanChangeRecord {
  at: number;
  fromPlanId: string;
  toPlanId: string;
  fromPriceMinor: number;
  toPriceMinor: number;
  unusedDays: number;
  periodDays: number;
  creditMinor: number;
  chargeMinor: number;
  invoiceId: string;
  basisPaidMinor: number;
}

export interface CustomerState {
  id: string;
  timezone: string;
  currency: Currency;
  creditMinor: number;
}

export interface Snapshot {
  now: number;
  catalogId: string;
  customer: CustomerState | null;
  subscription: SubscriptionState | null;
  invoices: Invoice[];
  payments: Payment[];
  journal: JournalLine[];
  balances: Record<string, number>;
  usageUnits: number;
  cashCollectedMinor: number;
  cashRefundedMinor: number;
  lastPlanChange: PlanChangeRecord | null;
  reaffirmChargesMinor: number;
  renewalCountThisBoundary: number;
  notes: string[];
}

export interface BillingSystem {
  readonly catalog: BillingCatalog;
  reset(): void;
  apply(event: BillingEvent): void;
  snapshot(): Snapshot;
}

export type MoneyDirection = "customer_overcharged" | "revenue_undercollected" | "books_unbalanced";

export interface Violation {
  invariant: string;
  title: string;
  detail: string;
  direction: MoneyDirection;
  impactMinor: number;
  currency: Currency;
  atEventIndex: number;
}

export interface Finding {
  id: string;
  systemId: string;
  systemName: string;
  seed: number;
  invariant: string;
  title: string;
  explanation: string;
  direction: MoneyDirection;
  impactMinor: number;
  currency: Currency;
  originalLength: number;
  sequence: BillingEvent[];
  shrunk: BillingEvent[];
  shrinkSteps: number;
  replayMatched: boolean;
  fingerprint?: string;
  groupId?: string;
  rootCause?: string;
  foundAtSequence?: number;
}

export type SearchStrategy = "guided" | "random";

export interface SearchOptions {
  seed: number;
  budget: number;
  maxEvents: number;
  constraints: string[];
  adversarialRate: number;
  stopOnFirstPerInvariant?: boolean;
  strategy?: SearchStrategy;
  customInvariants?: import("./custom").CustomInvariant[];
}

export interface FindingGroup {
  id: string;
  invariant: string;
  rootCause: string;
  findingIds: string[];
  impactMinor: number;
  currency: Currency;
}

export interface SearchProgress {
  done: number;
  budget: number;
  findings: number;
}

export interface SearchResult {
  systemId: string;
  systemName: string;
  seed: number;
  budget: number;
  sequencesRun: number;
  eventsApplied: number;
  durationMs: number;
  findings: Finding[];
  coverage: Record<string, number>;
  clean: boolean;
  strategy?: SearchStrategy;
  groups?: FindingGroup[];
  corpusSize?: number;
}

export const CONSTRAINTS = [
  "mid_cycle_upgrade",
  "stacked_coupons",
  "partial_refund",
  "duplicate_webhook",
  "month_end",
  "leap_day",
  "usage_boundary",
  "timezone_boundary",
  "noop_split",
  "full_discount_upgrade",
  "out_of_order_payment",
] as const;

export type ConstraintId = (typeof CONSTRAINTS)[number];
