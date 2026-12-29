"use client";

import { useEffect, useMemo, useState } from "react";
import { readableDetail } from "../src/engine/explain";
import { CONSTRAINTS, type Finding, type SearchResult } from "../src/engine/types";

type View = "search" | "compare" | "spec" | "history" | "replay" | "heldout" | "cli";

interface SystemRow {
  id: string;
  name: string;
  summary: string;
  sample: boolean;
}

interface TimelineStep {
  index: number;
  label: string;
  cashCollectedMinor: number;
  creditMinor: number;
  invoiceCount: number;
  invoicedMinor: number;
  dueMinor: number;
  at: number;
  violations: Array<{ invariant: string; detail: string }>;
}

interface RunSummary {
  id: string;
  createdAt: string;
  systemName: string;
  seed: number;
  budget: number;
  findingCount: number;
}

interface DiffRow {
  invariant: string;
  impactA: number | null;
  impactB: number | null;
  currency: string;
  change: string;
}

interface DiffStep {
  index: number;
  label: string;
  targetDueMinor: number;
  referenceDueMinor: number;
  dueDeltaMinor: number;
  targetFailed: string | null;
}

const DEFAULT_SPEC = `{
  "id": "uploaded-spec",
  "name": "Uploaded coupon rules",
  "summary": "Example specification. Not production data.",
  "settlementCurrency": "USD",
  "fxToCustomer": "1",
  "plans": [
    { "id": "starter", "name": "Starter", "priceMinor": 2000, "interval": "month" },
    { "id": "growth", "name": "Growth", "priceMinor": 4900, "interval": "month" }
  ],
  "coupons": [
    { "code": "STACK60", "kind": "percent", "value": 60, "duration": "forever" },
    { "code": "SAVE20", "kind": "percent", "value": 20, "duration": "forever" },
    { "code": "TENOFF", "kind": "amount", "value": 1000, "duration": "forever" }
  ],
  "usageTiers": [
    { "from": 1, "to": 100, "unitPriceMinor": 10 },
    { "from": 101, "to": null, "unitPriceMinor": 7 }
  ],
  "intended": { "couponStacking": "sequential", "capDiscountAtSubtotal": true },
  "rules": { "couponStacking": "independent", "capDiscountAtSubtotal": false }
}`;

const DEFAULT_INVARIANTS = `{
  "invariants": [
    {
      "id": "credit_stays_non_negative",
      "title": "Customer credit does not go negative",
      "direction": "customer_overcharged",
      "require": { "path": "customer.creditMinor", "gte": 0 },
      "impactPath": "customer.creditMinor"
    }
  ]
}`;

