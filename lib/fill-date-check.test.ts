import { test } from "node:test";
import assert from "node:assert/strict";
import { fillDateProblem } from "./fill-date-check.ts";

test("hand/screenshot input: older than 30 days is rejected (time-as-date bug guard)", () => {
  assert.match(fillDateProblem("2026-11-06", "2026-12-17") ?? "", /more than 30 days/);
});

test("broker-sourced fill (real 2026-12-17 replay of the 11-06 NOW sale) is accepted", () => {
  assert.equal(fillDateProblem("2026-11-06", "2026-12-17", { brokerSourced: true }), null);
});

test("weekend and future dates are rejected even when broker-sourced", () => {
  assert.match(fillDateProblem("2026-11-07", "2026-12-17", { brokerSourced: true }) ?? "", /Saturday/);
  assert.match(fillDateProblem("2026-12-18", "2026-12-17", { brokerSourced: true }) ?? "", /future/);
});
