import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { getSample } from "../src/engine/catalog";
import { executeSequence } from "../src/engine/execute";
import { runHeldOutBenchmark } from "../src/engine/heldout";
import { anonymizeHistory, replayHistory } from "../src/engine/history";
import { runSearch } from "../src/engine/search";
import { readableDetail } from "../src/engine/explain";
import { invoiceWaterfall } from "../src/engine/waterfall";
import { rejectRemoteFields } from "../src/server/limits";
import { zonedTimeToUtc } from "../src/engine/time";

const t = zonedTimeToUtc(2024, 2, 14, 12, 0, 0, "UTC");

describe("tax, credits, dunning, and concurrency", () => {
  it("keeps the Clearwater reference clean with the new events", () => {
    const result = runSearch(getSample("clearwater")!, { seed: 11, budget: 70, maxEvents: 18 });
    expect(result.findings).toEqual([]);
  });

  it("finds Taxharbor charging tax on the pre-discount price", () => {
    const sequence = [
      { type: "signup" as const, at: t, timezone: "UTC", currency: "USD" as const },
      { type: "subscribe" as const, at: t, planId: "starter", couponCodes: ["HALF"] },
    ];
    const execution = executeSequence(getSample("taxharbor")!, sequence);
    const tax = execution.violations.find((item) => item.invariant === "tax_matches_policy");
    expect(tax).toBeTruthy();
    expect(tax?.detail).toMatch(/USD \d+\.\d{2}/);
    expect(tax?.detail).not.toMatch(/intended tax on this invoice is \d+\./);
  });

  it("formats leftover minor-unit details, including amounts under one dollar", () => {
    expect(readableDetail("Invoice in_1 posted tax 167; the intended tax on this invoice is 83.", "USD")).toBe(
      "Invoice in_1 posted tax USD 1.67; the intended tax on this invoice is USD 0.83.",
    );
    expect(readableDetail("Invoice in_1 posted tax USD 1.67; the intended tax on this invoice is USD 0.83.", "USD")).toContain("USD 0.83");
  });

  it("finds Creditwell billing included usage and keeping prepaid credits", () => {
    const result = runSearch(getSample("creditwell")!, { seed: 4, budget: 40, constraints: ["included_usage", "credit_burn"] });
    const ids = result.findings.map((item) => item.invariant);
    expect(ids.some((id) => id === "usage_tier_price" || id === "prepaid_burned_before_cash")).toBe(true);
  });

  it("finds Dunnhold charging a paid invoice again", () => {
    const sequence = [
      { type: "signup" as const, at: t, timezone: "UTC", currency: "USD" as const },
      { type: "subscribe" as const, at: t, planId: "starter" },
      { type: "pay" as const, at: t, idempotencyKey: "paid" },
      { type: "retry_payment" as const, at: t, idempotencyKey: "retry" },
    ];
    const execution = executeSequence(getSample("dunnhold")!, sequence);
    expect(execution.violations.some((item) => item.invariant === "payment_cap")).toBe(true);
  });

  it("serializes concurrent payments on the reference ledger", () => {
    const sequence = [
      { type: "signup" as const, at: t, timezone: "UTC", currency: "USD" as const },
      { type: "subscribe" as const, at: t, planId: "starter" },
      {
        type: "concurrent" as const,
        at: t,
        events: [
          { type: "pay" as const, at: t, idempotencyKey: "a" },
          { type: "pay" as const, at: t, idempotencyKey: "b" },
        ],
      },
    ];
    const clean = executeSequence(getSample("clearwater")!, sequence);
    expect(clean.violation).toBeNull();
    const raced = executeSequence(getSample("dunnhold")!, sequence);
    expect(raced.violations.some((item) => item.invariant === "payment_cap")).toBe(true);
  });
});

describe("history, waterfall, and held-out mutants", () => {
  it("strips identifying fields before replaying history", () => {
    const anonymized = anonymizeHistory([
      { type: "signup", at: t, email: "person@example.com", timezone: "UTC", currency: "USD" },
      { type: "subscribe", at: t, planId: "starter", couponCodes: ["HALF"] },
    ]);
    expect(anonymized.removedFields).toContain("email");
    expect(JSON.stringify(anonymized.events)).not.toContain("person@example.com");
    const replay = replayHistory(getSample("taxharbor")!, anonymized.events);
    expect(replay.clean).toBe(false);
  });

  it("builds an invoice waterfall with tax", () => {
    const report = invoiceWaterfall(getSample("clearwater")!, [
      { type: "signup", at: t, timezone: "UTC", currency: "USD" },
      { type: "subscribe", at: t, planId: "starter" },
    ]);
    expect(report.invoices[0]?.taxMinor).toBeGreaterThan(0);
    expect(report.taxPostedMinor).toBeGreaterThan(0);
  });

  it("benchmarks held-out mutants without using a rule diff", () => {
    const report = runHeldOutBenchmark({ seed: 11, budget: 16, seeds: [1, 11] });
    expect(report.cases).toHaveLength(5);
    expect(report.cases.every((item) => item.guidedMedian != null || item.randomMedian != null)).toBe(true);
    expect(report.note).toMatch(/without changing its catalog rules/);
  });
});

describe("setup adapters and hosted limits", () => {
  it("rejects hosted fields that would start an adapter or a shell", () => {
    expect(rejectRemoteFields({ stdio: "python3 ledger.py" })).toMatch(/does not call/);
    expect(rejectRemoteFields({ spec: { stripe: "sk_test_x" } })).toMatch(/does not call/);
  });

  it("refuses a live Stripe key", () => {
    const result = spawnSync("npx", ["tsx", "-e", "import { assertStripeTestKey } from './examples/stripe-test-adapter.mjs'; assertStripeTestKey('sk_live_example');"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Live Stripe keys are refused/);
  });

  it("searches the Python stdio adapter", () => {
    const result = spawnSync("npx", ["tsx", "src/cli/index.ts", "run", "--stdio", "python3 examples/stdio-ledger.py", "--budget", "4", "--seed", "2", "--json"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    expect([0, 1]).toContain(result.status);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.systemId).toBe("stdio-python");
    expect(parsed.sequencesRun).toBe(4);
  }, 40000);
});
