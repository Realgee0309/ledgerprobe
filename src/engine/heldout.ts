import { sequencesUntil } from "./search";
import { HELD_OUT_MUTANTS, heldOutCatalog, mutantFactory } from "./mutants";
import type { BillingSystem } from "./types";

export interface HeldOutCase {
  mutant: string;
  invariant: string;
  guidedMedian: number | null;
  randomMedian: number | null;
}

export interface HeldOutReport {
  seed: number;
  seeds: number[];
  budget: number;
  cases: HeldOutCase[];
  guidedWins: number;
  randomWins: number;
  ties: number;
  note: string;
}

export function runHeldOutBenchmark(options: { seed?: number; budget?: number; seeds?: number[] } = {}): HeldOutReport {
  const seed = options.seed ?? 11;
  const budget = options.budget ?? 36;
  const seeds = options.seeds ?? [1, 3, 5, 7, 11, 13, 17];
  const catalog = heldOutCatalog();
  const cases = HELD_OUT_MUTANTS.map((mutant) => {
    const factory = mutantFactory(mutant.mutation);
    const guided = seeds.map((item) =>
      sequencesUntil(catalog, mutant.invariant, { seed: item, budget, strategy: "guided", constraints: [] }, factory),
    );
    const random = seeds.map((item) =>
      sequencesUntil(catalog, mutant.invariant, { seed: item, budget, strategy: "random", constraints: [] }, factory),
    );
    return {
      mutant: mutant.id,
      invariant: mutant.invariant,
      guidedMedian: median(guided),
      randomMedian: median(random),
    };
  });
  let guidedWins = 0;
  let randomWins = 0;
  let ties = 0;
  for (const item of cases) {
    if (item.guidedMedian == null && item.randomMedian == null) ties += 1;
    else if (item.randomMedian == null || (item.guidedMedian != null && item.guidedMedian < item.randomMedian)) guidedWins += 1;
    else if (item.guidedMedian == null || item.randomMedian < item.guidedMedian) randomWins += 1;
    else ties += 1;
  }
  return {
    seed,
    seeds,
    budget,
    cases,
    guidedWins,
    randomWins,
    ties,
    note: "Held-out mutants change the reference ledger without changing its catalog rules. Guided search is not given the mutant id, and schedule order is not based on a rule diff. A miss means that strategy did not find the invariant on at least half the seeds inside the budget.",
  };
}

function median(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value != null).sort((a, b) => a - b);
  if (present.length < Math.ceil(values.length / 2)) return null;
  return present[Math.floor((present.length - 1) / 2)] ?? null;
}

export function heldOutFactory(mutation: Parameters<typeof mutantFactory>[0]): () => BillingSystem {
  return mutantFactory(mutation);
}
