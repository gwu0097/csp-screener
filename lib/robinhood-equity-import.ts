// Robinhood equity executions: land every filled execution the courier
// sent (audit trail, unique on execution_id), then import the SELLS of
// shares the app holds in a robinhood stock_long lot as stock sales
// through runBulkCreate — the same path as the Schwab TRADE/EQUITY
// branch in lib/schwab-account-import.ts. What happens to each row is
// decided by lib/robinhood-equity.ts.
//
// Equity rows share robinhood_account_transactions with option fills:
// execution_id carries the "rh-equity-exec-" prefix (the same string
// used as fills.external_id), and strike/expiry/option_type are null —
// which is how the option-fill processor tells them apart.
import { createServerClient } from "@/lib/supabase";
import { runBulkCreate, type StockTradeInput } from "@/lib/bulk-create-trades";
import { todayEasternIso } from "@/lib/expire-positions";
import type { EquityExecution } from "@/lib/robinhood-courier-payload";
import {
  EQUITY_EXTERNAL_ID_PREFIX,
  EXISTING_SALES_LOOKBACK_DAYS,
  aggregateOrders,
  buildExistingSales,
  classifyEquityExecution,
  equityExternalId,
  etDate,
  type ExistingSale,
} from "@/lib/robinhood-equity";

type Sb = ReturnType<typeof createServerClient>;

export type EquityReport = {
  seen: number;
  landed: number;
  salesSubmitted: number;
  skipped: number;
  waiting: number;
  warnings: string[];
  errors: string[];
};

export function isEquityRow(r: { execution_id: string; option_type: string | null }): boolean {
  return r.option_type === null && r.execution_id.startsWith(EQUITY_EXTERNAL_ID_PREFIX);
}

export type EquityLots = {
  /** Symbols with an open robinhood stock_long lot. */
  openLotSymbols: Set<string>;
  /** Shares still open per symbol across those lots (open − close fills). */
  openLotShares: Map<string, number>;
  /** Symbols with any robinhood row (option or stock, any status). */
  trackedSymbols: Set<string>;
  recordedExternalIds: Set<string>;
  existingSales: ExistingSale[];
};

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The app's side of the equity picture for `symbols`: shared by the sale
 * import below and reconcile's share evidence
 * (lib/robinhood-reconcile-apply.ts). Lots in ANY status are read for
 * existing sales — a hand-entered sale may have closed its lot. Throws on
 * a failed read: callers must not act on a partial picture. */
export async function loadEquityLots(
  sb: Sb,
  adminUserId: string,
  symbols: string[],
  externalIds: string[],
  todayEt: string,
): Promise<EquityLots> {
  const out: EquityLots = {
    openLotSymbols: new Set(),
    openLotShares: new Map(),
    trackedSymbols: new Set(),
    recordedExternalIds: new Set(),
    existingSales: [],
  };
  if (externalIds.length > 0) {
    const idRes = await sb.from("fills").select("external_id").eq("user_id", adminUserId).in("external_id", externalIds);
    if (idRes.error) throw new Error(`recorded-fill lookup failed: ${idRes.error.message}`);
    for (const f of (idRes.data ?? []) as Array<{ external_id: string | null }>) if (f.external_id) out.recordedExternalIds.add(f.external_id);
  }
  if (symbols.length === 0) return out;
  const posRes = await sb
    .from("positions")
    .select("id,symbol,position_type,status,closed_date")
    .eq("user_id", adminUserId)
    .eq("broker", "robinhood")
    .in("symbol", symbols);
  if (posRes.error) throw new Error(`positions lookup failed: ${posRes.error.message}`);
  const positions = (posRes.data ?? []) as Array<{ id: string; symbol: string; position_type: string | null; status: string; closed_date: string | null }>;
  for (const p of positions) out.trackedSymbols.add(p.symbol);
  const since = addDays(todayEt, -EXISTING_SALES_LOOKBACK_DAYS);
  const lots = positions.filter(
    (p) => p.position_type === "stock_long" && (p.status === "open" || !p.closed_date || String(p.closed_date).slice(0, 10) >= since),
  );
  for (const l of lots) if (l.status === "open") out.openLotSymbols.add(l.symbol);
  if (lots.length === 0) return out;
  const fillsRes = await sb
    .from("fills")
    .select("position_id,fill_type,contracts,premium,fill_date,external_id")
    .eq("user_id", adminUserId)
    .in("position_id", lots.map((l) => l.id));
  if (fillsRes.error) throw new Error(`lot fills read failed: ${fillsRes.error.message}`);
  const fills = (fillsRes.data ?? []) as Array<{ position_id: string; fill_type: string; contracts: number; premium: number; fill_date: string; external_id: string | null }>;
  if (fills.length >= 1000) throw new Error("lot fills read may be cut off (1000+ rows)");
  out.existingSales = buildExistingSales(lots, fills, since);
  const openIds = new Map(lots.filter((l) => l.status === "open").map((l) => [l.id, l.symbol]));
  for (const f of fills) {
    const sym = openIds.get(f.position_id);
    if (!sym) continue;
    const sign = f.fill_type === "open" ? 1 : f.fill_type === "close" ? -1 : 0;
    out.openLotShares.set(sym, (out.openLotShares.get(sym) ?? 0) + sign * Number(f.contracts));
  }
  return out;
}

async function mark(sb: Sb, id: string, outcome: string, detail: string): Promise<void> {
  const res = await sb
    .from("robinhood_account_transactions")
    .update({ processed: true, processed_at: new Date().toISOString(), process_outcome: outcome, process_detail: detail })
    .eq("id", id);
  if (res.error) console.warn(`[robinhood-equity] mark(${id}) failed: ${res.error.message}`);
}

