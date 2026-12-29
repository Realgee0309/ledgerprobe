export const WEB_LIMITS = {
  maxBudget: 360,
  maxEvents: 24,
  maxSpecBytes: 64_000,
  maxCompareJourneys: 60,
  maxExposureTrials: 120,
  maxCustomers: 1_000_000,
  maxInvariantBytes: 8_000,
};

export function rejectRemoteFields(body: Record<string, unknown>): string | null {
  const banned = ["url", "endpoint", "webhook", "adapter", "command", "fetch", "href", "callback", "http", "stdio", "stripe", "fossbilling", "spawn", "shell"];
  for (const key of banned) {
    if (key in body) return `Field ${key} is not accepted. The hosted app does not call external systems or load adapters.`;
  }
  const encoded = JSON.stringify(body);
  if (/"\s*(url|endpoint|webhook|adapter|command|fetch|href|callback|http|stdio|stripe|fossbilling|spawn|shell)\s*"\s*:/.test(encoded)) {
    return "The hosted app does not call external systems or load adapters.";
  }
  return null;
}
