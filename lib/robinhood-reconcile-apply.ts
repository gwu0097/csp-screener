// Applies lib/robinhood-reconcile.ts's decisions to the database: reads
// the app's open robinhood short puts, compares them with the broker
// positions the courier sent, and records each drop through the same
// writers the Schwab importer uses for its RECEIVE_AND_DELIVER events
// (autoExpirePosition, recordAssignment + createStockFromAssignment,
// splitPositionContracts for part of a row). Called by
// lib/robinhood-account-import.ts AFTER the run's option fills are
// imported (a close this run just recorded must not read as a drop) and
// BEFORE its equity sells (a same-day share sale needs the lot this
// creates). Assignments additionally need shares seen ARRIVING
// (lib/robinhood-reconcile.ts shareEvidence): pending from option events,
// an increase since the previous clean run's stored broker snapshot
// (robinhood_account_poll_runs.broker_snapshot), or sales after the last
// snapshot that still held the put.
import { createServerClient } from "@/lib/supabase";
import { autoExpirePosition, fetchExpiryClose, recordAssignment, todayEasternIso } from "@/lib/expire-positions";
import { createStockFromAssignment } from "@/lib/positions";
import { splitPositionContracts } from "@/lib/position-split";
import {
  MAX_RECONCILE_ACTIONS_PER_RUN,
  allocateDrop,
  capActions,
  contractKey,
  decideDrop,
  findDrops,
  needsExpiryClose,
  contractCovered,
  implausibleEmptySnapshot,
  shareEvidence,
  parseBrokerSnapshot,
  type OrderWindow,
  type SnapshotRun,
  type AppShortLeg,
  type BrokerShortPosition,
  type Decision,
  type Drop,
} from "@/lib/robinhood-reconcile";
import type { BrokerEquityPosition, EquityExecution } from "@/lib/robinhood-courier-payload";
import { aggregateOrders, equityExternalId, etDate, unrecordedSells, type EquitySellRow } from "@/lib/robinhood-equity";
import { loadEquityLots } from "@/lib/robinhood-equity-import";

type Sb = ReturnType<typeof createServerClient>;

export type ReconcileReport = {
  expired: number;
  assigned: number;
  warnings: string[];
  errors: string[];
};

// Order states that mean a working (unfilled or partly filled) order —
// Robinhood's state list from the get_option_orders tool description.
const WORKING_ORDER_STATES = new Set(["queued", "confirmed", "unconfirmed", "partially_filled", "pending_cancelled", "new"]);

// The wrapper returns at most ~1000 rows; a result that size may be cut
// off, and a cut-off fill list would understate what's open.
const ROW_CAP = 1000;

type RawOrder = {
  chain_symbol?: string;
  state?: string;
  legs?: Array<{ strike_price?: string; expiration_date?: string; option_type?: string }>;
};

function workingOrderKeys(orders: unknown[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const o of orders as RawOrder[]) {
    if (!o || !WORKING_ORDER_STATES.has(String(o.state))) continue;
    for (const leg of o.legs ?? []) {
      const key = contractKey({ symbol: String(o.chain_symbol), strike: Number(leg.strike_price), expiry: String(leg.expiration_date), optionType: String(leg.option_type) });
      out.set(key, `a ${o.state} order is working on it`);
    }
  }
  return out;
}

function logAction(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ evt: "robinhood_reconcile", ...fields }));
}

