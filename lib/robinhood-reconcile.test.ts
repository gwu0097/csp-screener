import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateDrop,
  capActions,
  contractKey,
  decideDrop,
  findDrops,
  needsExpiryClose,
  orderCoverageOk,
  implausibleEmptySnapshot,
  coveredSince,
  contractCovered,
  shareEvidence,
  buildBrokerSnapshot,
  parseBrokerSnapshot,
  type AppShortLeg,
  type BrokerShortPosition,
  type Drop,
} from "./robinhood-reconcile.ts";

const TODAY = "2026-12-17";
let seq = 0;
const leg = (symbol: string, strike: number, expiry: string, remaining: number, optionType: "put" | "call" = "put"): AppShortLeg => ({
  positionId: `p${++seq}`,
  symbol,
  strike,
  expiry,
  optionType,
  remaining,
  createdAt: `2026-11-${String(10 + seq).padStart(2, "0")}T00:00:00Z`,
});
const pos = (symbol: string, strike: number, expiry: string, quantity: number, extra: Partial<BrokerShortPosition> = {}): BrokerShortPosition => ({
  symbol,
  optionType: "put",
  strike,
  expiry,
  side: "short",
  quantity,
  pendingAssignment: 0,
  pendingExpiration: 0,
  pendingExercise: 0,
  ...extra,
});
const none = new Map<string, string>();

test("NOW $122P 12/18 x12 (real 2026-12-17): broker 0, before expiry → early assignment of 12 dated today", () => {
  const l = leg("NOW", 122, "2026-12-18", 12);
  const { drops } = findDrops([l], [], none);
  assert.equal(drops.length, 1);
  assert.equal(drops[0].contracts, 12);
  assert.equal(needsExpiryClose(drops[0], TODAY), false);
  // Corroborated by 1,200 shares arriving at Robinhood.
  assert.deepEqual(decideDrop(drops[0], null, TODAY, 1200), { action: "assign", date: TODAY, price: 122, early: true });
  // No share evidence → no action (a close whose order isn't in the payload looks the same).
  const unconfirmed = decideDrop(drops[0], null, TODAY, 1199);
  assert.equal(unconfirmed.action, "none");
  assert.equal(unconfirmed.action === "none" && unconfirmed.level, "warn");
  assert.equal(decideDrop(drops[0], null, TODAY, null).action, "none");
  assert.deepEqual(allocateDrop(drops[0].rows, 12), [{ positionId: l.positionId, contracts: 12, split: false }]);
});

test("NOW $125P 2/19 x6 with broker 6, ORCL $74P 12/18 x10 with broker 10 → no action", () => {
  const { drops, notes } = findDrops(
    [leg("NOW", 125, "2027-02-19", 6), leg("ORCL", 74, "2026-12-18", 10)],
    [pos("NOW", 125, "2027-02-19", 6), pos("ORCL", 74, "2026-12-18", 10)],
    none,
  );
  assert.deepEqual(drops, []);
  assert.deepEqual(notes, []);
});

test("partial: app 12, broker 6 → assign 6 split off the row", () => {
  const l = leg("NOW", 124, "2027-01-15", 12);
  const { drops } = findDrops([l], [pos("NOW", 124, "2027-01-15", 6)], none);
  assert.equal(drops[0].contracts, 6);
  assert.equal(decideDrop(drops[0], null, TODAY, 600).action, "assign");
  assert.deepEqual(allocateDrop(drops[0].rows, 6), [{ positionId: l.positionId, contracts: 6, split: true }]);
});

test("HIMS $17P 11/13 x30 (real): past expiry, 11/13 close $19.73 → expired worthless on the expiry date", () => {
  const { drops } = findDrops([leg("HIMS", 17, "2026-11-13", 30)], [], none);
  assert.equal(needsExpiryClose(drops[0], TODAY), true);
  assert.deepEqual(decideDrop(drops[0], 19.73, TODAY), { action: "expire", date: "2026-11-13", close: 19.73 });
});