export async function importRobinhoodEquity(
  adminUserId: string,
  accountNumber: string,
  executions: EquityExecution[],
  opts: { sb?: Sb; todayEt?: string } = {},
): Promise<EquityReport> {
  const sb = opts.sb ?? createServerClient();
  const todayEt = opts.todayEt ?? todayEasternIso();
  const report: EquityReport = { seen: executions.length, landed: 0, salesSubmitted: 0, skipped: 0, waiting: 0, warnings: [], errors: [] };

  for (const ex of executions) {
    const ins = await sb
      .from("robinhood_account_transactions")
      .insert({
        execution_id: equityExternalId(ex.executionId),
        order_id: ex.orderId,
        account_number: accountNumber,
        broker: "robinhood",
        symbol: ex.symbol,
        strike: null,
        expiry: null,
        option_type: null,
        side: ex.side,
        position_effect: null,
        contracts: ex.quantity,
        price: ex.price,
        trade_date: etDate(ex.timestamp),
        execution_timestamp: ex.timestamp,
        raw: { kind: "equity", ...ex },
      })
      .select("id")
      .maybeSingle();
    if (ins.error) {
      if (!ins.error.message.includes("duplicate key")) report.errors.push(`land equity ${ex.executionId} failed: ${ins.error.message}`);
      continue;
    }
    report.landed += 1;
  }

  const unRes = await sb
    .from("robinhood_account_transactions")
    .select("id,execution_id,order_id,symbol,option_type,side,contracts,price,trade_date")
    .eq("broker", "robinhood")
    .eq("processed", false);
  if (unRes.error) {
    report.errors.push(`equity: unprocessed read failed: ${unRes.error.message}`);
    return report;
  }
  const rows = ((unRes.data ?? []) as Array<{
    id: string;
    execution_id: string;
    order_id: string;
    symbol: string;
    option_type: string | null;
    side: string | null;
    contracts: number;
    price: number;
    trade_date: string;
  }>).filter(isEquityRow);
  if (rows.length === 0) return report;

  const sellSymbols = Array.from(new Set(rows.filter((r) => r.side === "sell").map((r) => r.symbol)));
  let lots: EquityLots;
  try {
    lots = await loadEquityLots(sb, adminUserId, sellSymbols, rows.map((r) => r.execution_id), todayEt);
  } catch (e) {
    // Unknown state: leave every row unprocessed for the next run.
    report.errors.push(`equity: ${e instanceof Error ? e.message : e}`);
    return report;
  }
  // Every execution of each order, landed in this run or an earlier one,
  // so a hand-entered sale of the whole order is recognised.
  const orderIds = Array.from(new Set(rows.map((r) => r.order_id)));
  const ordRes = await sb
    .from("robinhood_account_transactions")
    .select("execution_id,order_id,option_type,contracts,price")
    .eq("broker", "robinhood")
    .in("order_id", orderIds);
  if (ordRes.error) {
    report.errors.push(`equity: order executions read failed: ${ordRes.error.message}`);
    return report;
  }
  const orderTotals = aggregateOrders(
    ((ordRes.data ?? []) as Array<{ execution_id: string; order_id: string; option_type: string | null; contracts: number; price: number }>)
      .filter(isEquityRow)
      .map((r) => ({ orderId: r.order_id, shares: Number(r.contracts), price: Number(r.price) })),
  );
  const ctx = { ...lots, orderTotals, todayEt };

  const submit: Array<{ rowId: string; input: StockTradeInput }> = [];
  for (const r of rows) {
    const v = classifyEquityExecution(
      {
        side: r.side === "buy" ? "buy" : "sell",
        symbol: r.symbol,
        externalId: r.execution_id,
        shares: Number(r.contracts),
        price: Number(r.price),
        date: r.trade_date,
        orderId: r.order_id,
      },
      ctx,
    );
    if (v.kind === "submit") {
      submit.push({
        rowId: r.id,
        input: { symbol: r.symbol, action: "sell", shares: Number(r.contracts), price: Number(r.price), date: r.trade_date, broker: "robinhood", externalId: r.execution_id },
      });
    } else if (v.kind === "wait") {
      report.waiting += 1;
      report.warnings.push(v.detail);
    } else {
      report.skipped += 1;
      if (v.kind === "review") report.warnings.push(v.detail);
      await mark(sb, r.id, v.outcome, v.detail);
    }
  }
  if (submit.length === 0) return report;

  type BulkJson = { errors?: string[]; duplicates?: string[]; requires_confirmation?: boolean; fills_inserted?: number };
  const run = async (items: typeof submit) =>
    runBulkCreate(adminUserId, { stockTrades: items.map((s) => s.input), sourceTimezone: "UTC", confirmDuplicates: false, deferEnrichment: true });
  const batch = await run(submit);
  if (batch.status === 200) {
    report.salesSubmitted += submit.length;
    for (const s of submit) await mark(sb, s.rowId, "submitted", "stock sale imported");
    return report;
  }
  // No partial success in bulk-create: retry one at a time, in order
  // (sells of one lot draw it down FIFO), so only the bad row is flagged.
  for (const s of submit) {
    const single = await run([s]);
    const json = (await single.json()) as BulkJson;
    if (single.status === 200) {
      report.salesSubmitted += 1;
      await mark(sb, s.rowId, "submitted", "stock sale imported (individual retry after batch failure)");
    } else {
      const detail = (json.errors ?? []).join("; ") || `status ${single.status}`;
      report.errors.push(`equity ${s.input.externalId}: ${detail}`);
      await mark(sb, s.rowId, "error_bulk_create_failed", detail);
    }
  }
  return report;
}
