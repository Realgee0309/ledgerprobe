/**
 * Node JSON Lines adapter. One JSON object per line on stdin and stdout.
 *   npx tsx src/cli/index.ts run --stdio "node examples/stdio-ledger.mjs" --budget 12
 */
import { createInterface } from "node:readline";
import { createSystem, getSample } from "../src/engine/index.ts";

const catalog = getSample("clearwater");
if (!catalog) throw new Error("missing clearwater");
const system = createSystem(catalog);

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stdout.write(JSON.stringify({ id: 0, ok: false, error: "invalid json" }) + "\n");
    return;
  }
  try {
    let result = null;
    if (message.op === "catalog") result = system.catalog;
    else if (message.op === "reset") system.reset();
    else if (message.op === "apply") system.apply(message.event);
    else if (message.op === "snapshot") result = system.snapshot();
    else throw new Error("unknown op");
    process.stdout.write(JSON.stringify({ id: message.id, ok: true, result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ id: message.id, ok: false, error: error instanceof Error ? error.message : "error" }) + "\n");
  }
});
