import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFromSnapshot, closeOnDate, expiryPriceSource } from "./expiry-classify.ts";

test("HIMS $17P 11/13 (real 2026-12-17): judged by the 11/13 close $19.73 → auto_expire, not today's $13.12", () => {
  assert.equal(expiryPriceSource("2026-11-13", "2026-12-17"), "expiry_close");
  const r = classifyFromSnapshot(17, { stock_price: 19.73, option_price: null }, "put");
  assert.equal(r.classification, "auto_expire");
  // The live price that used to be used would have said the opposite.
  assert.equal(classifyFromSnapshot(17, { stock_price: 13.12, option_price: null }, "put").classification, "verify_assignment");
});

test("expiryPriceSource: only an expiry of today may use the live price", () => {
  assert.equal(expiryPriceSource("2026-12-17", "2026-12-17"), "live");
  assert.equal(expiryPriceSource("2026-12-16", "2026-12-17"), "expiry_close");
});

test("classifyFromSnapshot: unknown close → pending, never a guess", () => {
  assert.deepEqual(classifyFromSnapshot(17, { stock_price: null, option_price: null }), { classification: "pending", pctFromStrike: null });
  assert.deepEqual(classifyFromSnapshot(17, null), { classification: "pending", pctFromStrike: null });
});

test("classifyFromSnapshot: rule cascade for puts and calls", () => {
  assert.equal(classifyFromSnapshot(100, { stock_price: 103, option_price: 0.1 }).classification, "auto_expire");
  assert.equal(classifyFromSnapshot(100, { stock_price: 103, option_price: null }).classification, "pending");
  assert.equal(classifyFromSnapshot(100, { stock_price: 101, option_price: 0.01 }).classification, "verify_assignment");
  // Call: stock well below strike is OTM.
  assert.equal(classifyFromSnapshot(100, { stock_price: 90, option_price: null }, "call").classification, "auto_expire");
  assert.equal(classifyFromSnapshot(100, { stock_price: 110, option_price: null }, "call").classification, "verify_assignment");
});

test("closeOnDate: exact trading day only, either Yahoo timestamp convention", () => {
  const bars = [
    { date: new Date("2026-11-12T14:30:00Z"), close: 18.9 },
    { date: new Date("2026-11-13T14:30:00Z"), close: 19.73 },
    { date: "2026-11-14T00:00:00.000Z", close: 20.1 },
  ];
  assert.equal(closeOnDate(bars, "2026-11-13"), 19.73);
  assert.equal(closeOnDate(bars, "2026-11-14"), 20.1);
  // Missing bar (holiday / gap) is unknown — no neighbouring-day fallback.
  assert.equal(closeOnDate(bars, "2026-11-11"), null);
  assert.equal(closeOnDate([], "2026-11-13"), null);
  assert.equal(closeOnDate([{ date: "2026-11-13T14:30:00Z", close: null }], "2026-11-13"), null);
});
