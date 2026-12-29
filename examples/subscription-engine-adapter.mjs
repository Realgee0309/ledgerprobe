/**
 * Worked adapter for subscription-engine, run locally through the CLI.
 *   npx tsx src/cli/index.ts run --adapter ./examples/subscription-engine-adapter.mjs --invariants ./examples/invariants/renewal-period.json
 * The hosted app never loads this file.
 */
export { createSystem, subscriptionEngineCatalog } from "../src/adapters/subscription-engine.ts";
