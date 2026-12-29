import { getSample } from "../../../src/engine/catalog";
import { estimateExposure } from "../../../src/engine/exposure";
import { parseCatalogSpec, SpecError } from "../../../src/engine/spec";
import type { Finding } from "../../../src/engine/types";
import { rejectRemoteFields, WEB_LIMITS } from "../../../src/server/limits";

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
  const finding = body.finding as Finding | undefined;
  if (!finding?.invariant || !Array.isArray(finding.shrunk)) {
    return Response.json({ error: "finding is required." }, { status: 400 });
  }
  const trials = Number(body.trials ?? 60);
  const customerCount = Number(body.customerCount ?? 10000);
  if (!Number.isInteger(trials) || trials < 20 || trials > WEB_LIMITS.maxExposureTrials) {
    return Response.json({ error: "trials out of range." }, { status: 400 });
  }
  if (!Number.isInteger(customerCount) || customerCount < 1 || customerCount > WEB_LIMITS.maxCustomers) {
    return Response.json({ error: "customerCount out of range." }, { status: 400 });
  }
  try {
    const catalog = body.spec ? parseCatalogSpec(body.spec) : getSample(finding.systemId);
    if (!catalog) return Response.json({ error: "Unknown system." }, { status: 400 });
    const report = estimateExposure(catalog, finding, { trials, customerCount, seed: finding.seed });
    return Response.json({ report }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof SpecError ? error.message : "Exposure estimate failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
