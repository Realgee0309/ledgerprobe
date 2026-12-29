import { scanInvariant } from "./execute";
import { generateSequence, defaultWeights } from "./generate";
import { Rng } from "./rng";
import type { BillingCatalog, Finding } from "./types";

export interface ExposureReport {
  findingId: string;
  invariant: string;
  trials: number;
  hits: number;
  hitRate: number;
  hitRateLow: number;
  hitRateHigh: number;
  averageImpactMinor: number;
  customerCount: number;
  expectedMonthlyMinor: number;
  expectedMonthlyLowMinor: number;
  expectedMonthlyHighMinor: number;
  currency: string;
  note: string;
}

function wilson(hits: number, trials: number): { low: number; high: number } {
  if (trials === 0) return { low: 0, high: 0 };
  const z = 1.96;
  const phat = hits / trials;
  const denom = 1 + (z * z) / trials;
  const centre = phat + (z * z) / (2 * trials);
  const margin = z * Math.sqrt((phat * (1 - phat) + (z * z) / (4 * trials)) / trials);
  return {
    low: Math.max(0, (centre - margin) / denom),
    high: Math.min(1, (centre + margin) / denom),
  };
}

export function estimateExposure(
  catalog: BillingCatalog,
  finding: Finding,
  options?: { trials?: number; customerCount?: number; seed?: number },
): ExposureReport {
  const trials = Math.min(400, Math.max(20, options?.trials ?? 80));
  const customerCount = Math.max(1, options?.customerCount ?? 10000);
  const seed = options?.seed ?? finding.seed;
  const rng = new Rng(seed ^ 0x51f15e);
  let hits = 0;
  let impactSum = 0;

  for (let i = 0; i < trials; i++) {
    const sequence = generateSequence({
      rng: new Rng(rng.int(1, 1_000_000_000)),
      catalog,
      maxEvents: 18,
      constraints: [],
      weights: defaultWeights(),
      adversarialRate: 0.08,
    });
    const match = scanInvariant(catalog, sequence, finding.invariant);
    if (match) {
      hits += 1;
      impactSum += match.impactMinor;
    }
  }

  const hitRate = hits / trials;
  const interval = wilson(hits, trials);
  const average = hits === 0 ? finding.impactMinor : Math.round(impactSum / hits);
  return {
    findingId: finding.id,
    invariant: finding.invariant,
    trials,
    hits,
    hitRate,
    hitRateLow: interval.low,
    hitRateHigh: interval.high,
    averageImpactMinor: average,
    customerCount,
    expectedMonthlyMinor: Math.round(hitRate * average * customerCount),
    expectedMonthlyLowMinor: Math.round(interval.low * average * customerCount),
    expectedMonthlyHighMinor: Math.round(interval.high * average * customerCount),
    currency: finding.currency,
    note: "Estimate from seeded realistic customer journeys against this ledger. It is a sample of generated behavior, not production revenue.",
  };
}
