#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compareCatalogs } from "../engine/compare";
import { getSample, listSamples } from "../engine/catalog";
import { emitRegressionTest } from "../engine/emit";
import { estimateExposure } from "../engine/exposure";
import { executeSequence } from "../engine/execute";
import { runSearch } from "../engine/search";
import { parseCatalogJson, SpecError } from "../engine/spec";
import { replayTimeline } from "../engine/timeline";
import type { BillingCatalog, BillingSystem, Finding } from "../engine/types";
import { CONSTRAINTS } from "../engine/types";

function usage(): string {
  return `LedgerProbe — search billing sequences for money-losing invariant failures

Usage:
  ledgerprobe systems
  ledgerprobe run --system <id> [--seed 1] [--budget 240] [--constraint <id>] [--json]
  ledgerprobe run --spec <file.json> [--seed 1] [--budget 240] [--json]
  ledgerprobe run --adapter <file.mjs> [--seed 1] [--budget 240] [--json]
  ledgerprobe compare --a <id|spec.json> --b <id|spec.json> [--seed 7] [--json]
  ledgerprobe replay --finding <finding.json>
  ledgerprobe expose --finding <finding.json> [--customers 10000] [--trials 80]
  ledgerprobe emit-test --finding <finding.json> --out <file.test.ts>

Constraints: ${CONSTRAINTS.join(", ")}

Exit codes: 0 clean, 1 findings, 2 usage or input error.
Adapters run only in this CLI, on your machine. The hosted app never loads them.`;
}

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function args(flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === flag && process.argv[i + 1]) out.push(process.argv[i + 1]!);
  }
  return out;
}

function has(flag: string): boolean {
  return process.argv.includes(flag);
}

async function loadCatalog(idOrPath: string): Promise<BillingCatalog> {
  const sample = getSample(idOrPath);
  if (sample) return sample;
  const text = await readFile(idOrPath, "utf8");
  return parseCatalogJson(text);
}

