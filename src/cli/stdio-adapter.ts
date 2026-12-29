import { Worker } from "node:worker_threads";
import type { BillingCatalog, BillingEvent, BillingSystem, Snapshot } from "../engine/types";

let worker: Worker | null = null;
let lock = new Int32Array(new SharedArrayBuffer(8));
let meta = new Int32Array(new SharedArrayBuffer(16));
let payload = new Uint8Array(new SharedArrayBuffer(1_000_000));
let activeCommand = "";

/**
 * Language-neutral adapter. The child speaks JSON Lines on stdin/stdout.
 * The hosted app never starts this process.
 */
export function createStdioSystem(command: string): BillingSystem {
  ensureWorker(command);
  const catalog = call("catalog") as BillingCatalog;
  if (!catalog?.id || !Array.isArray(catalog.plans)) throw new Error("stdio adapter catalog response is not a billing catalog.");
  return new StdioBillingSystem(catalog);
}

export function closeStdioWorker(): void {
  if (!worker) return;
  worker.terminate();
  worker = null;
  activeCommand = "";
}

function ensureWorker(command: string): void {
  if (worker && activeCommand === command) return;
  if (worker) closeStdioWorker();
  activeCommand = command;
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    const { spawn } = require("node:child_process");
    const lock = new Int32Array(workerData.lock);
    const meta = new Int32Array(workerData.meta);
    const payload = new Uint8Array(workerData.payload);
    const child = spawn(workerData.command, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let nextId = 1;
    const pending = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          try {
            const message = JSON.parse(line);
            const waiter = pending.get(message.id);
            if (waiter) {
              pending.delete(message.id);
              waiter(message);
            }
          } catch {}
        }
        newline = buffer.indexOf("\\n");
      }
    });
    function request(op, event) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("stdio adapter timed out")), 15000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          if (!message.ok) reject(new Error(message.error || "stdio adapter error"));
          else resolve(message.result);
        });
        child.stdin.write(JSON.stringify(event ? { id, op, event } : { id, op }) + "\\n");
      });
    }
    parentPort.on("message", async (msg) => {
      try {
        const result = await request(msg.op, msg.event);
        const text = JSON.stringify(result ?? null);
        const bytes = Buffer.from(text);
        const n = Math.min(bytes.length, payload.length);
        payload.set(bytes.subarray(0, n));
        meta[0] = 1;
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
    workerData: { lock: lock.buffer, meta: meta.buffer, payload: payload.buffer, command },
  });
  worker.unref();
}

function call(op: string, event?: BillingEvent): unknown {
  if (!worker) throw new Error("stdio adapter is not running");
  Atomics.store(lock, 0, 0);
  worker.postMessage({ op, event });
  const waited = Atomics.wait(lock, 0, 0, 20_000);
  if (waited === "timed-out") throw new Error("stdio adapter timed out");
  const length = meta[1] ?? 0;
  const text = Buffer.from(payload.subarray(0, length)).toString("utf8");
  if ((meta[0] ?? 0) !== 1) throw new Error(text || "stdio adapter failed");
  if ((meta[2] ?? 0) === 1) throw new Error("stdio adapter response exceeded 1 MB.");
  return JSON.parse(text) as unknown;
}

class StdioBillingSystem implements BillingSystem {
  readonly catalog: BillingCatalog;
  constructor(catalog: BillingCatalog) {
    this.catalog = catalog;
  }
  reset(): void {
    call("reset");
  }
  apply(event: BillingEvent): void {
    call("apply", event);
  }
  snapshot(): Snapshot {
    return call("snapshot") as Snapshot;
  }
}
