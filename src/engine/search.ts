import type { CustomInvariant } from "./custom";
import { executeSequence, stillFails } from "./execute";
import { explainFinding } from "./explain";
import { bumpWeights, coverageOf, defaultWeights, generateSequence } from "./generate";
import { fingerprintOf, groupFindings, rootCauseOf } from "./group";
import { hashSeed, Rng } from "./rng";
import { shrinkSequence } from "./shrink";
import { mutateSequence, solverSchedules } from "./solver";
import type {
  BillingCatalog,
  BillingEvent,
  BillingSystem,
  Finding,
  SearchOptions,
  SearchProgress,
  SearchResult,
  Snapshot,
} from "./types";

export const DEFAULT_SEARCH: SearchOptions = {
  seed: 1,
  budget: 240,
  maxEvents: 22,
  constraints: [],
  adversarialRate: 0.18,
  strategy: "guided",
};

const MAX_PER_INVARIANT = 3;
const MAX_FINDINGS = 16;

export function runSearch(
  catalog: BillingCatalog,
  options: Partial<SearchOptions> = {},
  hooks?: {
    onProgress?: (progress: SearchProgress) => void;
    systemFactory?: () => BillingSystem;
  },
): SearchResult {
  const opts: SearchOptions = { ...DEFAULT_SEARCH, ...options, strategy: options.strategy ?? "guided" };
  const custom = opts.customInvariants ?? [];
  const started = Date.now();
  const rng = new Rng(opts.seed);
  let weights = defaultWeights();
  const coverage: Record<string, number> = {};
  const findings: Finding[] = [];
  const seenPrints = new Set<string>();
  const perInvariant = new Map<string, number>();
  let eventsApplied = 0;
  const corpus: BillingEvent[][] = [];
  const guided = opts.strategy !== "random";
  const scheduled = guided ? solverSchedules(catalog, opts.constraints) : [];

  for (let i = 0; i < opts.budget; i++) {
    const sequence = nextSequence(i, scheduled, corpus, catalog, opts, rng, weights);
    eventsApplied += sequence.length;
    for (const key of coverageOf(sequence)) coverage[key] = (coverage[key] ?? 0) + 1;

    const system = hooks?.systemFactory?.();
    const execution = executeSequence(catalog, sequence, system, custom);
    const edges = stateCoverage(execution.snapshot);
    let novel = false;
    for (const key of edges) {
      if (!coverage[key]) novel = true;
      coverage[key] = (coverage[key] ?? 0) + 1;
    }
    if (guided && (novel || execution.violation) && corpus.length < 40) corpus.push(sequence);

    if (execution.violation) {
      for (const found of execution.violations) {
        const kept = perInvariant.get(found.invariant) ?? 0;
        if (kept >= MAX_PER_INVARIANT || findings.length >= MAX_FINDINGS) continue;
        const shrunk = shrinkSequence(
          catalog,
          sequence.slice(0, execution.failedAt + 1),
          found.invariant,
          hooks?.systemFactory,
          custom,
        );
        const print = fingerprintOf(found.invariant, shrunk.sequence);
        if (seenPrints.has(print)) continue;
        const replay = executeSequence(catalog, shrunk.sequence, hooks?.systemFactory?.(), custom);
        const violation = replay.violations.find((v) => v.invariant === found.invariant) ?? found;
        const rootCause = rootCauseOf(found.invariant, shrunk.sequence);
        const finding: Finding = {
          id: `${catalog.id}-${found.invariant}-${opts.seed}-${findings.length + 1}`,
          systemId: catalog.id,
          systemName: catalog.name,
          seed: opts.seed,
          invariant: found.invariant,
          title: violation.title,
          explanation: explainFinding(violation, shrunk.sequence, sequence[0]?.timezone ?? "UTC"),
          direction: violation.direction,
          impactMinor: violation.impactMinor,
          currency: violation.currency,
          originalLength: sequence.length,
          sequence,
          shrunk: shrunk.sequence,
          shrinkSteps: shrunk.steps,
          replayMatched: stillFails(catalog, shrunk.sequence, found.invariant, hooks?.systemFactory, custom),
          fingerprint: print,
          rootCause,
          groupId: `${found.invariant}:${rootCause}`,
          foundAtSequence: i + 1,
        };
        findings.push(finding);
        seenPrints.add(print);
        perInvariant.set(found.invariant, kept + 1);
        weights = bumpWeights(weights, sequence, coverageOf(sequence));
      }
    } else if (!guided) {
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
    strategy: opts.strategy,
    groups: groupFindings(findings),
    corpusSize: corpus.length,
  };
}

function nextSequence(
  index: number,
  scheduled: BillingEvent[][],
  corpus: BillingEvent[][],
  catalog: BillingCatalog,
  opts: SearchOptions,
  rng: Rng,
  weights: Record<string, number>,
): BillingEvent[] {
  if (index < scheduled.length) return scheduled[index]!;
  if (opts.strategy !== "random" && corpus.length > 0 && rng.chance(0.35)) {
    const parent = corpus[rng.int(0, corpus.length - 1)]!;
    return mutateSequence(parent, rng.int(1, 1_000_000));
  }
  const sequenceSeed = hashSeed([opts.seed, index, catalog.id]);
  const local = new Rng(sequenceSeed ^ rng.int(1, 1_000_000_000));
  return generateSequence({
    rng: local,
    catalog,
    maxEvents: opts.maxEvents,
    constraints: opts.constraints,
    weights,
    adversarialRate: opts.adversarialRate,
  });
}

function stateCoverage(snap: Snapshot): string[] {
  const hit: string[] = [];
  if (snap.subscription) hit.push(`state:plan:${snap.subscription.planId}`);
  if (snap.subscription && snap.subscription.periodStart > snap.subscription.startedAt) hit.push("state:renewed");
  if (snap.lastPlanChange) hit.push("state:plan_change");
  if (snap.cashRefundedMinor > 0) hit.push("state:refund");
  if ((snap.customer?.creditMinor ?? 0) > 0) hit.push("state:credit");
  if (snap.usageUnits > 0) hit.push("state:usage");
  if (snap.subscription?.status === "canceled") hit.push("state:canceled");
  if (snap.invoices.some((inv) => inv.amountPaidMinor < inv.totalMinor)) hit.push("state:open_invoice");
  if (snap.subscription && snap.subscription.originalAnchorDay >= 29) hit.push("state:month_end");
  return hit;
}

export function sequencesUntil(
  catalog: BillingCatalog,
  invariant: string,
  options: Partial<SearchOptions>,
  systemFactory?: () => BillingSystem,
): number | null {
  const result = runSearch(catalog, options, { systemFactory });
  const hits = result.findings.filter((finding) => finding.invariant === invariant).map((finding) => finding.foundAtSequence ?? result.budget);
  if (hits.length === 0) return null;
  return Math.min(...hits);
}
