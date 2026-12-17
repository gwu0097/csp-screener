import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyEquityExecution, equityExternalId, etDate, type EquityContext, type EquitySellRow } from "./robinhood-equity.ts";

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
