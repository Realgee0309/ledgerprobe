import type { BillingEvent, Finding } from "./types";

export interface FindingGroup {
  id: string;
  invariant: string;
  rootCause: string;
  findingIds: string[];
  impactMinor: number;
  currency: Finding["currency"];
}

export function fingerprintOf(invariant: string, sequence: BillingEvent[]): string {
  const shape = sequence
    .map((event) => {
      if (event.type === "change_plan" || event.type === "subscribe") return `${event.type}:${event.planId ?? ""}`;
      if (event.type === "apply_coupon") return `${event.type}:${event.code ?? ""}`;
      if (event.type === "refund" || event.type === "pay") return `${event.type}:${event.amountMinor ?? "open"}`;
      return event.type;
    })
    .join(">");
  return `${invariant}|${shape}`;
}

export function rootCauseOf(invariant: string, sequence: BillingEvent[]): string {
  const kinds = [...new Set(sequence.map((event) => event.type))];
  const trigger = [...sequence].reverse().find((event) => event.type !== "advance" && event.type !== "pay")?.type ?? sequence.at(-1)?.type ?? "unknown";
  return `${invariant} after ${trigger} (${kinds.join(", ")})`;
}

export function groupFindings(findings: Finding[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup>();
  for (const finding of findings) {
    const rootCause = finding.rootCause ?? rootCauseOf(finding.invariant, finding.shrunk);
    const id = `${finding.invariant}:${rootCause}`;
    const existing = groups.get(id);
    if (existing) {
      existing.findingIds.push(finding.id);
      existing.impactMinor = Math.max(existing.impactMinor, finding.impactMinor);
    } else {
      groups.set(id, {
        id,
        invariant: finding.invariant,
        rootCause,
        findingIds: [finding.id],
        impactMinor: finding.impactMinor,
        currency: finding.currency,
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.impactMinor - a.impactMinor || a.invariant.localeCompare(b.invariant));
}
