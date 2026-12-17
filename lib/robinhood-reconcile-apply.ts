// Applies lib/robinhood-reconcile.ts's decisions to the database: reads
// the app's open robinhood short puts, compares them with the broker
// positions the courier sent, and records each drop through the same
// writers the Schwab importer uses for its RECEIVE_AND_DELIVER events
// (autoExpirePosition, recordAssignment + createStockFromAssignment,
// splitPositionContracts for part of a row). Called by
// lib/robinhood-account-import.ts AFTER the run's option fills are
// imported (a close this run just recorded must not read as a drop) and
// BEFORE its equity sells (a same-day share sale needs the lot this
// creates).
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
  orderCoverageOk,
  implausibleEmptySnapshot,
  type AppShortLeg,
  type BrokerShortPosition,
  type Decision,
  type Drop,
} from "@/lib/robinhood-reconcile";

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
  opts: { lookbackSince?: string; runRowId?: string; todayEt?: string; sb?: Sb } = {},
): Promise<ReconcileReport> {
  const sb = opts.sb ?? createServerClient();
  const todayEt = opts.todayEt ?? todayEasternIso();
  const report: ReconcileReport = { expired: 0, assigned: 0, warnings: [], errors: [] };

  // Every close must already be imported before a missing position can
  // mean assignment/expiration — see orderCoverageOk.
  // "Clean" = the importer ran to the end and landed its orders: only
  // that path stamps lookback_since on the run row (a courier failure,
  // a "running" placeholder or a route error leaves it null). Not
  // ok=true: a run whose only errors are per-fill import failures still
  // landed every order, and those contracts are blocked below anyway.
  // Filters instead of ordering: a placeholder's null finish time would
  // sort first under a descending order.
  const prevRes = opts.lookbackSince
    ? await sb
        .from("robinhood_account_poll_runs")
        .select("id,run_finished_at")
        .eq("broker", "robinhood")
        .gte("lookback_since", "2000-01-01T00:00:00Z")
        .gte("run_finished_at", opts.lookbackSince)
        .limit(5)
    : { data: [], error: null };
  if (prevRes.error) {
    report.errors.push(`reconcile: poll-run history read failed: ${prevRes.error.message}`);
    return report;
  }
  const prev = ((prevRes.data ?? []) as Array<{ id: string; run_finished_at: string | null }>).find(
    (r) => r.id !== opts.runRowId && r.run_finished_at,
  );
  if (!orderCoverageOk(prev?.run_finished_at ?? null, opts.lookbackSince)) {
    report.warnings.push(
      `reconcile skipped: no clean courier run since ${opts.lookbackSince ?? "(no lookback sent)"} — a close may be missing, so a dropped position can't be read as assigned/expired`,
    );
    return report;
  }

  const posRes = await sb
    .from("positions")
    .select("id,symbol,strike,expiry,option_type,direction,position_type,created_at")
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

  const { drops, notes } = findDrops(legs, broker, blocked);
  for (const n of notes) if (n.level === "warn") report.warnings.push(n.message);

  const decided: Array<{ drop: Drop; decision: Decision }> = [];
  for (const drop of drops) {
    let close: number | null = null;
    if (needsExpiryClose(drop, todayEt)) {
      try {
        close = await fetchExpiryClose(drop.symbol, drop.expiry);
      } catch (e) {
        console.warn(`[robinhood-reconcile] expiry close ${drop.symbol} ${drop.expiry} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    const decision = decideDrop(drop, close, todayEt);
    if (decision.action === "none") {
      if (decision.level === "warn") report.warnings.push(`${drop.key}: app ${drop.appRemaining} vs Robinhood ${drop.brokerQuantity} — ${decision.reason}`);
      logAction({ action: "none", key: drop.key, contracts: drop.contracts, reason: decision.reason });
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