async function loadAdapter(adapterPath: string): Promise<{ catalog: BillingCatalog; factory: () => BillingSystem }> {
  const resolved = path.resolve(adapterPath);
  const mod = await import(pathToFileURL(resolved).href);
  if (typeof mod.createSystem !== "function") {
    throw new Error("Adapter must export createSystem()");
  }
  const probe = mod.createSystem() as BillingSystem;
  if (!probe?.catalog || typeof probe.apply !== "function" || typeof probe.snapshot !== "function") {
    throw new Error("createSystem() must return catalog, apply, snapshot, and reset");
  }
  return {
    catalog: probe.catalog,
    factory: () => mod.createSystem() as BillingSystem,
  };
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(usage());
    return cmd ? 0 : 2;
  }

  if (cmd === "systems") {
    for (const system of listSamples()) {
      console.log(`${system.id}\t${system.name}\t${system.summary}`);
    }
    return 0;
  }

  if (cmd === "run") {
    const seed = Number(arg("--seed") ?? "1");
    const budget = Number(arg("--budget") ?? "240");
    const constraints = args("--constraint");
    if (!Number.isInteger(seed) || !Number.isInteger(budget) || budget < 1 || budget > 5000) {
      console.error("seed and budget must be integers, budget 1..5000");
      return 2;
    }
    let catalog: BillingCatalog;
    let factory: (() => BillingSystem) | undefined;
    const adapter = arg("--adapter");
    const spec = arg("--spec");
    const system = arg("--system");
    if (adapter) {
      const loaded = await loadAdapter(adapter);
      catalog = loaded.catalog;
      factory = loaded.factory;
    } else if (spec) {
      catalog = await loadCatalog(spec);
    } else if (system) {
      const found = getSample(system);
      if (!found) {
        console.error(`Unknown system ${system}`);
        return 2;
      }
      catalog = found;
    } else {
      console.error("run requires --system, --spec, or --adapter");
      return 2;
    }

    const result = runSearch(catalog, { seed, budget, constraints }, { systemFactory: factory });
    if (has("--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${result.systemName}: ${result.sequencesRun} sequences, seed ${result.seed}, ${result.durationMs} ms`);
      if (result.clean) console.log("No invariant failed.");
      for (const finding of result.findings) {
        console.log(`\n${finding.invariant}  impact ${finding.impactMinor} ${finding.currency}`);
        console.log(finding.explanation);
        console.log(`shrunk ${finding.originalLength} -> ${finding.shrunk.length} events`);
      }
    }
    const out = arg("--out");
    if (out) await writeFile(out, JSON.stringify(result, null, 2));
    return result.clean ? 0 : 1;
  }

  if (cmd === "compare") {
    const a = arg("--a");
    const b = arg("--b");
    if (!a || !b) {
      console.error("compare requires --a and --b");
      return 2;
    }
    const report = compareCatalogs(await loadCatalog(a), await loadCatalog(b), {
      seed: Number(arg("--seed") ?? "7"),
      journeys: Number(arg("--journeys") ?? "40"),
      budget: Number(arg("--budget") ?? "120"),
    });
    if (has("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`${report.systemA} vs ${report.systemB}: ${report.differing}/${report.journeys} journeys differ`);
      console.log(`total cash delta ${report.totalDeltaMinor} ${report.currency} minor units`);
      console.log(`only ${report.systemA}: ${report.onlyA.join(", ") || "none"}`);
      console.log(`only ${report.systemB}: ${report.onlyB.join(", ") || "none"}`);
    }
    return report.differing > 0 || report.onlyA.length > 0 || report.onlyB.length > 0 ? 1 : 0;
  }

  if (cmd === "replay") {
    const file = arg("--finding");
    if (!file) {
      console.error("replay requires --finding");
      return 2;
    }
    const finding = JSON.parse(await readFile(file, "utf8")) as Finding;
    const catalog = getSample(finding.systemId);
    if (!catalog) {
      console.error("replay currently resolves sample systems by finding.systemId");
      return 2;
    }
    const steps = replayTimeline(catalog, finding.shrunk);
    for (const step of steps) {
      const flag = step.violations.length ? `  FAIL ${step.violations[0]!.invariant}` : "";
      console.log(`${String(step.index).padStart(2, " ")}  ${step.label}  cash ${step.cashCollectedMinor}${flag}`);
    }
    const last = executeSequence(catalog, finding.shrunk);
    return last.violation ? 1 : 0;
  }

  if (cmd === "expose") {
    const file = arg("--finding");
    if (!file) {
      console.error("expose requires --finding");
      return 2;
    }
    const finding = JSON.parse(await readFile(file, "utf8")) as Finding;
    const catalog = getSample(finding.systemId);
    if (!catalog) {
      console.error("unknown system on finding");
      return 2;
    }
    const report = estimateExposure(catalog, finding, {
      customers: Number(arg("--customers") ?? "10000"),
      trials: Number(arg("--trials") ?? "80"),
      seed: finding.seed,
    } as { customerCount?: number; trials?: number; seed?: number });
    // estimateExposure expects customerCount
    const fixed = estimateExposure(catalog, finding, {
      customerCount: Number(arg("--customers") ?? "10000"),
      trials: Number(arg("--trials") ?? "80"),
      seed: finding.seed,
    });
    void report;
    console.log(JSON.stringify(fixed, null, 2));
    return 0;
  }

  if (cmd === "emit-test") {
    const file = arg("--finding");
    const out = arg("--out");
    if (!file || !out) {
      console.error("emit-test requires --finding and --out");
      return 2;
    }
    const finding = JSON.parse(await readFile(file, "utf8")) as Finding;
    await writeFile(out, emitRegressionTest(finding, { adapterPath: arg("--adapter") }));
    console.log(`wrote ${out}`);
    return 0;
  }

  console.error(usage());
  return 2;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof SpecError || error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(2);
  },
);
