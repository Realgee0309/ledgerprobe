import { Worker } from "node:worker_threads";

interface HttpResult {
  status: number;
  body: string;
}

let worker: Worker | null = null;
let lock = new Int32Array(new SharedArrayBuffer(8));
let meta = new Int32Array(new SharedArrayBuffer(16));
let payload = new Uint8Array(new SharedArrayBuffer(1_000_000));

function ensureWorker(): void {
  if (worker) return;
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    const lock = new Int32Array(workerData.lock);
    const meta = new Int32Array(workerData.meta);
    const payload = new Uint8Array(workerData.payload);
    parentPort.on("message", async (msg) => {
      try {
        const response = await fetch(msg.url, {
          method: msg.method,
          headers: msg.body ? { "content-type": "application/json" } : undefined,
          body: msg.body ?? undefined,
        });
        const text = await response.text();
        const bytes = Buffer.from(text);
        const n = Math.min(bytes.length, payload.length);
        payload.set(bytes.subarray(0, n));
        meta[0] = response.status;
        meta[1] = n;
        meta[2] = bytes.length > payload.length ? 1 : 0;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const bytes = Buffer.from(text);
        payload.set(bytes.subarray(0, Math.min(bytes.length, payload.length)));
        meta[0] = 0;
        meta[1] = Math.min(bytes.length, payload.length);
        meta[2] = 0;
      }
      Atomics.store(lock, 0, 1);
      Atomics.notify(lock, 0);
    });
  `;
  worker = new Worker(source, {
    eval: true,
    workerData: { lock: lock.buffer, meta: meta.buffer, payload: payload.buffer },
  });
  worker.unref();
}

export function syncHttp(url: string, method: string, body?: string): HttpResult {
  ensureWorker();
  Atomics.store(lock, 0, 0);
  worker!.postMessage({ url, method, body });
  const waited = Atomics.wait(lock, 0, 0, 15_000);
  if (waited === "timed-out") throw new Error(`HTTP adapter timed out calling ${url}`);
  const status = meta[0] ?? 0;
  const length = meta[1] ?? 0;
  const text = Buffer.from(payload.subarray(0, length)).toString("utf8");
  if (status === 0) throw new Error(`HTTP adapter could not reach ${url}: ${text}`);
  if ((meta[2] ?? 0) === 1) throw new Error("HTTP adapter response exceeded 1 MB.");
  return { status, body: text };
}

export function closeHttpWorker(): void {
  worker?.terminate();
  worker = null;
}
