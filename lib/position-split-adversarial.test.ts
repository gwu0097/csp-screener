// Adversarial tests for the partial assignment/expiration split
// (lib/position-split-plan.ts). Replays the real NOW Schwab sequences
// through the allocator + per-row planner on an in-memory model of the
// rows, and checks that the per-row planner (what splitPositionContracts
// actually moves) always picks the same contracts the cross-row
// allocator counted for that row.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateEventAcrossRows,
  planPositionSplit,
  type RowFills,
  type SplitFill,
} from "./position-split-plan.ts";

const open = (id: string, contracts: number, fill_date: string, premium = 1, fill_time: string | null = null): SplitFill => ({
  id,
  fill_type: "open",
  contracts,
  premium,
  fill_date,
  fill_time,
});
const close = (id: string, contracts: number, fill_date: string): SplitFill => ({ id, fill_type: "close", contracts, premium: 0, fill_date });

type Rows = Map<string, SplitFill[]>;
const remainingOf = (fills: SplitFill[]) =>
  fills.reduce((s, f) => s + (f.fill_type === "open" ? 1 : -1) * Number(f.contracts), 0);

let splitSeq = 0;
/** Mirrors the importer: allocate, then whole rows close, partial rows split
 * via planPositionSplit (same moves splitPositionContracts applies). Returns
 * the closed contracts per (fill id → contracts) and mutates `rows`. */
function applyEvent(rows: Rows, contracts: number, eventDate: string): Map<string, number> {
  const alloc = allocateEventAcrossRows(
    [...rows.entries()].map(([rowId, fills]) => ({ rowId, fills })),
    contracts,
    eventDate,
  );
  assert.ok(alloc.ok, alloc.ok ? "" : alloc.error);
  const taken = new Map<string, number>();
  for (const a of alloc.allocations) {
    const fills = rows.get(a.rowId)!;
    if (a.whole) {
      // whole remainder closes: FIFO-live per fill
      let toConsume = fills.filter((f) => f.fill_type === "close").reduce((s, f) => s + Number(f.contracts), 0);
      for (const f of fills.filter((x) => x.fill_type === "open")) {
        const eaten = Math.min(Number(f.contracts), toConsume);
        toConsume -= eaten;
        if (Number(f.contracts) - eaten > 0) taken.set(f.id, (taken.get(f.id) ?? 0) + Number(f.contracts) - eaten);
      }
      rows.delete(a.rowId);
      continue;
    }
    const plan = planPositionSplit(fills, a.contracts, eventDate);
    assert.ok(plan.ok, plan.ok ? "" : plan.error);
    const moved = plan.moves.reduce((s, m) => s + m.contracts, 0);
    assert.equal(moved, a.contracts, "planner moves exactly the allocator's count");
    const kept: SplitFill[] = [];
    for (const f of fills) {
      const m = plan.moves.find((x) => x.fillId === f.id);
      if (!m) kept.push(f);
      else {
        taken.set(f.id, (taken.get(f.id) ?? 0) + m.contracts);
        if (!m.whole) kept.push({ ...f, contracts: Number(f.contracts) - m.contracts });
      }
    }
    assert.equal(remainingOf(kept), remainingOf(fills) - a.contracts);
    rows.set(a.rowId, kept);
    splitSeq++;
  }
  return taken;
}

/** Reference: oldest-first across all rows (existed on the date first). */
function referencePick(rows: Rows, contracts: number, eventDate: string): Map<string, number> {
  const lots: Array<{ f: SplitFill; rowId: string; left: number }> = [];
  for (const [rowId, fills] of rows) {
    let toConsume = fills.filter((f) => f.fill_type === "close").reduce((s, f) => s + Number(f.contracts), 0);
    const opens = fills
      .filter((f) => f.fill_type === "open" && Number(f.contracts) > 0)
      .sort((a, b) => a.fill_date.localeCompare(b.fill_date) || (a.fill_time ?? "").localeCompare(b.fill_time ?? "") || a.id.localeCompare(b.id));
    for (const f of opens) {
      const eaten = Math.min(Number(f.contracts), toConsume);
      toConsume -= eaten;
      if (Number(f.contracts) - eaten > 0) lots.push({ f, rowId, left: Number(f.contracts) - eaten });
    }
  }
  const day = eventDate.slice(0, 10);
  const key = (l: (typeof lots)[number]) => [l.f.fill_date.slice(0, 10) > day ? 1 : 0, l.f.fill_date, l.f.fill_time ?? "", l.f.id, l.rowId] as const;
  lots.sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  });
  const out = new Map<string, number>();
  let need = contracts;
  for (const l of lots) {
    if (need === 0) break;
    const t = Math.min(need, l.left);
    out.set(l.f.id, (out.get(l.f.id) ?? 0) + t);
    need -= t;
  }
  return out;
}

