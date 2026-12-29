import { listRuns } from "../../../src/server/runs";
import { viewerKey } from "../../../src/server/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const viewer = await viewerKey(request);
  if (viewer instanceof Response) return viewer;
  try {
    const runs = await listRuns(viewer);
    return Response.json({ runs }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "Run history is unavailable." }, { status: 500 });
  }
}
