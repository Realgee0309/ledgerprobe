import { executeSequence } from "./execute";
import type { BillingCatalog, BillingEvent, EventType, Violation } from "./types";

const EVENT_TYPES = new Set<EventType>([
  "signup",
  "subscribe",
  "change_plan",
  "apply_coupon",
  "record_usage",
  "advance",
  "pay",
  "webhook_payment",
  "refund",
  "issue_credit",
  "cancel",
  "reaffirm",
  "buy_credits",
  "fail_payment",
  "retry_payment",
  "concurrent",
]);

const IDENTIFYING = ["email", "name", "customerName", "customerId", "phone", "address", "ip", "card", "token"];

export class HistoryError extends Error {}

export interface HistoryReplay {
  anonymized: BillingEvent[];
  removedFields: string[];
  violations: Violation[];
  clean: boolean;
}

/** Strip identifying fields and replace them with stable anonymous labels. */
export function anonymizeHistory(input: unknown): { events: BillingEvent[]; removedFields: string[] } {
  const raw = Array.isArray(input) ? input : input && typeof input === "object" && Array.isArray((input as { events?: unknown }).events)
    ? (input as { events: unknown[] }).events
    : null;
  if (!raw) throw new HistoryError("History must be an array of events or { events: [...] }.");
  if (raw.length === 0 || raw.length > 40) throw new HistoryError("History must contain 1 to 40 events.");
  const removed = new Set<string>();
  const events = raw.map((item, index) => anonymizeEvent(item, index, removed));
  return { events, removedFields: [...removed] };
}

export function replayHistory(catalog: BillingCatalog, input: unknown): HistoryReplay {
  const { events, removedFields } = anonymizeHistory(input);
  const execution = executeSequence(catalog, events);
  return {
    anonymized: events,
    removedFields,
    violations: execution.violations,
    clean: execution.violation == null,
  };
}

function anonymizeEvent(input: unknown, index: number, removed: Set<string>): BillingEvent {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HistoryError(`events[${index}] must be an object`);
  const rec = input as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (IDENTIFYING.includes(key)) removed.add(key);
    if (["url", "endpoint", "webhook", "adapter", "command", "fetch", "href", "callback", "http"].includes(key)) {
      throw new HistoryError("History events cannot name a URL, adapter, or command.");
    }
  }
  const type = rec.type;
  if (typeof type !== "string" || !EVENT_TYPES.has(type as EventType)) throw new HistoryError(`events[${index}].type is not a billing event`);
  const at = rec.at;
  if (typeof at !== "number" || !Number.isFinite(at)) throw new HistoryError(`events[${index}].at must be a timestamp`);
  const event: BillingEvent = { type: type as EventType, at };
  if (typeof rec.timezone === "string") event.timezone = rec.timezone.slice(0, 64);
  if (rec.currency === "USD" || rec.currency === "EUR" || rec.currency === "JPY") event.currency = rec.currency;
  if (typeof rec.planId === "string") event.planId = rec.planId.slice(0, 40);
  if (typeof rec.code === "string") event.code = rec.code.slice(0, 24);
  if (Array.isArray(rec.couponCodes)) event.couponCodes = rec.couponCodes.filter((code) => typeof code === "string").slice(0, 4) as string[];
  if (typeof rec.quantity === "number" && Number.isInteger(rec.quantity)) event.quantity = rec.quantity;
  if (typeof rec.invoiceId === "string") event.invoiceId = rec.invoiceId.slice(0, 40);
  if (typeof rec.amountMinor === "number" && Number.isInteger(rec.amountMinor)) event.amountMinor = rec.amountMinor;
  if (typeof rec.idempotencyKey === "string") event.idempotencyKey = `anon_${index}`;
  if (typeof rec.occurredAt === "number") event.occurredAt = rec.occurredAt;
  if (typeof rec.taxExempt === "boolean") event.taxExempt = rec.taxExempt;
  if (typeof rec.taxRegion === "string" && /^[A-Z]{2}$/.test(rec.taxRegion)) event.taxRegion = rec.taxRegion;
  if (type === "concurrent") {
    if (!Array.isArray(rec.events) || rec.events.length < 1 || rec.events.length > 4) {
      throw new HistoryError(`events[${index}].events must contain 1 to 4 nested events`);
    }
    event.events = rec.events.map((nested, nestedIndex) => anonymizeEvent(nested, index * 10 + nestedIndex, removed));
  }
  return event;
}
