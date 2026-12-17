// Adversarial tests for the Robinhood assignment/expiration reconcile,
// its courier payload and the equity-sale classifier (commits 5d460bd,
// 43db99a, 4cb00cf). Pure: the I/O layer is exercised by feeding the
// pure functions exactly what lib/robinhood-reconcile-apply.ts and
// lib/robinhood-equity-import.ts would build.
//
// Tests marked { todo } reproduce a defect found in review: they FAIL
// today and are reported by node --test as todo (not a suite failure).
// When the defect is fixed, drop the todo flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_RECONCILE_ACTIONS_PER_RUN,
  allocateDrop,
  capActions,
  decideDrop,
  findDrops,
  implausibleEmptySnapshot,
  orderCoverageOk,
  contractCovered,
  type AppShortLeg,
  type BrokerShortPosition,
} from "./robinhood-reconcile.ts";
import { splitCourierEnvelope, validateEquityOrders, validateOptionPositions } from "./robinhood-courier-payload.ts";
import { aggregateOrders, buildExistingSales, classifyEquityExecution, type EquityContext } from "./robinhood-equity.ts";
import { closeOnDate, expiryPriceSource } from "./expiry-classify.ts";

const here = dirname(fileURLToPath(import.meta.url));

const leg = (over: Partial<AppShortLeg> = {}): AppShortLeg => ({
  positionId: "p1",
  symbol: "NOW",
  strike: 125,
  expiry: "2027-02-19",
  optionType: "put",
  remaining: 6,
  createdAt: "2026-12-17T17:45:50Z",
  ...over,
});
const brk = (over: Partial<BrokerShortPosition> = {}): BrokerShortPosition => ({
  symbol: "NOW",
  optionType: "put",
  strike: 125,
  expiry: "2027-02-19",
  side: "short",
  quantity: 6,
  pendingAssignment: 0,
  pendingExpiration: 0,
  pendingExercise: 0,
  ...over,
});

// ---------------------------------------------------------------- real state

test("today's real state (2026-12-17): NOW 125P 2027-02-19 x6 + ORCL 74P 2026-12-18 x10 match -> no drops, no notes", () => {
  // App rows/fills from prod (read-only SELECT 2026-12-17): ORCL d706c0ca opens 1+1+8, NOW 80d32d24 open 6.
  const legs = [
    leg({ positionId: "d706c0ca", symbol: "ORCL", strike: 74, expiry: "2026-12-18", remaining: 1 + 1 + 8, createdAt: "2026-12-01T00:00:00Z" }),
    leg({ positionId: "80d32d24" }),
  ];
  // Robinhood returns decimal strings; go through the real validator.
  const v = validateOptionPositions({
    count: 2,
    rows: [
      ["NOW", "put", "125.0000", "2027-02-19", "short", "6.0000", "0.0000", "0.0000", "0.0000"],
      ["ORCL", "put", "74.0000", "2026-12-18", "short", "10.0000", "0", "0", "0"],
    ],
  });
  assert.ok(v.ok);
  const { drops, notes } = findDrops(legs, v.ok ? v.rows : [], new Map());
  assert.deepEqual(drops, []);
  assert.deepEqual(notes, []);
  assert.equal(implausibleEmptySnapshot(legs, v.ok ? v.rows : [], "2026-12-17"), false);
});

test("today's real state on ORCL expiry day and the day after with Robinhood still listing it: nothing happens", () => {
  const legs = [leg({ symbol: "ORCL", strike: 74, expiry: "2026-12-18", remaining: 10 })];
  const broker = [brk({ symbol: "ORCL", strike: 74, expiry: "2026-12-18", quantity: 10 })];
  assert.deepEqual(findDrops(legs, broker, new Map()).drops, []);
});

// ---------------------------------------------------------------- contract matching

