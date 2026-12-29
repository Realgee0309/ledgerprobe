import { runHeldOutBenchmark } from "../../../src/engine/heldout";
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
  const budget = Number(body.budget ?? 24);
  if (!Number.isInteger(budget) || budget < 8 || budget > 48) {
    return Response.json({ error: "budget must be an integer from 8 to 48." }, { status: 400 });
  }
  const report = runHeldOutBenchmark({ seed: 11, budget, seeds: [1, 5, 11] });
  return Response.json({ report }, { headers: { "cache-control": "no-store" } });
}
