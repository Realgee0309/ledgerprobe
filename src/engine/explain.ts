import { formatMoney } from "./money";
import { isoDate } from "./time";
import type { BillingEvent, Currency, Finding, Violation } from "./types";

export function explainFinding(violation: Violation, sequence: BillingEvent[], timezone = "UTC"): string {
  const money = formatMoney(violation.impactMinor, violation.currency);
  const story = sequence
    .slice(0, 8)
    .map((event) => describeEvent(event, timezone, violation.currency))
    .join("; ");
  const direction =
    violation.direction === "customer_overcharged"
      ? `The customer is overcharged by about ${money}.`
      : violation.direction === "revenue_undercollected"
        ? `The business collects about ${money} less than the ledger says it should.`
        : `The books are out of balance by about ${money}.`;
  return `${violation.title}. ${readableDetail(violation.detail, violation.currency)} ${direction} The shortest sequence found is: ${story}.`;
}

/** Turn bare minor-unit figures in a checker detail into currency amounts. */
export function readableDetail(detail: string, currency: Currency): string {
  if (/\b(?:USD|EUR|JPY)\b/.test(detail)) return detail;
  return detail.replace(/(?<![A-Za-z0-9_])-?\d+(?![A-Za-z0-9_/])/g, (raw, offset: number, source: string) => {
    const amount = Number(raw);
    if (!Number.isInteger(amount)) return raw;
    const before = source.slice(Math.max(0, offset - 16), offset);
    const after = source.slice(offset + raw.length, offset + raw.length + 24);
    if (amount >= 1900 && amount <= 2100 && after.startsWith("-")) return raw;
    if (/\d\/$/.test(before) || /day $/.test(before)) return raw;
    if (/^\s*(unused days|days|units|events|sequences|payments|renewal)/.test(after)) return raw;
    return formatMoney(amount, currency);
  });
}

export function describeEvent(event: BillingEvent, timezone = "UTC", currency: Currency = "USD"): string {
  const when = isoDate(event.at, timezone);
  const amount = (value: number | undefined, fallback: string) => (value != null ? formatMoney(value, currency) : fallback);
  switch (event.type) {
    case "signup":
      return `${when} customer signs up in ${event.timezone ?? "UTC"} billed in ${event.currency ?? "USD"}`;
    case "subscribe":
      return `${when} subscribes to ${event.planId}${event.couponCodes?.length ? ` with ${event.couponCodes.join(", ")}` : ""}`;
    case "change_plan":
      return `${when} changes plan to ${event.planId}`;
    case "apply_coupon":
      return `${when} applies coupon ${event.code}`;
    case "record_usage":
      return `${when} records ${event.quantity} usage units`;
    case "advance":
      return `${when} time advances`;
    case "pay":
      return `${when} pays ${amount(event.amountMinor, "the open invoice")}`;
    case "webhook_payment":
      return `${when} payment webhook ${event.idempotencyKey ?? ""} arrives`;
    case "refund":
      return `${when} refunds ${amount(event.amountMinor, "the paid amount")}`;
    case "issue_credit":
      return `${when} receives a credit of ${amount(event.amountMinor, "an unspecified amount")}`;
    case "cancel":
      return `${when} cancels`;
    case "reaffirm":
      return `${when} reaffirms the same plan`;
    case "buy_credits":
      return `${when} buys a prepaid credit pack`;
    case "fail_payment":
      return `${when} payment fails and dunning starts`;
    case "retry_payment":
      return `${when} retries the failed payment`;
    case "concurrent":
      return `${when} ${(event.events ?? []).length} events arrive together`;
    default:
      return `${when} ${event.type}`;
  }
}

export function findingHeadline(finding: Finding): string {
  return `${finding.systemName}: ${finding.title} (${formatMoney(finding.impactMinor, finding.currency)})`;
}
