/**
 * Local test server for the CLI HTTP adapter.
 * Binds 127.0.0.1 only. The hosted app never calls this or any other URL.
 *
 *   npx tsx examples/http-billing-server.mjs
 */
import http from "node:http";
import { createSystem } from "../src/adapters/subscription-engine.ts";

const port = Number(process.env.LEDGERPROBE_HTTP_PORT ?? "8791");
const system = createSystem();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/catalog") return send(res, 200, system.catalog);
    if (req.method === "POST" && url.pathname === "/reset") {
      system.reset();
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/apply") {
      const event = JSON.parse(await read(req));
      system.apply(event);
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/snapshot") return send(res, 200, system.snapshot());
    send(res, 404, { error: "not found" });
  } catch (error) {
    send(res, 400, { error: error instanceof Error ? error.message : "bad request" });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`LedgerProbe HTTP adapter example on http://127.0.0.1:${port}`);
});

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function read(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 64_000) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
