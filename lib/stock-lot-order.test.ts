import { test } from "node:test";
import assert from "node:assert/strict";
import { fifoLotCompare } from "./stock-lot-order.ts";

test("Robinhood NOW lots created out of order (real 2026-12-17) sell oldest-arrival first", () => {
  const lots = [
    { id: "nov13", opened_date: "2026-11-13", created_at: "2026-12-17T20:33:09Z" },
    { id: "dec04", opened_date: "2026-12-04", created_at: "2026-12-17T20:33:10Z" },
    { id: "nov06", opened_date: "2026-11-06", created_at: "2026-12-17T20:33:11Z" },
  ];
  assert.deepEqual([...lots].sort(fifoLotCompare).map((l) => l.id), ["nov06", "nov13", "dec04"]);
});

test("same arrival day falls back to creation order; a missing date sorts last", () => {
  const lots = [
    { id: "b", opened_date: "2026-11-06", created_at: "2026-11-06T10:00:01Z" },
    { id: "none", opened_date: null, created_at: "2026-01-01T00:00:00Z" },
    { id: "a", opened_date: "2026-11-06T00:00:00+00:00", created_at: "2026-11-06T10:00:00Z" },
  ];
  assert.deepEqual([...lots].sort(fifoLotCompare).map((l) => l.id), ["a", "b", "none"]);
});
