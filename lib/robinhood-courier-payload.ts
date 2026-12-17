// Validation for the two compact sections the Robinhood courier
// (scripts/robinhood-courier.ts) adds next to the raw option orders:
// the account's open option positions and its filled equity orders.
// Pure: the courier validates before POSTing and the server
// (lib/robinhood-account-import.ts) validates again, with the same code.
//
// Same rule as lib/robinhood-calendar-validate.ts: the payload is an
// LLM's transcription of MCP tool output, which can truncate or garble,
// so each section carries a count and ANY defect rejects that whole
// section. A rejected or missing positions section means no reconcile
// this run (fail closed: no broker quantity is never "quantity 0").
//
// Envelope the courier's prompt asks for:
//   {
//     "orders": <get_option_orders data.orders, verbatim>,
//     "orders_count": <data.orders.length>,
//     "option_positions": {"count": N, "rows": [[symbol, "put"|"call", strike,
//        "YYYY-MM-DD", "short"|"long", quantity, pending_assignment_quantity,
//        pending_expiration_quantity, pending_exercise_quantity], ...]},
//     "equity_orders": {"order_count": M, "count": N, "rows": [[order_id, symbol,
//        "buy"|"sell", execution_id, quantity, price, timestamp], ...]},
//     "equity_positions": {"count": N, "rows": [[symbol, quantity,
//        shares_pending_from_options_events], ...]}
//   }
// equity_positions is the share evidence reconcile needs before it records
// an assignment (lib/robinhood-reconcile.ts shareEvidence).
// A bare orders array (the pre-2026-12 courier) is still accepted by the
// importer; it simply carries neither section.
//
// Self-contained (see the note in lib/robinhood-calendar-validate.ts):
// SYMBOL_RE / isIsoDate mirror the ones there — keep them identical.

const SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;
function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + "T00:00:00Z");
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

// Robinhood returns quantities and prices as decimal strings
// ("12.0000"); the prompt asks for numbers but either is accepted.
// Anything else (empty, "N/A", NaN) is a defect, not a 0.
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
}

export type BrokerOptionPosition = {
  symbol: string;
  optionType: "put" | "call";
  strike: number;
  expiry: string;
  side: "short" | "long";
  quantity: number;
  pendingAssignment: number;
  pendingExpiration: number;
  pendingExercise: number;
};

export type EquityExecution = {
  orderId: string;
  symbol: string;
  side: "buy" | "sell";
  executionId: string;
  quantity: number;
  price: number;
  timestamp: string;
};

export type BrokerEquityPosition = { symbol: string; quantity: number; pendingFromOptions: number };

export type SectionResult<T> = { ok: true; rows: T[] } | { ok: false; error: string };

function section(raw: unknown, name: string, extraKeys: string[] = []): { count: number; rows: unknown[] } | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `${name} is not an object`;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj).sort().join(",");
  const want = ["count", "rows", ...extraKeys].sort().join(",");
  if (keys !== want) return `${name}: unexpected keys ${keys || "(none)"} (want ${want})`;
  const { count, rows } = obj;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return `${name}: count is not a non-negative integer`;
  if (!Array.isArray(rows)) return `${name}: rows is not an array`;
  if (count !== rows.length) return `${name}: count ${count} != rows.length ${rows.length} — transcription incomplete`;
  return { count, rows };
}

