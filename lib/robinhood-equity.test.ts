import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateOrders,
  buildExistingSales,
  classifyEquityExecution,
  equityExternalId,
  etDate,
  unrecordedSellShares,
  type EquityContext,
  type EquitySellRow,
} from "./robinhood-equity.ts";

const ctx = (over: Partial<EquityContext> = {}): EquityContext => ({
  openLotSymbols: new Set(["NOW"]),
  trackedSymbols: new Set(["NOW", "HIMS"]),
  recordedExternalIds: new Set(),
  existingSales: [],
  todayEt: "2026-12-17",
  ...over,
});
const sell = (over: Partial<EquitySellRow> = {}): EquitySellRow => ({
  side: "sell",
  symbol: "NOW",
  externalId: equityExternalId("abcd-1234"),
  shares: 100,
  price: 121.5,
  date: "2026-12-16",
  ...over,
});

test("externalId uses the rh-equity-exec- prefix already in prod, without doubling it", () => {
  assert.equal(equityExternalId("abcd-1234"), "rh-equity-exec-abcd-1234");
  assert.equal(equityExternalId("rh-equity-exec-abcd-1234"), "rh-equity-exec-abcd-1234");
});

test("etDate: an after-hours execution keeps its Eastern trading day", () => {
  assert.equal(etDate("2026-12-17T01:30:00Z"), "2026-12-16");
  assert.equal(etDate("2026-12-16T15:00:00.123000Z"), "2026-12-16");
});

test("sell of a symbol with an open robinhood lot → submit", () => {
  assert.deepEqual(classifyEquityExecution(sell(), ctx()), { kind: "submit" });
});

test("buys are skipped (DRIP/manual buys are not modeled)", () => {
  const v = classifyEquityExecution(sell({ side: "buy" }), ctx());
  assert.equal(v.kind === "skip" && v.outcome, "skipped_equity_buy");
});

test("long-term holdings (NKE, SGOV, VAW) → skipped, never an error", () => {
  for (const symbol of ["NKE", "SGOV", "VAW"]) {
    const v = classifyEquityExecution(sell({ symbol }), ctx());
    assert.equal(v.kind, "skip");
    assert.equal(v.kind === "skip" && v.outcome, "skipped_untracked_equity");
  }
});

test("idempotent on execution id: an already-recorded fill is skipped", () => {
  const v = classifyEquityExecution(sell(), ctx({ recordedExternalIds: new Set(["rh-equity-exec-abcd-1234"]) }));
  assert.equal(v.kind === "skip" && v.outcome, "skipped_duplicate");
});

test("traded symbol with no open lot: waits, then becomes a review error after the grace period", () => {
  assert.equal(classifyEquityExecution(sell({ symbol: "HIMS" }), ctx()).kind, "wait");
  const late = classifyEquityExecution(sell({ symbol: "HIMS", date: "2026-11-20" }), ctx());
  assert.equal(late.kind === "review" && late.outcome, "error_no_open_lot");
});

test("a matching hand-entered sale (no broker id) is not imported twice", () => {
  const v = classifyEquityExecution(
    sell(),
    ctx({ existingSales: [{ symbol: "NOW", date: "2026-12-16", shares: 100, price: 121.5, externalId: null }] }),
  );
  assert.equal(v.kind === "review" && v.outcome, "skipped_possible_manual_duplicate");
  // A different Robinhood execution with the same terms is a separate sale.
  const other = classifyEquityExecution(
    sell(),
    ctx({ existingSales: [{ symbol: "NOW", date: "2026-12-16", shares: 100, price: 121.5, externalId: "rh-equity-exec-zzzz" }] }),
  );
  assert.equal(other.kind, "submit");
});

test("aggregateOrders: shares summed and price share-weighted per order", () => {
  const t = aggregateOrders([
    { orderId: "o1", shares: 400, price: 78 },
    { orderId: "o1", shares: 200, price: 77.4 },
    { orderId: "o2", shares: 100, price: 10 },
  ]);
  assert.equal(t.get("o1")?.shares, 600);
  assert.ok(Math.abs((t.get("o1")?.price ?? 0) - 77.8) < 1e-9);
  assert.equal(t.get("o2")?.shares, 100);
});

test("buildExistingSales: close fills on open AND closed lots, recent only", () => {
  const sales = buildExistingSales(
    [{ id: "closed", symbol: "NOW" }, { id: "open", symbol: "NOW" }],
    [
      { position_id: "closed", fill_type: "close", contracts: 600, premium: 77.8, fill_date: "2026-12-17", external_id: null },
      { position_id: "closed", fill_type: "open", contracts: 600, premium: 120, fill_date: "2026-12-10", external_id: null },
      { position_id: "open", fill_type: "close", contracts: 100, premium: 80, fill_date: "2026-10-01", external_id: null },
      { position_id: "other", fill_type: "close", contracts: 100, premium: 80, fill_date: "2026-12-17", external_id: null },
    ],
    "2026-11-17",
  );
  assert.deepEqual(sales, [{ symbol: "NOW", date: "2026-12-17", shares: 600, price: 77.8, externalId: null }]);
});

test("a hand-entered sale is recognised even when it closed the only lot (no wait, no double import later)", () => {
  const v = classifyEquityExecution(
    sell({ shares: 600, price: 77.8 }),
    ctx({ openLotSymbols: new Set(), existingSales: [{ symbol: "NOW", date: "2026-12-16", shares: 600, price: 77.8, externalId: null }] }),
  );
  assert.equal(v.kind === "review" && v.outcome, "skipped_possible_manual_duplicate");
});

test("unrecordedSellShares: excludes recorded ids, hand-entered matches (per order) and buys", () => {
  const rows = [
    sell({ externalId: "rh-equity-exec-a", shares: 400, price: 77.8, orderId: "o1" }),
    sell({ externalId: "rh-equity-exec-b", shares: 200, price: 77.8, orderId: "o1" }),
    sell({ externalId: "rh-equity-exec-c", shares: 300, price: 80, orderId: "o2" }),
    sell({ externalId: "rh-equity-exec-d", shares: 100, price: 81, orderId: "o3" }),
    sell({ side: "buy", externalId: "rh-equity-exec-e", shares: 50, orderId: "o4" }),
  ];
  const totals = aggregateOrders(rows.map((r) => ({ orderId: r.orderId!, shares: r.shares, price: r.price })));
  const out = unrecordedSellShares(
    rows,
    new Set(["rh-equity-exec-d"]),
    [{ symbol: "NOW", date: "2026-12-16", shares: 600, price: 77.8, externalId: null }],
    totals,
  );
  assert.equal(out.get("NOW"), 300);
});
