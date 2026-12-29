import type { Currency } from "./types";

export const MINOR_DIGITS: Record<Currency, number> = {
  USD: 2,
  EUR: 2,
  JPY: 0,
};

export function assertMinor(amount: number, label: string): void {
  if (!Number.isInteger(amount)) {
    throw new Error(`${label} must be an integer minor-unit amount`);
  }
}

/** Half-up rounding for non-negative values, using integer arithmetic where possible. */
export function roundHalfUp(value: number): number {
  if (!Number.isFinite(value)) throw new Error("non-finite money");
  return Math.floor(value + 0.5);
}

export function mulDivRound(amount: number, numer: number, denom: number): number {
  if (denom === 0) return 0;
  const raw = (amount * numer) / denom;
  return roundHalfUp(raw);
}

export function formatMoney(amountMinor: number, currency: Currency): string {
  const digits = MINOR_DIGITS[currency];
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  if (digits === 0) return `${sign}${currency} ${abs.toLocaleString("en-US")}`;
  const whole = Math.floor(abs / 10 ** digits).toLocaleString("en-US");
  const frac = String(abs % 10 ** digits).padStart(digits, "0");
  return `${sign}${currency} ${whole}.${frac}`;
}

export function parseRate(rate: string): number {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`invalid FX rate ${rate}`);
  return n;
}

export function convertMinor(amountMinor: number, rate: number): number {
  return roundHalfUp(amountMinor * rate);
}
