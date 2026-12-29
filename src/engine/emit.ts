import type { BillingEvent, Finding } from "./types";

export function emitRegressionTest(finding: Finding, options?: { adapterPath?: string }): string {
  const sequence = JSON.stringify(finding.shrunk, null, 2);
  const loader = options?.adapterPath
    ? `import { pathToFileURL } from "node:url";

async function loadSystem() {
  const mod = await import(pathToFileURL(${JSON.stringify(options.adapterPath)}).href);
  if (typeof mod.createSystem !== "function") throw new Error("adapter must export createSystem()");
  return mod.createSystem();
}`
    : `import { createSystem, getSample } from "../src/engine/index";

async function loadSystem() {
  const catalog = getSample(${JSON.stringify(finding.systemId)});
  if (!catalog) throw new Error("unknown sample system");
  return createSystem(catalog);
}`;

  return `/**
 * LedgerProbe regression for ${finding.invariant}.
 * Seed ${finding.seed}. This test fails while the invariant is broken.
 * Sample systems are synthetic fixtures, not production billing data.
 */
import { describe, expect, it } from "vitest";
import { checkInvariants } from "../src/engine/invariants";
${options?.adapterPath ? `import { getSample } from "../src/engine/index";` : ""}

${loader}

const sequence = ${sequence} as const;

describe(${JSON.stringify(`${finding.systemId} ${finding.invariant}`)}, () => {
  it("holds after the shrunk customer sequence", async () => {
    const system = await loadSystem();
    system.reset();
    const catalog = system.catalog ?? getSample(${JSON.stringify(finding.systemId)});
    for (let i = 0; i < sequence.length; i++) {
      system.apply(sequence[i]);
      const violations = checkInvariants(catalog, system.snapshot(), i);
      expect(violations, violations.map((v) => v.detail).join(" | ")).toEqual([]);
    }
  });
});
`;
}

export function sequenceLiteral(sequence: BillingEvent[]): string {
  return JSON.stringify(sequence, null, 2);
}
