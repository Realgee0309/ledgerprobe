import { loadRun } from "../../../../src/server/runs";
import { viewerKey } from "../../../../src/server/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const viewer = await viewerKey(request);
  if (viewer instanceof Response) return viewer;
  const { id } = await context.params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return Response.json({ error: "Unknown run." }, { status: 400 });
  const result = await loadRun(viewer, id);
  if (!result) return Response.json({ error: "Unknown run." }, { status: 404 });
  return Response.json({ result }, { headers: { "cache-control": "no-store" } });
}
