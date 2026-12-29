import { formatMoney } from "./money";
import type { SearchResult } from "./types";

export function toJUnit(result: SearchResult): string {
  const failures = result.findings.length;
  const cases = result.clean
    ? [`    <testcase classname="${xml(result.systemId)}" name="invariants"/>`]
    : result.findings.map((finding) => {
        const message = `${finding.invariant}: ${formatMoney(finding.impactMinor, finding.currency)}`;
        return [
          `    <testcase classname="${xml(result.systemId)}" name="${xml(finding.invariant)}">`,
          `      <failure message="${xml(message)}">${xml(finding.explanation)}</failure>`,
          `    </testcase>`,
        ].join("\n");
      });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="LedgerProbe ${xml(result.systemName)}" tests="${Math.max(1, failures)}" failures="${failures}" time="${(result.durationMs / 1000).toFixed(3)}">`,
    ...cases,
    `</testsuite>`,
    ``,
  ].join("\n");
}

export function toSarif(result: SearchResult): string {
  const rules = [...new Map(result.findings.map((finding) => [finding.invariant, finding])).values()].map((finding) => ({
    id: finding.invariant,
    shortDescription: { text: finding.title },
  }));
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "LedgerProbe",
            informationUri: "https://origin.cursor.com",
            rules,
          },
        },
        results: result.findings.map((finding) => ({
          ruleId: finding.invariant,
          level: "error",
          message: { text: `${finding.explanation} Impact ${formatMoney(finding.impactMinor, finding.currency)}.` },
          properties: {
            impactMinor: finding.impactMinor,
            currency: finding.currency,
            rootCause: finding.rootCause ?? finding.invariant,
            shrunkEvents: finding.shrunk.length,
          },
        })),
      },
    ],
  };
  return `${JSON.stringify(sarif, null, 2)}\n`;
}

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
