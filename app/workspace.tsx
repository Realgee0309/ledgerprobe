"use client";

import { useEffect, useMemo, useState } from "react";
import { CONSTRAINTS, type Finding, type SearchResult } from "../src/engine/types";

type View = "search" | "compare" | "spec" | "cli";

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
  invoices: Array<{ id: string; kind: string; totalMinor: number; amountPaidMinor: number; amountRefundedMinor: number; status: string }>;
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
  "intended": {
    "couponStacking": "sequential",
    "capDiscountAtSubtotal": true
  },
  "rules": {
    "couponStacking": "independent",
    "capDiscountAtSubtotal": false
  }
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
  const [constraints, setConstraints] = useState<string[]>([]);
  const [status, setStatus] = useState("No search has been run.");
  const [statusKind, setStatusKind] = useState<"idle" | "error" | "ok">("idle");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [selected, setSelected] = useState(0);
  const [timeline, setTimeline] = useState<TimelineStep[] | null>(null);
  const [exposure, setExposure] = useState<string | null>(null);
  const [specText, setSpecText] = useState(DEFAULT_SPEC);
  const [useSpec, setUseSpec] = useState(false);
  const [runSpec, setRunSpec] = useState<unknown>(null);
  const [compareA, setCompareA] = useState("clearwater");
  const [compareB, setCompareB] = useState("northstar");
  const [compareText, setCompareText] = useState<string | null>(null);
  const [help, setHelp] = useState(false);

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
      return;
    }
    let cancelled = false;
    fetch("/api/replay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemId: runSpec ? undefined : finding.systemId,
        spec: runSpec ?? undefined,
        sequence: finding.shrunk,
      }),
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
    return () => {
      cancelled = true;
    };
  }, [finding, runSpec]);

  const selectedSystem = useMemo(() => systems.find((s) => s.id === systemId), [systems, systemId]);

  async function runSearch() {
    setBusy(true);
    setExposure(null);
    setStatus("Running the search engine…");
    setStatusKind("idle");
    try {
      const spec = useSpec ? JSON.parse(specText) : undefined;
      setRunSpec(spec ?? null);
      setResult(null);
      setTimeline(null);
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemId: useSpec ? undefined : systemId,
          spec,
          seed,
          budget,
          maxEvents: 20,
          constraints,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Search failed.");
      setResult(data.result);
      setSelected(0);
      if (data.result.clean) {
        setStatus(`No invariant failed in ${data.result.sequencesRun} sequences. That is not a proof of correctness.`);
        setStatusKind("ok");
      } else {
        setStatus(`${data.result.findings.length} findings from ${data.result.sequencesRun} sequences in ${data.result.durationMs} ms.`);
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
        body: JSON.stringify({
          finding,
          spec: runSpec ?? undefined,
          trials: 60,
          customerCount: 10000,
        }),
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
      }, null, 2));
      setStatus(`${data.report.differing} of ${data.report.journeys} journeys collected a different cash amount.`);
      setStatusKind("ok");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Compare failed.");
      setStatusKind("error");
    } finally {
      setBusy(false);
    }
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

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <h1>LedgerProbe</h1>
          <p>Invariant search for billing, pricing, and ledger code</p>
        </div>
        <nav className="nav" aria-label="Views">
          {(["search", "compare", "spec", "cli"] as View[]).map((item) => (
            <button key={item} aria-current={view === item ? "page" : undefined} onClick={() => setView(item)}>
              {item === "search" ? "Search" : item === "compare" ? "Compare" : item === "spec" ? "Specification" : "CLI"}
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
          {view === "search" && (
            <p className={`status ${statusKind === "error" ? "error" : statusKind === "ok" ? "ok" : ""}`} role="status">
              {busy ? "Working. " : ""}{status}
            </p>
          )}
          {view !== "search" && statusKind === "error" && (
            <p className="status error" role="status">{status}</p>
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
                <button className="primary" onClick={() => void runSearch()} disabled={busy}>
                  Run search
                </button>
                <span className="status">{useSpec ? "Using the uploaded specification" : selectedSystem ? selectedSystem.name : systemId}</span>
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
                <div className="empty">
                  Choose a sample ledger or a specification, then run a search. The engine generates customer sequences, checks invariants after every event, and shrinks each failure.
                </div>
              )}

              {busy && !result && <div className="loading">The engine is applying generated sequences to the selected ledger.</div>}

              {result && result.findings.length === 0 && (
                <div className="empty">No finding in this run. Increase the sequence count or pin a constraint such as month_end or duplicate_webhook.</div>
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
                      <tr
                        key={item.id}
                        className={`clickable ${index === selected ? "selected" : ""}`}
                        onClick={() => setSelected(index)}
                      >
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
                  <div className="actions">
                    <button onClick={() => void exportTest(finding)}>Export regression test</button>
                    <button onClick={downloadFinding}>Download finding</button>
                    <button onClick={() => void runExposure()} disabled={busy}>Estimate exposure</button>
                  </div>
                  {exposure && <p className="explain">{exposure}</p>}
                  <h2>Shrunk sequence</h2>
                  {!timeline && <div className="loading">Replaying the shrunk sequence…</div>}
                  {timeline && (
                    <div className="table-wrap">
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
                          <th className="num">Invoices</th>
                        </tr>
                      </thead>
                      <tbody>
                        {timeline.map((step) => (
                          <tr key={step.index}>
                            <td className="num">{step.index + 1}</td>
                            <td className={step.violations[0] ? "fail" : ""}>
                              {step.violations[0] ? `failed: ${step.violations[0].invariant}` : "holds"}
                            </td>
                            <td>{step.label}</td>
                            <td className="clock">{clock(step.at, finding.shrunk.find((event) => event.timezone)?.timezone ?? "UTC")}</td>
                            <td className="num">{money(step.invoicedMinor, finding.currency)}</td>
                            <td className="num">{money(step.dueMinor, finding.currency)}</td>
                            <td className="num">{money(step.cashCollectedMinor, finding.currency)}</td>
                            <td className="num">{money(step.creditMinor, finding.currency)}</td>
                            <td className="num">{step.invoiceCount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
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

          {view === "spec" && (
            <>
              <p className="explain">
                Paste a billing specification. The hosted app interprets this document only. It does not execute uploaded code, load adapters, or call external billing APIs.
              </p>
              <textarea className="spec" value={specText} onChange={(e) => setSpecText(e.target.value)} spellCheck={false} />
              <div className="actions">
                <button
                  className="primary"
                  onClick={() => {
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
                  }}
                >
                  Use this specification
                </button>
                <label className="field">Upload JSON
                  <input
                    type="file"
                    accept="application/json,.json"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size > 64000) {
                        setStatus("Specification is larger than 64 KB.");
                        setStatusKind("error");
                        return;
                      }
                      setSpecText(await file.text());
                    }}
                  />
                </label>
              </div>
            </>
          )}

          {view === "cli" && (
            <div className="explain">
              <p>Run the same engine in CI. Sample ledgers are local fixtures.</p>
              <pre className="mono">{`npx tsx src/cli/index.ts systems
npx tsx src/cli/index.ts run --system northstar --seed 11 --budget 160 --json
npx tsx src/cli/index.ts run --spec ./examples/specs/stacked-coupons.json
npx tsx src/cli/index.ts run --adapter ./examples/adapter.mjs
npx tsx src/cli/index.ts compare --a clearwater --b northstar
npx tsx src/cli/index.ts emit-test --finding finding.json --out regression.test.ts`}</pre>
              <p>Exit code 1 means at least one invariant failed. Adapters are loaded only by this CLI, on the machine that owns the billing code.</p>
            </div>
          )}

          {help && (
            <p className="help">
              Keyboard: <kbd>r</kbd> run search, <kbd>j</kbd> <kbd>k</kbd> move between findings, <kbd>e</kbd> export the selected test, <kbd>?</kbd> hide this line.
            </p>
          )}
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
        {data.differing} of {data.journeys} journeys differ.         Total cash delta {money(data.totalDeltaMinor)}.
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
