// Pure expiry classification, split out of lib/expire-positions.ts so
// node --test can load it (that file imports "@/lib/..." aliases, which
// the test runner can't resolve). lib/expire-positions.ts re-exports
// classifyFromSnapshot, so its callers are unchanged.
//
// Self-contained on purpose (see lib/robinhood-calendar-validate.ts):
// safety() mirrors safetyNumerator in lib/positions.ts — keep identical.

export type ExpiryClassification = "auto_expire" | "verify_assignment" | "pending";

function safety(stockPrice: number, strike: number, optionType: "put" | "call"): number {
  return optionType === "call" ? strike - stockPrice : stockPrice - strike;
}

// Pure classifier — inputs only, no DB.
//
// pctFromStrike is safety-signed: positive = OTM/safe, negative = ITM,
// for either put or call — NOT the raw (stock-strike)/strike fraction,
// which is only correct for puts. optionType defaults to 'put' so
// existing callers that don't pass it keep their historical behavior.
//
// Rule cascade (first match wins):
//   1. pctFromStrike > 0.05                           → auto_expire
//      >5% OTM at expiry — certainly worthless, so we don't need an
//      option_price to confirm. This catches deep-OTM strikes that
//      drop out of the chain entirely (option_price is null).
//   2. pctFromStrike > 0.02 AND optionPrice < $0.15   → auto_expire
//      Moderately OTM with a confirmed near-zero option price.
//      $0.15 (not $0.05) tolerates intraday snapshots that haven't
//      decayed all the way to zero by close.
//   3. pctFromStrike < 0.02                           → verify_assignment
//      Within 2% of strike — assignment is plausible, user must confirm.
//   4. else                                           → pending
//      Ambiguous (e.g. 2-5% OTM with no option_price): we don't auto-
//      close, but flag for review.
export function classifyFromSnapshot(
  strike: number,
  snapshot: { stock_price: number | null; option_price: number | null } | null,
  optionType: "put" | "call" = "put",
): {
  classification: ExpiryClassification;
  pctFromStrike: number | null;
} {
  if (!snapshot) return { classification: "pending", pctFromStrike: null };
  const stockPrice = snapshot.stock_price;
  const optionPrice = snapshot.option_price;
  if (stockPrice === null || !Number.isFinite(stockPrice) || strike <= 0) {
    return { classification: "pending", pctFromStrike: null };
  }
  const pctFromStrike = safety(stockPrice, strike, optionType) / strike;
  if (pctFromStrike > 0.05) {
    return { classification: "auto_expire", pctFromStrike };
  }
  if (pctFromStrike > 0.02 && optionPrice !== null && optionPrice < 0.15) {
    return { classification: "auto_expire", pctFromStrike };
  }
  if (pctFromStrike < 0.02) {
    return { classification: "verify_assignment", pctFromStrike };
  }
  return { classification: "pending", pctFromStrike };
}

// Which price an expired position is judged by. A contract that expired
// on an EARLIER day settles on that day's close; today's live price says
// nothing about it (HIMS $17P 11/13 was marked "assigned" on 2026-12-17
// because HIMS was $13.12 that day — it closed $19.73 on 11/13 and
// expired worthless). Only an expiry of today (after the close) may use
// the live chain, which then IS the closing view.
export function expiryPriceSource(expiry: string, todayEt: string): "expiry_close" | "live" {
  return expiry < todayEt ? "expiry_close" : "live";
}

export type DailyBar = { date: Date | string; close: number | null | undefined };

// The close of the bar dated `date` (YYYY-MM-DD), or null. Yahoo stamps
// a daily bar at the session OPEN in UTC (13:30/14:30Z — see
// getHistoricalEarningsMovements in lib/yahoo.ts) or at 00:00Z
// depending on the endpoint; the UTC calendar date is the trading day
// in both cases. No nearest-bar fallback: a missing bar (holiday,
// halted, data gap) is unknown, never a neighbouring day's price.
export function closeOnDate(bars: DailyBar[], date: string): number | null {
  for (const b of bars) {
    const d = b.date instanceof Date ? b.date : new Date(b.date);
    if (!Number.isFinite(d.getTime())) continue;
    if (d.toISOString().slice(0, 10) !== date) continue;
    const c = Number(b.close);
    return Number.isFinite(c) && c > 0 ? c : null;
  }
  return null;
}