test("past expiry ITM → assigned dated the expiry; unknown close or pin band → leave and warn", () => {
  const { drops } = findDrops([leg("HIMS", 17, "2026-11-13", 30)], [], none);
  assert.deepEqual(decideDrop(drops[0], 15.5, TODAY, 3000), { action: "assign", date: "2026-11-13", price: 15.5, early: false });
  assert.equal(decideDrop(drops[0], 15.5, TODAY, 0).action, "none");
  const unknown = decideDrop(drops[0], null, TODAY);
  assert.equal(unknown.action, "none");
  assert.equal(unknown.action === "none" && unknown.level, "warn");
  const pin = decideDrop(drops[0], 17.05, TODAY);
  assert.equal(pin.action, "none");
});

test("expiry today → wait for tomorrow's run", () => {
  const { drops } = findDrops([leg("TJX", 150, TODAY, 2)], [], none);
  const d = decideDrop(drops[0], null, TODAY);
  assert.equal(d.action, "none");
  assert.equal(d.action === "none" && d.level, "info");
});

test("calls are never reconciled, nor long-side broker rows counted as cover", () => {
  const { drops } = findDrops([leg("NVDA", 200, "2027-01-15", 3, "call")], [], none);
  assert.deepEqual(drops, []);
  // A broker LONG position at the same contract doesn't count as the short still being open.
  const r = findDrops([leg("NVDA", 180, "2027-01-15", 3)], [pos("NVDA", 180, "2027-01-15", 3, { side: "long" })], none);
  assert.equal(r.drops[0].contracts, 3);
});

test("broker pending_assignment / pending_expiration → skip with an info note", () => {
  const { drops, notes } = findDrops([leg("NOW", 122, "2026-12-18", 12)], [pos("NOW", 122, "2026-12-18", 0, { pendingAssignment: 12 })], none);
  assert.deepEqual(drops, []);
  assert.equal(notes[0].level, "info");
  const e = findDrops([leg("NOW", 122, "2026-12-18", 12)], [pos("NOW", 122, "2026-12-18", 12, { pendingExpiration: 12 })], none);
  assert.deepEqual(e.drops, []);
});

test("blocked contract (unimported fill or working order) → warn, no drop", () => {
  const l = leg("NOW", 122, "2026-12-18", 12);
  const { drops, notes } = findDrops([l], [], new Map([[contractKey(l), "an option fill for it failed to import"]]));
  assert.deepEqual(drops, []);
  assert.equal(notes[0].level, "warn");
});

test("several app rows for one contract: oldest first, last one split", () => {
  const a = leg("CELH", 40, "2027-01-15", 1);
  const b = leg("CELH", 40, "2027-01-15", 4);
  const { drops } = findDrops([b, a], [pos("CELH", 40, "2027-01-15", 2)], none);
  assert.equal(drops[0].contracts, 3);
  assert.deepEqual(allocateDrop(drops[0].rows, 3), [
    { positionId: a.positionId, contracts: 1, split: false },
    { positionId: b.positionId, contracts: 2, split: true },
  ]);
});

test("allocateDrop refuses impossible counts", () => {
  assert.equal(allocateDrop([{ positionId: "x", remaining: 2 }], 3), null);
  assert.equal(allocateDrop([{ positionId: "x", remaining: 2 }], 0), null);
  assert.equal(allocateDrop([{ positionId: "x", remaining: 2 }], 1.5), null);
});

test("broker holds more than the app → no action", () => {
  const { drops } = findDrops([leg("NOW", 125, "2027-02-19", 6)], [pos("NOW", 125, "2027-02-19", 13)], none);
  assert.deepEqual(drops, []);
});

