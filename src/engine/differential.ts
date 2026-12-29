import { createSystem } from "./billing";
import { checkInvariants } from "./invariants";
import type { BillingCatalog, BillingEvent, BillingSystem } from "./types";

export interface DifferentialStep {
  index: number;
  label: string;
  targetCashMinor: number;
  referenceCashMinor: number;
  targetDueMinor: number;
  referenceDueMinor: number;
  cashDeltaMinor: number;
  dueDeltaMinor: number;
  targetFailed: string | null;
  referenceFailed: string | null;
}

export interface DifferentialReport {
  referenceId: string;
  firstDivergence: number | null;
  steps: DifferentialStep[];
}

/** Replay one sequence on the system under test and on the same catalog with the intended rules. */
export function differentialReplay(
  catalog: BillingCatalog,
  sequence: BillingEvent[],
  systemFactory?: () => BillingSystem,
): DifferentialReport {
  const referenceCatalog: BillingCatalog = {
    ...catalog,
    id: `${catalog.id}-reference`,
    name: `${catalog.name} intended rules`,
    rules: catalog.intended,
  };
  const target = systemFactory ? systemFactory() : createSystem(catalog);
  const reference = createSystem(referenceCatalog);
  target.reset();
  reference.reset();
  const steps: DifferentialStep[] = [];
  let firstDivergence: number | null = null;
  const due = (snap: ReturnType<BillingSystem["snapshot"]>) =>
    snap.invoices.reduce((sum, inv) => sum + Math.max(0, inv.totalMinor - inv.amountPaidMinor), 0);

  for (let i = 0; i < sequence.length; i++) {
    const event = sequence[i]!;
    target.apply(event);
    reference.apply(event);
    const targetSnap = target.snapshot();
    const referenceSnap = reference.snapshot();
    const targetFailed = checkInvariants(catalog, targetSnap, i)[0]?.invariant ?? null;
    const referenceFailed = checkInvariants(referenceCatalog, referenceSnap, i)[0]?.invariant ?? null;
    const cashDeltaMinor = targetSnap.cashCollectedMinor - referenceSnap.cashCollectedMinor;
    const dueDeltaMinor = due(targetSnap) - due(referenceSnap);
    if (
      firstDivergence == null &&
      (cashDeltaMinor !== 0 || dueDeltaMinor !== 0 || targetFailed !== referenceFailed)
    ) {
      firstDivergence = i;
    }
    steps.push({
      index: i,
      label: event.type,
      targetCashMinor: targetSnap.cashCollectedMinor,
      referenceCashMinor: referenceSnap.cashCollectedMinor,
      targetDueMinor: due(targetSnap),
      referenceDueMinor: due(referenceSnap),
      cashDeltaMinor,
      dueDeltaMinor,
      targetFailed,
      referenceFailed,
    });
  }

  return { referenceId: referenceCatalog.id, firstDivergence, steps };
}