test("same chain, different strikes/expiries are never netted against each other", () => {
  const legs = [
    leg({ positionId: "a", strike: 122, expiry: "2026-12-18", remaining: 6 }),
    leg({ positionId: "b", strike: 124, expiry: "2027-01-15", remaining: 6 }),
  ];
  // Broker holds 12 of the 122 (wrong contract) and none of the 124.
  const { drops } = findDrops(legs, [brk({ strike: 122, expiry: "2026-12-18", quantity: 12 })], new Map());
  assert.equal(drops.length, 1);
  assert.equal(drops[0].key, "NOW|124|2027-01-15|put");
  assert.equal(drops[0].contracts, 6);
});

test("a broker LONG put on the same contract is not counted as the short", () => {
  const { drops } = findDrops([leg()], [brk({ side: "long", quantity: 6 })], new Map());
  assert.equal(drops.length, 1);
  assert.equal(drops[0].contracts, 6);
});

test("calls (covered calls) are never reconciled, even when the broker shows none", () => {
  const { drops } = findDrops([leg({ optionType: "call" })], [], new Map());
  assert.deepEqual(drops, []);
});

test("strike as decimal string vs number keys identically (125 == '125.0000')", () => {
  const v = validateOptionPositions({ count: 1, rows: [["NOW", "put", "125.0000", "2027-02-19", "short", "6", "0", "0", "0"]] });
  assert.ok(v.ok);
  assert.deepEqual(findDrops([leg()], v.ok ? v.rows : [], new Map()).drops, []);
});

test("broker shows MORE than the app (unimported open) -> no action", () => {
  assert.deepEqual(findDrops([leg({ remaining: 4 })], [brk({ quantity: 6 })], new Map()).drops, []);
});

test("pending_assignment on the broker row -> wait, even with a drop", () => {
  const r = findDrops([leg()], [brk({ quantity: 2, pendingAssignment: 4 })], new Map());
  assert.deepEqual(r.drops, []);
  assert.equal(r.notes[0].level, "info");
});

test("partial early assignment: 4 of 6 gone across two rows -> oldest row whole, split nothing more", () => {
  const legs = [
    leg({ positionId: "old", remaining: 3, createdAt: "2026-12-01T00:00:00Z" }),
    leg({ positionId: "new", remaining: 3, createdAt: "2026-12-10T00:00:00Z" }),
  ];
  const { drops } = findDrops(legs, [brk({ quantity: 2 })], new Map());
  assert.equal(drops[0].contracts, 4);
  assert.deepEqual(allocateDrop(drops[0].rows, 4), [
    { positionId: "old", contracts: 3, split: false },
    { positionId: "new", contracts: 1, split: true },
  ]);
  // Early assignment needs the shares (fix round 1): 400 seen -> assign; none -> no action.
  const d = decideDrop(drops[0], null, "2026-12-17", 400);
  assert.deepEqual(d, { action: "assign", date: "2026-12-17", price: 125, early: true });
  assert.equal(decideDrop(drops[0], null, "2026-12-17", 399).action, "none");
});

// ---------------------------------------------------------------- expiry-day timing

test("expiry day itself (any hour, incl. after the close) -> wait", () => {
  const { drops } = findDrops([leg({ expiry: "2026-12-18" })], [], new Map());
  assert.equal(decideDrop(drops[0], 60, "2026-12-18").action, "none");
});

test("day after expiry: OTM close -> expire dated expiry; ITM -> assign dated expiry; pin band and missing close -> warn", () => {
  const { drops } = findDrops([leg({ symbol: "ORCL", strike: 74, expiry: "2026-12-18", remaining: 10 })], [], new Map());
  const d = drops[0];
  assert.deepEqual(decideDrop(d, 80, "2026-12-19"), { action: "expire", date: "2026-12-18", close: 80 });
  assert.deepEqual(decideDrop(d, 70, "2026-12-21", 1000), { action: "assign", date: "2026-12-18", price: 70, early: false });
  // ITM but no shares seen (fix round 1): leave it pending, don't guess.
  assert.equal(decideDrop(d, 70, "2026-12-21", 0).action, "none");
  assert.equal(decideDrop(d, 70, "2026-12-21", null).action, "none");
  assert.equal(decideDrop(d, 74.2, "2026-12-19").action, "none");
  assert.equal(decideDrop(d, null, "2026-12-19").action, "none");
  assert.equal(decideDrop(d, Number.NaN, "2026-12-19").action, "none");
});

