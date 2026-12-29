/**
 * CLI adapter for a local FOSSBilling install.
 * Reads FOSSBILLING_URL (default http://127.0.0.1:8088) and FOSSBILLING_API_KEY.
 * The hosted app never loads this file and never calls FOSSBilling.
 */
import { spawnSync } from "node:child_process";
import { correctRules } from "../src/engine/billing.ts";

const base = (process.env.FOSSBILLING_URL ?? "http://127.0.0.1:8088").replace(/\/$/, "");
const key = process.env.FOSSBILLING_API_KEY ?? "";

function api(path, body) {
  if (!key) throw new Error("Set FOSSBILLING_API_KEY to the local admin API token.");
  const result = spawnSync("curl", ["-sS", "-u", `admin:${key}`, "-H", "Content-Type: application/json", "-d", JSON.stringify(body ?? {}), `${base}/api/admin/${path}`], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr || "FOSSBilling request failed");
  const parsed = JSON.parse(result.stdout);
  if (parsed.error) throw new Error(parsed.error.message || "FOSSBilling API error");
  return parsed.result;
}

function minor(amount) {
  return Math.round(Number(amount) * 100);
}

export function createSystem() {
  return new FossBillingSystem();
}

class FossBillingSystem {
  catalog = {
    id: "fossbilling",
    name: "FOSSBilling local",
    summary: "Local FOSSBilling adapter. Not sample data.",
    sample: false,
    settlementCurrency: "USD",
    fxToCustomer: "1",
    plans: [{ id: "starter", name: "Starter", priceMinor: 2000, interval: "month" }],
    coupons: [],
    usageTiers: [],
    taxRateBps: 1000,
    includedUnits: 0,
    creditPackMinor: 0,
    creditGrantMinor: 0,
    dunningGraceDays: 3,
    rules: correctRules(),
    intended: correctRules(),
  };

  constructor() {
    this.clientId = null;
    this.invoiceIds = [];
    this.seq = 0;
  }

  reset() {
    const clients = api("client/get_list", { per_page: 100 });
    for (const client of clients.list ?? []) {
      api("client/delete", { id: client.id });
    }
    this.clientId = null;
    this.invoiceIds = [];
    this.seq = 0;
  }

  apply(event) {
    if (event.type === "signup" && !this.clientId) {
      this.seq += 1;
      this.clientId = api("client/create", {
        email: `ledgerprobe-${Date.now()}-${this.seq}@example.com`,
        first_name: "Ledger",
        password: "Probe1234",
        send_welcome_email: false,
      });
      if (event.taxExempt) api("client/update", { id: this.clientId, tax_exempt: true });
      return;
    }
    if (!this.clientId) return;
    if (event.type === "subscribe" || event.type === "advance") {
      const id = api("invoice/prepare", {
        client_id: this.clientId,
        approve: true,
        items: [{ title: "Starter month", price: 20, quantity: 1, taxed: true }],
      });
      this.invoiceIds.push(Number(id));
      return;
    }
    if (event.type === "pay" || event.type === "webhook_payment" || event.type === "retry_payment") {
      const open = this.openInvoice();
      if (!open) return;
      this.seq += 1;
      api("invoice/mark_as_paid", { id: open.id, gateway_id: 1, transactionId: `lp-${this.seq}-${Date.now()}` });
      return;
    }
    if (event.type === "refund") {
      const paid = [...this.invoiceIds].reverse().map((id) => api("invoice/get", { id })).find((invoice) => invoice.status === "paid" && Number(invoice.total) > 0);
      if (!paid) return;
      const refundId = api("invoice/refund", { id: paid.id, note: "ledgerprobe" });
      if (refundId) this.invoiceIds.push(Number(refundId));
      return;
    }
    if (event.type === "issue_credit" || event.type === "buy_credits") {
      const amount = ((event.amountMinor ?? 500) / 100).toFixed(2);
      api("client/balance_add_funds", { id: this.clientId, amount, description: "ledgerprobe credit" });
    }
  }

