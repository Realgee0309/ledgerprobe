import { getSample } from "../../../src/engine/catalog";
import { parseCatalogSpec, SpecError } from "../../../src/engine/spec";
import { replayTimeline } from "../../../src/engine/timeline";
import type { BillingEvent } from "../../../src/engine/types";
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
    const steps = replayTimeline(catalog, sequence).map((step) => ({
      index: step.index,
      label: step.label,
      at: step.snapshot.now,
      cashCollectedMinor: step.cashCollectedMinor,
      creditMinor: step.creditMinor,
      invoiceCount: step.invoiceCount,
      invoicedMinor: step.snapshot.invoices.reduce((sum, inv) => sum + Math.max(0, inv.totalMinor), 0),
      dueMinor: step.snapshot.invoices.reduce((sum, inv) => sum + Math.max(0, inv.totalMinor - inv.amountPaidMinor), 0),
      violations: step.violations,
      invoices: step.snapshot.invoices.map((inv) => ({
        id: inv.id,
        kind: inv.kind,
        totalMinor: inv.totalMinor,
        amountPaidMinor: inv.amountPaidMinor,
        amountRefundedMinor: inv.amountRefundedMinor,
        status: inv.status,
      })),
    }));
    return Response.json({ steps }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof SpecError ? error.message : "Replay failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