export function validateOptionPositions(raw: unknown): SectionResult<BrokerOptionPosition> {
  const s = section(raw, "option_positions");
  if (typeof s === "string") return { ok: false, error: s };
  const out: BrokerOptionPosition[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < s.rows.length; i++) {
    const r = s.rows[i];
    if (!Array.isArray(r) || r.length !== 9) {
      return { ok: false, error: `option_positions row ${i}: expected 9 fields [symbol, type, strike, expiry, side, qty, pending_assignment, pending_expiration, pending_exercise]` };
    }
    const [symbol, optionType, strikeRaw, expiry, side, qtyRaw, paRaw, peRaw, pxRaw] = r as unknown[];
    if (typeof symbol !== "string" || !SYMBOL_RE.test(symbol)) return { ok: false, error: `option_positions row ${i}: bad symbol ${JSON.stringify(symbol)}` };
    if (optionType !== "put" && optionType !== "call") return { ok: false, error: `option_positions row ${i} (${symbol}): bad option type ${JSON.stringify(optionType)}` };
    const strike = num(strikeRaw);
    if (strike === null || strike <= 0) return { ok: false, error: `option_positions row ${i} (${symbol}): bad strike ${JSON.stringify(strikeRaw)}` };
    if (typeof expiry !== "string" || !isIsoDate(expiry)) return { ok: false, error: `option_positions row ${i} (${symbol}): bad expiry ${JSON.stringify(expiry)}` };
    if (side !== "short" && side !== "long") return { ok: false, error: `option_positions row ${i} (${symbol}): bad side ${JSON.stringify(side)}` };
    const counts = [qtyRaw, paRaw, peRaw, pxRaw].map(num);
    if (counts.some((c) => c === null || c < 0 || !Number.isInteger(c))) {
      return { ok: false, error: `option_positions row ${i} (${symbol}): quantities must be non-negative whole numbers, got ${JSON.stringify([qtyRaw, paRaw, peRaw, pxRaw])}` };
    }
    const [quantity, pendingAssignment, pendingExpiration, pendingExercise] = counts as number[];
    // Robinhood holds one position per contract and side; a repeat means
    // the transcription duplicated a row, and summing it would hide a drop.
    const key = `${symbol}|${optionType}|${strike}|${expiry}|${side}`;
    if (seen.has(key)) return { ok: false, error: `option_positions row ${i}: duplicate position ${key}` };
    seen.add(key);
    out.push({ symbol, optionType, strike, expiry, side, quantity, pendingAssignment, pendingExpiration, pendingExercise });
  }
  return { ok: true, rows: out };
}

export function validateEquityOrders(raw: unknown): SectionResult<EquityExecution> {
  const s = section(raw, "equity_orders", ["order_count"]);
  if (typeof s === "string") return { ok: false, error: s };
  const orderCount = (raw as Record<string, unknown>).order_count;
  if (typeof orderCount !== "number" || !Number.isInteger(orderCount) || orderCount < 0) {
    return { ok: false, error: "equity_orders: order_count is not a non-negative integer" };
  }
  const out: EquityExecution[] = [];
  const execIds = new Set<string>();
  const orderIds = new Set<string>();
  for (let i = 0; i < s.rows.length; i++) {
    const r = s.rows[i];
    if (!Array.isArray(r) || r.length !== 7) {
      return { ok: false, error: `equity_orders row ${i}: expected 7 fields [order_id, symbol, side, execution_id, quantity, price, timestamp]` };
    }
    const [orderId, symbol, side, executionId, qtyRaw, priceRaw, timestamp] = r as unknown[];
    if (typeof orderId !== "string" || !orderId.trim()) return { ok: false, error: `equity_orders row ${i}: missing order_id` };
    if (typeof symbol !== "string" || !SYMBOL_RE.test(symbol)) return { ok: false, error: `equity_orders row ${i}: bad symbol ${JSON.stringify(symbol)}` };
    if (side !== "buy" && side !== "sell") return { ok: false, error: `equity_orders row ${i} (${symbol}): bad side ${JSON.stringify(side)}` };
    if (typeof executionId !== "string" || !/^[A-Za-z0-9-]{8,}$/.test(executionId)) {
      return { ok: false, error: `equity_orders row ${i} (${symbol}): bad execution_id ${JSON.stringify(executionId)}` };
    }
    const quantity = num(qtyRaw);
    const price = num(priceRaw);
    if (quantity === null || quantity <= 0) return { ok: false, error: `equity_orders row ${i} (${symbol}): bad quantity ${JSON.stringify(qtyRaw)}` };
    if (price === null || price <= 0) return { ok: false, error: `equity_orders row ${i} (${symbol}): bad price ${JSON.stringify(priceRaw)}` };
    if (typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(timestamp) || !Number.isFinite(Date.parse(timestamp))) {
      return { ok: false, error: `equity_orders row ${i} (${symbol}): bad timestamp ${JSON.stringify(timestamp)}` };
    }
    if (execIds.has(executionId)) return { ok: false, error: `equity_orders row ${i}: duplicate execution ${executionId}` };
    execIds.add(executionId);
    orderIds.add(orderId);
    out.push({ orderId, symbol, side, executionId, quantity, price, timestamp });
  }
  // Every filled order has at least one execution, so the distinct order
  // ids must account for every order the tool returned — a dropped order
  // (with all its executions) would otherwise pass the row count.
  if (orderIds.size !== orderCount) {
    return { ok: false, error: `equity_orders: ${orderIds.size} distinct orders in rows != order_count ${orderCount} — transcription incomplete` };
  }
  return { ok: true, rows: out };
}

