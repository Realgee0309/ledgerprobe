import { getSample } from "../../../src/engine/catalog";
import { InvariantError, parseCustomInvariants } from "../../../src/engine/custom";
import { runSearch } from "../../../src/engine/search";
import { parseCatalogSpec, SpecError } from "../../../src/engine/spec";
import { CONSTRAINTS } from "../../../src/engine/types";
import { rejectRemoteFields, WEB_LIMITS } from "../../../src/server/limits";
import { saveRun } from "../../../src/server/runs";
import { viewerKey } from "../../../src/server/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 });
  }
  const banned = rejectRemoteFields(body);
  if (banned) return Response.json({ error: banned }, { status: 400 });

  const seed = Number(body.seed ?? 1);
  const budget = Number(body.budget ?? 160);
  const maxEvents = Number(body.maxEvents ?? 20);
  const constraints = Array.isArray(body.constraints) ? body.constraints.map(String) : [];
  const strategy = body.strategy === "random" ? "random" : "guided";
  if (!Number.isInteger(seed) || seed < 0 || seed > 1_000_000_000) {
    return Response.json({ error: "seed must be an integer." }, { status: 400 });
  }
  if (!Number.isInteger(budget) || budget < 1 || budget > WEB_LIMITS.maxBudget) {
    return Response.json({ error: `budget must be an integer from 1 to ${WEB_LIMITS.maxBudget}.` }, { status: 400 });
  }
  if (!Number.isInteger(maxEvents) || maxEvents < 6 || maxEvents > WEB_LIMITS.maxEvents) {
    return Response.json({ error: `maxEvents must be from 6 to ${WEB_LIMITS.maxEvents}.` }, { status: 400 });
  }
  for (const constraint of constraints) {
    if (!(CONSTRAINTS as readonly string[]).includes(constraint)) {
      return Response.json({ error: `Unknown constraint ${constraint}.` }, { status: 400 });
    }
  }

  try {
    const catalog = body.spec ? parseCatalogSpec(body.spec) : getSample(String(body.systemId ?? ""));
    if (!catalog) return Response.json({ error: "Unknown sample system." }, { status: 400 });
    let customInvariants = undefined;
    if (body.invariants != null) {
      const encoded = JSON.stringify(body.invariants);
      if (encoded.length > WEB_LIMITS.maxInvariantBytes) {
        return Response.json({ error: "Custom invariants are larger than 8 KB." }, { status: 400 });
      }
      customInvariants = parseCustomInvariants(body.invariants);
    }
    const result = runSearch(catalog, {
      seed,
      budget,
      maxEvents,
      constraints,
      adversarialRate: 0.18,
      strategy,
      customInvariants,
    });
    let runId: string | null = null;
    const viewer = await viewerKey(request);
    if (!(viewer instanceof Response)) {
      try {
        runId = await saveRun(viewer, result);
      } catch {
        runId = null;
      }
    }
    return Response.json(
      { result, runId, catalog: { id: catalog.id, name: catalog.name, sample: catalog.sample } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    const message = error instanceof SpecError || error instanceof InvariantError ? error.message : "Search failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
