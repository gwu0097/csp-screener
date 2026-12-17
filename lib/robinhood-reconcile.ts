// Robinhood assignment / expiration detection. Robinhood's order feed
// has no equivalent of Schwab's RECEIVE_AND_DELIVER events, so a short
// put that is assigned or expires simply disappears from the account's
// option positions with no closing order. This compares the app's open
// robinhood short puts with the broker's open positions (the courier's
// get_option_positions section) and decides what each drop was. Pure;
// lib/robinhood-account-import.ts applies the decisions through the same
// writers the Schwab importer uses (autoExpirePosition / recordAssignment
// + createStockFromAssignment, lib/position-split.ts for part of a row).
//
// Rules, per contract (symbol, strike, expiry, put):
//   drop D = app remaining − broker short quantity (0 if absent).
//   D <= 0                    → nothing to do.
//   broker shows pending_*    → wait (Robinhood is mid-processing it).
//   expiry before today (ET)  → expired worthless if the expiry-date close
//                               was OTM; assigned (dated the expiry) if ITM
//                               AND the shares are seen (below); unknown
//                               close, a close within PIN_BAND of the strike,
//                               or no share evidence → leave it and warn.
//   expiry today              → wait: the close isn't final, and tomorrow's
//                               run decides it from that close.
//   expiry after today        → early assignment, dated today (the run that
//                               first sees the drop) — only when the shares
//                               are seen. A vanished position alone is not
//                               evidence: a GTC close placed before the
//                               courier's order window fills with no order
//                               in the payload and looks exactly the same.
// Share evidence (shareEvidence) must cover 100 × the contracts, and it
// must be a CHANGE, never a level: the user holds long-term shares in
// symbols they also write puts on (2026-12-17: ELF 300, SHOP 440, RKT 1400,
// LYFT 600 at Robinhood with no app lot), so "shares beyond the app's
// lots" would confirm a dropped close as an assignment. Counted:
//   (a) shares_pending_from_options_events for the symbol;
//   (b) the increase in the symbol's share count since the previous clean
//       run's stored snapshot (none stored → nothing counted);
//   (c) sales the app hasn't recorded, executed after the last clean run
//       whose snapshot still held this put.
// Calls are never touched (covered calls live in another bucket and an
// early call assignment moves shares the other way). A contract with a
// fill this run couldn't import, or a working order, is skipped: its
// drop may be that unrecorded close, not an assignment.

/** Most CONTRACTS acted on per run (summed across contracts groups; a
 * larger drop is acted on in part) — a bad payload that slipped past
 * validation can't close the whole book in one go. The rest wait for
 * the next run (every ~2h), with a warning. */
export const MAX_RECONCILE_ACTIONS_PER_RUN = 10;

/** A close this close to the strike (fraction of strike) is pin risk:
 * the holder may exercise or not, so the close alone can't tell an
 * expiration from an assignment. Leave it for the user. */
export const PIN_BAND = 0.005;

export type AppShortLeg = {
  positionId: string;
  symbol: string;
  strike: number;
  expiry: string;
  optionType: "put" | "call";
  remaining: number;
  createdAt: string;
};

export type BrokerShortPosition = {
  symbol: string;
  optionType: "put" | "call";
  strike: number;
  expiry: string;
  side: "short" | "long";
  quantity: number;
  pendingAssignment: number;
  pendingExpiration: number;
  pendingExercise: number;
};

export function contractKey(c: { symbol: string; strike: number; expiry: string; optionType: string }): string {
  return `${c.symbol}|${Number(c.strike)}|${c.expiry}|${c.optionType}`;
}

export type Drop = {
  key: string;
  symbol: string;
  strike: number;
  expiry: string;
  optionType: "put";
  appRemaining: number;
  brokerQuantity: number;
  contracts: number;
  /** App rows for the contract, oldest first, with their remainders. */
  rows: Array<{ positionId: string; remaining: number }>;
};

export type Note = { key: string; level: "warn" | "info"; message: string };

/** Contracts whose app quantity exceeds the broker's. `blocked` maps a
 * contract key to why it must not be reconciled this run. */
