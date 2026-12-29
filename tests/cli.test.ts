import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

function cli(args: string[]) {
  return spawnSync("npx", ["tsx", "src/cli/index.ts", ...args], {
    encoding: "utf8",
    cwd: process.cwd(),
  });
}

describe("CLI", () => {
  it("lists sample systems", () => {
    const result = cli(["systems"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("clearwater");
    expect(result.stdout).toContain("northstar");
  });

  it("exits 1 when a sample ledger leaks money", () => {
    const result = cli(["run", "--system", "northstar", "--seed", "11", "--budget", "50", "--constraint", "mid_cycle_upgrade", "--json"]);
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.findings.length).toBeGreaterThan(0);
  });

  it("exits 0 for the reference ledger on a short run", () => {
    const result = cli(["run", "--system", "clearwater", "--seed", "11", "--budget", "40", "--json"]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.clean).toBe(true);
  });

  it("rejects a missing system", () => {
    const result = cli(["run", "--system", "nope"]);
    expect(result.status).toBe(2);
  });
});
