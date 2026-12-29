import { sequencesUntil } from "./search";
import type { BillingCatalog, BillingSystem } from "./types";

export interface BenchmarkCase {
  invariant: string;
  guidedMedian: number | null;
  randomMedian: number | null;
  guidedSequences: number | null;
  randomSequences: number | null;
}

export interface BenchmarkReport {
  systemId: string;
  seed: number;
  seeds: number[];
  budget: number;
  cases: BenchmarkCase[];
  guidedFaster: boolean;
  note: string;
}

const SEEDED: Record<string, Array<{ invariant: string; constraint: string }>> = {
  northstar: [
    { invariant: "proration_matches_policy", constraint: "mid_cycle_upgrade" },
    { invariant: "month_end_anchor", constraint: "month_end" },
  ],
  stackcart: [
    { invariant: "discount_cap", constraint: "stacked_coupons" },
    { invariant: "refund_cap", constraint: "partial_refund" },
  ],
  hookledger: [{ invariant: "payment_idempotent", constraint: "duplicate_webhook" }],
  meterline: [{ invariant: "usage_tier_price", constraint: "usage_boundary" }],
  globrate: [{ invariant: "noop_split_stable", constraint: "noop_split" }],
};

export function runBenchmark(
  catalog: BillingCatalog,
  options: { seed?: number; budget?: number; systemFactory?: () => BillingSystem } = {},
): BenchmarkReport {
  const seed = options.seed ?? 11;
  const budget = options.budget ?? 48;
  const seeds = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21].map((offset) => seed + offset - 11);
  const invariants = SEEDED[catalog.id] ?? [{ invariant: "ledger_balanced", constraint: "" }];
  const cases = invariants.map(({ invariant }) => {
    const guided = seeds.map((item) => sequencesUntil(catalog, invariant, { seed: item, budget, strategy: "guided" }, options.systemFactory));
    const random = seeds.map((item) => sequencesUntil(catalog, invariant, { seed: item, budget, strategy: "random" }, options.systemFactory));
    return {
      invariant,
      guidedMedian: median(guided),
      randomMedian: median(random),
      guidedSequences: guided[0] ?? null,
      randomSequences: random[0] ?? null,
    };
  });
  const guidedFaster = cases.every((item) => {
    if (item.guidedMedian == null) return false;
    if (item.randomMedian == null) return true;
    return item.guidedMedian < item.randomMedian;
  });
  return {
    systemId: catalog.id,
    seed,
    seeds,
    budget,
    cases,
    guidedFaster,
    note: "Median sequences, across eleven seeds, until the seeded invariant first appears. Random search uses the same generator without constructed schedules or corpus mutation. A null count means that strategy missed the bug inside the budget on at least half the seeds. This measures the sample ledgers, not a production system.",
  };
}

function median(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value != null).sort((a, b) => a - b);
  if (present.length < Math.ceil(values.length / 2)) return null;
  return present[Math.floor((present.length - 1) / 2)] ?? null;
}
