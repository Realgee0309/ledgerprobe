import { executeSequence } from "./execute";
import { generateSequence, defaultWeights } from "./generate";
import { Rng } from "./rng";
import { runSearch } from "./search";
import type { BillingCatalog, SearchResult } from "./types";

export interface JourneyDelta {
  index: number;
  collectedA: number;
  collectedB: number;
  deltaMinor: number;
  failedA: string | null;
  failedB: string | null;
}

export interface CompareReport {
  systemA: string;
  systemB: string;
  seed: number;
  journeys: number;
  differing: number;
  totalDeltaMinor: number;
  medianDeltaMinor: number;
  maxAbsDeltaMinor: number;
  currency: string;
  deltas: JourneyDelta[];
  searchA: SearchResult;
  searchB: SearchResult;
  onlyA: string[];
  onlyB: string[];
}

export function compareCatalogs(
  a: BillingCatalog,
  b: BillingCatalog,
  options?: { seed?: number; journeys?: number; budget?: number },
): CompareReport {
  const seed = options?.seed ?? 7;
  const journeys = Math.min(200, Math.max(10, options?.journeys ?? 40));
  const budget = options?.budget ?? 120;
  const rng = new Rng(seed);
  const deltas: JourneyDelta[] = [];

  for (let i = 0; i < journeys; i++) {
    const sequence = generateSequence({
      rng: new Rng(rng.int(1, 1_000_000_000)),
      catalog: a,
      maxEvents: 16,
      constraints: [],
      weights: defaultWeights(),
      adversarialRate: 0.1,
    }).filter((event) => {
      if (event.planId && !b.plans.some((p) => p.id === event.planId)) return false;
      if (event.code && !b.coupons.some((c) => c.code === event.code)) return false;
      return true;
    });
    const left = executeSequence(a, sequence);
    const right = executeSequence(b, sequence);
    const collectedA = left.snapshot.cashCollectedMinor;
    const collectedB = right.snapshot.cashCollectedMinor;
    deltas.push({
      index: i,
      collectedA,
      collectedB,
      deltaMinor: collectedB - collectedA,
      failedA: left.violation?.invariant ?? null,
      failedB: right.violation?.invariant ?? null,
    });
  }

  const nonzero = deltas.filter((d) => d.deltaMinor !== 0);
  const sorted = nonzero.map((d) => d.deltaMinor).sort((x, y) => x - y);
  const median = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)]!;
  const searchA = runSearch(a, { seed, budget, maxEvents: 18 });
  const searchB = runSearch(b, { seed, budget, maxEvents: 18 });
  const setA = new Set(searchA.findings.map((f) => f.invariant));
  const setB = new Set(searchB.findings.map((f) => f.invariant));

  return {
    systemA: a.id,
    systemB: b.id,
    seed,
    journeys,
    differing: nonzero.length,
    totalDeltaMinor: deltas.reduce((s, d) => s + d.deltaMinor, 0),
    medianDeltaMinor: median,
    maxAbsDeltaMinor: deltas.reduce((m, d) => Math.max(m, Math.abs(d.deltaMinor)), 0),
    currency: a.settlementCurrency,
    deltas,
    searchA,
    searchB,
    onlyA: [...setA].filter((id) => !setB.has(id)),
    onlyB: [...setB].filter((id) => !setA.has(id)),
  };
}