test("capActions keeps the first N actionable and defers the rest with a warning", () => {
  const mk = (i: number): { drop: Drop; decision: ReturnType<typeof decideDrop> } => ({
    drop: { key: `K${i}`, symbol: "X", strike: 1, expiry: "2027-01-15", optionType: "put", appRemaining: 1, brokerQuantity: 0, contracts: 1, rows: [] },
    decision: i === 0 ? { action: "none", level: "info", reason: "" } : { action: "assign", date: TODAY, price: 1, early: true },
  });
  const { act, deferred } = capActions([0, 1, 2, 3].map(mk), 2);
  assert.deepEqual(act.map((a) => a.drop.key), ["K1", "K2"]);
  assert.deepEqual(deferred.map((d) => d.key), ["K3"]);
});

test("orderCoverageOk: a previous clean run inside this run's lookback is required", () => {
  assert.equal(orderCoverageOk("2026-12-17T14:00:00Z", "2026-12-10T16:00:00Z"), true);
  // Courier was down longer than the lookback: a close may never have been imported.
  assert.equal(orderCoverageOk("2026-12-09T14:00:00Z", "2026-12-10T16:00:00Z"), false);
  assert.equal(orderCoverageOk(null, "2026-12-10T16:00:00Z"), false);
  assert.equal(orderCoverageOk("2026-12-17T14:00:00Z", undefined), false);
  assert.equal(orderCoverageOk("garbage", "2026-12-10T16:00:00Z"), false);
});

test("implausibleEmptySnapshot: no broker shorts while the app holds 2+ unexpired puts → refuse", () => {
  const legs = [leg("NOW", 122, "2026-12-18", 12), leg("ORCL", 74, "2026-12-18", 10)];
  assert.equal(implausibleEmptySnapshot(legs, [], TODAY), true);
  assert.equal(implausibleEmptySnapshot(legs, [pos("ORCL", 74, "2026-12-18", 10)], TODAY), false);
  // One unexpired put going to zero is the NOW early-assignment case — allowed.
  assert.equal(implausibleEmptySnapshot([leg("NOW", 122, "2026-12-18", 12)], [], TODAY), false);
  // Expired legs don't count: they are expected to be gone.
  assert.equal(implausibleEmptySnapshot([leg("HIMS", 17, "2026-11-13", 30), leg("X", 5, "2026-11-20", 1)], [], TODAY), false);
});

test("coveredSince: union of complete order windows walked back from now; a gap stops it", () => {
  const now = "2026-12-20T12:00:00Z";
  const chained = [
    { from: "2026-11-24T12:00:00Z", to: "2026-12-01T12:00:00Z" },
    { from: "2026-11-30T12:00:00Z", to: "2026-12-07T12:00:00Z" },
    { from: "2026-12-06T12:00:00Z", to: "2026-12-13T12:00:00Z" },
    { from: "2026-12-13T12:00:00Z", to: now },
  ];
  assert.equal(coveredSince(chained, now), "2026-11-24T12:00:00Z");
  assert.equal(contractCovered("2026-11-25T00:00:00Z", chained, now), true);
  const gap = [chained[0], chained[3]];
  assert.equal(coveredSince(gap, now), "2026-12-13T12:00:00Z");
  assert.equal(contractCovered("2026-12-01T00:00:00Z", gap, now), false);
  // A contract opened after the gap is fine.
  assert.equal(contractCovered("2026-12-14T00:00:00Z", gap, now), true);
  // Nothing reaching now → not covered at all.
  assert.equal(coveredSince([chained[0]], now), null);
});

const snap = (finishedAt: string, equity: Record<string, number>, shortPuts: string[]) => ({ finishedAt, snapshot: { equity, shortPuts } });
const ELF_KEY = "ELF|60|2027-01-15|put";

