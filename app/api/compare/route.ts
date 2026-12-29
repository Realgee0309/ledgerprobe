import { getSample } from "../../../src/engine/catalog";
import { compareCatalogs } from "../../../src/engine/compare";
import { parseCatalogSpec, SpecError } from "../../../src/engine/spec";
import { rejectRemoteFields, WEB_LIMITS } from "../../../src/server/limits";

export const dynamic = "force-dynamic";

function resolve(body: Record<string, unknown>, key: string, specKey: string) {
  if (body[specKey]) return parseCatalogSpec(body[specKey]);
  const catalog = getSample(String(body[key] ?? ""));
  if (!catalog) throw new SpecError(`Unknown system for ${key}.`);
  return catalog;
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 });
  }
  const banned = rejectRemoteFields(body);
  if (banned) return Response.json({ error: banned }, { status: 400 });
  const journeys = Number(body.journeys ?? 30);
  const seed = Number(body.seed ?? 7);
  if (!Number.isInteger(journeys) || journeys < 10 || journeys > WEB_LIMITS.maxCompareJourneys) {
    return Response.json({ error: "journeys out of range." }, { status: 400 });
  }
  try {
    const report = compareCatalogs(resolve(body, "systemA", "specA"), resolve(body, "systemB", "specB"), {
      seed,
      journeys,
      budget: 80,
    });
    return Response.json({ report }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof SpecError ? error.message : "Compare failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
