import { billableUnits, usageCharge } from "./billing";
import { mulDivRound as taxRound } from "./money";
import { convertMinor, formatMoney, mulDivRound, parseRate } from "./money";
import { daysInMonth, zonedParts } from "./time";
import type { BillingCatalog, Currency, Snapshot, Violation } from "./types";

function violation(
  partial: Omit<Violation, "currency" | "atEventIndex"> & { currency?: Currency; atEventIndex?: number },
  currency: Currency,
  atEventIndex: number,
): Violation {
  return {
    ...partial,
    currency: partial.currency ?? currency,
    atEventIndex,
  };
}

export function checkInvariants(catalog: BillingCatalog, snap: Snapshot, atEventIndex: number): Violation[] {
  const out: Violation[] = [];
  const currency = snap.customer?.currency ?? catalog.settlementCurrency;
  const money = (amount: number) => formatMoney(amount, currency);

  const debitPositive = ["cash", "receivable", "refunds"];
  let signed = 0;
  for (const [account, balance] of Object.entries(snap.balances)) {
    signed += balance;
    if (!Number.isInteger(balance)) {
      out.push(violation({
        invariant: "integer_money",
        title: "Balance is not an integer",
        detail: `${account} holds a non-integer balance.`,
        direction: "books_unbalanced",
        impactMinor: 0,
      }, currency, atEventIndex));
    }
  }
  if (signed !== 0) {
    out.push(violation({
      invariant: "ledger_balanced",
      title: "Ledger does not balance",
      detail: `Signed account balances sum to ${money(signed)}, not zero. Debits and credits have diverged.`,
      direction: "books_unbalanced",
      impactMinor: Math.abs(signed),
    }, currency, atEventIndex));
  }

  const recomputed: Record<string, number> = {};
  for (const line of snap.journal) {
    if (!Number.isInteger(line.amountMinor) || line.amountMinor < 0) {
      out.push(violation({
        invariant: "journal_amount",
        title: "Journal amount is invalid",
        detail: `${line.id} posted ${money(line.amountMinor)}.`,
        direction: "books_unbalanced",
        impactMinor: Math.abs(line.amountMinor) || 0,
      }, currency, atEventIndex));
    }
    recomputed[line.debit] = (recomputed[line.debit] ?? 0) + line.amountMinor;
    recomputed[line.credit] = (recomputed[line.credit] ?? 0) - line.amountMinor;
  }
  for (const account of new Set([...Object.keys(snap.balances), ...Object.keys(recomputed)])) {
    const cached = snap.balances[account] ?? 0;
    const journal = recomputed[account] ?? 0;
    if (cached !== journal) {
      out.push(violation({
        invariant: "journal_replay",
        title: "Cached balance disagrees with the journal",
        detail: `${account} is cached as ${money(cached)} but the journal recomputes to ${money(journal)}.`,
        direction: "books_unbalanced",
        impactMinor: Math.abs(cached - journal),
      }, currency, atEventIndex));
    }
  }

  if (snap.customer && snap.customer.creditMinor < 0) {
    out.push(violation({
      invariant: "credit_non_negative",
      title: "Customer credit is negative",
      detail: `Credit balance is ${money(snap.customer.creditMinor)}.`,
      direction: "customer_overcharged",
      impactMinor: -snap.customer.creditMinor,
    }, currency, atEventIndex));
  }

  for (const invoice of snap.invoices) {
    if (invoice.discountMinor > invoice.subtotalMinor && invoice.kind !== "proration") {
      out.push(violation({
        invariant: "discount_cap",
        title: "Discount exceeds the invoice subtotal",
        detail: `Invoice ${invoice.id} discounted ${money(invoice.discountMinor)} against a subtotal of ${money(invoice.subtotalMinor)}.`,
        direction: "revenue_undercollected",
        impactMinor: invoice.discountMinor - invoice.subtotalMinor,
      }, currency, atEventIndex));
    }
    if (invoice.totalMinor < 0 && invoice.kind !== "proration") {
      out.push(violation({
        invariant: "invoice_non_negative",
        title: "Invoice total is negative",
        detail: `Invoice ${invoice.id} total is ${money(invoice.totalMinor)}. A discount or credit created money.`,
        direction: "revenue_undercollected",
        impactMinor: -invoice.totalMinor,
      }, currency, atEventIndex));
    }
    const lineSum = invoice.lines.reduce((s, l) => s + l.amountMinor, 0);
    const fx = snap.customer && snap.customer.currency !== catalog.settlementCurrency;
    if (!fx && invoice.kind !== "proration" && lineSum !== invoice.totalMinor && invoice.lines.every((l) => l.kind !== "fx")) {
      // Plan invoices store settlement line amounts; total is settlement net when currency matches.
      if (snap.customer?.currency === catalog.settlementCurrency && lineSum !== invoice.totalMinor) {
        out.push(violation({
          invariant: "invoice_lines_sum",
          title: "Invoice lines do not add up to the total",
          detail: `Invoice ${invoice.id} lines sum to ${money(lineSum)} but the total is ${money(invoice.totalMinor)}.`,
          direction: "books_unbalanced",
          impactMinor: Math.abs(lineSum - invoice.totalMinor),
        }, currency, atEventIndex));
      }
    }
    if (invoice.amountRefundedMinor > invoice.amountPaidMinor) {
      out.push(violation({
        invariant: "refund_cap",
        title: "Refunds exceed the amount paid",
        detail: `Invoice ${invoice.id} was paid ${money(invoice.amountPaidMinor)} and refunded ${money(invoice.amountRefundedMinor)}.`,
        direction: "revenue_undercollected",
        impactMinor: invoice.amountRefundedMinor - invoice.amountPaidMinor,
      }, currency, atEventIndex));
    }
    if (invoice.amountPaidMinor > invoice.totalMinor && invoice.totalMinor >= 0) {
      out.push(violation({
        invariant: "payment_cap",
        title: "Payments exceed the invoice total",
        detail: `Invoice ${invoice.id} total ${money(invoice.totalMinor)} but paid ${money(invoice.amountPaidMinor)}. A repeated payment was applied.`,
        direction: "customer_overcharged",
        impactMinor: invoice.amountPaidMinor - invoice.totalMinor,
      }, currency, atEventIndex));
    }
  }

  const paidByKey = new Map<string, number>();
  for (const payment of snap.payments) {
    paidByKey.set(payment.idempotencyKey, (paidByKey.get(payment.idempotencyKey) ?? 0) + 1);
  }
  for (const [key, count] of paidByKey) {
    if (count > 1 && catalog.intended.idempotency === "strict") {
      const extras = snap.payments.filter((p) => p.idempotencyKey === key).slice(1);
      const impact = extras.reduce((s, p) => s + p.amountMinor, 0);
      out.push(violation({
        invariant: "payment_idempotent",
        title: "The same payment key was applied more than once",
        detail: `Idempotency key ${key} produced ${count} payments.`,
        direction: "customer_overcharged",
        impactMinor: impact,
      }, currency, atEventIndex));
    }
  }

  if (snap.lastPlanChange && catalog.intended.proration === "daily") {
    const change = snap.lastPlanChange;
    const expectedCredit = mulDivRound(
      catalog.intended.prorationCreditBasis === "list_price" ? change.fromPriceMinor : change.basisPaidMinor,
      change.unusedDays,
      Math.max(1, change.periodDays),
    );
    const expectedCharge = mulDivRound(change.toPriceMinor, change.unusedDays, Math.max(1, change.periodDays));
    if (change.chargeMinor > change.toPriceMinor) {
      out.push(violation({
        invariant: "proration_charge_bound",
        title: "Plan-change charge exceeds the new plan price",
        detail: `Changing to ${change.toPlanId} charged ${money(change.chargeMinor)}, above the plan price ${money(change.toPriceMinor)}.`,
        direction: "customer_overcharged",
        impactMinor: change.chargeMinor - change.toPriceMinor,
      }, currency, atEventIndex));
    }
    if (change.creditMinor > change.fromPriceMinor) {
      out.push(violation({
        invariant: "proration_credit_bound",
        title: "Unused-time credit exceeds the old plan price",
        detail: `Credit ${money(change.creditMinor)} is larger than the previous plan price ${money(change.fromPriceMinor)}.`,
        direction: "revenue_undercollected",
        impactMinor: change.creditMinor - change.fromPriceMinor,
      }, currency, atEventIndex));
    }
    const expectedNet = expectedCharge - expectedCredit;
    const actualNet = change.chargeMinor - change.creditMinor;
    if (Math.abs(actualNet - expectedNet) > 1) {
      const delta = actualNet - expectedNet;
      out.push(violation({
        invariant: "proration_matches_policy",
        title: "Mid-cycle plan change does not match daily proration",
        detail: `Expected a net of ${money(expectedNet)} for ${change.unusedDays}/${change.periodDays} unused days, but the ledger charged a net of ${money(actualNet)}.`,
        direction: delta > 0 ? "customer_overcharged" : "revenue_undercollected",
        impactMinor: Math.abs(delta),
      }, currency, atEventIndex));
    }
  }

  for (const invoice of snap.invoices) {
    if (invoice.kind !== "usage") continue;
    const expectedUnits = billableUnits(invoice.usageUnits, catalog.includedUnits ?? 0, catalog.intended.meterIncluded ?? "subtract");
    const expected = usageCharge(expectedUnits, catalog.usageTiers, catalog.intended.tierBound);
    if (invoice.subtotalMinor !== expected) {
      const delta = invoice.subtotalMinor - expected;
      out.push(violation({
        invariant: "usage_tier_price",
        title: "Usage charge does not match the published tiers",
        detail: `Invoice ${invoice.id} billed ${money(invoice.subtotalMinor)} for ${invoice.usageUnits} units; the tiers price the billable usage at ${money(expected)}.`,
        direction: delta > 0 ? "customer_overcharged" : "revenue_undercollected",
        impactMinor: Math.abs(delta),
      }, currency, atEventIndex));
    }
  }

  if ((catalog.taxRateBps ?? 0) > 0) {
    for (const invoice of snap.invoices) {
      if (invoice.kind === "credit_pack" || invoice.totalMinor <= 0) continue;
      const exempt = Boolean(snap.customer?.taxExempt) && catalog.intended.taxExemptHonored !== false;
      const net = Math.max(0, invoice.subtotalMinor - invoice.discountMinor);
      const basis = catalog.intended.taxBasis === "gross" ? Math.max(0, invoice.subtotalMinor) : net;
      const expectedTax = exempt ? 0 : taxRound(basis, catalog.taxRateBps, 10000);
      if (invoice.taxMinor !== expectedTax) {
        const delta = invoice.taxMinor - expectedTax;
        out.push(violation({
          invariant: "tax_matches_policy",
          title: "Tax does not match the intended tax basis",
          detail: `Invoice ${invoice.id} posted tax ${money(invoice.taxMinor)}; the intended tax on this invoice is ${money(expectedTax)}.`,
          direction: delta > 0 ? "customer_overcharged" : "revenue_undercollected",
          impactMinor: Math.abs(delta),
        }, currency, atEventIndex));
      }
    }
  }

  if (snap.customer) {
    const purchased = snap.prepaidPurchasedMinor ?? 0;
    const burned = snap.prepaidBurnedMinor ?? 0;
    const remaining = snap.customer.prepaidMinor ?? 0;
    if (purchased - burned !== remaining) {
      out.push(violation({
        invariant: "prepaid_conserved",
        title: "Prepaid credits do not conserve",
        detail: `Purchased ${money(purchased)}, burned ${money(burned)}, remaining ${money(remaining)}.`,
        direction: "books_unbalanced",
        impactMinor: Math.abs(purchased - burned - remaining),
      }, currency, atEventIndex));
    }
    if (remaining < 0) {
      out.push(violation({
        invariant: "prepaid_non_negative",
        title: "Prepaid credit balance is negative",
        detail: `Prepaid balance is ${money(remaining)}.`,
        direction: "customer_overcharged",
        impactMinor: -remaining,
      }, currency, atEventIndex));
    }
    if (catalog.intended.creditBurn === "before_cash") {
      for (const invoice of snap.invoices) {
        if (invoice.kind !== "usage" || invoice.totalMinor <= 0) continue;
        const cashDue = Math.max(0, invoice.totalMinor - invoice.amountPaidMinor);
        if (cashDue > 0 && remaining > 0 && invoice.prepaidAppliedMinor === 0) {
          out.push(violation({
            invariant: "prepaid_burned_before_cash",
            title: "Usage was left due while prepaid credits remained",
            detail: `Invoice ${invoice.id} still owes ${money(cashDue)} and prepaid credits of ${money(remaining)} were not applied.`,
            direction: "customer_overcharged",
            impactMinor: Math.min(cashDue, remaining),
          }, currency, atEventIndex));
        }
      }
    }
  }

  if (snap.subscription?.status === "suspended") {
    const later = snap.invoices.filter((inv) => inv.kind === "renewal" && inv.createdAt > (snap.subscription?.graceUntil ?? 0) && inv.createdAt === snap.now);
    if (later.length > 0 && catalog.intended.billAfterCancel === false) {
      out.push(violation({
        invariant: "dunning_suspends_billing",
        title: "A suspended subscription was billed again",
        detail: `Suspension did not stop ${later.length} renewal invoice(s).`,
        direction: "customer_overcharged",
        impactMinor: later.reduce((sum, inv) => sum + inv.totalMinor, 0),
      }, currency, atEventIndex));
    }
  }

  if (snap.reaffirmChargesMinor > 0) {
    out.push(violation({
      invariant: "noop_split_stable",
      title: "Reaffirming the same plan changed the amount billed",
      detail: `A no-op plan reaffirmation billed an extra ${money(snap.reaffirmChargesMinor)}. Splitting a period without a price change should not move money.`,
      direction: "customer_overcharged",
      impactMinor: snap.reaffirmChargesMinor,
    }, currency, atEventIndex));
  }

  if (snap.renewalCountThisBoundary > 1) {
    const plan = catalog.plans.find((p) => p.id === snap.subscription?.planId);
    out.push(violation({
      invariant: "single_renewal",
      title: "One billing boundary produced more than one renewal",
      detail: `The ledger opened ${snap.renewalCountThisBoundary} renewal invoices for a single period boundary.`,
      direction: "customer_overcharged",
      impactMinor: plan?.priceMinor ?? 0,
    }, currency, atEventIndex));
  }

  if (snap.subscription && snap.customer && catalog.intended.monthEndAnchor === "restore" && snap.subscription.interval === "month") {
    const zone = catalog.intended.periodClock === "utc" ? "UTC" : snap.customer.timezone;
    const end = zonedParts(snap.subscription.periodEnd, zone);
    const original = snap.subscription.originalAnchorDay;
    const expectedDay = Math.min(original, daysInMonth(end.year, end.month));
    // Only flag after the subscription has crossed at least one period and the stored anchor drifted.
    if (
      snap.subscription.periodStart > snap.subscription.startedAt &&
      snap.subscription.anchorDay !== original &&
      original >= 29
    ) {
      out.push(violation({
        invariant: "month_end_anchor",
        title: "Month-end billing anchor did not return to the original day",
        detail: `The subscription started on day ${original}, but the stored anchor is now ${snap.subscription.anchorDay}. The next period ends on day ${end.day}; a restored anchor would end on day ${expectedDay}.`,
        direction: "revenue_undercollected",
        impactMinor: mulDivRound(snap.subscription.listPriceMinor, Math.abs(original - snap.subscription.anchorDay), 30),
      }, currency, atEventIndex));
    }
  }

  if (snap.customer && snap.customer.currency !== catalog.settlementCurrency) {
    const rate = parseRate(catalog.fxToCustomer);
    for (const invoice of snap.invoices) {
      if (invoice.lines.length < 2) continue;
      const settlementLines = invoice.lines.filter((l) => l.kind !== "discount" || true);
      const settlementSum = invoice.subtotalMinor - invoice.discountMinor;
      const convertedTotal = convertMinor(Math.max(0, settlementSum), rate);
      // When lines were converted individually, their sum is the invoice total.
      if (catalog.rules.fxRounding === "convert_each_line" || invoice.totalMinor !== convertedTotal) {
        const lineConverted = invoice.lines.reduce((s, l) => s + convertMinor(l.amountMinor, rate), 0);
        const drift = Math.abs(invoice.totalMinor - convertedTotal);
        const lineDrift = Math.abs(lineConverted - convertedTotal);
        const observed = Math.max(drift, catalog.intended.fxRounding === "convert_total" ? drift : 0);
        if (observed > 1 || (catalog.rules.fxRounding === "convert_each_line" && lineDrift > 1 && invoice.totalMinor === lineConverted)) {
          const impact = Math.max(observed, lineDrift);
          if (impact > 1) {
            out.push(violation({
              invariant: "fx_rounding_drift",
              title: "Currency conversion drifted by more than one minor unit",
              detail: `Invoice ${invoice.id} totals ${money(invoice.totalMinor)} in ${snap.customer.currency}; converting the settlement total gives ${money(convertedTotal)}.`,
              direction: invoice.totalMinor > convertedTotal ? "customer_overcharged" : "revenue_undercollected",
              impactMinor: impact,
            }, currency, atEventIndex));
          }
        }
      }
      void settlementLines;
    }
  }

  if (snap.subscription?.status === "canceled" && catalog.intended.billAfterCancel === false) {
    const cancelRenewals = snap.invoices.filter(
      (inv) => inv.kind === "renewal" && inv.createdAt > (snap.subscription?.periodEnd ?? 0) && inv.createdAt === snap.now,
    );
    void cancelRenewals;
  }

  // Receivable should equal unpaid open invoice remainders, within credits already applied.
  const openDue = snap.invoices.reduce((s, inv) => {
    if (inv.totalMinor <= 0) return s;
    return s + Math.max(0, inv.totalMinor - inv.amountPaidMinor);
  }, 0);
  const receivable = snap.balances.receivable ?? 0;
  if (receivable !== openDue) {
    out.push(violation({
      invariant: "receivable_matches_open_invoices",
      title: "Receivable does not match unpaid invoices",
      detail: `Receivable is ${money(receivable)}, but open invoices still due sum to ${money(openDue)}.`,
      direction: "books_unbalanced",
      impactMinor: Math.abs(receivable - openDue),
    }, currency, atEventIndex));
  }

  void debitPositive;
  return dedupe(out);
}

function dedupe(items: Violation[]): Violation[] {
  const seen = new Set<string>();
  const out: Violation[] = [];
  for (const item of items) {
    const key = `${item.invariant}:${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function firstViolation(catalog: BillingCatalog, snap: Snapshot, atEventIndex: number): Violation | null {
  return checkInvariants(catalog, snap, atEventIndex)[0] ?? null;
}
