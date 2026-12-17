// FIFO order for selling stock lots: the day the shares arrived, then
// creation order. Not creation order alone — a lot recorded late (the
// Expiring Positions modal on 2026-12-17 created Robinhood NOW lots
// dated 11-13, 12-04 and 11-06, in that order) would otherwise absorb
// an earlier sale. Pure so it is unit-tested (stock-lot-order.test.ts).
export type LotOrderKey = { opened_date: string | null; created_at: string };

export function fifoLotCompare(a: LotOrderKey, b: LotOrderKey): number {
  const da = (a.opened_date ?? "9999-12-31").slice(0, 10);
  const db = (b.opened_date ?? "9999-12-31").slice(0, 10);
  return da.localeCompare(db) || a.created_at.localeCompare(b.created_at);
}