test("expiry close comes from the expiry date's bar only, never a neighbour (holiday/gap -> null)", () => {
  const bars = [
    { date: "2026-12-17T14:30:00Z", close: 70 },
    { date: "2026-12-21T14:30:00Z", close: 90 },
  ];
  assert.equal(closeOnDate(bars, "2026-12-18"), null);
  assert.equal(closeOnDate([{ date: new Date("2026-12-18T05:00:00Z"), close: 73 }], "2026-12-18"), 73);
  assert.equal(expiryPriceSource("2026-12-18", "2026-12-18"), "live");
  assert.equal(expiryPriceSource("2026-12-18", "2026-12-19"), "expiry_close");
});

// ---------------------------------------------------------------- bad snapshots

test("empty broker snapshot vs 2+ unexpired puts -> refused", () => {
  assert.equal(implausibleEmptySnapshot([leg(), leg({ symbol: "ORCL", strike: 74, expiry: "2026-12-18" })], [], "2026-12-17"), true);
});

test("a long-only broker snapshot counts as empty of shorts", () => {
  assert.equal(implausibleEmptySnapshot([leg(), leg({ strike: 120 })], [brk({ side: "long" })], "2026-12-17"), true);
});

test("positions section: count mismatch, missing pending fields, garbage quantities, duplicates all reject", () => {
  const row = ["NOW", "put", 125, "2027-02-19", "short", 6, 0, 0, 0];
  assert.equal(validateOptionPositions({ count: 2, rows: [row] }).ok, false);
  assert.equal(validateOptionPositions({ count: 1, rows: [row.slice(0, 6)] }).ok, false);
  assert.equal(validateOptionPositions({ count: 1, rows: [[...row.slice(0, 5), "", 0, 0, 0]] }).ok, false);
  assert.equal(validateOptionPositions({ count: 1, rows: [[...row.slice(0, 5), 6, null, 0, 0]] }).ok, false);
  assert.equal(validateOptionPositions({ count: 1, rows: [[...row.slice(0, 5), 1.5, 0, 0, 0]] }).ok, false);
  assert.equal(validateOptionPositions({ count: 2, rows: [row, row] }).ok, false);
  assert.equal(validateOptionPositions({ count: 1, rows: [row], next: "cursor" }).ok, false);
  assert.equal(validateOptionPositions({ count: 1, rows: [["NOW", "put", 125, "2027-02-30", "short", 6, 0, 0, 0]] }).ok, false);
});

test("envelope: orders_count missing / mismatched -> ordersComplete false; bare array -> no sections", () => {
  const pos = { count: 0, rows: [] };
  assert.equal(splitCourierEnvelope({ orders: [{}], option_positions: pos }).ordersComplete, false);
  assert.equal(splitCourierEnvelope({ orders: [{}], orders_count: 2, option_positions: pos }).ordersComplete, false);
  assert.equal(splitCourierEnvelope({ orders: "x", orders_count: 1, option_positions: pos }).ordersComplete, false);
  assert.equal(splitCourierEnvelope({ orders: [{}], orders_count: 1, option_positions: pos }).ordersComplete, true);
  const bare = splitCourierEnvelope([{}]);
  assert.equal(bare.positions, null);
  assert.equal(bare.ordersComplete, null);
});

// ---------------------------------------------------------------- guards: coverage

test("coverage: previous clean run inside the lookback -> ok; none, or older -> refused", () => {
  assert.equal(orderCoverageOk("2026-12-17T19:06:04Z", "2026-12-10T21:05:06Z"), true);
  assert.equal(orderCoverageOk(null, "2026-12-10T21:05:06Z"), false);
  assert.equal(orderCoverageOk("2026-12-01T00:00:00Z", "2026-12-10T00:00:00Z"), false);
  assert.equal(orderCoverageOk("2026-12-17T19:06:04Z", undefined), false);
  assert.equal(orderCoverageOk("garbage", "2026-12-10T00:00:00Z"), false);
});

