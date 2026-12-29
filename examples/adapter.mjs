/**
 * Sample adapter for the LedgerProbe CLI.
 * This wraps the Clearwater sample ledger. Point createSystem() at your own
 * billing code when you run the CLI on your machine. The hosted app never loads adapters.
 */
import { createSystem as createClearwater, getSample } from "../src/engine/index.ts";

export function createSystem() {
  const catalog = getSample("clearwater");
  if (!catalog) throw new Error("missing sample");
  return createClearwater(catalog);
}
