import { replayTimeline } from "./timeline";
import type { BillingCatalog, BillingEvent } from "./types";

export interface WaterfallInvoice {
  id: string;
  kind: string;
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  prepaidAppliedMinor: number;
  totalMinor: number;
  amountPaidMinor: number;
  dueMinor: number;
}

export interface WaterfallReport {
  invoices: WaterfallInvoice[];
  taxPostedMinor: number;
  prepaidRemainingMinor: number;
  cashCollectedMinor: number;
}

/** Break the final ledger into list price, discount, tax, prepaid credits, and cash still due. */
export function invoiceWaterfall(catalog: BillingCatalog, sequence: BillingEvent[]): WaterfallReport {
  const steps = replayTimeline(catalog, sequence);
  const snap = steps.at(-1)?.snapshot;
  if (!snap) {
    return { invoices: [], taxPostedMinor: 0, prepaidRemainingMinor: 0, cashCollectedMinor: 0 };
  }
  return {
    invoices: snap.invoices.map((invoice) => ({
      id: invoice.id,
      kind: invoice.kind,
      subtotalMinor: invoice.subtotalMinor,
      discountMinor: invoice.discountMinor,
      taxMinor: invoice.taxMinor ?? 0,
      prepaidAppliedMinor: invoice.prepaidAppliedMinor ?? 0,
      totalMinor: invoice.totalMinor,
      amountPaidMinor: invoice.amountPaidMinor,
      dueMinor: Math.max(0, invoice.totalMinor - invoice.amountPaidMinor),
    })),
    taxPostedMinor: snap.taxPostedMinor ?? 0,
    prepaidRemainingMinor: snap.customer?.prepaidMinor ?? 0,
    cashCollectedMinor: snap.cashCollectedMinor,
  };
}
