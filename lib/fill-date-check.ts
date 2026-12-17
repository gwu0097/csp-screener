// Fill-date sanity check for bulk-create. Pure, so it is unit-tested
// (fill-date-check.test.ts).
//
// A fill date is invalid when it lands on a weekend (US markets closed)
// or is in the future. A date more than 30 days before the import is
// ALSO rejected for hand/screenshot input: the time-as-date screenshot
// bug produced dates months in the past (e.g. "3:26" → 2026-03-26) that
// the future-only check never caught.
//
// Broker-sourced fills (they carry the broker's execution/activity id)
// are exempt from the 30-day rule: their date comes from the broker,
// and a catch-up replay is legitimately old. Without the exemption the
// 2026-12-17 repair silently skipped Schwab's 11-10 and Robinhood's
// 11-06 / 11-16 NOW share sales, and every later sale then drew down the
// wrong lot. Returns the rejection reason, or null when valid.
export const STALE_FILL_DAYS = 30;

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000);
}

export function fillDateProblem(
  fillDate: string,
  importDate: string,
  opts: { brokerSourced?: boolean } = {},
): string | null {
  const dow = new Date(fillDate + "T00:00:00Z").getUTCDay();
  if (dow === 6 || dow === 0) {
    return `falls on a ${dow === 6 ? "Saturday" : "Sunday"} — markets are closed`;
  }
  if (fillDate > importDate) {
    return "is in the future";
  }
  if (!opts.brokerSourced && daysBetween(importDate, fillDate) > STALE_FILL_DAYS) {
    return `is more than ${STALE_FILL_DAYS} days before this import — likely a misparsed date`;
  }
  return null;
}
