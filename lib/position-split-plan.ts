// Which open fills move when part of a position row is assigned or
// expires. Pure, so every rule is unit-tested (position-split-plan.test.ts);
// lib/position-split.ts applies the plan to the database.
//
// Why a split at all: a broker can assign PART of a short-put position
// (Schwab assigned NOW $122P 11/13 as 2 contracts on 11-07 and 10 on
// 11-10). recordAssignment / autoExpirePosition close a row's whole
// remainder, so the importer used to refuse any quantity that didn't
// cover whole rows exactly — and the missing stock lot then broke every
// later share sale. Splitting the event's contracts into their own row
// lets the existing whole-row writers stay the only writers.
//
// Which contracts: the ones that already existed on the event date,
// oldest first, after closes have consumed the oldest opens (FIFO).
// Real case: NOW $125P 2/19 had 1 contract from 12-08 and 12 added
// 12-17; the 12-15 assignment can only have hit the 12-08 one.

export type SplitFill = {
  id: string;
  fill_type: "open" | "close";
  contracts: number;
  premium: number;
  fill_date: string;
  fill_time?: string | null;
};

/** `whole`: re-point the fill to the new row. Otherwise reduce it by
 * `contracts` and give the new row a copy carrying `contracts`. */
export type SplitMove = { fillId: string; contracts: number; whole: boolean };

export type SplitPlan =
  | { ok: true; moves: SplitMove[]; remaining: number; usedLaterFills: boolean }
  | { ok: false; error: string };

function openOrder(a: SplitFill, b: SplitFill): number {
  const d = a.fill_date.slice(0, 10).localeCompare(b.fill_date.slice(0, 10));
  if (d !== 0) return d;
  const t = (a.fill_time ?? "").localeCompare(b.fill_time ?? "");
  return t !== 0 ? t : a.id.localeCompare(b.id);
}

export function planPositionSplit(fills: SplitFill[], contracts: number, eventDate: string): SplitPlan {
  if (!Number.isInteger(contracts) || contracts <= 0) return { ok: false, error: `bad contract count ${contracts}` };
  // Number(): numeric columns can arrive as strings depending on the reader.
  const opens = fills.filter((f) => f.fill_type === "open" && Number(f.contracts) > 0).sort(openOrder);
  let toConsume = fills.filter((f) => f.fill_type === "close").reduce((s, f) => s + Number(f.contracts), 0);
  // Per-fill contracts still open after closes eat the oldest opens.
  const live = opens.map((f) => {
    const eaten = Math.min(Number(f.contracts), toConsume);
    toConsume -= eaten;
    return { fill: f, left: Number(f.contracts) - eaten };
  });
  const remaining = live.reduce((s, l) => s + l.left, 0);
  if (contracts >= remaining) {
    return { ok: false, error: `split of ${contracts} needs fewer than the ${remaining} contract(s) open on the row` };
  }

  const day = eventDate.slice(0, 10);
  const existed = live.filter((l) => l.left > 0 && l.fill.fill_date.slice(0, 10) <= day);
  const later = live.filter((l) => l.left > 0 && l.fill.fill_date.slice(0, 10) > day);
  const existedTotal = existed.reduce((s, l) => s + l.left, 0);
  // An event can't hit contracts opened after it; if the dates say it
  // did (a mis-dated fill), still take the oldest, but say so.
  const pool = existedTotal >= contracts ? existed : existed.concat(later);

  const moves: SplitMove[] = [];
  let need = contracts;
  for (const l of pool) {
    if (need === 0) break;
    const take = Math.min(l.left, need);
    moves.push({ fillId: l.fill.id, contracts: take, whole: take === Number(l.fill.contracts) });
    need -= take;
  }
  return { ok: true, moves, remaining, usedLaterFills: pool !== existed };
}

export type RowFills = { rowId: string; fills: SplitFill[] };
/** contracts the event takes from this row; `whole` = the row's entire remainder. */
export type RowAllocation = { rowId: string; contracts: number; whole: boolean };

/**
 * Spreads one broker event (N contracts assigned/expired on a date)
 * across every open row of the contract by contract age, not by row
 * order: the oldest contracts that existed on the event date go first,
 * wherever they sit. Real case: NOW $125P 2/19 on 12-15 — row A held
 * 1 contract from 12-08 plus 12 from 12-17, row B held 2 from 12-08;
 * the 3 assigned on 12-15 are A's 1 and B's 2, never A's 12-17 ones.
 * Falls back to later contracts (oldest first) only when too few
 * existed on the date. Errors when every row combined holds fewer.
 */
export function allocateEventAcrossRows(
  rows: RowFills[],
  contracts: number,
  eventDate: string,
): { ok: true; allocations: RowAllocation[]; usedLaterFills: boolean } | { ok: false; error: string } {
  if (!Number.isInteger(contracts) || contracts <= 0) return { ok: false, error: `bad contract count ${contracts}` };
  const day = eventDate.slice(0, 10);
  type Lot = { rowId: string; fill: SplitFill; left: number };
  const lots: Lot[] = [];
  const remainingByRow = new Map<string, number>();
  for (const r of rows) {
    const opens = r.fills.filter((f) => f.fill_type === "open" && Number(f.contracts) > 0).sort(openOrder);
    let toConsume = r.fills.filter((f) => f.fill_type === "close").reduce((s, f) => s + Number(f.contracts), 0);
    let rem = 0;
    for (const f of opens) {
      const eaten = Math.min(Number(f.contracts), toConsume);
      toConsume -= eaten;
      const left = Number(f.contracts) - eaten;
      if (left > 0) lots.push({ rowId: r.rowId, fill: f, left });
      rem += left;
    }
    remainingByRow.set(r.rowId, rem);
  }
  const total = lots.reduce((s, l) => s + l.left, 0);
  if (total < contracts) return { ok: false, error: `event of ${contracts} contract(s) but open rows hold only ${total}` };
  const byAge = (a: Lot, b: Lot) => openOrder(a.fill, b.fill) || a.rowId.localeCompare(b.rowId);
  const existed = lots.filter((l) => l.fill.fill_date.slice(0, 10) <= day).sort(byAge);
  const later = lots.filter((l) => l.fill.fill_date.slice(0, 10) > day).sort(byAge);
  const takenByRow = new Map<string, number>();
  let need = contracts;
  let usedLaterFills = false;
  for (const l of existed.concat(later)) {
    if (need === 0) break;
    if (l.fill.fill_date.slice(0, 10) > day) usedLaterFills = true;
    const take = Math.min(l.left, need);
    takenByRow.set(l.rowId, (takenByRow.get(l.rowId) ?? 0) + take);
    need -= take;
  }
  const allocations = rows
    .filter((r) => takenByRow.has(r.rowId))
    .map((r) => {
      const n = takenByRow.get(r.rowId)!;
      return { rowId: r.rowId, contracts: n, whole: n === remainingByRow.get(r.rowId) };
    });
  return { ok: true, allocations, usedLaterFills };
}
