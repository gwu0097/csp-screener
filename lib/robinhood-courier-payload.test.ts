import { test } from "node:test";
import assert from "node:assert/strict";
import { splitCourierEnvelope, validateEquityOrders, validateEquityPositions, validateOptionPositions } from "./robinhood-courier-payload.ts";

const posRow = (over: unknown[] = []) => {
  const base: unknown[] = ["NOW", "put", 125, "2027-02-19", "short", 6, 0, 0, 0];
  over.forEach((v, i) => {
    if (v !== undefined) base[i] = v;
  });
  return base;
};

test("option_positions: valid rows parse, decimal strings accepted", () => {
  const r = validateOptionPositions({ count: 2, rows: [posRow(), ["ORCL", "put", "74.0000", "2026-12-18", "short", "10.0000", "0.0000", "0", "0"]] });
  assert.ok(r.ok);
  assert.deepEqual(r.rows[1], { symbol: "ORCL", optionType: "put", strike: 74, expiry: "2026-12-18", side: "short", quantity: 10, pendingAssignment: 0, pendingExpiration: 0, pendingExercise: 0 });
});

test("option_positions: an empty account is a valid empty section", () => {
  const r = validateOptionPositions({ count: 0, rows: [] });
  assert.ok(r.ok);
  assert.equal(r.rows.length, 0);
});

test("option_positions: count mismatch (truncation) rejects the section", () => {
  const r = validateOptionPositions({ count: 3, rows: [posRow(), posRow([undefined, undefined, 74])] });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.error : "", /transcription incomplete/);
});

test("option_positions: any defective row rejects the whole section", () => {
  const bad: unknown[][] = [
    posRow(["now"]),
    posRow([undefined, "PUT"]),
    posRow([undefined, undefined, 0]),
    posRow([undefined, undefined, undefined, "2027-02-30"]),
    posRow([undefined, undefined, undefined, undefined, "sell"]),
    posRow([undefined, undefined, undefined, undefined, undefined, ""]),
    posRow([undefined, undefined, undefined, undefined, undefined, 1.5]),
    posRow([undefined, undefined, undefined, undefined, undefined, undefined, null]),
    ["NOW", "put", 125, "2027-02-19", "short", 6, 0, 0],
  ];
  for (const row of bad) {
    const r = validateOptionPositions({ count: 2, rows: [posRow([undefined, undefined, 74]), row] });
    assert.equal(r.ok, false, JSON.stringify(row));
  }
  assert.equal(validateOptionPositions({ count: 1, rows: [posRow()], extra: 1 }).ok, false);
  assert.equal(validateOptionPositions([posRow()]).ok, false);
});

test("option_positions: a duplicated row is a transcription defect, not a sum", () => {
  const r = validateOptionPositions({ count: 2, rows: [posRow(), posRow()] });
  assert.equal(r.ok, false);
});

const exRow = (execId: string, orderId = "ord-1", side = "sell", symbol = "NOW"): unknown[] => [orderId, symbol, side, execId, "100.00000000", "121.5000", "2026-12-16T15:01:02.123000Z"];

test("equity_orders: valid section, multiple executions per order", () => {
  const r = validateEquityOrders({ order_count: 2, count: 3, rows: [exRow("exec-aaaa-1"), exRow("exec-aaaa-2"), exRow("exec-bbbb-1", "ord-2", "buy", "SGOV")] });
  assert.ok(r.ok);
  assert.equal(r.rows[0].quantity, 100);
  assert.equal(r.rows[0].price, 121.5);
});

test("equity_orders: a dropped order (row count still matching) is caught by order_count", () => {
  const r = validateEquityOrders({ order_count: 2, count: 2, rows: [exRow("exec-aaaa-1"), exRow("exec-aaaa-2")] });
  assert.equal(r.ok, false);
});

test("equity_orders: defects reject the section", () => {
  assert.equal(validateEquityOrders({ order_count: 1, count: 2, rows: [exRow("exec-aaaa-1")] }).ok, false);
  assert.equal(validateEquityOrders({ order_count: 1, count: 2, rows: [exRow("exec-aaaa-1"), exRow("exec-aaaa-1")] }).ok, false);
  assert.equal(validateEquityOrders({ order_count: 1, count: 1, rows: [["ord-1", "NOW", "sell", "exec-aaaa-1", "0", "1", "2026-12-16T15:00:00Z"]] }).ok, false);
  assert.equal(validateEquityOrders({ order_count: 1, count: 1, rows: [["ord-1", "NOW", "sell", "exec-aaaa-1", "1", "1", "yesterday"]] }).ok, false);
  assert.equal(validateEquityOrders({ order_count: 1, count: 1, rows: [["ord-1", "NOW", "short", "exec-aaaa-1", "1", "1", "2026-12-16T15:00:00Z"]] }).ok, false);
  assert.equal(validateEquityOrders({ count: 1, rows: [exRow("exec-aaaa-1")] }).ok, false);
});

test("splitCourierEnvelope: bare orders array (old courier) has no sections — reconcile can't run", () => {
  const e = splitCourierEnvelope([{ id: "o1" }]);
  assert.deepEqual(e, { orders: [{ id: "o1" }], ordersComplete: null, positions: null, equity: null, equityPositions: null });
  const legacy = splitCourierEnvelope({ orders: [] });
  assert.equal(legacy.positions, null);
});

test("splitCourierEnvelope: sections validated independently", () => {
  const e = splitCourierEnvelope({
    orders: [],
    orders_count: 0,
    option_positions: { count: 5, rows: [] },
    equity_orders: { order_count: 0, count: 0, rows: [] },
  });
  assert.deepEqual(e.orders, []);
  assert.equal(e.positions?.ok, false);
  assert.equal(e.equity?.ok, true);
  assert.equal(e.ordersComplete, true);
});

test("splitCourierEnvelope: orders_count missing or short marks orders incomplete", () => {
  const sec = { count: 0, rows: [] };
  assert.equal(splitCourierEnvelope({ orders: [{}, {}], option_positions: sec }).ordersComplete, false);
  assert.equal(splitCourierEnvelope({ orders: [{}, {}], orders_count: 3, option_positions: sec }).ordersComplete, false);
  assert.equal(splitCourierEnvelope({ orders: [{}, {}], orders_count: 2, option_positions: sec }).ordersComplete, true);
  assert.equal(splitCourierEnvelope({ orders_count: 0, option_positions: sec }).ordersComplete, false);
});

test("equity_positions: valid rows (fractional and decimal strings) parse; defects reject", () => {
  const r = validateEquityPositions({ count: 2, rows: [["NOW", "600.0000", "0"], ["SGOV", 12.3456, 0]] });
  assert.ok(r.ok);
  assert.deepEqual(r.rows[0], { symbol: "NOW", quantity: 600, pendingFromOptions: 0 });
  assert.equal(validateEquityPositions({ count: 2, rows: [["NOW", 600, 0]] }).ok, false);
  assert.equal(validateEquityPositions({ count: 2, rows: [["NOW", 600, 0], ["NOW", 1, 0]] }).ok, false);
  assert.equal(validateEquityPositions({ count: 1, rows: [["NOW", -1, 0]] }).ok, false);
  assert.equal(validateEquityPositions({ count: 1, rows: [["NOW", 600]] }).ok, false);
  // A missing shares_pending_from_options_events comes through as null and rejects the list.
  assert.equal(validateEquityPositions({ count: 1, rows: [["NOW", 600, null]] }).ok, false);
  const env = splitCourierEnvelope({ orders: [], orders_count: 0, equity_positions: { count: 0, rows: [] } });
  assert.equal(env.equityPositions?.ok, true);
});
