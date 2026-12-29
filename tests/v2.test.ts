import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createSystem, subscriptionEngineCatalog } from "../src/adapters/subscription-engine";
import { runBenchmark } from "../src/engine/benchmark";
import { getSample } from "../src/engine/catalog";
import { parseCustomInvariants, InvariantError } from "../src/engine/custom";
import { differentialReplay } from "../src/engine/differential";
import { executeSequence } from "../src/engine/execute";
import { formatMoney } from "../src/engine/money";
import { toJUnit, toSarif } from "../src/engine/report";
import { runSearch } from "../src/engine/search";
import { rejectRemoteFields } from "../src/server/limits";

describe("money and reports", () => {
  it("formats minor units with thousands separators", () => {
    expect(formatMoney(123456789, "USD")).toBe("USD 1,234,567.89");
    expect(formatMoney(-500, "JPY")).toBe("-JPY 500");
  });

  it("writes JUnit and SARIF for a finding", () => {
    const result = runSearch(getSample("northstar")!, { seed: 11, budget: 24, constraints: ["mid_cycle_upgrade"] });
    expect(result.findings.length).toBeGreaterThan(0);
    const junit = toJUnit(result);
    const sarif = JSON.parse(toSarif(result));
    expect(junit).toContain("<failure");
    expect(junit).toContain("USD");
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].results.length).toBe(result.findings.length);
    expect(result.findings[0]!.explanation).toMatch(/USD \d/);
  });
});

describe("custom invariants and differential replay", () => {
  it("rejects an invariant that is not a predicate document", () => {
    expect(() => parseCustomInvariants({ invariants: [{ id: "x" }] })).toThrow(InvariantError);
  });

  it("fails a custom invariant when the predicate does not hold", () => {
    const invariants = parseCustomInvariants({
      invariants: [{
        id: "must_have_customer",
        title: "A signup creates a customer",
        direction: "books_unbalanced",
        require: { path: "customer.id", eq: "nobody" },
      }],
    });
    const catalog = getSample("clearwater")!;
    const sequence = [
      { type: "signup" as const, at: Date.parse("2024-02-01T00:00:00Z"), timezone: "UTC", currency: "USD" as const },
      { type: "subscribe" as const, at: Date.parse("2024-02-01T00:00:00Z"), planId: "starter" },
    ];
    const execution = executeSequence(catalog, sequence, undefined, invariants);
    expect(execution.violations.some((item) => item.invariant === "must_have_customer")).toBe(true);
  });

  it("shows the first cash divergence against the intended rules", () => {
    const catalog = getSample("northstar")!;
    const search = runSearch(catalog, { seed: 11, budget: 20, constraints: ["mid_cycle_upgrade"] });
    const finding = search.findings.find((item) => item.invariant === "proration_matches_policy");
    expect(finding).toBeTruthy();
    const report = differentialReplay(catalog, finding!.shrunk);
    expect(report.steps.length).toBe(finding!.shrunk.length);
    expect(report.firstDivergence).not.toBeNull();
  });
});

describe("guided search", () => {
  it("finds Northstar seeded bugs in fewer median sequences than random search", () => {
    const report = runBenchmark(getSample("northstar")!, { seed: 11, budget: 36 });
    expect(report.cases.length).toBeGreaterThan(0);
    expect(report.guidedFaster).toBe(true);
    for (const item of report.cases) {
      expect(item.guidedMedian).not.toBeNull();
      if (item.randomMedian != null) expect(item.guidedMedian!).toBeLessThan(item.randomMedian);
    }
  });

  it("groups findings by root cause", () => {
    const result = runSearch(getSample("stackcart")!, { seed: 4, budget: 40 });
    expect(result.groups?.length).toBeGreaterThan(0);
    expect(result.findings.every((finding) => finding.fingerprint && finding.rootCause)).toBe(true);
  });
});

describe("real library adapter", () => {
  it("keeps the subscription-engine adapter ledger balanced on a renewal", () => {
    const system = createSystem();
    system.reset();
    const start = Date.parse("2024-01-31T16:00:00Z");
    system.apply({ type: "signup", at: start, timezone: "UTC", currency: "USD" });
    system.apply({ type: "subscribe", at: start, planId: "starter" });
    system.apply({ type: "pay", at: start, idempotencyKey: "p1" });
    system.apply({ type: "advance", at: Date.parse("2024-03-05T16:00:00Z") });
    const snap = system.snapshot();
    const signed = Object.values(snap.balances).reduce((sum, value) => sum + value, 0);
    expect(signed).toBe(0);
    expect(snap.invoices.length).toBeGreaterThan(1);
    expect(subscriptionEngineCatalog().sample).toBe(false);
  });

  it("checks a custom period invariant against the local adapter", () => {
    const invariants = parseCustomInvariants(JSON.parse(readFileSync("examples/invariants/renewal-period.json", "utf8")));
    const result = runSearch(subscriptionEngineCatalog(), {
      seed: 3,
      budget: 16,
      customInvariants: invariants,
    }, { systemFactory: () => createSystem() });
    expect(result.sequencesRun).toBe(16);
    expect(result.strategy).toBe("guided");
  });
});

describe("hosted limits and CLI reports", () => {
  it("rejects a hosted request that names an HTTP target", () => {
    expect(rejectRemoteFields({ http: "http://127.0.0.1:9" })).toMatch(/does not call/);
    expect(rejectRemoteFields({ spec: { endpoint: "https://example.com" } })).toMatch(/does not call/);
  });

  it("writes CI reports from the CLI", () => {
    const result = spawnSync("npx", ["tsx", "src/cli/index.ts", "run", "--system", "northstar", "--seed", "11", "--budget", "20", "--constraint", "mid_cycle_upgrade", "--junit", "/tmp/ledgerprobe-junit.xml", "--sarif", "/tmp/ledgerprobe.sarif"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    expect(result.status).toBe(1);
    expect(readFileSync("/tmp/ledgerprobe-junit.xml", "utf8")).toContain("<testsuite");
    expect(readFileSync("/tmp/ledgerprobe.sarif", "utf8")).toContain("LedgerProbe");
  });
});

describe("HTTP adapter", () => {
  it("searches a local HTTP billing server", async () => {
    const port = 8794;
    const child = spawn("npx", ["tsx", "examples/http-billing-server.mjs"], {
      cwd: process.cwd(),
      env: { ...process.env, LEDGERPROBE_HTTP_PORT: String(port) },
      stdio: "ignore",
    });
    try {
      const started = Date.now();
      let ready = false;
      while (Date.now() - started < 15000) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/catalog`);
          if (response.ok) {
            ready = true;
            break;
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
      expect(ready).toBe(true);
      const result = spawnSync("npx", ["tsx", "src/cli/index.ts", "run", "--http", `http://127.0.0.1:${port}`, "--budget", "8", "--seed", "2", "--json"], {
        encoding: "utf8",
        cwd: process.cwd(),
      });
      expect([0, 1]).toContain(result.status);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.systemId).toBe("subscription-engine");
      expect(parsed.sequencesRun).toBe(8);
    } finally {
      child.kill("SIGTERM");
    }
  }, 40000);
});
