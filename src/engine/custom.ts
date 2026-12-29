import type { Currency, MoneyDirection, Snapshot, Violation } from "./types";

export class InvariantError extends Error {}

type Scalar = number | string | boolean | null;

export interface Predicate {
  path?: string;
  eq?: Scalar;
  neq?: Scalar;
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  all?: Predicate[];
  any?: Predicate[];
  not?: Predicate;
  everyInvoice?: Predicate;
}

export interface CustomInvariant {
  id: string;
  title: string;
  direction: MoneyDirection;
  /** The predicate must hold. A failed predicate is a violation. */
  require: Predicate;
  impactPath?: string;
  impactMinor?: number;
}

const PATH = /^[A-Za-z][A-Za-z0-9_.]{0,60}$/;
const DIRECTIONS = new Set<MoneyDirection>(["customer_overcharged", "revenue_undercollected", "books_unbalanced"]);

export function parseCustomInvariants(input: unknown): CustomInvariant[] {
  const root = input && typeof input === "object" && !Array.isArray(input) ? (input as { invariants?: unknown }) : null;
  const list = Array.isArray(input) ? input : root?.invariants;
  if (!Array.isArray(list)) throw new InvariantError("Custom invariants must be an array or { invariants: [...] }.");
  if (list.length > 12) throw new InvariantError("At most 12 custom invariants are accepted.");
  return list.map((item, index) => parseOne(item, index));
}

function parseOne(item: unknown, index: number): CustomInvariant {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new InvariantError(`Invariant ${index} must be an object.`);
  const row = item as Record<string, unknown>;
  const id = String(row.id ?? "");
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(id)) throw new InvariantError(`Invariant ${index} needs an id like renewal_period.`);
  const title = String(row.title ?? "");
  if (title.length < 3 || title.length > 120) throw new InvariantError(`Invariant ${id} needs a short title.`);
  const direction = String(row.direction ?? "") as MoneyDirection;
  if (!DIRECTIONS.has(direction)) throw new InvariantError(`Invariant ${id} has an unknown direction.`);
  const require = parsePredicate(row.require, id);
  const impactPath = row.impactPath == null ? undefined : String(row.impactPath);
  if (impactPath && !PATH.test(impactPath)) throw new InvariantError(`Invariant ${id} has an invalid impactPath.`);
  const impactMinor = row.impactMinor == null ? undefined : Number(row.impactMinor);
  if (impactMinor != null && (!Number.isInteger(impactMinor) || impactMinor < 0)) {
    throw new InvariantError(`Invariant ${id} impactMinor must be a non-negative integer.`);
  }
  return { id, title, direction, require, impactPath, impactMinor };
}

function parsePredicate(value: unknown, id: string, depth = 0): Predicate {
  if (depth > 4) throw new InvariantError(`Invariant ${id} predicate is nested too deeply.`);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvariantError(`Invariant ${id} needs a require predicate.`);
  const row = value as Record<string, unknown>;
  const pred: Predicate = {};
  if (row.path != null) {
    const path = String(row.path);
    if (!PATH.test(path)) throw new InvariantError(`Invariant ${id} has an invalid path.`);
    pred.path = path;
  }
  for (const key of ["eq", "neq"] as const) {
    if (row[key] !== undefined) pred[key] = asScalar(row[key], id);
  }
  for (const key of ["gt", "gte", "lt", "lte"] as const) {
    if (row[key] !== undefined) {
      const n = Number(row[key]);
      if (!Number.isFinite(n)) throw new InvariantError(`Invariant ${id} ${key} must be a number.`);
      pred[key] = n;
    }
  }
  if (row.all) pred.all = asPredList(row.all, id, depth);
  if (row.any) pred.any = asPredList(row.any, id, depth);
  if (row.not) pred.not = parsePredicate(row.not, id, depth + 1);
  if (row.everyInvoice) pred.everyInvoice = parsePredicate(row.everyInvoice, id, depth + 1);
  if (!pred.path && !pred.all && !pred.any && !pred.not && !pred.everyInvoice) {
    throw new InvariantError(`Invariant ${id} predicate needs a path or a combinator.`);
  }
  return pred;
}

function asPredList(value: unknown, id: string, depth: number): Predicate[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw new InvariantError(`Invariant ${id} combinator must list 1 to 8 predicates.`);
  }
  return value.map((item) => parsePredicate(item, id, depth + 1));
}

function asScalar(value: unknown, id: string): Scalar {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new InvariantError(`Invariant ${id} comparison value must be a string, number, boolean, or null.`);
}

export function checkCustomInvariants(
  invariants: CustomInvariant[],
  snap: Snapshot,
  atEventIndex: number,
  currency: Currency,
): Violation[] {
  const out: Violation[] = [];
  for (const invariant of invariants) {
    if (holds(invariant.require, snap, snap)) continue;
    const impact = impactOf(invariant, snap);
    out.push({
      invariant: invariant.id,
      title: invariant.title,
      detail: `Custom invariant ${invariant.id} failed after event ${atEventIndex + 1}.`,
      direction: invariant.direction,
      impactMinor: impact,
      currency,
      atEventIndex,
    });
  }
  return out;
}

function impactOf(invariant: CustomInvariant, snap: Snapshot): number {
  if (invariant.impactMinor != null) return invariant.impactMinor;
  if (invariant.impactPath) {
    const value = readPath(snap, invariant.impactPath);
    if (typeof value === "number" && Number.isFinite(value)) return Math.abs(Math.round(value));
  }
  return 0;
}

function holds(pred: Predicate, root: unknown, snap: Snapshot): boolean {
  if (pred.all && !pred.all.every((item) => holds(item, root, snap))) return false;
  if (pred.any && !pred.any.some((item) => holds(item, root, snap))) return false;
  if (pred.not && holds(pred.not, root, snap)) return false;
  if (pred.everyInvoice) {
    if (!snap.invoices.every((invoice) => holds(pred.everyInvoice!, invoice, snap))) return false;
  }
  if (!pred.path) return true;
  const value = readPath(root, pred.path);
  if (pred.eq !== undefined && value !== pred.eq) return false;
  if (pred.neq !== undefined && value === pred.neq) return false;
  if (typeof value !== "number") {
    if (pred.gt !== undefined || pred.gte !== undefined || pred.lt !== undefined || pred.lte !== undefined) return false;
    return true;
  }
  if (pred.gt !== undefined && !(value > pred.gt)) return false;
  if (pred.gte !== undefined && !(value >= pred.gte)) return false;
  if (pred.lt !== undefined && !(value < pred.lt)) return false;
  if (pred.lte !== undefined && !(value <= pred.lte)) return false;
  return true;
}

export function readPath(root: unknown, path: string): unknown {
  if (path.startsWith("derived.")) return derived(root as Snapshot, path.slice("derived.".length));
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function derived(snap: Snapshot, name: string): number {
  if (name === "invoiceCount") return snap.invoices.length;
  if (name === "openDueMinor") {
    return snap.invoices.reduce((sum, inv) => sum + Math.max(0, inv.totalMinor - inv.amountPaidMinor), 0);
  }
  if (name === "periodMismatchCount") {
    if (!snap.subscription) return 0;
    const current = [...snap.invoices].reverse().find((inv) => inv.kind === "renewal" || inv.kind === "subscription");
    if (!current) return 0;
    return current.periodEnd === snap.subscription.periodEnd ? 0 : 1;
  }
  return 0;
}