// DEFECT 1. lib/robinhood-reconcile-apply.ts:89-110 treats any run with
// lookback_since stamped as "clean", but a run that itself had no
// coverage (it followed a gap) still stamps lookback_since
// (lib/robinhood-account-import.ts:522). Coverage is not transitive:
//   run A finishes 2026-12-01; courier down until 2026-12-20;
//   run B 2026-12-20 10:00 (lookback 12-13) -> refused (correct), but
//   stamps lookback_since; run C 2026-12-20 12:00 (lookback 12-13 02:00)
//   -> prev = B -> ok. A buy-to-close that filled 12-05 (never in any
//   window) now reads as an early assignment.
test("DEFECT (fixed): coverage is not transitive - the run after a post-gap run reconciles across the gap", () => {
  // What reconcile-apply now does: every complete run window (lookback_since
  // stamped) plus this run's own, and the contract must be covered back to
  // when it opened. The 6 NOW puts opened 11-30, before the gap.
  const windows: Array<{ from: string; to: string }> = [];
  const openedAt = "2026-11-30T15:00:00Z";
  const step = (finishedAt: string, lookbackSince: string): boolean => {
    windows.push({ from: lookbackSince, to: finishedAt });
    return contractCovered(openedAt, windows, finishedAt);
  };
  step("2026-12-01T12:00:00Z", "2026-11-24T12:00:00Z"); // run A
  assert.equal(step("2026-12-20T10:00:00Z", "2026-12-13T10:00:00Z"), false); // run B after the gap
  // A 12-05 close was never in any window; run C must still refuse.
  assert.equal(step("2026-12-20T12:00:00Z", "2026-12-13T12:00:00Z"), false);
});

// DEFECT 2. scripts/robinhood-courier.ts:127 asks get_option_orders only
// for created_at_gte = now - 7d. A GTC buy-to-close (or any order) created
// more than 7 days ago that fills now is never sent: no fill import, no
// working-order block, and orders_count still matches. The position
// vanishes from Robinhood with no order -> decideDrop says early assignment.
test("DEFECT (fixed): a GTC buy-to-close created >7 days before it fills is read as an early assignment", () => {
  // Day 0 (2026-12-01): sold 6 NOW 125P 2027-02-19 and placed a GTC BTC at 50%.
  // Day 16 (2026-12-17): the GTC fills; Robinhood no longer holds the position.
  const orders = [] as unknown[]; // created_at_gte 2026-12-10: the 12-01 GTC is outside the window
  const env = splitCourierEnvelope({ orders, orders_count: 0, option_positions: { count: 0, rows: [] } });
  assert.equal(env.ordersComplete, true); // every guard passes
  const { drops } = findDrops([leg({ createdAt: "2026-12-01T15:00:00Z" })], [], new Map());
  // A closed position must not be recorded as assigned: no shares arrived.
  assert.notEqual(decideDrop(drops[0], null, "2026-12-17").action, "assign");
  assert.notEqual(decideDrop(drops[0], null, "2026-12-17", 0).action, "assign");
  // Evidence is a change, not a level (fix round 2): 599 seen-arriving shares still fall short.
  assert.notEqual(decideDrop(drops[0], null, "2026-12-17", 599).action, "assign");
});

// DEFECT 3. scripts/robinhood-courier.ts:127 (step 3) does not tell the
// model to follow get_option_orders' next cursor (steps 1 and 4 do), and
// the tool's per-page cap is fixed. orders_count is the length of what
// was copied, so a dropped page passes ordersComplete.
test("DEFECT (fixed): courier prompt follows the get_option_orders cursor", () => {
  const src = readFileSync(resolve(here, "../scripts/robinhood-courier.ts"), "utf8");
  const step3 = src.slice(src.indexOf("`(3) get_option_orders"), src.indexOf("`(4) get_equity_orders"));
  assert.match(step3, /cursor|next.page|all pages/i);
});