const asObj = (m: Map<string, number>) => Object.fromEntries([...m.entries()].sort());

test("real NOW $125P 2/19 replay: 3 on 12-15 then 9 on 12-17 never touch the 12-17 opens", () => {
  // Rows as in the DB on 2026-12-17 (fill_time from fills.fill_time).
  const rows: Rows = new Map([
    ["A", [open("a3", 3, "2026-12-08", 38.35, "2026-12-08T15:18:52+00:00"), open("a2x", 2, "2026-12-11", 47.5, "2026-12-11T15:11:54+00:00"), open("a2y", 2, "2026-12-11", 47.5, "2026-12-11T15:11:54+00:00"), open("a2z", 2, "2026-12-11", 47.51, "2026-12-11T15:11:54+00:00")]],
    ["B", [open("b1", 1, "2026-12-08", 38.35, "2026-12-08T15:18:53+00:00"), open("b12", 12, "2026-12-17", 47.2, "2026-12-17T17:47:11+00:00")]],
    ["C", [open("c2", 2, "2026-12-08", 38.35, "2026-12-08T15:18:52+00:00")]],
    ["D", [open("d6", 6, "2026-12-17", 47.2, "2026-12-17T17:45:50+00:00")]],
  ]);
  const first = applyEvent(rows, 3, "2026-12-15");
  assert.equal([...first.keys()].some((id) => id === "b12" || id === "d6"), false);
  assert.equal([...first.values()].reduce((s, n) => s + n, 0), 3);
  const second = applyEvent(rows, 9, "2026-12-17");
  // Every 12-08 and 12-11 contract (12 in all) is gone; the 18 opened 12-17 remain.
  const all = new Map(first);
  for (const [k, v] of second) all.set(k, (all.get(k) ?? 0) + v);
  assert.deepEqual(asObj(all), { a2x: 2, a2y: 2, a2z: 2, a3: 3, b1: 1, c2: 2 });
  const left = [...rows.values()].reduce((s, f) => s + remainingOf(f), 0);
  assert.equal(left, 18);
});

test("real NOW $124P 1/15: 11 on 12-04, 6 on 12-08, 6 on 12-11 across both rows, oldest first", () => {
  const rows: Rows = new Map([
    ["R1", [open("r6a", 6, "2026-11-24", 31.65, "2026-11-24T15:32:32+00:00"), open("r6b", 6, "2026-11-24", 31.53, "2026-11-24T15:33:12+00:00"), open("r11", 11, "2026-12-04", 37.7, "2026-12-04T17:56:03+00:00")]],
    ["R2", [open("s1", 1, "2026-12-01", 34.35, "2026-12-01T19:38:59+00:00"), open("s5", 5, "2026-12-01", 34.35, "2026-12-01T19:39:03+00:00"), open("s5b", 5, "2026-12-04", 38.5, "2026-12-04T19:28:12+00:00"), open("s2", 2, "2026-12-15", 46.2, "2026-12-15T17:25:29+00:00")]],
  ]);
  for (const [n, d] of [[11, "2026-12-04"], [6, "2026-12-08"], [6, "2026-12-11"]] as const) {
    const expected = referencePick(rows, n, d);
    const got = applyEvent(rows, n, d);
    assert.deepEqual(asObj(got), asObj(expected), `event ${n} on ${d}`);
  }
  // 23 assigned of 36; the 12-15 contracts never assigned by a 12-11 event.
  assert.equal([...rows.values()].reduce((s, f) => s + remainingOf(f), 0), 36 - 23);
  assert.ok([...rows.values()].flat().some((f) => f.id === "s2" && f.contracts === 2));
});

test("real NOW $122P 11/13: 2 on 11-07 then 10 on 11-10 on one row of 12", () => {
  const rows: Rows = new Map([
    ["R", [open("x6", 6, "2026-11-06"), open("x2", 2, "2026-11-06"), open("x1", 1, "2026-11-06"), open("y1", 1, "2026-11-06"), open("z2", 2, "2026-11-06")]],
  ]);
  const a = applyEvent(rows, 2, "2026-11-07");
  assert.equal([...a.values()].reduce((s, n) => s + n, 0), 2);
  assert.equal(rows.size, 1);
  const b = applyEvent(rows, 10, "2026-11-10");
  assert.equal([...b.values()].reduce((s, n) => s + n, 0), 10);
  assert.equal(rows.size, 0, "second event closes the whole remainder, no split");
});

