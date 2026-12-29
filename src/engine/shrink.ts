import { stillFails } from "./execute";
import type { BillingCatalog, BillingEvent, BillingSystem } from "./types";

export interface ShrinkResult {
  sequence: BillingEvent[];
  steps: number;
}

export function shrinkSequence(
  catalog: BillingCatalog,
  sequence: BillingEvent[],
  invariant: string,
  systemFactory?: () => BillingSystem,
): ShrinkResult {
  let current = sequence.slice();
  let steps = 0;

  const fails = (candidate: BillingEvent[]) => candidate.length > 0 && stillFails(catalog, candidate, invariant, systemFactory);

  // Drop shrinking: remove the largest chunks that are not required.
  let chunk = Math.max(1, Math.floor(current.length / 2));
  while (chunk >= 1) {
    let index = 0;
    let reduced = false;
    while (index < current.length) {
      const candidate = current.slice(0, index).concat(current.slice(index + chunk));
      if (fails(candidate)) {
        current = candidate;
        steps += 1;
        reduced = true;
      } else {
        index += chunk;
      }
    }
    if (!reduced) chunk = Math.floor(chunk / 2);
    if (current.length <= 2) break;
  }

  // Simplify amounts and quantities toward smaller values.
  for (let i = 0; i < current.length; i++) {
    const event = current[i]!;
    if (event.amountMinor && event.amountMinor > 1) {
      for (const amount of [1, Math.floor(event.amountMinor / 2), 100]) {
        if (amount >= event.amountMinor) continue;
        const candidate = current.map((item, idx) => (idx === i ? { ...item, amountMinor: amount } : item));
        if (fails(candidate)) {
          current = candidate;
          steps += 1;
          break;
        }
      }
    }
    if (event.quantity && event.quantity > 1) {
      for (const quantity of [1, 100, 101]) {
        if (quantity >= event.quantity) continue;
        const candidate = current.map((item, idx) => (idx === i ? { ...item, quantity } : item));
        if (fails(candidate)) {
          current = candidate;
          steps += 1;
          break;
        }
      }
    }
  }

  // A final single-event pass catches leftovers the chunking skipped.
  let i = 0;
  while (i < current.length) {
    const candidate = current.slice(0, i).concat(current.slice(i + 1));
    if (fails(candidate)) {
      current = candidate;
      steps += 1;
    } else {
      i += 1;
    }
  }

  return { sequence: current, steps };
}
