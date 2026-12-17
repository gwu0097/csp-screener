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
  /** The Robinhood order this execution belongs to (see aggregateOrders). */
  orderId?: string;
  /** Execution timestamp (ISO), for reconcile's sold-after-snapshot evidence. */
  timestamp?: string;
};

export type OrderTotal = { shares: number; price: number };

/** Shares and share-weighted price per order. One order can fill in
 * several executions while a hand-entered sale records the whole order
 * once (600 @ $77.80, not 400 + 200), so a manual match compares orders,
 * not executions. Import still writes one fill per execution. */
export function aggregateOrders(rows: Array<{ orderId: string; shares: number; price: number }>): Map<string, OrderTotal> {
  const acc = new Map<string, { shares: number; value: number }>();
  for (const r of rows) {
    const a = acc.get(r.orderId) ?? { shares: 0, value: 0 };
    a.shares += r.shares;
    a.value += r.shares * r.price;
    acc.set(r.orderId, a);
  }
  return new Map(Array.from(acc.entries()).map(([k, a]) => [k, { shares: a.shares, price: a.shares > 0 ? a.value / a.shares : 0 }]));
}

export type ExistingSale = { symbol: string; date: string; shares: number; price: number; externalId: string | null };

/** How far back hand-entered sales are compared — beyond the courier's
 * 7-day window plus NO_LOT_GRACE_DAYS, so a waiting execution still sees
 * the sale that closed its lot. */
export const EXISTING_SALES_LOOKBACK_DAYS = 30;

/** Sales already on the app's robinhood stock lots, OPEN OR CLOSED: a
 * hand-entered sale that sold a whole lot closes it, and reading only open
 * lots made it invisible — the courier's execution then sold the next lot
 * of that symbol a second time. */
export function buildExistingSales(
  lots: Array<{ id: string; symbol: string }>,
  fills: Array<{ position_id: string; fill_type: string; contracts: number; premium: number; fill_date: string; external_id: string | null }>,
  sinceDate: string,
): ExistingSale[] {
  const symById = new Map(lots.map((l) => [l.id, l.symbol]));
  return fills
    .filter((f) => f.fill_type === "close" && symById.has(f.position_id) && String(f.fill_date).slice(0, 10) >= sinceDate)
    .map((f) => ({ symbol: symById.get(f.position_id)!, date: String(f.fill_date).slice(0, 10), shares: Number(f.contracts), price: Number(f.premium), externalId: f.external_id }));
}

function sameTerms(sale: ExistingSale, symbol: string, date: string, shares: number, price: number): boolean {
  return sale.symbol === symbol && sale.date === date && Number(sale.shares) === shares && Math.abs(Number(sale.price) - price) < 0.01;
}

/** A sale already on a lot with no Robinhood id (entered by hand) that
 * has this execution's — or its whole order's — terms. */
export function matchesManualSale(row: EquitySellRow, existing: ExistingSale[], orderTotals?: Map<string, OrderTotal>): boolean {
  const manual = existing.filter((s) => !(s.externalId ?? "").startsWith(EQUITY_EXTERNAL_ID_PREFIX));
  const order = row.orderId ? orderTotals?.get(row.orderId) : undefined;
  return manual.some(
    (s) => sameTerms(s, row.symbol, row.date, row.shares, row.price) || (!!order && sameTerms(s, row.symbol, row.date, order.shares, order.price)),
  );
}

/** Sales in this payload that the app hasn't recorded (no fill with the
 * id, no matching hand-entered sale) — shares that may have arrived and
 * left again before the app saw them. Feeds reconcile's share evidence,
 * which also checks WHEN they sold. */
export function unrecordedSells(
  rows: EquitySellRow[],
  recordedExternalIds: Set<string>,
  existing: ExistingSale[],
  orderTotals?: Map<string, OrderTotal>,
): EquitySellRow[] {
  return rows.filter(
    (r) => r.side === "sell" && !recordedExternalIds.has(r.externalId) && !matchesManualSale(r, existing, orderTotals),
  );
}

/** unrecordedSells, totalled per symbol. */
export function unrecordedSellShares(
  rows: EquitySellRow[],
  recordedExternalIds: Set<string>,
  existing: ExistingSale[],
  orderTotals?: Map<string, OrderTotal>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of unrecordedSells(rows, recordedExternalIds, existing, orderTotals)) out.set(r.symbol, (out.get(r.symbol) ?? 0) + r.shares);
  return out;
}

export type EquityContext = {
  /** Symbols with an open robinhood stock_long lot. */
  openLotSymbols: Set<string>;
  /** Symbols with ANY robinhood option or stock row in the app, open or closed. */
  trackedSymbols: Set<string>;
  /** external_ids already on a fill. */
  recordedExternalIds: Set<string>;
  /** Close fills already on that symbol's robinhood stock lots, open or
   * closed (buildExistingSales). */
  existingSales: ExistingSale[];
  /** Per-order totals of the executions being classified (aggregateOrders). */
  orderTotals?: Map<string, OrderTotal>;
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
  // A hand-entered sale carries no broker id, so the id check above
  // can't see it; the same shares at the same price on the same day (per
  // execution or per whole order) is that sale. Checked before the lot
  // test: the sale may have closed the lot it sold.
  if (ctx.trackedSymbols.has(row.symbol) && matchesManualSale(row, ctx.existingSales, ctx.orderTotals)) {
    return {
      kind: "review",
      outcome: "skipped_possible_manual_duplicate",
      detail: `${row.symbol}: ${row.shares} @ $${row.price} on ${row.date} matches a sale already recorded by hand — not imported twice`,
    };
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
  return { kind: "submit" };
}
