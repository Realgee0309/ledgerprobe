import { createSystem } from "./billing";
import { checkInvariants } from "./invariants";
import { describeEvent } from "./explain";
import type { BillingCatalog, BillingEvent, Snapshot, Violation } from "./types";

export interface TimelineStep {
  index: number;
  event: BillingEvent;
  label: string;
  cashCollectedMinor: number;
  creditMinor: number;
  invoiceCount: number;
  violations: Violation[];
  snapshot: Snapshot;
}

export function replayTimeline(catalog: BillingCatalog, sequence: BillingEvent[]): TimelineStep[] {
  const system = createSystem(catalog);
  system.reset();
  const steps: TimelineStep[] = [];
  const timezone = sequence.find((e) => e.timezone)?.timezone ?? "UTC";
  for (let i = 0; i < sequence.length; i++) {
    const event = sequence[i]!;
    system.apply(event);
    const snapshot = system.snapshot();
    steps.push({
      index: i,
      event,
      label: describeEvent(event, timezone),
      cashCollectedMinor: snapshot.cashCollectedMinor,
      creditMinor: snapshot.customer?.creditMinor ?? 0,
      invoiceCount: snapshot.invoices.length,
      violations: checkInvariants(catalog, snapshot, i),
      snapshot,
    });
  }
  return steps;
}
