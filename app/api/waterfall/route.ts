import { getSample } from "../../../src/engine/catalog";
import { parseCatalogSpec, SpecError } from "../../../src/engine/spec";
import type { BillingEvent } from "../../../src/engine/types";
import { invoiceWaterfall } from "../../../src/engine/waterfall";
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
  const sequence = body.sequence as BillingEvent[] | undefined;
  if (!Array.isArray(sequence) || sequence.length === 0 || sequence.length > 40) {
    return Response.json({ error: "sequence must contain 1 to 40 events." }, { status: 400 });
  }
  try {
    const catalog = body.spec ? parseCatalogSpec(body.spec) : getSample(String(body.systemId ?? ""));
    if (!catalog) return Response.json({ error: "Unknown system." }, { status: 400 });
    return Response.json({ report: invoiceWaterfall(catalog, sequence) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof SpecError ? error.message : "Waterfall failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
