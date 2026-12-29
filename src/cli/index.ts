#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compareCatalogs } from "../engine/compare";
import { getSample, listSamples } from "../engine/catalog";
import { parseCustomInvariants, InvariantError, type CustomInvariant } from "../engine/custom";
import { emitRegressionTest } from "../engine/emit";
import { estimateExposure } from "../engine/exposure";
import { executeSequence } from "../engine/execute";
import { formatMoney } from "../engine/money";
import { runBenchmark } from "../engine/benchmark";
import { toJUnit, toSarif } from "../engine/report";
import { runSearch } from "../engine/search";
import { parseCatalogJson, SpecError } from "../engine/spec";
import { replayTimeline } from "../engine/timeline";
import type { BillingCatalog, BillingSystem, Finding, SearchStrategy } from "../engine/types";
import { CONSTRAINTS } from "../engine/types";
import { createHttpSystem } from "./http-adapter";
import { closeHttpWorker } from "./sync-http";
import { closeStdioWorker, createStdioSystem } from "./stdio-adapter";
import { runHeldOutBenchmark } from "../engine/heldout";
import { replayHistory, HistoryError } from "../engine/history";

function usage(): string {
  return `LedgerProbe — search billing sequences for money-losing invariant failures

Usage:
  ledgerprobe systems
  ledgerprobe run --system <id> [--seed 1] [--budget 240] [--strategy guided|random] [--constraint <id>] [--invariants file.json] [--junit out.xml] [--sarif out.sarif] [--json]
  ledgerprobe run --spec <file.json> [--seed 1] [--budget 240] [--json]
  ledgerprobe run --adapter <file.mjs> [--invariants file.json] [--seed 1] [--budget 240] [--json]
  ledgerprobe run --http <url> [--invariants file.json] [--seed 1] [--budget 40] [--json]
  ledgerprobe run --stdio <command> [--seed 1] [--budget 24] [--json]
  ledgerprobe benchmark --system <id> [--seed 11] [--budget 48] [--json]
  ledgerprobe benchmark --held-out [--seed 11] [--budget 36] [--json]
  ledgerprobe replay-history --system <id> --file events.json [--json]
  ledgerprobe compare --a <id|spec.json> --b <id|spec.json> [--seed 7] [--json]
  ledgerprobe replay --finding <finding.json>
  ledgerprobe expose --finding <finding.json> [--customers 10000] [--trials 80]
  ledgerprobe emit-test --finding <finding.json> --out <file.test.ts>

Constraints: ${CONSTRAINTS.join(", ")}

Exit codes: 0 clean, 1 findings, 2 usage or input error.
Adapters and --http run only in this CLI, on your machine. The hosted app never loads them and never calls a URL.`;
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
  if (!probe?.catalog || typeof probe.apply !== "function" || typeof probe.snapshot !== "function" || typeof probe.reset !== "function") {
    throw new Error("createSystem() must return catalog, apply, snapshot, and reset");
  }
  return {
    catalog: probe.catalog,
    factory: () => mod.createSystem() as BillingSystem,
  };
}

