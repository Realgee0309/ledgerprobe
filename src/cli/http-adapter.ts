import { syncHttp } from "./sync-http";
import type { BillingCatalog, BillingEvent, BillingSystem, Snapshot } from "../engine/types";

export function createHttpSystem(baseUrl: string): BillingSystem {
  const origin = normalizeOrigin(baseUrl);
  const catalog = readJson<BillingCatalog>(syncHttp(`${origin}/catalog`, "GET"));
  if (!catalog?.id || !Array.isArray(catalog.plans)) throw new Error("HTTP adapter /catalog did not return a billing catalog.");
  return new HttpBillingSystem(origin, catalog);
}

export function normalizeOrigin(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("HTTP adapter URL must be an absolute http or https URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("HTTP adapter URL must use http or https.");
  }
  if (url.username || url.password) throw new Error("HTTP adapter URL must not include credentials.");
  return url.origin;
}

class HttpBillingSystem implements BillingSystem {
  readonly catalog: BillingCatalog;
  constructor(private readonly origin: string, catalog: BillingCatalog) {
    this.catalog = catalog;
  }
  reset(): void {
    const result = syncHttp(`${this.origin}/reset`, "POST", "{}");
    if (result.status >= 300) throw new Error(`HTTP adapter reset failed (${result.status}).`);
  }
  apply(event: BillingEvent): void {
    const result = syncHttp(`${this.origin}/apply`, "POST", JSON.stringify(event));
    if (result.status >= 300) throw new Error(`HTTP adapter apply failed (${result.status}).`);
  }
  snapshot(): Snapshot {
    return readJson<Snapshot>(syncHttp(`${this.origin}/snapshot`, "GET"));
  }
}

function readJson<T>(result: { status: number; body: string }): T {
  if (result.status >= 300) throw new Error(`HTTP adapter request failed (${result.status}).`);
  return JSON.parse(result.body) as T;
}
