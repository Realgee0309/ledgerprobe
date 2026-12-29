import { createSystem } from "./billing";
import { checkCustomInvariants, type CustomInvariant } from "./custom";
import { checkInvariants } from "./invariants";
import type { BillingCatalog, BillingEvent, BillingSystem, Snapshot, Violation } from "./types";

export interface Execution {
  snapshot: Snapshot;
  violation: Violation | null;
  violations: Violation[];
  failedAt: number;
}

export function executeSequence(
  catalog: BillingCatalog,
  sequence: BillingEvent[],
  system?: BillingSystem,
  customInvariants: CustomInvariant[] = [],
): Execution {
  const target = system ?? createSystem(catalog);
  target.reset();
  let last: Violation[] = [];
  let usageSinceBill = 0;
  let sawUsageBill = false;
  for (let i = 0; i < sequence.length; i++) {
    const event = sequence[i]!;
    if (event.type === "record_usage" && event.quantity) usageSinceBill += event.quantity;
    const before = target.snapshot().invoices.length;
    target.apply(event);
    const snap = target.snapshot();
    const violations = checkInvariants(catalog, snap, i);
    if (customInvariants.length > 0) {
      const currency = snap.customer?.currency ?? catalog.settlementCurrency;
      violations.push(...checkCustomInvariants(customInvariants, snap, i, currency));
    }
    if (catalog.intended.resetUsageEachPeriod) {
      const fresh = snap.invoices.slice(before).filter((inv) => inv.kind === "usage");
      for (const invoice of fresh) {
        if (sawUsageBill && invoice.usageUnits > usageSinceBill) {
          violations.push({
            invariant: "usage_period_reset",
            title: "Usage from an earlier period was billed again",
            detail: `Invoice ${invoice.id} billed ${invoice.usageUnits} units, but only ${usageSinceBill} units were recorded since the previous usage invoice.`,
            direction: "customer_overcharged",
            impactMinor: Math.max(0, invoice.subtotalMinor),
            currency: invoice.currency,
            atEventIndex: i,
          });
        }
        sawUsageBill = true;
        usageSinceBill = 0;
      }
    }
    if (violations.length > 0) {
      return { snapshot: snap, violation: violations[0]!, violations, failedAt: i };
    }
    last = violations;
  }
  return { snapshot: target.snapshot(), violation: null, violations: last, failedAt: -1 };
}

export function scanInvariant(
  catalog: BillingCatalog,
  sequence: BillingEvent[],
  invariant: string,
  customInvariants: CustomInvariant[] = [],
): Violation | null {
  const target = createSystem(catalog);
  target.reset();
  let usageSinceBill = 0;
  let sawUsageBill = false;
  for (let i = 0; i < sequence.length; i++) {
    const event = sequence[i]!;
    if (event.type === "record_usage" && event.quantity) usageSinceBill += event.quantity;
    const before = target.snapshot().invoices.length;
    target.apply(event);
    const snap = target.snapshot();
    const checked = checkInvariants(catalog, snap, i);
    if (customInvariants.length > 0) {
      const currency = snap.customer?.currency ?? catalog.settlementCurrency;
      checked.push(...checkCustomInvariants(customInvariants, snap, i, currency));
    }
    const hit = checked.find((v) => v.invariant === invariant);
    if (hit) return hit;
    if (invariant === "usage_period_reset" && catalog.intended.resetUsageEachPeriod) {
      const fresh = snap.invoices.slice(before).filter((inv) => inv.kind === "usage");
      for (const invoice of fresh) {
        if (sawUsageBill && invoice.usageUnits > usageSinceBill) {
          return {
            invariant: "usage_period_reset",
            title: "Usage from an earlier period was billed again",
            detail: `Invoice ${invoice.id} billed ${invoice.usageUnits} units, but only ${usageSinceBill} units were recorded since the previous usage invoice.`,
            direction: "customer_overcharged",
            impactMinor: Math.max(0, invoice.subtotalMinor),
            currency: invoice.currency,
            atEventIndex: i,
          };
        }
        sawUsageBill = true;
        usageSinceBill = 0;
      }
    }
  }
  return null;
}

export function stillFails(
  catalog: BillingCatalog,
  sequence: BillingEvent[],
  invariant: string,
  systemFactory?: () => BillingSystem,
  customInvariants: CustomInvariant[] = [],
): boolean {
  const execution = executeSequence(catalog, sequence, systemFactory?.(), customInvariants);
  if (execution.violations.some((v) => v.invariant === invariant)) return true;
  // executeSequence stops at the first violation, which may be a different invariant.
  // Walk again and accept the target invariant even if another one appears first.
  const target = systemFactory ? systemFactory() : createSystem(catalog);
  target.reset();
  let usageSinceBill = 0;
  let sawUsageBill = false;
  for (let i = 0; i < sequence.length; i++) {
    const event = sequence[i]!;
    if (event.type === "record_usage" && event.quantity) usageSinceBill += event.quantity;
    const before = target.snapshot().invoices.length;
    target.apply(event);
    const snap = target.snapshot();
    const checked = checkInvariants(catalog, snap, i);
    if (customInvariants.length > 0) {
      const currency = snap.customer?.currency ?? catalog.settlementCurrency;
      checked.push(...checkCustomInvariants(customInvariants, snap, i, currency));
    }
    if (checked.some((v) => v.invariant === invariant)) return true;
    if (invariant === "usage_period_reset" && catalog.intended.resetUsageEachPeriod) {
      const fresh = snap.invoices.slice(before).filter((inv) => inv.kind === "usage");
      for (const invoice of fresh) {
        if (sawUsageBill && invoice.usageUnits > usageSinceBill) return true;
        sawUsageBill = true;
        usageSinceBill = 0;
      }
    }
  }
  return false;
}