test("courier --allowedTools permits every robinhood tool the prompt names, and only read-only ones", () => {
  const src = readFileSync(resolve(here, "../scripts/robinhood-courier.ts"), "utf8");
  const allowedBlock = src.slice(src.indexOf("const ALLOWED_TOOLS"), src.indexOf('].join(",")'));
  const allowed = new Set(Array.from(allowedBlock.matchAll(/"mcp__robinhood__(\w+)"/g), (m) => m[1]));
  const promptBlock = src.slice(src.indexOf("function buildPrompt"), src.indexOf("const STATE_DIR"));
  const named = new Set(Array.from(promptBlock.matchAll(/\b(get_[a-z_]+)\b/g), (m) => m[1]).filter((n) => !/_quantity$/.test(n)));
  for (const n of named) assert.ok(allowed.has(n), `prompt names ${n} but --allowedTools lacks it`);
  for (const a of allowed) assert.match(a, /^get_/);
  const shared = readFileSync(resolve(here, "../scripts/courier-shared.ts"), "utf8");
  assert.match(shared, /"--allowedTools", allowedTool/);
});

// ---------------------------------------------------------------- cap

// DEFECT 4 (minor). The commit message promises "Max 10 contracts per
// run"; capActions caps DROPS, so one bad drop of 60 contracts acts in full.
test("DEFECT (fixed): per-run cap bounds contracts, not just contract groups", () => {
  const { drops } = findDrops([leg({ remaining: 60 })], [], new Map());
  const decided = drops.map((drop) => ({ drop, decision: decideDrop(drop, null, "2026-12-17", 6000) }));
  assert.equal(decided[0].decision.action, "assign");
  const { act, deferred } = capActions(decided, MAX_RECONCILE_ACTIONS_PER_RUN);
  const contracts = act.reduce((s, a) => s + a.drop.contracts, 0);
  assert.ok(contracts > 0 && contracts <= MAX_RECONCILE_ACTIONS_PER_RUN, `${contracts} contracts acted on in one run`);
  // The rest is held for the next run, with a warning.
  assert.equal(deferred.length, 1);
});

test("cap: 12 drops -> 10 act, 2 deferred with warnings; 'none' decisions don't use the cap", () => {
  const legs = Array.from({ length: 12 }, (_, i) => leg({ positionId: `p${i}`, strike: 100 + i, remaining: 1 }));
  const { drops } = findDrops(legs, [brk({ strike: 999 })], new Map());
  const decided = [
    ...drops.map((drop) => ({ drop, decision: decideDrop(drop, null, "2026-12-17", 100) })),
    { drop: drops[0], decision: { action: "none" as const, level: "warn" as const, reason: "x" } },
  ];
  const { act, deferred } = capActions(decided, MAX_RECONCILE_ACTIONS_PER_RUN);
  assert.equal(act.length, 10);
  assert.equal(deferred.length, 2);
});

test("blocked contract (working order / failed import) is not reconciled and warns", () => {
  const blocked = new Map([["NOW|125|2027-02-19|put", "a queued order is working on it"]]);
  const r = findDrops([leg()], [], blocked);
  assert.deepEqual(r.drops, []);
  assert.equal(r.notes[0].level, "warn");
});

// ---------------------------------------------------------------- equity sales

const ectx = (over: Partial<EquityContext> = {}): EquityContext => ({
  openLotSymbols: new Set(["NOW"]),
  trackedSymbols: new Set(["NOW"]),
  recordedExternalIds: new Set(),
  existingSales: [],
  todayEt: "2026-12-17",
  ...over,
});
const sell = { side: "sell" as const, symbol: "NOW", shares: 600, price: 77.8021, date: "2026-12-17" };

test("double import: a sale already on a fill under rh-equity-exec-<id> (real prod id) is skipped", () => {
  const id = "rh-equity-exec-665ba814-51e0-40d1-83c9-0989dc54d71e";
  const v = classifyEquityExecution({ ...sell, externalId: id }, ectx({ recordedExternalIds: new Set([id]) }));
  assert.equal(v.kind, "skip");
});

test("sale of a long-term holding with no lot and no app history -> skipped quietly, no write", () => {
  const v = classifyEquityExecution({ ...sell, symbol: "SGOV", externalId: "rh-equity-exec-x" }, ectx());
  assert.deepEqual([v.kind, v.kind === "skip" && v.outcome], ["skip", "skipped_untracked_equity"]);
});