export function findDrops(
  legs: AppShortLeg[],
  broker: BrokerShortPosition[],
  blocked: Map<string, string>,
): { drops: Drop[]; notes: Note[] } {
  const notes: Note[] = [];
  const brokerByKey = new Map<string, BrokerShortPosition>();
  for (const b of broker) if (b.side === "short") brokerByKey.set(contractKey(b), b);

  const byKey = new Map<string, AppShortLeg[]>();
  for (const l of legs) {
    if (l.optionType !== "put") continue;
    if (!(l.remaining > 0)) continue;
    const k = contractKey(l);
    const arr = byKey.get(k) ?? [];
    arr.push(l);
    byKey.set(k, arr);
  }

  const drops: Drop[] = [];
  for (const [key, group] of Array.from(byKey.entries())) {
    const appRemaining = group.reduce((s, l) => s + l.remaining, 0);
    const b = brokerByKey.get(key);
    const brokerQuantity = b?.quantity ?? 0;
    const contracts = appRemaining - brokerQuantity;
    if (contracts <= 0) continue;
    const first = group[0];
    if (blocked.has(key)) {
      notes.push({ key, level: "warn", message: `${key}: app ${appRemaining} vs Robinhood ${brokerQuantity}, not reconciled — ${blocked.get(key)}` });
      continue;
    }
    if (b && b.pendingAssignment + b.pendingExpiration + b.pendingExercise > 0) {
      notes.push({ key, level: "info", message: `${key}: Robinhood shows pending assignment/expiration/exercise — waiting for it to settle` });
      continue;
    }
    const rows = [...group]
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.positionId.localeCompare(y.positionId))
      .map((l) => ({ positionId: l.positionId, remaining: l.remaining }));
    drops.push({ key, symbol: first.symbol, strike: Number(first.strike), expiry: first.expiry, optionType: "put", appRemaining, brokerQuantity, contracts, rows });
  }
  drops.sort((a, b) => a.expiry.localeCompare(b.expiry) || a.key.localeCompare(b.key));
  return { drops, notes };
}

/** Whether a drop needs the expiry-date close to be decided. */
export function needsExpiryClose(d: Drop, todayEt: string): boolean {
  return d.expiry < todayEt;
}

export type Decision =
  | { action: "expire"; date: string; close: number }
  | { action: "assign"; date: string; price: number; early: boolean }
  | { action: "none"; level: "warn" | "info"; reason: string };

/** What a clean run stores of the broker's state, for the next run's
 * share evidence: every equity quantity, and every open short put. */
export type BrokerSnapshot = { equity: Record<string, number>; shortPuts: string[] };

export function buildBrokerSnapshot(
  equity: Array<{ symbol: string; quantity: number }>,
  options: BrokerShortPosition[],
): BrokerSnapshot {
  return {
    equity: Object.fromEntries(equity.map((e) => [e.symbol, e.quantity])),
    shortPuts: options.filter((o) => o.side === "short" && o.optionType === "put" && o.quantity > 0).map(contractKey).sort(),
  };
}

export type SnapshotRun = { finishedAt: string; snapshot: BrokerSnapshot };

/** Well-formed snapshot or null (a column holding something else). */
export function parseBrokerSnapshot(v: unknown): BrokerSnapshot | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!o.equity || typeof o.equity !== "object" || !Array.isArray(o.shortPuts)) return null;
  const equity: Record<string, number> = {};
  for (const [k, q] of Object.entries(o.equity as Record<string, unknown>)) {
    if (typeof q !== "number" || !Number.isFinite(q)) return null;
    equity[k] = q;
  }
  if (!o.shortPuts.every((k) => typeof k === "string")) return null;
  return { equity, shortPuts: o.shortPuts as string[] };
}

/**
 * Shares that provably arrived for this drop — see the header's (a)(b)(c).
 * `history` is clean runs with a stored snapshot, any order; the newest is
 * the "previous" one for (b). `sells` are this payload's sales of the
 * symbol the app hasn't recorded.
 */
