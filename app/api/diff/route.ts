import { diffRuns, loadRun } from "../../../src/server/runs";
import { viewerKey } from "../../../src/server/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const viewer = await viewerKey(request);
  if (viewer instanceof Response) return viewer;
  const url = new URL(request.url);
  const a = url.searchParams.get("a") ?? "";
  const b = url.searchParams.get("b") ?? "";
  if (!/^[0-9a-f-]{36}$/.test(a) || !/^[0-9a-f-]{36}$/.test(b)) {
    return Response.json({ error: "diff requires two run ids." }, { status: 400 });
  }
  const left = await loadRun(viewer, a);
  const right = await loadRun(viewer, b);
  if (!left || !right) return Response.json({ error: "Unknown run." }, { status: 404 });
  return Response.json({ diff: diffRuns(left, right), a: left.systemName, b: right.systemName }, { headers: { "cache-control": "no-store" } });
}
