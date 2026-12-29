import { randomUUID } from "node:crypto";
import type { SearchResult } from "../engine/types";
import { sql } from "./db";

const MAX_RUNS = 30;

export interface RunSummary {
  id: string;
  createdAt: string;
  systemId: string;
  systemName: string;
  seed: number;
  budget: number;
  findingCount: number;
}

export async function saveRun(viewerKey: string, result: SearchResult): Promise<string> {
  const id = randomUUID();
  await sql(
    `insert into runs (id, viewer_key, system_id, system_name, seed, budget, finding_count, result)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [id, viewerKey, result.systemId, result.systemName, result.seed, result.budget, result.findings.length, JSON.stringify(result)],
  );
  await sql(
    `delete from runs where viewer_key = $1 and id not in (
       select id from runs where viewer_key = $1 order by created_at desc limit $2
     )`,
    [viewerKey, MAX_RUNS],
  );
  return id;
}

export async function listRuns(viewerKey: string): Promise<RunSummary[]> {
  const rows = await sql<{
    id: string;
    created_at: string | Date;
    system_id: string;
    system_name: string;
    seed: number;
    budget: number;
    finding_count: number;
  }>(
    `select id, created_at, system_id, system_name, seed, budget, finding_count
     from runs where viewer_key = $1 order by created_at desc limit 30`,
    [viewerKey],
  );
  return rows.map((row) => ({
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    systemId: row.system_id,
    systemName: row.system_name,
    seed: row.seed,
    budget: row.budget,
    findingCount: row.finding_count,
  }));
}

export async function loadRun(viewerKey: string, id: string): Promise<SearchResult | null> {
  const rows = await sql<{ result: SearchResult | string }>(
    `select result from runs where viewer_key = $1 and id = $2`,
    [viewerKey, id],
  );
  const raw = rows[0]?.result;
  if (!raw) return null;
  return typeof raw === "string" ? (JSON.parse(raw) as SearchResult) : raw;
}

export function diffRuns(a: SearchResult, b: SearchResult) {
  const left = new Map(a.findings.map((finding) => [finding.invariant, finding]));
  const right = new Map(b.findings.map((finding) => [finding.invariant, finding]));
  const invariants = [...new Set([...left.keys(), ...right.keys()])].sort();
  return invariants.map((invariant) => {
    const fa = left.get(invariant);
    const fb = right.get(invariant);
    return {
      invariant,
      impactA: fa?.impactMinor ?? null,
      impactB: fb?.impactMinor ?? null,
      currency: fa?.currency ?? fb?.currency ?? "USD",
      change: !fa ? "added" : !fb ? "removed" : fa.impactMinor === fb.impactMinor ? "same" : "changed",
    };
  });
}
