import { test } from "node:test";
import assert from "node:assert/strict";
import { planPositionSplit, type SplitFill } from "./position-split-plan.ts";

const open = (id: string, contracts: number, fill_date: string, premium = 1): SplitFill => ({ id, fill_type: "open", contracts, premium, fill_date });
const close = (id: string, contracts: number, fill_date: string): SplitFill => ({ id, fill_type: "close", contracts, premium: 0, fill_date });

test("NOW $125P 2/19 (real 2026-12-15): the 12-08 contract is assigned, not the 12 opened 12-17", () => {
  const p = planPositionSplit([open("old", 1, "2026-12-08", 38.35), open("new", 12, "2026-12-17", 47.2)], 1, "2026-12-15");
  assert.ok(p.ok);
  assert.deepEqual(p.moves, [{ fillId: "old", contracts: 1, whole: true }]);
  assert.equal(p.usedLaterFills, false);
});

test("NOW $124P 1/15 (real 2026-12-04): 11 of the 12 opened 11-24 split across two fills", () => {
  const fills = [open("a", 6, "2026-11-24"), open("b", 6, "2026-11-24"), open("c", 11, "2026-12-04")];
  const p = planPositionSplit(fills, 11, "2026-12-04");
  assert.ok(p.ok);
  assert.deepEqual(p.moves, [
    { fillId: "a", contracts: 6, whole: true },
    { fillId: "b", contracts: 5, whole: false },
  ]);
});

test("closes consume the oldest opens first; a partly closed fill moves only what is left", () => {
  const fills = [open("a", 4, "2026-11-01"), open("b", 4, "2026-11-02"), close("x", 3, "2026-11-03")];
  const p = planPositionSplit(fills, 2, "2026-11-05");
  assert.ok(p.ok);
  // a has 1 left, b has 4: take a's 1 (partial — the fill holds 4) then 1 of b.
  assert.deepEqual(p.moves, [
    { fillId: "a", contracts: 1, whole: false },
    { fillId: "b", contracts: 1, whole: false },
  ]);
  assert.equal(p.remaining, 5);
});

test("refuses a split that would take the whole row or more (caller uses the whole-row path)", () => {
  assert.equal(planPositionSplit([open("a", 3, "2026-11-01")], 3, "2026-11-02").ok, false);
  assert.equal(planPositionSplit([open("a", 3, "2026-11-01")], 4, "2026-11-02").ok, false);
  assert.equal(planPositionSplit([open("a", 3, "2026-11-01")], 0, "2026-11-02").ok, false);
  assert.equal(planPositionSplit([open("a", 3, "2026-11-01")], 1.5, "2026-11-02").ok, false);
});

test("a mis-dated row still splits, oldest first, and reports it", () => {
  const p = planPositionSplit([open("a", 1, "2026-11-01"), open("b", 5, "2026-11-10")], 3, "2026-11-05");
  assert.ok(p.ok);
  assert.equal(p.usedLaterFills, true);
  assert.deepEqual(p.moves, [
    { fillId: "a", contracts: 1, whole: true },
    { fillId: "b", contracts: 2, whole: false },
  ]);
});

test("same-day fills order by time, then id; timestamps are sliced to dates", () => {
  const fills: SplitFill[] = [
    { ...open("late", 2, "2026-11-01T00:00:00Z"), fill_time: "15:00:00" },
    { ...open("early", 2, "2026-11-01"), fill_time: "09:31:00" },
  ];
  const p = planPositionSplit(fills, 2, "2026-11-01");
  assert.ok(p.ok);
  assert.deepEqual(p.moves, [{ fillId: "early", contracts: 2, whole: true }]);
});

test("NOW $125P 2/19 on 12-15 (real): 3 contracts come from the two rows' 12-08 contracts, not the 12-17 ones", async () => {
  const { allocateEventAcrossRows } = await import("./position-split-plan.ts");
  const a = allocateEventAcrossRows(
    [
      { rowId: "A", fills: [open("a1", 1, "2026-12-08", 38.35), open("a2", 12, "2026-12-17", 47.2)] },
      { rowId: "B", fills: [open("b1", 2, "2026-12-08", 38.35)] },
    ],
    3,
    "2026-12-15",
  );
  assert.ok(a.ok);
  assert.deepEqual(a.allocations, [
    { rowId: "A", contracts: 1, whole: false },
    { rowId: "B", contracts: 2, whole: true },
  ]);
  assert.equal(a.usedLaterFills, false);
});

test("allocation: whole rows when the event covers them, error when it exceeds every row", async () => {
  const { allocateEventAcrossRows } = await import("./position-split-plan.ts");
  const rows = [
    { rowId: "A", fills: [open("a1", 3, "2026-11-01")] },
    { rowId: "B", fills: [open("b1", 6, "2026-11-02")] },
  ];
  const all = allocateEventAcrossRows(rows, 9, "2026-11-05");
  assert.ok(all.ok);
  assert.deepEqual(all.allocations, [
    { rowId: "A", contracts: 3, whole: true },
    { rowId: "B", contracts: 6, whole: true },
  ]);
  assert.equal(allocateEventAcrossRows(rows, 10, "2026-11-05").ok, false);
  // Numeric strings (as some readers return them) still add up.
  const s = allocateEventAcrossRows([{ rowId: "A", fills: [{ ...open("x", 6, "2026-11-01"), contracts: "6" as unknown as number }, { ...open("y", 6, "2026-11-01"), contracts: "6" as unknown as number }] }], 12, "2026-11-02");
  assert.ok(s.ok);
  assert.deepEqual(s.allocations, [{ rowId: "A", contracts: 12, whole: true }]);
});
