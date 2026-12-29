import { formatMoney } from "./money";
import { isoDate } from "./time";
import type { BillingEvent, Finding, Violation } from "./types";

export function explainFinding(violation: Violation, sequence: BillingEvent[], timezone = "UTC"): string {
  const money = formatMoney(violation.impactMinor, violation.currency);
  const story = sequence
    .slice(0, 8)
    .map((event) => describeEvent(event, timezone))
    .join("; ");
  const direction =
    violation.direction === "customer_overcharged"
      ? `The customer is overcharged by about ${money}.`
      : violation.direction === "revenue_undercollected"
        ? `The business collects about ${money} less than the ledger says it should.`
        : `The books are out of balance by about ${money}.`;
  return `${violation.title}. ${violation.detail} ${direction} The shortest sequence found is: ${story}.`;
}

export function describeEvent(event: BillingEvent, timezone = "UTC"): string {
  const when = isoDate(event.at, timezone);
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
      return `${when} pays${event.amountMinor != null ? ` ${event.amountMinor}` : " the open invoice"}`;
    case "webhook_payment":
      return `${when} payment webhook ${event.idempotencyKey ?? ""} arrives`;
    case "refund":
      return `${when} refunds ${event.amountMinor ?? "the paid amount"}`;
    case "issue_credit":
      return `${when} receives a credit of ${event.amountMinor}`;
    case "cancel":
      return `${when} cancels`;
    case "reaffirm":
      return `${when} reaffirms the same plan`;
    default:
      return `${when} ${event.type}`;
  }
}

export function findingHeadline(finding: Finding): string {
  return `${finding.systemName}: ${finding.title} (${formatMoney(finding.impactMinor, finding.currency)})`;
}
