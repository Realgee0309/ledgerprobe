import { correctRules, createSystem } from "./billing";
import type { MutationId } from "./billing";
import { getSample } from "./catalog";
import type { BillingCatalog, BillingSystem } from "./types";

export interface HeldOutMutant {
  id: string;
  invariant: string;
  mutation: MutationId;
  summary: string;
}

/**
 * Held-out mutants change ledger behavior without changing the catalog rules.
 * Guided search therefore cannot see a rule diff and cannot pick a schedule
 * because it knows which mutant is under test.
 */
export const HELD_OUT_MUTANTS: HeldOutMutant[] = [
  {
    id: "tax-floor",
    mutation: "tax_floor",
    invariant: "tax_matches_policy",
    summary: "Tax is truncated instead of rounded half up.",
  },
  {
    id: "included-off-by-one",
    mutation: "included_off_by_one",
    invariant: "usage_tier_price",
    summary: "The included-unit allowance is short by one unit.",
  },
  {
    id: "prepaid-not-burned",
    mutation: "prepaid_not_burned",
    invariant: "prepaid_burned_before_cash",
    summary: "Prepaid credits stay on the balance while usage remains due.",
  },
  {
    id: "retry-after-paid",
    mutation: "retry_after_paid",
    invariant: "payment_cap",
    summary: "A dunning retry charges an invoice that is already paid.",
  },
  {
    id: "concurrent-race",
    mutation: "concurrent_race",
    invariant: "payment_cap",
    summary: "Two payments that arrive together both collect the original amount due.",
  },
];

export function heldOutCatalog(): BillingCatalog {
  const base = getSample("clearwater");
  if (!base) throw new Error("clearwater sample is missing");
  return {
    ...base,
    id: "clearwater",
    name: "Clearwater held-out reference",
    rules: correctRules(),
    intended: correctRules(),
  };
}

export function mutantFactory(mutation: MutationId): () => BillingSystem {
  const catalog = heldOutCatalog();
  return () => createSystem(catalog, mutation);
}
