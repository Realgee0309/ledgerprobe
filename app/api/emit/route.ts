import { emitRegressionTest } from "../../../src/engine/emit";
import type { Finding } from "../../../src/engine/types";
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
  const finding = body.finding as Finding | undefined;
  if (!finding?.shrunk || !finding.invariant) {
    return Response.json({ error: "finding is required." }, { status: 400 });
  }
  const source = emitRegressionTest(finding);
  return new Response(source, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="${finding.systemId}-${finding.invariant}.test.ts"`,
    },
  });
}