test("per-row planner picks the same contracts the allocator counted (random rows)", () => {
  let seed = 12345;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let iter = 0; iter < 400; iter++) {
    const rows: Rows = new Map();
    const nRows = 1 + rnd(4);
    let fid = 0;
    for (let r = 0; r < nRows; r++) {
      const fills: SplitFill[] = [];
      const nOpen = 1 + rnd(4);
      for (let i = 0; i < nOpen; i++) {
        const day = String(1 + rnd(20)).padStart(2, "0");
        const time = rnd(3) === 0 ? null : `2026-11-${day}T1${rnd(6)}:00:00+00:00`;
        // Contracts sometimes arrive as numeric strings (reader-dependent).
        const c = 1 + rnd(6);
        fills.push(open(`f${fid++}`, (rnd(4) === 0 ? String(c) : c) as unknown as number, `2026-11-${day}`, 1 + rnd(30), time));
      }
      const opened = fills.reduce((s, f) => s + Number(f.contracts), 0);
      if (rnd(3) === 0 && opened > 1) fills.push(close(`f${fid++}`, 1 + rnd(opened - 1), "2026-11-21"));
      rows.set(`row${r}`, fills);
    }
    const total = [...rows.values()].reduce((s, f) => s + remainingOf(f), 0);
    const n = 1 + rnd(total);
    const eventDate = `2026-11-${String(1 + rnd(21)).padStart(2, "0")}`;
    const expected = referencePick(rows, n, eventDate);
    const got = applyEvent(rows, n, eventDate);
    assert.deepEqual(asObj(got), asObj(expected), `iter ${iter}`);
    assert.equal([...rows.values()].reduce((s, f) => s + remainingOf(f), 0), total - n);
  }
});

test("numeric strings from the reader: closes sum numerically, whole moves still detected", () => {
  const s = (f: SplitFill) => ({ ...f, contracts: String(f.contracts) as unknown as number });
  const fills = [s(open("a", 6, "2026-11-01")), s(open("b", 6, "2026-11-02")), s(close("c1", 2, "2026-11-03")), s(close("c2", 3, "2026-11-03"))];
  // Without Number(): 0 + "2" + "3" = "023" → 23 closed → nothing open.
  const p = planPositionSplit(fills, 2, "2026-11-05");
  assert.ok(p.ok);
  assert.equal(p.remaining, 7);
  assert.deepEqual(p.moves, [{ fillId: "a", contracts: 1, whole: false }, { fillId: "b", contracts: 1, whole: false }]);
  const q = planPositionSplit([s(open("a", 3, "2026-11-01")), s(open("b", 3, "2026-11-02"))], 3, "2026-11-05");
  assert.ok(q.ok);
  assert.deepEqual(q.moves, [{ fillId: "a", contracts: 3, whole: true }]);
  const al = allocateEventAcrossRows([{ rowId: "r", fills }], 7, "2026-11-05");
  assert.ok(al.ok);
  assert.deepEqual(al.allocations, [{ rowId: "r", contracts: 7, whole: true }]);
});

test("allocator: over-quantity refused, closed-out rows ignored, bad counts refused", () => {
  const rows: RowFills[] = [
    { rowId: "a", fills: [open("o1", 2, "2026-11-01"), close("c1", 2, "2026-11-02")] },
    { rowId: "b", fills: [open("o2", 3, "2026-11-01")] },
  ];
  assert.equal(allocateEventAcrossRows(rows, 4, "2026-11-05").ok, false);
  const ok = allocateEventAcrossRows(rows, 3, "2026-11-05");
  assert.ok(ok.ok);
  assert.deepEqual(ok.allocations, [{ rowId: "b", contracts: 3, whole: true }]);
  for (const bad of [0, -1, 1.5, NaN]) assert.equal(allocateEventAcrossRows(rows, bad, "2026-11-05").ok, false);
  // over-closed row (closes > opens) contributes nothing and doesn't go negative
  const over = allocateEventAcrossRows([{ rowId: "z", fills: [open("o", 1, "2026-11-01"), close("c", 3, "2026-11-02")] }, ...rows], 3, "2026-11-05");
  assert.ok(over.ok);
  assert.deepEqual(over.allocations, [{ rowId: "b", contracts: 3, whole: true }]);
});

test("allocator falls back to later contracts only when too few existed, and says so", () => {
  const rows: RowFills[] = [
    { rowId: "a", fills: [open("late", 5, "2026-11-10")] },
    { rowId: "b", fills: [open("early", 1, "2026-11-01")] },
  ];
  const al = allocateEventAcrossRows(rows, 2, "2026-11-05");
  assert.ok(al.ok);
  assert.equal(al.usedLaterFills, true);
  assert.deepEqual(al.allocations, [
    { rowId: "a", contracts: 1, whole: false },
    { rowId: "b", contracts: 1, whole: true },
  ]);
  const p = planPositionSplit(rows[0].fills, 1, "2026-11-05");
  assert.ok(p.ok && p.usedLaterFills);
});