export async function reconcileRobinhoodPositions(
  adminUserId: string,
  broker: BrokerShortPosition[],
  orders: unknown[],
  opts: {
    lookbackSince?: string;
    runRowId?: string;
    todayEt?: string;
    sb?: Sb;
    /** This run's validated equity sections; null when either is missing
     * or rejected — then no assignment can be corroborated. */
    equity?: { executions: EquityExecution[]; positions: BrokerEquityPosition[] } | null;
    now?: string;
  } = {},
): Promise<ReconcileReport> {
  const sb = opts.sb ?? createServerClient();
  const todayEt = opts.todayEt ?? todayEasternIso();
  const report: ReconcileReport = { expired: 0, assigned: 0, warnings: [], errors: [] };

  if (!opts.lookbackSince) {
    report.warnings.push("reconcile skipped: no order lookback sent — can't tell which closes the app has seen");
    return report;
  }
  const now = opts.now ?? new Date().toISOString();

  const posRes = await sb
    .from("positions")
    .select("id,symbol,strike,expiry,option_type,direction,position_type,created_at,opened_date")
    .eq("user_id", adminUserId)
    .eq("broker", "robinhood")
    .eq("status", "open")
    .eq("option_type", "put")
    .order("created_at", { ascending: true });
  if (posRes.error) {
    report.errors.push(`reconcile: open positions read failed: ${posRes.error.message}`);
    return report;
  }
  const rows = ((posRes.data ?? []) as Array<{
    id: string;
    symbol: string;
    strike: number;
    expiry: string;
    option_type: string;
    direction: string | null;
    position_type: string | null;
    created_at: string;
    opened_date: string | null;
  }>).filter((r) => (r.position_type ?? "option") === "option" && r.direction !== "long");
  if ((posRes.data ?? []).length >= ROW_CAP) {
    report.errors.push(`reconcile: ${ROW_CAP}+ open rows — list may be cut off, not reconciling`);
    return report;
  }
  if (rows.length === 0) return report;

  const fillsRes = await sb
    .from("fills")
    .select("position_id,fill_type,contracts")
    .in("position_id", rows.map((r) => r.id))
    .eq("user_id", adminUserId);
  if (fillsRes.error || (fillsRes.data ?? []).length >= ROW_CAP) {
    report.errors.push(`reconcile: fills read failed or cut off: ${fillsRes.error?.message ?? `${ROW_CAP}+ rows`}`);
    return report;
  }
  const remaining = new Map<string, number>();
  for (const f of (fillsRes.data ?? []) as Array<{ position_id: string; fill_type: string; contracts: number }>) {
    const sign = f.fill_type === "open" ? 1 : f.fill_type === "close" ? -1 : 0;
    remaining.set(f.position_id, (remaining.get(f.position_id) ?? 0) + sign * Number(f.contracts));
  }
  const legs: AppShortLeg[] = rows.map((r) => ({
    positionId: r.id,
    symbol: r.symbol,
    strike: Number(r.strike),
    expiry: r.expiry,
    optionType: "put",
    remaining: Math.max(0, remaining.get(r.id) ?? 0),
    createdAt: r.created_at,
  }));

  if (implausibleEmptySnapshot(legs, broker, todayEt)) {
    report.warnings.push("reconcile skipped: Robinhood returned no open short options while the app holds several unexpired short puts — not trusted");
    return report;
  }

  // A contract with an option fill that hasn't imported cleanly may have
  // dropped because of that unrecorded close — not an assignment.
  const blocked = workingOrderKeys(orders);
  const dirtyRes = await sb
    .from("robinhood_account_transactions")
    .select("symbol,strike,expiry,option_type,processed,process_outcome")
    .eq("broker", "robinhood")
    .eq("dismissed", false)
    .eq("processed", false);
  const failedRes = await sb
    .from("robinhood_account_transactions")
    .select("symbol,strike,expiry,option_type,processed,process_outcome")
    .eq("broker", "robinhood")
    .eq("dismissed", false)
    .eq("process_outcome", "error_bulk_create_failed");
  if (dirtyRes.error || failedRes.error) {
    report.errors.push(`reconcile: import-status read failed: ${(dirtyRes.error ?? failedRes.error)?.message}`);
    return report;
  }
  for (const t of [...(dirtyRes.data ?? []), ...(failedRes.data ?? [])] as Array<{ symbol: string; strike: number | null; expiry: string | null; option_type: string | null; processed: boolean }>) {
    if (t.option_type !== "put" && t.option_type !== "call") continue; // equity rows
    const key = contractKey({ symbol: t.symbol, strike: Number(t.strike), expiry: String(t.expiry), optionType: t.option_type });
    blocked.set(key, t.processed ? "an option fill for it failed to import" : "an option fill for it is still unprocessed");
  }

  // Order coverage, per contract. Every order since the contract was
  // opened must have reached the app, or a close filled in a courier
  // outage reads as a drop. A window counts only if that run's orders
  // all arrived and landed — the importer stamps lookback_since on the
  // run row only then (lib/robinhood-account-import.ts). Coverage is the
  // union of those windows walked back from now (coveredSince), so a run
  // that merely overlaps a post-outage run proves nothing.
  const openedAt = new Map<string, string>();
  for (const r of rows) {
    const t = [r.created_at, r.opened_date ? `${String(r.opened_date).slice(0, 10)}T00:00:00Z` : null]
      .filter((x): x is string => !!x && Number.isFinite(Date.parse(x)))
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const k = contractKey({ symbol: r.symbol, strike: Number(r.strike), expiry: r.expiry, optionType: "put" });
    const prevT = openedAt.get(k);
    if (t && (!prevT || Date.parse(t) < Date.parse(prevT))) openedAt.set(k, t);
  }
  const earliestOpen = Array.from(openedAt.values()).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? now;
  const winRes = await sb
    .from("robinhood_account_poll_runs")
    .select("id,lookback_since,run_finished_at")
    .eq("broker", "robinhood")
    .gte("lookback_since", "2000-01-01T00:00:00Z")
    .gte("run_finished_at", earliestOpen);
  if (winRes.error || (winRes.data ?? []).length >= ROW_CAP) {
    report.errors.push(`reconcile: poll-run history read failed or cut off: ${winRes.error?.message ?? `${ROW_CAP}+ rows`}`);
    return report;
  }
  const windows: OrderWindow[] = ((winRes.data ?? []) as Array<{ id: string; lookback_since: string; run_finished_at: string }>)
    .filter((r) => r.id !== opts.runRowId)
    .map((r) => ({ from: r.lookback_since, to: r.run_finished_at }));
  windows.push({ from: opts.lookbackSince, to: now }); // this run (orders complete, checked by the caller)
  for (const [k, t] of Array.from(openedAt.entries())) {
    if (!blocked.has(k) && !contractCovered(t, windows, now)) {
      blocked.set(k, `orders since it opened (${t.slice(0, 10)}) weren't all received — a courier gap; a close may be missing`);
    }
  }

  const { drops, notes } = findDrops(legs, broker, blocked);
  for (const n of notes) if (n.level === "warn") report.warnings.push(n.message);

  // Share evidence (null = no equity data: nothing can be assigned this
  // run). Per drop; an assignment claims its shares so a later drop of the
  // same symbol can't count them again (see the decide loop).
  const evidenceFor = new Map<string, number>();
  let evidenceAvailable = false;
  if (opts.equity && drops.length > 0) {
    const symbols = Array.from(new Set(drops.map((d) => d.symbol)));
    const sellRows: EquitySellRow[] = opts.equity.executions
      .filter((x) => x.side === "sell" && symbols.includes(x.symbol))
      .map((x) => ({
        side: "sell",
        symbol: x.symbol,
        externalId: equityExternalId(x.executionId),
        shares: x.quantity,
        price: x.price,
        date: etDate(x.timestamp),
        orderId: x.orderId,
        timestamp: x.timestamp,
      }));
    try {
      const lots = await loadEquityLots(sb, adminUserId, symbols, sellRows.map((x) => x.externalId), todayEt);
      const orderTotals = aggregateOrders(opts.equity.executions.map((x) => ({ orderId: x.orderId, shares: x.quantity, price: x.price })));
      const sells = unrecordedSells(sellRows, lots.recordedExternalIds, lots.existingSales, orderTotals);
      // Snapshots of earlier clean runs, back to when the oldest dropped
      // contract opened. An unreadable column (not migrated yet) leaves
      // only (a) pending shares as evidence.
      const histRes = await sb
        .from("robinhood_account_poll_runs")
        .select("id,run_finished_at,broker_snapshot")
        .eq("broker", "robinhood")
        .gte("lookback_since", "2000-01-01T00:00:00Z")
        .gte("run_finished_at", earliestOpen)
        .order("run_finished_at", { ascending: false })
        .limit(400);
      let history: SnapshotRun[] = [];
      if (histRes.error) {
        report.warnings.push(`reconcile: no stored broker snapshots (${histRes.error.message}) — only pending shares count as evidence`);
      } else {
        history = ((histRes.data ?? []) as Array<{ id: string; run_finished_at: string; broker_snapshot: unknown }>)
          .filter((r) => r.id !== opts.runRowId)
          .map((r) => ({ finishedAt: r.run_finished_at, snapshot: parseBrokerSnapshot(r.broker_snapshot) }))
          .filter((r): r is SnapshotRun => r.snapshot !== null);
      }
      for (const d of drops) {
        const bp = opts.equity.positions.find((x) => x.symbol === d.symbol);
        const ev = shareEvidence({
          key: d.key,
          symbol: d.symbol,
          pendingFromOptions: bp?.pendingFromOptions ?? 0,
          currentShares: bp?.quantity ?? 0,
          history,
          sells: sells.filter((x) => x.symbol === d.symbol).map((x) => ({ shares: x.shares, timestamp: x.timestamp ?? "" })),
        });
        evidenceFor.set(d.key, ev.total);
        logAction({ action: "evidence", key: d.key, ...ev });
      }
      evidenceAvailable = true;
    } catch (e) {
      report.warnings.push(`reconcile: share evidence unavailable (${e instanceof Error ? e.message : e}) — no assignments this run`);
    }
  }

  const decided: Array<{ drop: Drop; decision: Decision }> = [];
  const claimed = new Map<string, number>();
  for (const drop of drops) {
    let close: number | null = null;
    if (needsExpiryClose(drop, todayEt)) {
      try {
        close = await fetchExpiryClose(drop.symbol, drop.expiry);
      } catch (e) {
        console.warn(`[robinhood-reconcile] expiry close ${drop.symbol} ${drop.expiry} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    const seen = evidenceAvailable ? Math.max(0, (evidenceFor.get(drop.key) ?? 0) - (claimed.get(drop.symbol) ?? 0)) : null;
    const decision = decideDrop(drop, close, todayEt, seen);
    if (decision.action === "assign") claimed.set(drop.symbol, (claimed.get(drop.symbol) ?? 0) + drop.contracts * 100);
    if (decision.action === "none") {
      if (decision.level === "warn") report.warnings.push(`${drop.key}: app ${drop.appRemaining} vs Robinhood ${drop.brokerQuantity} — ${decision.reason}`);
      logAction({ action: "none", key: drop.key, contracts: drop.contracts, sharesSeen: seen, reason: decision.reason });
    }
    decided.push({ drop, decision });
  }

  const { act, deferred } = capActions(decided, MAX_RECONCILE_ACTIONS_PER_RUN);
  for (const d of deferred) report.warnings.push(d.message);

  for (const { drop, decision } of act) {
    if (decision.action === "none") continue;
    const alloc = allocateDrop(drop.rows, drop.contracts);
    if (!alloc) {
      report.errors.push(`${drop.key}: couldn't allocate ${drop.contracts} contract(s) across rows`);
      continue;
    }
    const targets: string[] = [];
    let splitError: string | null = null;
    for (const a of alloc) {
      if (!a.split) {
        targets.push(a.positionId);
        continue;
      }
      const split = await splitPositionContracts(sb, adminUserId, a.positionId, a.contracts, decision.date);
      if (!split.ok) {
        splitError = `couldn't split ${a.contracts} contract(s) off ${a.positionId}: ${split.reason}`;
        break;
      }
      targets.push(split.newPositionId);
    }
    if (splitError) {
      report.errors.push(`${drop.key}: ${splitError}`);
      logAction({ action: decision.action, key: drop.key, contracts: drop.contracts, ok: false, error: splitError });
      continue;
    }

    if (decision.action === "expire") {
      const failures: string[] = [];
      for (const id of targets) {
        const r = await autoExpirePosition(id, adminUserId);
        if (!r.ok) failures.push(`${id}: ${r.reason ?? "unknown"}`);
      }
      logAction({ action: "expire", key: drop.key, contracts: drop.contracts, positions: targets, date: decision.date, expiryClose: decision.close, ok: failures.length === 0, failures });
      if (failures.length > 0) report.errors.push(`${drop.key}: autoExpirePosition failed (${failures.join("; ")})`);
      else report.expired += 1;
      continue;
    }

    const assigned: string[] = [];
    const failures: string[] = [];
    for (const id of targets) {
      const r = await recordAssignment(id, decision.price, adminUserId, decision.date);
      if (r.ok) assigned.push(id);
      else failures.push(`${id}: ${r.reason ?? "unknown"}`);
    }
    if (failures.length > 0) report.errors.push(`${drop.key}: recordAssignment failed (${failures.join("; ")})`);
    if (assigned.length > 0) {
      // Same body check as the Schwab importer: the route returns 200 even
      // when it skips a parent, and a skipped parent means a missing lot.
      const created = await createStockFromAssignment(adminUserId, assigned);
      if (created.status !== 200) {
        report.errors.push(`${drop.key}: createStockFromAssignment failed (status ${created.status})`);
      } else {
        const body = (await created.clone().json()) as { skipped?: Array<{ parentId: string; reason: string }> };
        const realSkips = (body.skipped ?? []).filter((s) => !s.reason.includes("already exists"));
        if (realSkips.length > 0) {
          report.errors.push(`${drop.key}: createStockFromAssignment skipped ${realSkips.map((s) => `${s.parentId} — ${s.reason}`).join("; ")}`);
        }
      }
      report.assigned += 1;
    }
    logAction({
      action: "assign",
      key: drop.key,
      contracts: drop.contracts,
      positions: assigned,
      date: decision.date,
      price: decision.price,
      early: decision.early,
      ok: failures.length === 0,
      failures,
    });
  }
  return report;
}