  snapshot() {
    const invoices = this.invoiceIds.map((id) => {
      try {
        return api("invoice/get", { id });
      } catch {
        return null;
      }
    }).filter(Boolean);
    const refundDocs = invoices.filter((invoice) => Number(invoice.total) < 0);
    const refundedMinor = refundDocs.reduce((sum, invoice) => sum + Math.abs(minor(invoice.total)), 0);
    const client = this.clientId ? api("client/get", { id: this.clientId }) : null;
    const lastPaidId = [...invoices].reverse().find((invoice) => invoice.status === "paid" && Number(invoice.total) > 0)?.id;
    const mapped = invoices.map((invoice) => {
      const total = minor(invoice.total);
      const paid = invoice.status === "paid" ? Math.max(0, total) : 0;
      return {
        id: String(invoice.id),
        kind: Number(invoice.total) < 0 ? "proration" : "subscription",
        status: invoice.status === "paid" ? "paid" : "open",
        currency: "USD",
        periodStart: Date.parse(invoice.created_at) || 0,
        periodEnd: Date.parse(invoice.due_at) || 0,
        lines: [
          ...(invoice.lines ?? []).map((line) => ({
            description: line.title,
            amountMinor: minor(line.total),
            kind: "plan",
          })),
          ...(minor(invoice.tax) > 0 ? [{ description: "tax", amountMinor: minor(invoice.tax), kind: "tax" }] : []),
        ],
        subtotalMinor: minor(invoice.subtotal),
        discountMinor: 0,
        taxMinor: minor(invoice.tax),
        taxRateBps: Math.round(Number(invoice.taxrate || 0) * 100),
        totalMinor: total,
        amountPaidMinor: paid,
        amountRefundedMinor: invoice.id === lastPaidId ? refundedMinor : 0,
        prepaidAppliedMinor: 0,
        coupons: [],
        usageUnits: 0,
        billableUnits: 0,
        pastDue: false,
        createdAt: Date.parse(invoice.created_at) || 0,
      };
    });
    const journal = [];
    const balances = { cash: 0, receivable: 0, revenue: 0, customer_credit: 0, refunds: 0, tax_payable: 0, prepaid_liability: 0 };
    let cash = 0;
    for (const invoice of mapped) {
      if (invoice.totalMinor > 0) {
        journal.push(line(journal.length + 1, invoice.createdAt, "invoice", "receivable", "revenue", invoice.totalMinor));
        balances.receivable += invoice.totalMinor;
        balances.revenue -= invoice.totalMinor;
      }
      if (invoice.amountPaidMinor > 0) {
        journal.push(line(journal.length + 1, invoice.createdAt, "payment", "cash", "receivable", invoice.amountPaidMinor));
        balances.cash += invoice.amountPaidMinor;
        balances.receivable -= invoice.amountPaidMinor;
        cash += invoice.amountPaidMinor;
      }
    }
    const credit = minor(client?.balance ?? 0);
    return {
      now: Date.now(),
      catalogId: this.catalog.id,
      customer: client ? { id: "cus_local", timezone: "UTC", currency: "USD", creditMinor: Math.max(0, credit), prepaidMinor: 0, taxExempt: Boolean(client.tax_exempt), taxRegion: "US" } : null,
      subscription: mapped.length ? {
        planId: "starter",
        status: "active",
        periodStart: mapped[0].periodStart,
        periodEnd: mapped[0].periodEnd,
        anchorDay: 1,
        originalAnchorDay: 1,
        coupons: [],
        startedAt: mapped[0].periodStart,
        interval: "month",
        listPriceMinor: 2000,
        amountPaidForPeriodMinor: cash,
        graceUntil: 0,
        dunningAttempts: 0,
      } : null,
      invoices: mapped,
      payments: [],
      journal,
      balances,
      usageUnits: 0,
      cashCollectedMinor: cash,
      cashRefundedMinor: refundedMinor,
      lastPlanChange: null,
      reaffirmChargesMinor: 0,
      renewalCountThisBoundary: 1,
      prepaidPurchasedMinor: 0,
      prepaidBurnedMinor: 0,
      taxPostedMinor: mapped.reduce((sum, invoice) => sum + invoice.taxMinor, 0),
      notes: ["FOSSBilling snapshot. Invoice tax is read from the local API."],
    };
  }

  openInvoice() {
    for (const id of this.invoiceIds) {
      const invoice = api("invoice/get", { id });
      if (invoice.status !== "paid") return invoice;
    }
    return null;
  }
}

function line(seq, at, memo, debit, credit, amountMinor) {
  return { id: `j_${seq}`, at, memo, debit, credit, amountMinor, currency: "USD" };
}