test("shareEvidence: ELF with 300 long-term shares, a dropped put and no change → 0 (a level is never evidence)", () => {
  // 2026-12-17: Robinhood held ELF 300, SHOP 440, RKT 1400, LYFT 600 with no app lot.
  const noSnapshot = shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 300, history: [], sells: [] });
  assert.equal(noSnapshot.total, 0);
  const unchanged = shareEvidence({
    key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 300,
    history: [snap("2026-12-17T14:00:00Z", { ELF: 300 }, [ELF_KEY])], sells: [],
  });
  assert.equal(unchanged.total, 0);
  const { drops } = findDrops([leg("ELF", 60, "2027-01-15", 3)], [], none);
  assert.equal(decideDrop(drops[0], null, TODAY, unchanged.total).action, "none");
});

test("shareEvidence (a): shares_pending_from_options_events count", () => {
  assert.equal(shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 300, currentShares: 300, history: [], sells: [] }).total, 300);
});

test("shareEvidence (b): increase vs the newest stored snapshot only; a decrease is 0", () => {
  const history = [snap("2026-12-16T14:00:00Z", { ELF: 0 }, []), snap("2026-12-17T14:00:00Z", { ELF: 300 }, [ELF_KEY])];
  assert.equal(shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 600, history, sells: [] }).increase, 300);
  assert.equal(shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 200, history, sells: [] }).increase, 0);
  // Symbol absent from the snapshot = held 0 then.
  assert.equal(shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 300, history: [snap("2026-12-17T14:00:00Z", {}, [ELF_KEY])], sells: [] }).increase, 300);
});

test("shareEvidence (c): unrecorded sales count only after the last snapshot that still held the put", () => {
  const history = [snap("2026-12-15T14:00:00Z", { ELF: 300 }, [ELF_KEY]), snap("2026-12-16T14:00:00Z", { ELF: 300 }, [])];
  const sells = [
    { shares: 300, timestamp: "2026-12-15T15:00:00Z" }, // after the last snapshot holding the put
    { shares: 100, timestamp: "2026-12-15T13:00:00Z" }, // before it: long-term shares, not evidence
  ];
  const ev = shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 300, history, sells });
  assert.equal(ev.soldAfter, 300);
  // No snapshot ever held the put → sales prove nothing.
  assert.equal(shareEvidence({ key: ELF_KEY, symbol: "ELF", pendingFromOptions: 0, currentShares: 300, history: [history[1]], sells }).soldAfter, 0);
});

test("buildBrokerSnapshot / parseBrokerSnapshot round-trip; malformed → null", () => {
  const s = buildBrokerSnapshot(
    [{ symbol: "ELF", quantity: 300 }, { symbol: "SGOV", quantity: 12.5 }],
    [pos("NOW", 125, "2027-02-19", 6), pos("NOW", 1, "2027-02-19", 0), pos("NVDA", 180, "2027-01-15", 3, { side: "long" })],
  );
  assert.deepEqual(s, { equity: { ELF: 300, SGOV: 12.5 }, shortPuts: ["NOW|125|2027-02-19|put"] });
  assert.deepEqual(parseBrokerSnapshot(JSON.parse(JSON.stringify(s))), s);
  assert.equal(parseBrokerSnapshot(null), null);
  assert.equal(parseBrokerSnapshot({ equity: { ELF: "300" }, shortPuts: [] }), null);
  assert.equal(parseBrokerSnapshot({ equity: {} }), null);
});

test("capActions: budget is contracts — a drop bigger than what's left is cut, the rest deferred", () => {
  const mk = (key: string, contracts: number) => ({
    drop: { key, symbol: "X", strike: 1, expiry: "2027-01-15", optionType: "put" as const, appRemaining: contracts, brokerQuantity: 0, contracts, rows: [] },
    decision: { action: "assign" as const, date: TODAY, price: 1, early: true },
  });
  const { act, deferred } = capActions([mk("A", 6), mk("B", 6), mk("C", 1)], 10);
  assert.deepEqual(act.map((a) => [a.drop.key, a.drop.contracts]), [["A", 6], ["B", 4]]);
  assert.deepEqual(deferred.map((d) => d.key), ["B", "C"]);
});