function money(amount: number, currency = "USD"): string {
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);
  if (currency === "JPY") return `${sign}${currency} ${abs.toLocaleString("en-US")}`;
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}${currency} ${whole}.${frac}`;
}

function clock(ms: number, timeZone: string): string {
  if (!ms) return "—";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

export function Workspace() {
  const [view, setView] = useState<View>("search");
  const [systems, setSystems] = useState<SystemRow[]>([]);
  const [systemId, setSystemId] = useState("northstar");
  const [seed, setSeed] = useState(11);
  const [budget, setBudget] = useState(160);
  const [strategy, setStrategy] = useState<"guided" | "random">("guided");
  const [constraints, setConstraints] = useState<string[]>([]);
  const [status, setStatus] = useState("No search has been run.");
  const [statusKind, setStatusKind] = useState<"idle" | "error" | "ok">("idle");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [selected, setSelected] = useState(0);
  const [timeline, setTimeline] = useState<TimelineStep[] | null>(null);
  const [differential, setDifferential] = useState<DiffStep[] | null>(null);
  const [exposure, setExposure] = useState<string | null>(null);
  const [specText, setSpecText] = useState(DEFAULT_SPEC);
  const [invariantText, setInvariantText] = useState(DEFAULT_INVARIANTS);
  const [useSpec, setUseSpec] = useState(false);
  const [useInvariants, setUseInvariants] = useState(false);
  const [runSpec, setRunSpec] = useState<unknown>(null);
  const [compareA, setCompareA] = useState("clearwater");
  const [compareB, setCompareB] = useState("northstar");
  const [compareText, setCompareText] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [diffA, setDiffA] = useState("");
  const [diffB, setDiffB] = useState("");
  const [diffRows, setDiffRows] = useState<DiffRow[] | null>(null);
  const [help, setHelp] = useState(false);
  const [waterfall, setWaterfall] = useState<Array<{ id: string; kind: string; subtotalMinor: number; discountMinor: number; taxMinor: number; prepaidAppliedMinor: number; dueMinor: number }> | null>(null);
  const [historyText, setHistoryText] = useState(`[
  { "type": "signup", "at": 1705320000000, "timezone": "UTC", "currency": "USD", "email": "person@example.com", "name": "Sample Person" },
  { "type": "subscribe", "at": 1705320000000, "planId": "starter", "couponCodes": ["HALF"] },
  { "type": "pay", "at": 1705320000000, "idempotencyKey": "hist_pay" }
]`);
  const [replaySystem, setReplaySystem] = useState("taxharbor");
  const [historyReport, setHistoryView] = useState<{
    removedFields: string[];
    clean: boolean;
    violations: Array<{ invariant: string; detail: string; impactMinor: number; currency: string }>;
  } | null>(null);
  const [heldOut, setHeldOut] = useState<{
    guidedWins: number;
    randomWins: number;
    ties: number;
    budget: number;
    cases: Array<{ mutant: string; invariant: string; guidedMedian: number | null; randomMedian: number | null }>;
    note: string;
  } | null>(null);

  useEffect(() => {
    fetch("/api/systems")
      .then(async (res) => {
        if (!res.ok) throw new Error("Could not load sample systems.");
        return res.json();
      })
      .then((data) => setSystems(data.systems))
      .catch((error: Error) => {
        setStatus(error.message);
        setStatusKind("error");
      });
    void refreshHistory();
  }, []);

  const finding: Finding | null = result?.findings[selected] ?? null;

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
      if (event.key === "?") setHelp((v) => !v);
      if (event.key === "r" && view === "search") void runSearch();
      if (event.key === "j" && result) setSelected((i) => Math.min(result.findings.length - 1, i + 1));
      if (event.key === "k" && result) setSelected((i) => Math.max(0, i - 1));
      if (event.key === "e" && finding) void exportTest(finding);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    if (!finding) {
      setTimeline(null);
      setDifferential(null);
      return;
    }
    let cancelled = false;
    const payload = {
      systemId: runSpec ? undefined : finding.systemId,
      spec: runSpec ?? undefined,
      sequence: finding.shrunk,
    };
    fetch("/api/replay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Replay failed.");
        if (!cancelled) setTimeline(data.steps);
      })
      .catch((error: Error) => {
        if (!cancelled) {
          setStatus(error.message);
          setStatusKind("error");
        }
      });
    fetch("/api/waterfall", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Waterfall failed.");
        if (!cancelled) setWaterfall(data.report.invoices);
      })
      .catch(() => {
        if (!cancelled) setWaterfall(null);
      });
    fetch("/api/differential", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Differential replay failed.");
        if (!cancelled) setDifferential(data.report.steps);
      })
      .catch(() => {
        if (!cancelled) setDifferential(null);
      });
    return () => {
      cancelled = true;
    };
  }, [finding, runSpec]);

  const selectedSystem = useMemo(() => systems.find((s) => s.id === systemId), [systems, systemId]);

  async function replayHistory() {
    setBusy(true);
    try {
      const res = await fetch("/api/history", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ systemId: replaySystem, history: JSON.parse(historyText) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "History replay failed.");
      setHistoryView(data.report);
      setStatus(data.report.clean ? "Historical replay found no invariant failure." : "Historical replay found an invariant failure.");
      setStatusKind("ok");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "History replay failed.");
      setStatusKind("error");
    } finally {
      setBusy(false);
    }
  }

  async function runHeldOut() {
    setBusy(true);
    try {
      const res = await fetch("/api/heldout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ budget: 24 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Held-out benchmark failed.");
      setHeldOut(data.report);
      setStatus("Held-out benchmark finished.");
      setStatusKind("ok");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Held-out benchmark failed.");
      setStatusKind("error");
    } finally {
      setBusy(false);
    }
  }

  async function refreshHistory() {
    const res = await fetch("/api/runs");
    if (!res.ok) return;
    const data = await res.json();
    setRuns(data.runs ?? []);
  }

  async function runSearch() {
    setBusy(true);
    setExposure(null);
    setStatus("Running the search engine…");
    setStatusKind("idle");
    try {
      const spec = useSpec ? JSON.parse(specText) : undefined;
      const invariants = useInvariants ? JSON.parse(invariantText) : undefined;
      setRunSpec(spec ?? null);
      setResult(null);
      setTimeline(null);
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemId: useSpec ? undefined : systemId,
          spec,
          invariants,
          seed,
          budget,
          maxEvents: 20,
          constraints,
          strategy,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Search failed.");
      setResult(data.result);
      setSelected(0);
      void refreshHistory();
      if (data.result.clean) {
        setStatus(`No invariant failed in ${data.result.sequencesRun} sequences. That is not a proof of correctness.`);
        setStatusKind("ok");
      } else {
        const groups = data.result.groups?.length ?? data.result.findings.length;
        setStatus(`${data.result.findings.length} findings in ${groups} root-cause groups, ${data.result.sequencesRun} sequences, ${data.result.durationMs} ms.`);
        setStatusKind("ok");
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Search failed.");
      setStatusKind("error");
    } finally {
      setBusy(false);
    }
  }

  async function exportTest(item: Finding) {
    const res = await fetch("/api/emit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ finding: item }),
    });
    if (!res.ok) {
      const data = await res.json();
      setStatus(data.error ?? "Could not export the test.");
      setStatusKind("error");
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${item.systemId}-${item.invariant}.test.ts`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function runExposure() {
    if (!finding) return;
    setBusy(true);
    setStatus("Estimating exposure from seeded customer journeys…");
    try {
      const res = await fetch("/api/exposure", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ finding, spec: runSpec ?? undefined, trials: 60, customerCount: 10000 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Exposure failed.");
      const r = data.report;
      setExposure(
        `${r.hits} of ${r.trials} journeys hit ${r.invariant}. Hit rate ${(r.hitRate * 100).toFixed(1)}% (95% interval ${(r.hitRateLow * 100).toFixed(1)}–${(r.hitRateHigh * 100).toFixed(1)}%). For ${r.customerCount.toLocaleString()} customers, expected monthly impact is ${money(r.expectedMonthlyMinor, r.currency)} (range ${money(r.expectedMonthlyLowMinor, r.currency)} to ${money(r.expectedMonthlyHighMinor, r.currency)}). ${r.note}`,
      );
      setStatus("Exposure estimate finished.");
      setStatusKind("ok");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Exposure failed.");
      setStatusKind("error");
    } finally {
      setBusy(false);
    }
  }

  async function runCompare() {
    setBusy(true);
    setCompareText(null);
    setStatus("Comparing the two ledgers on the same journeys…");
    try {
      const res = await fetch("/api/compare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ systemA: compareA, systemB: compareB, seed, journeys: 30 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Compare failed.");
      setCompareText(JSON.stringify({
        differing: data.report.differing,
        journeys: data.report.journeys,
        totalDeltaMinor: data.report.totalDeltaMinor,
        medianDeltaMinor: data.report.medianDeltaMinor,
        maxAbsDeltaMinor: data.report.maxAbsDeltaMinor,
        onlyA: data.report.onlyA,
        onlyB: data.report.onlyB,
        rows: data.report.deltas,
      }));
      setStatus(`${data.report.differing} of ${data.report.journeys} journeys collected a different cash amount.`);
      setStatusKind("ok");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Compare failed.");
      setStatusKind("error");
    } finally {
      setBusy(false);
    }
  }

  async function openRun(id: string) {
    const res = await fetch(`/api/runs/${id}`);
    const data = await res.json();
    if (!res.ok) {
      setStatus(data.error ?? "Could not open that run.");
      setStatusKind("error");
      return;
    }
    setResult(data.result);
    setSelected(0);
    setRunSpec(null);
    setUseSpec(false);
    setView("search");
    setStatus(`Opened saved run for ${data.result.systemName}.`);
    setStatusKind("ok");
  }

  async function runDiff() {
    const res = await fetch(`/api/diff?a=${encodeURIComponent(diffA)}&b=${encodeURIComponent(diffB)}`);
    const data = await res.json();
    if (!res.ok) {
      setStatus(data.error ?? "Could not diff those runs.");
      setStatusKind("error");
      return;
    }
    setDiffRows(data.diff);
  }

  function downloadFinding() {
    if (!finding) return;
    const blob = new Blob([JSON.stringify(finding, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${finding.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const zone = finding?.shrunk.find((event) => event.timezone)?.timezone ?? "UTC";

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <h1>LedgerProbe</h1>
          <p>Reconciliation search for billing ledgers</p>
        </div>
        <nav className="nav" aria-label="Views">
          {(["search", "compare", "replay", "heldout", "spec", "history", "cli"] as View[]).map((item) => (
            <button key={item} aria-current={view === item ? "page" : undefined} onClick={() => setView(item)}>
              {item === "search" ? "Search" : item === "compare" ? "Compare" : item === "replay" ? "Replay" : item === "heldout" ? "Held-out" : item === "spec" ? "Specification" : item === "history" ? "History" : "CLI"}
            </button>
          ))}
        </nav>
      </header>

      <div className="shell">
        <aside className="rail">
          <h2>Sample ledgers</h2>
          {systems.length === 0 && <p className="status">Loading sample ledgers…</p>}
          {systems.map((system) => (
            <button
              key={system.id}
              className="system"
              aria-pressed={view === "search" && !useSpec && systemId === system.id}
              onClick={() => {
                setSystemId(system.id);
                setUseSpec(false);
                setRunSpec(null);
                setResult(null);
                setTimeline(null);
                setExposure(null);
                setView("search");
                setStatus("No search has been run.");
                setStatusKind("idle");
              }}
            >
              <strong>{system.name}</strong>
              <span>{system.summary}</span>
              <span className="sample-tag">Sample data</span>
            </button>
          ))}
          <p className="help">Built-in ledgers are synthetic fixtures. They are not a customer’s production books.</p>
        </aside>

        <main className="main">
          {(view === "search" || view === "replay" || view === "heldout" || statusKind === "error") && (
            <p className={`status ${statusKind === "error" ? "error" : statusKind === "ok" ? "ok" : ""}`} role="status">
              {busy ? "Working. " : ""}{status}
            </p>
          )}

          {view === "search" && (
            <>
              <div className="toolbar">
                <label className="field">Seed
                  <input type="number" value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
                </label>
                <label className="field">Sequences
                  <input type="number" value={budget} min={1} max={360} onChange={(e) => setBudget(Number(e.target.value))} />
                </label>
                <label className="field">Strategy
                  <select value={strategy} onChange={(e) => setStrategy(e.target.value === "random" ? "random" : "guided")}>
                    <option value="guided">Guided</option>
                    <option value="random">Random</option>
                  </select>
                </label>
                <button className="primary" onClick={() => void runSearch()} disabled={busy}>Run search</button>
                <span className="status">{useSpec ? "Using the uploaded specification" : selectedSystem ? selectedSystem.name : systemId}{useInvariants ? " · custom invariants" : ""}</span>
              </div>

              <div className="constraints" aria-label="Search constraints">
                {CONSTRAINTS.map((id) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={constraints.includes(id)}
                      onChange={(e) => {
                        setConstraints((prev) => (e.target.checked ? [...prev, id] : prev.filter((x) => x !== id)));
                      }}
                    />
                    {id}
                  </label>
                ))}
              </div>

              {!result && !busy && (
                <div className="empty">Choose a sample ledger or a specification, then run a search. Guided search constructs the billing edges first, then mutates sequences that reach new ledger states.</div>
              )}
              {busy && !result && <div className="loading">The engine is applying generated sequences to the selected ledger.</div>}
              {result && result.findings.length === 0 && (
                <div className="empty">No finding in this run. Increase the sequence count or pin a constraint such as month_end or duplicate_webhook.</div>
              )}

              {result && result.groups && result.groups.length > 0 && (
                <p className="explain">{result.groups.map((group) => `${group.invariant}: ${group.rootCause}`).join(" · ")}</p>
              )}

              {result && result.findings.length > 0 && (
                <div className="table-wrap">
                  <table className="findings">
                    <thead>
                      <tr>
                        <th>Invariant</th>
                        <th>Direction</th>
                        <th className="num">Impact</th>
                        <th className="num">Shrunk</th>
                        <th>Replay</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.findings.map((item, index) => (
                        <tr key={item.id} className={`clickable ${index === selected ? "selected" : ""}`} onClick={() => setSelected(index)}>
                          <td>{item.invariant}</td>
                          <td>{item.direction.replaceAll("_", " ")}</td>
                          <td className="num">{money(item.impactMinor, item.currency)}</td>
                          <td className="num">{item.shrunk.length} / {item.originalLength}</td>
                          <td>{item.replayMatched ? "matched" : "diverged"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {finding && (
                <section className="detail">
                  <h3>{finding.title}</h3>
                  <p className="explain">{finding.explanation}</p>
                  {finding.rootCause && <p className="explain">Root cause: {finding.rootCause}</p>}
                  <div className="actions">
                    <button onClick={() => void exportTest(finding)}>Export regression test</button>
                    <button onClick={downloadFinding}>Download finding</button>
                    <button onClick={() => void runExposure()} disabled={busy}>Estimate exposure</button>
                  </div>
                  {exposure && <p className="explain">{exposure}</p>}
                  <h2>Shrunk sequence</h2>
                  {!timeline && <div className="loading">Replaying the shrunk sequence…</div>}
                  {timeline && (
                    <>
                      <div className="table-wrap timeline-table">
                        <table className="timeline">
                          <thead>
                            <tr>
                              <th className="num">#</th>
                              <th>Check</th>
                              <th>Event</th>
                              <th>Clock</th>
                              <th className="num">Invoiced</th>
                              <th className="num">Due</th>
                              <th className="num">Cash</th>
                              <th className="num">Credit</th>
                            </tr>
                          </thead>
                          <tbody>
                            {timeline.map((step) => (
                              <tr key={step.index}>
                                <td className="num">{step.index + 1}</td>
                                <td className={step.violations[0] ? "fail" : ""}>{step.violations[0] ? `failed: ${step.violations[0].invariant}` : "holds"}</td>
                                <td>{step.label}</td>
                                <td className="clock">{clock(step.at, zone)}</td>
                                <td className="num">{money(step.invoicedMinor, finding.currency)}</td>
                                <td className="num">{money(step.dueMinor, finding.currency)}</td>
                                <td className="num">{money(step.cashCollectedMinor, finding.currency)}</td>
                                <td className="num">{money(step.creditMinor, finding.currency)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className="steps">
                        {timeline.map((step) => (
                          <article className="step" key={step.index}>
                            <strong className="label">{step.index + 1}. {step.label}</strong>
                            <span className={step.violations[0] ? "fail" : ""}>{step.violations[0] ? `failed: ${step.violations[0].invariant}` : "holds"}</span>
                            <span className="clock">{clock(step.at, zone)}</span>
                            <span className="num">invoiced {money(step.invoicedMinor, finding.currency)}</span>
                            <span className="num">due {money(step.dueMinor, finding.currency)}</span>
                            <span className="num">cash {money(step.cashCollectedMinor, finding.currency)}</span>
                          </article>
                        ))}
                      </div>
                    </>
                  )}
                  <h2>Invoice waterfall</h2>
                  {!waterfall && <div className="loading">Building the invoice waterfall…</div>}
                  {waterfall && (
                    <>
                      <div className="table-wrap waterfall-table">
                        <table>
                          <thead>
                            <tr>
                              <th>Invoice</th>
                              <th>Kind</th>
                              <th className="num">List</th>
                              <th className="num">Discount</th>
                              <th className="num">Tax</th>
                              <th className="num">Prepaid</th>
                              <th className="num">Due</th>
                            </tr>
                          </thead>
                          <tbody>
                            {waterfall.map((invoice) => (
                              <tr key={invoice.id}>
                                <td>{invoice.id}</td>
                                <td>{invoice.kind}</td>
                                <td className="num">{money(invoice.subtotalMinor, finding.currency)}</td>
                                <td className="num">{money(invoice.discountMinor, finding.currency)}</td>
                                <td className="num">{money(invoice.taxMinor, finding.currency)}</td>
                                <td className="num">{money(invoice.prepaidAppliedMinor, finding.currency)}</td>
                                <td className="num">{money(invoice.dueMinor, finding.currency)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className="steps waterfall-steps">
                        {waterfall.map((invoice) => (
                          <article className="step" key={invoice.id}>
                            <strong className="label">{invoice.id} · {invoice.kind}</strong>
                            <span className="num">list {money(invoice.subtotalMinor, finding.currency)}</span>
                            <span className="num">discount {money(invoice.discountMinor, finding.currency)}</span>
                            <span className="num">tax {money(invoice.taxMinor, finding.currency)}</span>
                            <span className="num">prepaid {money(invoice.prepaidAppliedMinor, finding.currency)}</span>
                            <span className="num">due {money(invoice.dueMinor, finding.currency)}</span>
                          </article>
                        ))}
                      </div>
                    </>
                  )}
                  <h2>Against the intended rules</h2>
                  {!differential && <div className="loading">Replaying the same sequence on the intended rules…</div>}
                  {differential && (
                    <div className="table-wrap diff-table-wrap">
                      <table className="diff-table">
                        <thead>
                          <tr>
                            <th>Event</th>
                            <th className="num">Due here</th>
                            <th className="num">Due intended</th>
                            <th className="num">Due delta</th>
                            <th>Check</th>
                          </tr>
                        </thead>
                        <tbody>
                          {differential.map((step) => (
                            <tr key={step.index}>
                              <td>{step.label}</td>
                              <td className="num">{money(step.targetDueMinor, finding.currency)}</td>
                              <td className="num">{money(step.referenceDueMinor, finding.currency)}</td>
                              <td className={`num ${step.dueDeltaMinor ? "delta-pos" : ""}`}>{money(step.dueDeltaMinor, finding.currency)}</td>
                              <td className={step.targetFailed ? "fail" : ""}>{step.targetFailed ? `failed: ${step.targetFailed}` : "holds"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {differential && (
                    <div className="steps diff-steps">
                      {differential.map((step) => (
                        <article className="step" key={step.index}>
                          <strong className="label">{step.index + 1}. {step.label}</strong>
                          <span className={step.targetFailed ? "fail" : ""}>{step.targetFailed ? `failed: ${step.targetFailed}` : "holds"}</span>
                          <span className="num">due {money(step.targetDueMinor, finding.currency)}</span>
                          <span className="num">intended {money(step.referenceDueMinor, finding.currency)}</span>
                          <span className="num">delta {money(step.dueDeltaMinor, finding.currency)}</span>
                        </article>
                      ))}
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          {view === "compare" && (
            <>
              <div className="toolbar">
                <label className="field">Ledger A
                  <select value={compareA} onChange={(e) => setCompareA(e.target.value)}>
                    {systems.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                <label className="field">Ledger B
                  <select value={compareB} onChange={(e) => setCompareB(e.target.value)}>
                    {systems.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                <button className="primary" onClick={() => void runCompare()} disabled={busy || systems.length === 0}>Compare versions</button>
              </div>
              <p className="explain">The same seeded journeys run against both sample ledgers. Cash collected is compared, and each ledger is searched for invariants the other does not fail.</p>
              {!compareText && <div className="empty">No comparison yet. Pick two sample ledgers and run the comparison.</div>}
              {compareText && <CompareTable raw={compareText} />}
            </>
          )}

          {view === "replay" && (
            <>
              <p className="explain">Paste historical events. Identifying fields such as email are removed before the selected sample ledger replays them. The hosted app does not call an external billing system.</p>
              <label className="field">Sample ledger
                <select value={replaySystem} onChange={(e) => setReplaySystem(e.target.value)}>
                  {systems.map((system) => <option key={system.id} value={system.id}>{system.name}</option>)}
                </select>
              </label>
              <textarea className="spec" value={historyText} onChange={(e) => setHistoryText(e.target.value)} spellCheck={false} />
              <div className="actions">
                <button className="primary" onClick={() => void replayHistory()} disabled={busy}>Replay history</button>
              </div>
              {!historyReport && <div className="empty">No historical replay yet.</div>}
              {historyReport && (
                <>
                  <p className="explain">Removed fields: {historyReport.removedFields.join(", ") || "none"}. {historyReport.clean ? "No invariant failed." : "An invariant failed."}</p>
                  {historyReport.violations.map((violation) => (
                    <p className="explain" key={violation.invariant}>{violation.invariant}: {readableDetail(violation.detail, violation.currency as "USD" | "EUR" | "JPY")} Impact {money(violation.impactMinor, violation.currency)}.</p>
                  ))}
                </>
              )}
            </>
          )}

          {view === "heldout" && (
            <>
              <p className="explain">Held-out mutants change the reference ledger without changing its catalog rules. Guided search is not told which mutant is running. This compares sequences until the invariant appears.</p>
              <div className="actions">
                <button className="primary" onClick={() => void runHeldOut()} disabled={busy}>Run held-out benchmark</button>
              </div>
              {!heldOut && <div className="empty">No held-out benchmark yet.</div>}
              {heldOut && (
                <>
                  <p className="explain heldout-summary">Budget {heldOut.budget}. Guided faster on {heldOut.guidedWins}, random faster on {heldOut.randomWins}, ties {heldOut.ties}. A miss means that strategy did not find the invariant on at least half the seeds inside the budget.</p>
                  <div className="table-wrap heldout-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Mutant</th>
                          <th>Invariant</th>
                          <th className="num">Guided median</th>
                          <th className="num">Random median</th>
                        </tr>
                      </thead>
                      <tbody>
                        {heldOut.cases.map((item) => (
                          <tr key={item.mutant}>
                            <td>{item.mutant}</td>
                            <td>{item.invariant}</td>
                            <td className="num">{item.guidedMedian ?? "miss"}</td>
                            <td className="num">{item.randomMedian ?? "miss"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="steps heldout-steps">
                    {heldOut.cases.map((item) => (
                      <article className="step" key={item.mutant}>
                        <strong className="label">{item.mutant}</strong>
                        <span>{item.invariant}</span>
                        <span className="num">guided {item.guidedMedian ?? "miss"} · random {item.randomMedian ?? "miss"}</span>
                      </article>
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {view === "spec" && (
            <>
              <p className="explain">Paste a billing specification and, if you want, custom invariants. Both are data. The hosted app does not execute uploaded code, load adapters, or call external billing APIs.</p>
              <h2>Specification</h2>
              <textarea className="spec" value={specText} onChange={(e) => setSpecText(e.target.value)} spellCheck={false} />
              <h2>Custom invariants</h2>
              <textarea className="spec" value={invariantText} onChange={(e) => setInvariantText(e.target.value)} spellCheck={false} />
              <div className="actions">
                <button className="primary" onClick={() => {
                  try {
                    JSON.parse(specText);
                    setUseSpec(true);
                    setView("search");
                    setStatus("Specification loaded. Run a search to execute it.");
                    setStatusKind("ok");
                  } catch {
                    setStatus("Specification is not valid JSON.");
                    setStatusKind("error");
                  }
                }}>Use this specification</button>
                <button onClick={() => {
                  try {
                    JSON.parse(invariantText);
                    setUseInvariants(true);
                    setView("search");
                    setStatus("Custom invariants loaded. They are checked after every event.");
                    setStatusKind("ok");
                  } catch {
                    setStatus("Custom invariants are not valid JSON.");
                    setStatusKind("error");
                  }
                }}>Use these invariants</button>
                <label className="field">Upload JSON
                  <input type="file" accept="application/json,.json" onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    if (file.size > 64000) {
                      setStatus("Specification is larger than 64 KB.");
                      setStatusKind("error");
                      return;
                    }
                    setSpecText(await file.text());
                  }} />
                </label>
              </div>
            </>
          )}

          {view === "history" && (
            <>
              <p className="explain">Runs are stored for the signed-in viewer. Preview traffic is kept apart from the published app.</p>
              {runs.length === 0 && <div className="empty">No saved runs yet. A search stores its result here.</div>}
              {runs.length > 0 && (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Ledger</th>
                        <th className="num">Seed</th>
                        <th className="num">Findings</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map((run) => (
                        <tr key={run.id}>
                          <td className="clock">{run.createdAt.replace("T", " ").slice(0, 16)}</td>
                          <td>{run.systemName}</td>
                          <td className="num">{run.seed}</td>
                          <td className="num">{run.findingCount}</td>
                          <td><button onClick={() => void openRun(run.id)}>Open</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="toolbar">
                <label className="field">Run A
                  <select value={diffA} onChange={(e) => setDiffA(e.target.value)}>
                    <option value="">Select</option>
                    {runs.map((run) => <option key={run.id} value={run.id}>{run.systemName} · {run.findingCount} findings</option>)}
                  </select>
                </label>
                <label className="field">Run B
                  <select value={diffB} onChange={(e) => setDiffB(e.target.value)}>
                    <option value="">Select</option>
                    {runs.map((run) => <option key={run.id} value={run.id}>{run.systemName} · {run.findingCount} findings</option>)}
                  </select>
                </label>
                <button onClick={() => void runDiff()} disabled={!diffA || !diffB}>Diff runs</button>
              </div>
              {diffRows && (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Invariant</th>
                        <th>Change</th>
                        <th className="num">Impact A</th>
                        <th className="num">Impact B</th>
                      </tr>
                    </thead>
                    <tbody>
                      {diffRows.map((row) => (
                        <tr key={row.invariant}>
                          <td>{row.invariant}</td>
                          <td>{row.change}</td>
                          <td className="num">{row.impactA == null ? "—" : money(row.impactA, row.currency)}</td>
                          <td className="num">{row.impactB == null ? "—" : money(row.impactB, row.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {view === "cli" && (
            <div className="explain">
              <p>Run the same engine in CI. Adapters and the HTTP adapter stay on your machine.</p>
              <pre className="mono">{`npx tsx src/cli/index.ts run --system northstar --seed 11 --budget 160 --junit report.xml --sarif report.sarif
npx tsx src/cli/index.ts benchmark --system northstar
npx tsx src/cli/index.ts run --adapter ./examples/subscription-engine-adapter.mjs --invariants ./examples/invariants/renewal-period.json
npx tsx examples/http-billing-server.mjs
npx tsx src/cli/index.ts run --http http://127.0.0.1:8791 --budget 24
npx tsx src/cli/index.ts run --stdio "python3 examples/stdio-ledger.py" --budget 8
npx tsx src/cli/index.ts benchmark --held-out
FOSSBILLING_API_KEY=... npx tsx src/cli/index.ts run --adapter ./examples/fossbilling-adapter.mjs --budget 8
STRIPE_SECRET_KEY=sk_test_... npx tsx src/cli/index.ts run --adapter ./examples/stripe-test-adapter.mjs --budget 4`}</pre>
              <p>Exit code 1 means at least one invariant failed. The adapter contract is in docs/adapter.md.</p>
            </div>
          )}

          {help && <p className="help">Keyboard: <kbd>r</kbd> run search, <kbd>j</kbd> <kbd>k</kbd> move between findings, <kbd>e</kbd> export the selected test, <kbd>?</kbd> hide this line.</p>}
          {!help && <p className="help">Press <kbd>?</kbd> for keyboard shortcuts.</p>}
        </main>
      </div>
    </div>
  );
}

function CompareTable({ raw }: { raw: string }) {
  const data = JSON.parse(raw) as {
    differing: number;
    journeys: number;
    totalDeltaMinor: number;
    medianDeltaMinor: number;
    maxAbsDeltaMinor: number;
    onlyA: string[];
    onlyB: string[];
    rows: Array<{ index: number; collectedA: number; collectedB: number; deltaMinor: number; failedA: string | null; failedB: string | null }>;
  };
  return (
    <>
      <p className="explain">
        {data.differing} of {data.journeys} journeys differ. Total cash delta {money(data.totalDeltaMinor)}.
        Median {money(data.medianDeltaMinor)}. Largest absolute delta {money(data.maxAbsDeltaMinor)}.
        Invariants only on A: {data.onlyA.join(", ") || "none"}. Only on B: {data.onlyB.join(", ") || "none"}.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="num">Journey</th>
              <th className="num">Cash A</th>
              <th className="num">Cash B</th>
              <th className="num">Delta</th>
              <th>Failed A</th>
              <th>Failed B</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.index}>
                <td className="num">{row.index + 1}</td>
                <td className="num">{money(row.collectedA)}</td>
                <td className="num">{money(row.collectedB)}</td>
                <td className={`num ${row.deltaMinor > 0 ? "delta-pos" : row.deltaMinor < 0 ? "delta-neg" : ""}`}>{money(row.deltaMinor)}</td>
                <td>{row.failedA ?? "—"}</td>
                <td>{row.failedB ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