export function shareEvidence(args: {
  key: string;
  symbol: string;
  pendingFromOptions: number;
  currentShares: number;
  history: SnapshotRun[];
  sells: Array<{ shares: number; timestamp: string }>;
}): { pending: number; increase: number; soldAfter: number; total: number } {
  const byTime = [...args.history].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  const pending = Math.max(0, args.pendingFromOptions);
  const prev = byTime[0];
  const increase = prev ? Math.max(0, args.currentShares - (prev.snapshot.equity[args.symbol] ?? 0)) : 0;
  const lastHeld = byTime.find((r) => r.snapshot.shortPuts.includes(args.key));
  const soldAfter = lastHeld
    ? args.sells.filter((x) => Date.parse(x.timestamp) > Date.parse(lastHeld.finishedAt)).reduce((s, x) => s + x.shares, 0)
    : 0;
  return { pending, increase, soldAfter, total: pending + increase + soldAfter };
}

/**
 * `sharesSeen` is the share evidence still unclaimed for this drop's
 * symbol (null = no equity data this run). An assignment is recorded only
 * when it covers 100 × the drop; the caller deducts what each assignment
 * uses so two drops can't both claim the same shares.
 */
export function decideDrop(d: Drop, expiryClose: number | null, todayEt: string, sharesSeen: number | null = null): Decision {
  const needShares = d.contracts * 100;
  const noShares = (what: string): Decision => ({
    action: "none",
    level: "warn",
    reason:
      sharesSeen === null
        ? `${what}, but no Robinhood share data this run to confirm it — record it by hand if it was assigned`
        : `${what}, but only ${sharesSeen} ${d.symbol} share(s) seen arriving (pending, increase since the last snapshot, or sold since) vs ${needShares} an assignment would deliver — closed elsewhere? record it by hand`,
  });
  if (d.expiry === todayEt) {
    return { action: "none", level: "info", reason: "expires today — decided from the close on the next run" };
  }
  if (d.expiry > todayEt) {
    // Before expiry a short put leaves without an order by early
    // assignment — or by a close whose order isn't in the payload. Only
    // the shares tell them apart. Shares arrive at the strike.
    if (sharesSeen === null || sharesSeen < needShares) return noShares("gone before expiry with no closing order");
    return { action: "assign", date: todayEt, price: d.strike, early: true };
  }
  if (expiryClose === null || !Number.isFinite(expiryClose) || expiryClose <= 0) {
    return { action: "none", level: "warn", reason: `no ${d.expiry} close for ${d.symbol} — can't tell expired from assigned; record it by hand` };
  }
  if (Math.abs(expiryClose - d.strike) / d.strike < PIN_BAND) {
    return { action: "none", level: "warn", reason: `${d.expiry} close $${expiryClose} is within ${PIN_BAND * 100}% of the $${d.strike} strike — record it by hand` };
  }
  if (expiryClose > d.strike) return { action: "expire", date: d.expiry, close: expiryClose };
  if (sharesSeen === null || sharesSeen < needShares) return noShares(`${d.expiry} close $${expiryClose} is in the money`);
  return { action: "assign", date: d.expiry, price: expiryClose, early: false };
}

export type RowAction = { positionId: string; contracts: number; split: boolean };

/** Which rows the drop's contracts come from: oldest first, whole rows
 * while they fit, and a split of the last row for the part that doesn't
 * (the whole-row writers then close the split-off row). */
export function allocateDrop(rows: Array<{ positionId: string; remaining: number }>, contracts: number): RowAction[] | null {
  const total = rows.reduce((s, r) => s + r.remaining, 0);
  if (!Number.isInteger(contracts) || contracts <= 0 || contracts > total) return null;
  const out: RowAction[] = [];
  let need = contracts;
  for (const r of rows) {
    if (need === 0) break;
    if (r.remaining <= 0) continue;
    if (r.remaining <= need) {
      out.push({ positionId: r.positionId, contracts: r.remaining, split: false });
      need -= r.remaining;
    } else {
      out.push({ positionId: r.positionId, contracts: need, split: true });
      need = 0;
    }
  }
  return out;
}

