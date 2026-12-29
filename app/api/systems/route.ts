import { listSamples, SAMPLE_SYSTEMS } from "../../../src/engine/catalog";
import { CONSTRAINTS } from "../../../src/engine/types";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(
    {
      systems: listSamples(),
      catalogs: SAMPLE_SYSTEMS,
      constraints: CONSTRAINTS,
      sampleNotice: "Every built-in ledger is synthetic sample data with deliberately seeded bugs, except Clearwater, which is the sample reference.",
    },
    { headers: { "cache-control": "no-store" } },
  );
}
