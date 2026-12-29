import { executeSequence, stillFails } from "./execute";
import { explainFinding } from "./explain";
import { bumpWeights, coverageOf, defaultWeights, generateSequence } from "./generate";
import { hashSeed, Rng } from "./rng";
import { shrinkSequence } from "./shrink";
import type { BillingCatalog, BillingSystem, Finding, SearchOptions, SearchProgress, SearchResult } from "./types";

export const DEFAULT_SEARCH: SearchOptions = {
  seed: 1,
  budget: 240,
  maxEvents: 22,
  constraints: [],
  adversarialRate: 0.18,
};

export function runSearch(
  catalog: BillingCatalog,
  options: Partial<SearchOptions> = {},
  hooks?: {
    onProgress?: (progress: SearchProgress) => void;
    systemFactory?: () => BillingSystem;
  },
): SearchResult {
  const opts: SearchOptions = { ...DEFAULT_SEARCH, ...options };
  const started = Date.now();
  const rng = new Rng(opts.seed);
  let weights = defaultWeights();
  const coverage: Record<string, number> = {};
  const findings: Finding[] = [];
  const seen = new Set<string>();
  let eventsApplied = 0;

  for (let i = 0; i < opts.budget; i++) {
    const sequenceSeed = hashSeed([opts.seed, i, catalog.id]);
    const local = new Rng(sequenceSeed ^ rng.int(1, 1_000_000_000));
    const sequence = generateSequence({
      rng: local,
      catalog,
      maxEvents: opts.maxEvents,
      constraints: opts.constraints,
      weights,
      adversarialRate: opts.adversarialRate,
    });
    eventsApplied += sequence.length;
    for (const key of coverageOf(sequence)) coverage[key] = (coverage[key] ?? 0) + 1;

    const system = hooks?.systemFactory?.();
    const execution = executeSequence(catalog, sequence, system);
    if (execution.violation) {
      const fresh = execution.violations.filter((v) => !seen.has(v.invariant));
      for (const found of fresh) {
      const invariant = found.invariant;
      if (!seen.has(invariant)) {
        const shrunk = shrinkSequence(catalog, sequence.slice(0, execution.failedAt + 1), invariant, hooks?.systemFactory);
        const replay = executeSequence(catalog, shrunk.sequence, hooks?.systemFactory?.());
        const violation = replay.violations.find((v) => v.invariant === invariant) ?? found;
        const finding: Finding = {
          id: `${catalog.id}-${invariant}-${opts.seed}`,
          systemId: catalog.id,
          systemName: catalog.name,
          seed: opts.seed,
          invariant,
          title: violation.title,
          explanation: explainFinding(violation, shrunk.sequence, sequence[0]?.timezone ?? "UTC"),
          direction: violation.direction,
          impactMinor: violation.impactMinor,
          currency: violation.currency,
          originalLength: sequence.length,
          sequence,
          shrunk: shrunk.sequence,
          shrinkSteps: shrunk.steps,
          replayMatched: stillFails(catalog, shrunk.sequence, invariant, hooks?.systemFactory),
        };
        findings.push(finding);
        seen.add(invariant);
        weights = bumpWeights(weights, sequence, coverageOf(sequence));
      }
      }
    } else {
      // Raise weights for constraints the run has barely exercised.
      for (const [key, count] of Object.entries(coverage)) {
        if (count < Math.max(2, i / 12)) weights[key] = (weights[key] ?? 1) + 0.05;
      }
    }

    if (hooks?.onProgress && (i % 10 === 0 || i === opts.budget - 1)) {
      hooks.onProgress({ done: i + 1, budget: opts.budget, findings: findings.length });
    }
  }

  findings.sort((a, b) => b.impactMinor - a.impactMinor || a.invariant.localeCompare(b.invariant));

  return {
    systemId: catalog.id,
    systemName: catalog.name,
    seed: opts.seed,
    budget: opts.budget,
    sequencesRun: opts.budget,
    eventsApplied,
    durationMs: Date.now() - started,
    findings,
    coverage,
    clean: findings.length === 0,
  };
}
