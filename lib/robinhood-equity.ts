// What to do with one filled Robinhood equity execution. Pure; the I/O
// (landing, lookups, runBulkCreate) is in lib/robinhood-account-import.ts.
//
// Mirrors the Schwab TRADE/EQUITY branch (lib/schwab-account-import.ts):
// only SELLS are imported, as stock sales against an assignment lot.
// Shares only enter this app through put assignment, so a buy (DRIP,
// a manual purchase) has nothing to attach to and is skipped.
//
// A sale of a symbol the app has never held at Robinhood (NKE, SGOV,
// VAW... long-term holdings) is landed for the audit trail and skipped —
// never an error. A sale of a symbol the app DOES trade there but with
// no open lot yet usually means the assignment that created the shares
// hasn't been recorded yet (reconcile runs first each run, but can be
// capped or blocked): it waits for a later run, and only after
// NO_LOT_GRACE_DAYS becomes an error for the review panel.

export const EQUITY_EXTERNAL_ID_PREFIX = "rh-equity-exec-";
export const NO_LOT_GRACE_DAYS = 14;

/** fills.external_id for a Robinhood equity execution. The prefix is
 * already in prod (one hand-entered fix), so imports dedupe against it. */
export function equityExternalId(executionId: string): string {
  return executionId.startsWith(EQUITY_EXTERNAL_ID_PREFIX) ? executionId : `${EQUITY_EXTERNAL_ID_PREFIX}${executionId}`;
}

/** Market (Eastern) calendar date of an execution timestamp. */
export function etDate(timestamp: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(timestamp));
}

export type EquitySellRow = {
  side: "buy" | "sell";
  symbol: string;
  externalId: string;
  shares: number;
  price: number;
  date: string;
};

export type EquityContext = {
  /** Symbols with an open robinhood stock_long lot. */
  openLotSymbols: Set<string>;
  /** Symbols with ANY robinhood option or stock row in the app, open or closed. */
  trackedSymbols: Set<string>;
  /** external_ids already on a fill. */
  recordedExternalIds: Set<string>;
  /** Close fills already on that symbol's robinhood stock lots (for a
   * sale the user may have entered by hand, with no broker id). */
  existingSales: Array<{ symbol: string; date: string; shares: number; price: number; externalId: string | null }>;
  todayEt: string;
};

export type EquityVerdict =
  | { kind: "submit" }
  | { kind: "skip"; outcome: "skipped_equity_buy" | "skipped_untracked_equity" | "skipped_duplicate"; detail: string }
  | { kind: "review"; outcome: "skipped_possible_manual_duplicate" | "error_no_open_lot"; detail: string }
  | { kind: "wait"; detail: string };

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000);
}

export function classifyEquityExecution(row: EquitySellRow, ctx: EquityContext): EquityVerdict {
  if (row.side === "buy") return { kind: "skip", outcome: "skipped_equity_buy", detail: "equity buy — shares enter the app only by assignment" };
  if (ctx.recordedExternalIds.has(row.externalId)) {
    return { kind: "skip", outcome: "skipped_duplicate", detail: `fill ${row.externalId} already recorded` };
  }
  if (!ctx.openLotSymbols.has(row.symbol)) {
    if (!ctx.trackedSymbols.has(row.symbol)) {
      return { kind: "skip", outcome: "skipped_untracked_equity", detail: `${row.symbol} isn't traded in the app at Robinhood — kept for the record` };
    }
    if (daysBetween(row.date, ctx.todayEt) < NO_LOT_GRACE_DAYS) {
      return { kind: "wait", detail: `${row.symbol}: no open Robinhood stock lot yet — retrying next run` };
    }
    return { kind: "review", outcome: "error_no_open_lot", detail: `${row.symbol}: sale of ${row.shares} on ${row.date} has no open Robinhood stock lot after ${NO_LOT_GRACE_DAYS} days — record the assignment, then the sale` };
  }
  // A hand-entered sale carries no broker id, so the id check above
  // can't see it; the same shares at the same price on the same day is
  // that sale. Importing it again would sell the lot twice.
  const manual = ctx.existingSales.find(
    (s) =>
      s.symbol === row.symbol &&
      s.date === row.date &&
      Number(s.shares) === row.shares &&
      Math.abs(Number(s.price) - row.price) < 0.005 &&
      !(s.externalId ?? "").startsWith(EQUITY_EXTERNAL_ID_PREFIX),
  );
  if (manual) {
    return {
      kind: "review",
      outcome: "skipped_possible_manual_duplicate",
      detail: `${row.symbol}: ${row.shares} @ $${row.price} on ${row.date} matches a sale already on the lot — not imported twice`,
    };
  }
  return { kind: "submit" };
}
