import { requireIdentity } from "../../cursor/identity";

export async function viewerKey(request: Request): Promise<string | Response> {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;
  return `${identity.stage}:${identity.sub}`;
}