test("fractional sell passes validation and classifies (no integer assumption)", () => {
  const v = validateEquityOrders({ order_count: 1, count: 1, rows: [["o1", "NOW", "sell", "exec-12345678", "0.25", "77.10", "2026-12-17T15:00:00Z"]] });
  assert.ok(v.ok);
});

test("equity section: dropped order (rows cover fewer orders than order_count) rejects", () => {
  const r = ["o1", "NOW", "sell", "exec-12345678", 100, 77.1, "2026-12-17T15:00:00Z"];
  assert.equal(validateEquityOrders({ order_count: 2, count: 1, rows: [r] }).ok, false);
});

// DEFECT 5. lib/robinhood-equity-import.ts:132-147 builds existingSales
// only from OPEN lots, and lib/robinhood-equity.ts:85-92 needs an exact
// shares match. A hand-entered sale (no broker id) that fully sold its lot
// is therefore invisible: the courier's execution waits (no open lot, up
// to 14 days, unprocessed), and as soon as a new assignment opens a lot on
// the same symbol (NOW was assigned weekly Nov-Dec) it is submitted and
// sells the NEW lot a second time.
test("DEFECT (fixed): a hand-entered sale that closed its lot is not seen; a later lot gets sold twice", () => {
  const handEntered = { symbol: "NOW", date: "2026-12-17", shares: 600, price: 77.8021, externalId: null };
  // Run 1 (12-17): lot ee1e3a72 already closed by the hand-entered sale -> wait.
  const v1 = classifyEquityExecution({ ...sell, externalId: "rh-equity-exec-aaaaaaaa-1" }, ectx({ openLotSymbols: new Set() }));
  assert.equal(v1.kind, "wait");
  // Run 2 (12-22): a new NOW assignment lot is open; import now reads sales from recent lots in any status.
  const lots = [
    { id: "ee1e3a72", symbol: "NOW" }, // closed by the hand-entered sale
    { id: "new-lot", symbol: "NOW" }, // open, from the next assignment
  ];
  const fills = [
    { position_id: "ee1e3a72", fill_type: "open", contracts: 600, premium: 120, fill_date: "2026-12-15", external_id: null },
    { position_id: "ee1e3a72", fill_type: "close", contracts: 600, premium: 77.8021, fill_date: "2026-12-17", external_id: null },
    { position_id: "new-lot", fill_type: "open", contracts: 600, premium: 118, fill_date: "2026-12-22", external_id: null },
  ];
  const ctxAsImportBuildsIt = ectx({ todayEt: "2026-12-22", existingSales: buildExistingSales(lots, fills, "2026-11-22") });
  const v2 = classifyEquityExecution({ ...sell, externalId: "rh-equity-exec-aaaaaaaa-1" }, ctxAsImportBuildsIt);
  // What the classifier would need to see to refuse it:
  const v2Fixed = classifyEquityExecution({ ...sell, externalId: "rh-equity-exec-aaaaaaaa-1" }, ectx({ todayEt: "2026-12-22", existingSales: [handEntered] }));
  assert.equal(v2Fixed.kind, "review");
  assert.notEqual(v2.kind, "submit");
});

test("DEFECT (fixed): one order filled in 2 executions vs one hand-entered sale of the whole order -> both executions submitted", () => {
  const handEntered = { symbol: "NOW", date: "2026-12-17", shares: 600, price: 77.8, externalId: null };
  // Executions are aggregated per order before matching (import still writes one fill each).
  const orderTotals = aggregateOrders([
    { orderId: "ord-1", shares: 400, price: 77.8 },
    { orderId: "ord-1", shares: 200, price: 77.8 },
  ]);
  const c = ectx({ existingSales: [handEntered], orderTotals });
  const a = classifyEquityExecution({ ...sell, shares: 400, price: 77.8, externalId: "rh-equity-exec-e1", orderId: "ord-1" }, c);
  const b = classifyEquityExecution({ ...sell, shares: 200, price: 77.8, externalId: "rh-equity-exec-e2", orderId: "ord-1" }, c);
  assert.ok(a.kind !== "submit" || b.kind !== "submit", "both executions of an already-entered sale would be imported");
});
