import { getSample } from "../../../src/engine/catalog";
import { HistoryError, replayHistory } from "../../../src/engine/history";
import { parseCatalogSpec, SpecError } from "../../../src/engine/spec";
import { rejectRemoteFields } from "../../../src/server/limits";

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
  const encoded = JSON.stringify(body.history ?? null);
  if (encoded.length > 64_000) return Response.json({ error: "History is larger than 64 KB." }, { status: 400 });
  try {
    const catalog = body.spec ? parseCatalogSpec(body.spec) : getSample(String(body.systemId ?? "clearwater"));
    if (!catalog) return Response.json({ error: "Unknown sample system." }, { status: 400 });
    const report = replayHistory(catalog, body.history);
    return Response.json({ report }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof HistoryError || error instanceof SpecError ? error.message : "History replay failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