export function validateEquityPositions(raw: unknown): SectionResult<BrokerEquityPosition> {
  const s = section(raw, "equity_positions");
  if (typeof s === "string") return { ok: false, error: s };
  const out: BrokerEquityPosition[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < s.rows.length; i++) {
    const r = s.rows[i];
    if (!Array.isArray(r) || r.length !== 3) {
      return { ok: false, error: `equity_positions row ${i}: expected 3 fields [symbol, quantity, shares_pending_from_options_events]` };
    }
    const [symbol, qtyRaw, pendRaw] = r as unknown[];
    if (typeof symbol !== "string" || !SYMBOL_RE.test(symbol)) return { ok: false, error: `equity_positions row ${i}: bad symbol ${JSON.stringify(symbol)}` };
    const quantity = num(qtyRaw);
    const pending = num(pendRaw);
    // Fractional shares are real (DRIP); negative or non-numeric is a defect.
    if (quantity === null || quantity < 0 || pending === null || pending < 0) {
      return { ok: false, error: `equity_positions row ${i} (${symbol}): bad quantities ${JSON.stringify([qtyRaw, pendRaw])}` };
    }
    if (seen.has(symbol)) return { ok: false, error: `equity_positions row ${i}: duplicate symbol ${symbol}` };
    seen.add(symbol);
    out.push({ symbol, quantity, pendingFromOptions: pending });
  }
  return { ok: true, rows: out };
}

export type CourierEnvelope = {
  orders: unknown;
  /** orders_count matched orders.length. null = no envelope (old courier).
   * The orders array itself stays raw (its importer predates this file),
   * but reconcile trusts a missing position only when every order is
   * known to be here: a dropped close order would read as an assignment. */
  ordersComplete: boolean | null;
  positions: SectionResult<BrokerOptionPosition> | null;
  equity: SectionResult<EquityExecution> | null;
  equityPositions: SectionResult<BrokerEquityPosition> | null;
};

/** Splits a parsed courier body into its parts. A missing section is
 * null (old courier, or not asked for); a present one is validated. */
export function splitCourierEnvelope(parsed: unknown): CourierEnvelope {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { orders: parsed, ordersComplete: null, positions: null, equity: null, equityPositions: null };
  }
  const obj = parsed as Record<string, unknown>;
  if (!("option_positions" in obj) && !("equity_orders" in obj) && !("equity_positions" in obj)) {
    return { orders: parsed, ordersComplete: null, positions: null, equity: null, equityPositions: null };
  }
  return {
    orders: obj.orders,
    ordersComplete: Array.isArray(obj.orders) && obj.orders_count === obj.orders.length,
    positions: "option_positions" in obj ? validateOptionPositions(obj.option_positions) : null,
    equity: "equity_orders" in obj ? validateEquityOrders(obj.equity_orders) : null,
    equityPositions: "equity_positions" in obj ? validateEquityPositions(obj.equity_positions) : null,
  };
}
