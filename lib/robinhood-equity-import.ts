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
import { EQUITY_EXTERNAL_ID_PREFIX, classifyEquityExecution, equityExternalId, etDate } from "@/lib/robinhood-equity";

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
    .select("id,execution_id,symbol,option_type,side,contracts,price,trade_date")
    .eq("broker", "robinhood")
    .eq("processed", false);
  if (unRes.error) {
    report.errors.push(`equity: unprocessed read failed: ${unRes.error.message}`);
    return report;
  }
  const rows = ((unRes.data ?? []) as Array<{
    id: string;
    execution_id: string;
    symbol: string;
    option_type: string | null;
    side: string | null;
    contracts: number;
    price: number;
    trade_date: string;
  }>).filter(isEquityRow);
  if (rows.length === 0) return report;

  const sellSymbols = Array.from(new Set(rows.filter((r) => r.side === "sell").map((r) => r.symbol)));
  const ctx = {
    openLotSymbols: new Set<string>(),
    trackedSymbols: new Set<string>(),
    recordedExternalIds: new Set<string>(),
    existingSales: [] as Array<{ symbol: string; date: string; shares: number; price: number; externalId: string | null }>,
    todayEt,
  };
  if (sellSymbols.length > 0) {
    const posRes = await sb
      .from("positions")
      .select("id,symbol,position_type,status")
      .eq("user_id", adminUserId)
      .eq("broker", "robinhood")
      .in("symbol", sellSymbols);
    const idRes = await sb
      .from("fills")
      .select("external_id")
      .eq("user_id", adminUserId)
      .in("external_id", rows.map((r) => r.execution_id));
    if (posRes.error || idRes.error) {
      // Unknown state: leave every row unprocessed for the next run.
      report.errors.push(`equity: lookup failed: ${(posRes.error ?? idRes.error)?.message}`);
      return report;
    }
    const positions = (posRes.data ?? []) as Array<{ id: string; symbol: string; position_type: string | null; status: string }>;
    const lots = positions.filter((p) => p.position_type === "stock_long" && p.status === "open");
    for (const p of positions) ctx.trackedSymbols.add(p.symbol);
    for (const l of lots) ctx.openLotSymbols.add(l.symbol);
    for (const f of (idRes.data ?? []) as Array<{ external_id: string | null }>) if (f.external_id) ctx.recordedExternalIds.add(f.external_id);
    if (lots.length > 0) {
      const salesRes = await sb
        .from("fills")
        .select("position_id,fill_type,contracts,premium,fill_date,external_id")
        .eq("user_id", adminUserId)
        .eq("fill_type", "close")
        .in("position_id", lots.map((l) => l.id));
      if (salesRes.error) {
        report.errors.push(`equity: existing-sales read failed: ${salesRes.error.message}`);
        return report;
      }
      const symById = new Map(lots.map((l) => [l.id, l.symbol]));
      for (const f of (salesRes.data ?? []) as Array<{ position_id: string; contracts: number; premium: number; fill_date: string; external_id: string | null }>) {
        ctx.existingSales.push({ symbol: symById.get(f.position_id) ?? "", date: String(f.fill_date).slice(0, 10), shares: Number(f.contracts), price: Number(f.premium), externalId: f.external_id });
      }
    }
  }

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