/** Keeps actionable decisions until `max` CONTRACTS are used; a drop that
 * only partly fits is cut to the remaining budget (the rest stays open in
 * the app, so the next run sees it as a drop again). The rest become
 * warnings. */
export function capActions<T extends { drop: Drop; decision: Decision }>(items: T[], max: number): { act: T[]; deferred: Note[] } {
  const act: T[] = [];
  const deferred: Note[] = [];
  let budget = max;
  for (const it of items) {
    if (it.decision.action === "none") continue;
    if (budget <= 0) {
      deferred.push({ key: it.drop.key, level: "warn", message: `${it.drop.key}: over the ${max}-contract cap this run — deferred to the next run` });
      continue;
    }
    const take = Math.min(budget, it.drop.contracts);
    budget -= take;
    if (take < it.drop.contracts) {
      deferred.push({ key: it.drop.key, level: "warn", message: `${it.drop.key}: ${it.drop.contracts - take} of ${it.drop.contracts} contract(s) over the ${max}-contract cap — deferred to the next run` });
      act.push({ ...it, drop: { ...it.drop, contracts: take } });
    } else {
      act.push(it);
    }
  }
  return { act, deferred };
}

/**
 * Whether two order windows chain: a run that finished at
 * `previousCleanRunFinishedAt` and one whose lookback starts at
 * `lookbackSince` leave no gap between them. Each courier run sends only
 * a rolling lookback of orders, so a close that filled in a gap was never
 * imported — and would look like an assignment here.
 */
export function orderCoverageOk(previousCleanRunFinishedAt: string | null, lookbackSince: string | null | undefined): boolean {
  if (!previousCleanRunFinishedAt || !lookbackSince) return false;
  const prev = Date.parse(previousCleanRunFinishedAt);
  const since = Date.parse(lookbackSince);
  return Number.isFinite(prev) && Number.isFinite(since) && prev >= since;
}

/**
 * A broker snapshot with no short positions at all while the app holds
 * several unexpired short puts is far likelier a bad or empty
 * transcription than every one of them being assigned at once. Refuse
 * the whole reconcile then; a real mass assignment is left to the user.
 */
export const MIN_UNEXPIRED_FOR_EMPTY_CHECK = 2;
export function implausibleEmptySnapshot(legs: AppShortLeg[], broker: BrokerShortPosition[], todayEt: string): boolean {
  if (broker.some((b) => b.side === "short")) return false;
  const unexpired = new Set(legs.filter((l) => l.optionType === "put" && l.remaining > 0 && l.expiry > todayEt).map(contractKey));
  return unexpired.size >= MIN_UNEXPIRED_FOR_EMPTY_CHECK;
}

export type OrderWindow = { from: string; to: string };

/**
 * Earliest instant from which EVERY moment up to `now` lies in some
 * complete order window (a run whose orders were all received and
 * landed — see lookback_since on robinhood_account_poll_runs). Coverage
 * is the union of windows, walked back from now; one window that merely
 * overlaps the previous run proves nothing if that run itself followed a
 * gap. null = `now` itself isn't covered.
 */
export function coveredSince(windows: OrderWindow[], now: string): string | null {
  const ws = windows.filter((w) => Number.isFinite(Date.parse(w.from)) && Number.isFinite(Date.parse(w.to)));
  let cursor = now;
  let covered = false;
  for (;;) {
    let earliest: string | null = null;
    for (const w of ws) {
      // The window reaches the cursor and starts before it.
      if (orderCoverageOk(w.to, cursor) && Date.parse(w.from) <= Date.parse(cursor)) {
        if (earliest === null || Date.parse(w.from) < Date.parse(earliest)) earliest = w.from;
      }
    }
    if (earliest === null) return covered ? cursor : null;
    covered = true;
    if (Date.parse(earliest) >= Date.parse(cursor)) return cursor;
    cursor = earliest;
  }
}

/** Whether a contract whose app row(s) opened at `openedAt` has had every
 * order since then delivered. */
export function contractCovered(openedAt: string, windows: OrderWindow[], now: string): boolean {
  const since = coveredSince(windows, now);
  return since !== null && Date.parse(since) <= Date.parse(openedAt);
}