async function loadInvariants(): Promise<CustomInvariant[]> {
  const file = arg("--invariants");
  if (!file) return [];
  const text = await readFile(file, "utf8");
  if (text.length > 32_000) throw new InvariantError("Invariant file is larger than 32 KB.");
  return parseCustomInvariants(JSON.parse(text));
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
    const strategy = (arg("--strategy") ?? "guided") as SearchStrategy;
    const constraints = args("--constraint");
    if (!Number.isInteger(seed) || !Number.isInteger(budget) || budget < 1 || budget > 5000) {
      console.error("seed and budget must be integers, budget 1..5000");
      return 2;
    }
    if (strategy !== "guided" && strategy !== "random") {
      console.error("strategy must be guided or random");
      return 2;
    }
    let catalog: BillingCatalog;
    let factory: (() => BillingSystem) | undefined;
    const adapter = arg("--adapter");
    const http = arg("--http");
    const stdio = arg("--stdio");
    const spec = arg("--spec");
    const system = arg("--system");
    if (stdio) {
      const remote = createStdioSystem(stdio);
      catalog = remote.catalog;
      factory = () => createStdioSystem(stdio);
    } else if (http) {
      const remote = createHttpSystem(http);
      catalog = remote.catalog;
      factory = () => createHttpSystem(http);
    } else if (adapter) {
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
      console.error("run requires --system, --spec, --adapter, --http, or --stdio");
      return 2;
    }

    const customInvariants = await loadInvariants();
    const result = runSearch(catalog, { seed, budget, constraints, strategy, customInvariants }, { systemFactory: factory });
    if (has("--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${result.systemName}: ${result.sequencesRun} sequences, seed ${result.seed}, ${result.strategy}, ${result.durationMs} ms`);
      if (result.clean) console.log("No invariant failed.");
      for (const group of result.groups ?? []) {
        console.log(`\n${group.invariant}  ${group.findingIds.length} finding(s)  ${formatMoney(group.impactMinor, group.currency)}`);
        console.log(group.rootCause);
      }
      for (const finding of result.findings) {
        console.log(`\n${finding.invariant}  impact ${formatMoney(finding.impactMinor, finding.currency)}`);
        console.log(finding.explanation);
        console.log(`shrunk ${finding.originalLength} -> ${finding.shrunk.length} events`);
      }
    }
    const out = arg("--out");
    if (out) await writeFile(out, JSON.stringify(result, null, 2));
    const junit = arg("--junit");
    if (junit) await writeFile(junit, toJUnit(result));
    const sarif = arg("--sarif");
    if (sarif) await writeFile(sarif, toSarif(result));
    return result.clean ? 0 : 1;
  }

  if (cmd === "benchmark" && has("--held-out")) {
    const report = runHeldOutBenchmark({
      seed: Number(arg("--seed") ?? "11"),
      budget: Number(arg("--budget") ?? "36"),
    });
    if (has("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`held-out mutants: guided versus random, seed ${report.seed}, budget ${report.budget}`);
      for (const item of report.cases) {
        console.log(`${item.mutant}\t${item.invariant}\tguided median ${item.guidedMedian ?? "miss"}\trandom median ${item.randomMedian ?? "miss"}`);
      }
      console.log(`guided faster ${report.guidedWins}, random faster ${report.randomWins}, ties ${report.ties}`);
      console.log(report.note);
    }
    return 0;
  }

  if (cmd === "benchmark") {
    const system = arg("--system") ?? "northstar";
    const catalog = getSample(system);
    if (!catalog) {
      console.error(`Unknown system ${system}`);
      return 2;
    }
    const report = runBenchmark(catalog, {
      seed: Number(arg("--seed") ?? "11"),
      budget: Number(arg("--budget") ?? "48"),
    });
    if (has("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`${report.systemId}: guided versus random, seed ${report.seed}, budget ${report.budget}`);
      for (const item of report.cases) {
        console.log(`${item.invariant}\tguided median ${item.guidedMedian ?? "miss"}\trandom median ${item.randomMedian ?? "miss"}`);
      }
      console.log(report.guidedFaster ? "Guided search found each seeded bug in fewer sequences." : "Guided search was not faster on every seeded bug in this run.");
      console.log(report.note);
    }
    return report.guidedFaster ? 0 : 1;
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
      console.log(`total cash delta ${formatMoney(report.totalDeltaMinor, report.currency as "USD" | "EUR" | "JPY")}`);
      console.log(`only ${report.systemA}: ${report.onlyA.join(", ") || "none"}`);
      console.log(`only ${report.systemB}: ${report.onlyB.join(", ") || "none"}`);
    }
    return report.differing > 0 || report.onlyA.length > 0 || report.onlyB.length > 0 ? 1 : 0;
  }

  if (cmd === "replay-history") {
    const file = arg("--file");
    const system = arg("--system") ?? "clearwater";
    if (!file) {
      console.error("replay-history requires --file");
      return 2;
    }
    const catalog = getSample(system);
    if (!catalog) {
      console.error(`Unknown system ${system}`);
      return 2;
    }
    const report = replayHistory(catalog, JSON.parse(await readFile(file, "utf8")));
    if (has("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`anonymized ${report.anonymized.length} events; removed ${report.removedFields.join(", ") || "no identifying fields"}`);
      if (report.clean) console.log("No invariant failed.");
      for (const violation of report.violations) console.log(`${violation.invariant}: ${violation.detail}`);
    }
    return report.clean ? 0 : 1;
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
      console.log(`${String(step.index).padStart(2, " ")}  ${step.label}  cash ${formatMoney(step.cashCollectedMinor, finding.currency)}${flag}`);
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
    const fixed = estimateExposure(catalog, finding, {
      customerCount: Number(arg("--customers") ?? "10000"),
      trials: Number(arg("--trials") ?? "80"),
      seed: finding.seed,
    });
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
  (code) => {
    closeHttpWorker();
    closeStdioWorker();
    process.exit(code);
  },
  (error: unknown) => {
    closeHttpWorker();
    closeStdioWorker();
    const message = error instanceof SpecError || error instanceof InvariantError || error instanceof HistoryError || error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(2);
  },
);
