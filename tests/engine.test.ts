import { describe, expect, it } from "vitest";
import { getSample, SAMPLE_SYSTEMS } from "../src/engine/catalog";
import { compareCatalogs } from "../src/engine/compare";
import { emitRegressionTest } from "../src/engine/emit";
import { estimateExposure } from "../src/engine/exposure";
import { executeSequence } from "../src/engine/execute";
import { runSearch } from "../src/engine/search";
import { parseCatalogJson, SpecError } from "../src/engine/spec";
import { readFileSync } from "node:fs";

describe("sample ledgers", () => {
  it("labels every built-in ledger as sample data", () => {
    expect(SAMPLE_SYSTEMS.every((s) => s.sample)).toBe(true);
  });

  it("finds no invariant failure on the Clearwater reference", () => {
    const result = runSearch(getSample("clearwater")!, { seed: 11, budget: 90, maxEvents: 18 });
    expect(result.findings).toEqual([]);
    expect(result.clean).toBe(true);
  });

  it("finds the Northstar proration bug and shrinks it", () => {
    const result = runSearch(getSample("northstar")!, {
      seed: 11,
      budget: 80,
      maxEvents: 18,
      constraints: ["mid_cycle_upgrade"],
    });
    const finding = result.findings.find((f) => f.invariant === "proration_matches_policy");
    expect(finding).toBeTruthy();
    expect(finding!.shrunk.length).toBeLessThan(finding!.originalLength);
    expect(finding!.replayMatched).toBe(true);
    expect(finding!.impactMinor).toBeGreaterThan(0);
    const replay = executeSequence(getSample("northstar")!, finding!.shrunk);
    expect(replay.violations.some((v) => v.invariant === "proration_matches_policy")).toBe(true);
  });

  it("finds Stackcart discount and refund failures", () => {
    const result = runSearch(getSample("stackcart")!, { seed: 4, budget: 100, maxEvents: 18 });
    const ids = result.findings.map((f) => f.invariant);
    expect(ids).toContain("discount_cap");
    expect(ids).toContain("refund_cap");
  });

  it("finds Meterline usage failures", () => {
    const result = runSearch(getSample("meterline")!, {
      seed: 8,
      budget: 90,
      maxEvents: 18,
      constraints: ["usage_boundary"],
    });
    const ids = result.findings.map((f) => f.invariant);
    expect(ids.some((id) => id === "usage_tier_price" || id === "usage_period_reset")).toBe(true);
  });

  it("finds Hookledger duplicate payment application", () => {
    const result = runSearch(getSample("hookledger")!, {
      seed: 2,
      budget: 70,
      maxEvents: 16,
      constraints: ["duplicate_webhook"],
    });
    expect(result.findings.some((f) => f.invariant === "payment_idempotent" || f.invariant === "payment_cap")).toBe(true);
  });

  it("finds Globrate no-op split drift", () => {
    const result = runSearch(getSample("globrate")!, {
      seed: 5,
      budget: 60,
      maxEvents: 16,
      constraints: ["noop_split"],
    });
    expect(result.findings.some((f) => f.invariant === "noop_split_stable")).toBe(true);
  });
});

describe("spec, compare, exposure, emit", () => {
  it("rejects a specification that tries to name a remote endpoint", () => {
    expect(() => parseCatalogJson(JSON.stringify({ url: "https://example.com", plans: [] }))).toThrow(SpecError);
  });

  it("runs an uploaded specification through the same engine", () => {
    const spec = parseCatalogJson(readFileSync("examples/specs/stacked-coupons.json", "utf8"));
    const result = runSearch(spec, { seed: 3, budget: 80, maxEvents: 18, constraints: ["stacked_coupons"] });
    expect(result.findings.some((f) => f.invariant === "discount_cap" || f.invariant === "invoice_non_negative")).toBe(true);
  });

  it("compares Clearwater with Northstar on the same journeys", () => {
    const report = compareCatalogs(getSample("clearwater")!, getSample("northstar")!, {
      seed: 7,
      journeys: 12,
      budget: 40,
    });
    expect(report.journeys).toBe(12);
    expect(report.differing).toBeGreaterThan(0);
    expect(report.onlyB.length + report.searchB.findings.length).toBeGreaterThan(0);
  });

  it("estimates exposure from generated journeys", () => {
    const catalog = getSample("northstar")!;
    const search = runSearch(catalog, { seed: 11, budget: 50, constraints: ["mid_cycle_upgrade"] });
    const finding = search.findings[0]!;
    const report = estimateExposure(catalog, finding, { trials: 24, customerCount: 1000, seed: 11 });
    expect(report.trials).toBe(24);
    expect(report.hits).toBeGreaterThan(0);
    expect(report.expectedMonthlyMinor).toBeGreaterThan(0);
  });

  it("emits a regression test that names the invariant", () => {
    const catalog = getSample("hookledger")!;
    const search = runSearch(catalog, { seed: 2, budget: 40, constraints: ["duplicate_webhook"] });
    const source = emitRegressionTest(search.findings[0]!);
    expect(source).toContain(search.findings[0]!.invariant);
    expect(source).toContain("holds after the shrunk customer sequence");
  });
});
