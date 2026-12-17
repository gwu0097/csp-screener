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
//                               was OTM, assigned (dated the expiry) if ITM;
//                               unknown close or a close within PIN_BAND of
//                               the strike → leave it and warn.
//   expiry today              → wait: the close isn't final, and tomorrow's
//                               run decides it from that close.
//   expiry after today        → early assignment, dated today (the run that
//                               first sees the drop).
// Calls are never touched (covered calls live in another bucket and an
// early call assignment moves shares the other way). A contract with a
// fill this run couldn't import, or a working order, is skipped: its
// drop may be that unrecorded close, not an assignment.

/** Most contracts acted on per run — a bad payload that slipped past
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

export function decideDrop(d: Drop, expiryClose: number | null, todayEt: string): Decision {
  if (d.expiry === todayEt) {
    return { action: "none", level: "info", reason: "expires today — decided from the close on the next run" };
  }
  if (d.expiry > todayEt) {
    // Before expiry the only way a short put leaves without an order is
    // early assignment. Shares arrive at the strike.
    return { action: "assign", date: todayEt, price: d.strike, early: true };
  }
  if (expiryClose === null || !Number.isFinite(expiryClose) || expiryClose <= 0) {
    return { action: "none", level: "warn", reason: `no ${d.expiry} close for ${d.symbol} — can't tell expired from assigned; record it by hand` };
  }
  if (Math.abs(expiryClose - d.strike) / d.strike < PIN_BAND) {
    return { action: "none", level: "warn", reason: `${d.expiry} close $${expiryClose} is within ${PIN_BAND * 100}% of the $${d.strike} strike — record it by hand` };
  }
  if (expiryClose > d.strike) return { action: "expire", date: d.expiry, close: expiryClose };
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

/** Keeps the first `max` actionable decisions; the rest become warnings. */
export function capActions<T extends { drop: Drop; decision: Decision }>(items: T[], max: number): { act: T[]; deferred: Note[] } {
  const act: T[] = [];
  const deferred: Note[] = [];
  for (const it of items) {
    if (it.decision.action === "none") continue;
    if (act.length < max) act.push(it);
    else deferred.push({ key: it.drop.key, level: "warn", message: `${it.drop.key}: over the ${max}-action cap this run — deferred to the next run` });
  }
  return { act, deferred };
}

/**
 * Whether the app has seen every option order up to now. Each courier
 * run sends only a rolling lookback of orders, so a close that filled
 * while the courier was down for longer than that window was never
 * imported — and would look exactly like an assignment here. Safe only
 * when a previous clean run finished inside this run's lookback (the two
 * windows overlap, so no fill fell between them).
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
