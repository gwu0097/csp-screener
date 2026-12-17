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
  const opens = fills.filter((f) => f.fill_type === "open" && f.contracts > 0).sort(openOrder);
  let toConsume = fills.filter((f) => f.fill_type === "close").reduce((s, f) => s + f.contracts, 0);
  // Per-fill contracts still open after closes eat the oldest opens.
  const live = opens.map((f) => {
    const eaten = Math.min(f.contracts, toConsume);
    toConsume -= eaten;
    return { fill: f, left: f.contracts - eaten };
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
    moves.push({ fillId: l.fill.id, contracts: take, whole: take === l.fill.contracts });
    need -= take;
  }
  return { ok: true, moves, remaining, usedLaterFills: pool !== existed };
}
