// Splits N contracts of an open option row into a new row, so a
// broker event on part of a row (partial assignment / expiration) can
// go through the whole-row writers (recordAssignment,
// autoExpirePosition). Which fills move: lib/position-split-plan.ts.
//
// The custom PostgREST wrapper has no transactions, so each write is
// recorded and undone in reverse if a later one fails — the row ends
// either split exactly or as it was.
import { createServerClient } from "@/lib/supabase";
import { avgPremiumSold, type Fill } from "@/lib/positions";
import { planPositionSplit, type SplitFill } from "@/lib/position-split-plan";

type Sb = ReturnType<typeof createServerClient>;
type Row = Record<string, unknown>;

// Never copied onto the new row/fill: identity, timestamps, and the
// unique broker ids (fills.external_id / schwab_activity_id are UNIQUE).
const POSITION_OMIT = new Set(["id", "created_at", "updated_at"]);
const FILL_OMIT = new Set(["id", "created_at", "position_id", "contracts", "external_id", "schwab_activity_id"]);

function omit(r: Row, keys: Set<string>): Row {
  return Object.fromEntries(Object.entries(r).filter(([k]) => !keys.has(k)));
}

export type SplitResult =
  | { ok: true; newPositionId: string; newAvgPremium: number; usedLaterFills: boolean }
  | { ok: false; reason: string };

export async function splitPositionContracts(
  sb: Sb,
  userId: string,
  positionId: string,
  contracts: number,
  eventDate: string,
): Promise<SplitResult> {
  const posRes = await sb.from("positions").select("*").eq("id", positionId).eq("user_id", userId).limit(1);
  const pos = ((posRes.data ?? []) as Row[])[0];
  if (posRes.error || !pos) return { ok: false, reason: `position ${positionId} not found` };
  if (pos.status !== "open") return { ok: false, reason: `position ${positionId} is ${pos.status}, not open` };
  if (pos.position_type !== "option") return { ok: false, reason: `position ${positionId} is not an option row` };

  const fillsRes = await sb.from("fills").select("*").eq("position_id", positionId).eq("user_id", userId);
  if (fillsRes.error) return { ok: false, reason: `fills read failed: ${fillsRes.error.message}` };
  const fills = (fillsRes.data ?? []) as Row[];
  const plan = planPositionSplit(fills as unknown as SplitFill[], contracts, eventDate);
  if (!plan.ok) return { ok: false, reason: plan.error };

  const byId = new Map(fills.map((f) => [String(f.id), f]));
  const movedFills: Fill[] = plan.moves.map((m) => ({ ...(byId.get(m.fillId) as unknown as Fill), contracts: m.contracts }));
  const keptFills: Fill[] = (fills as unknown as Array<Fill & { id: string }>).flatMap((f) => {
    const m = plan.moves.find((x) => x.fillId === f.id);
    if (!m) return [f];
    return m.whole ? [] : [{ ...f, contracts: Number(f.contracts) - m.contracts }];
  });
  const newAvg = avgPremiumSold(movedFills);
  const keptOpened = keptFills.filter((f) => f.fill_type === "open").reduce((s, f) => s + Number(f.contracts), 0);

  // Each undo step reports its own error (the wrapper returns {error},
  // it doesn't throw). Steps run newest-first and STOP at the first
  // failure: the oldest step deletes the new row, which cascades its
  // fills, so running it after a failed fill restore would destroy that
  // fill. A stopped rollback leaves both rows for manual repair and says so.
  let newId = "";
  const undo: Array<() => PromiseLike<{ error: { message: string } | null }>> = [];
  const rollback = async (reason: string): Promise<SplitResult> => {
    for (const u of undo.reverse()) {
      let err: string | null;
      try {
        err = (await u()).error?.message ?? null;
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      }
      if (err) {
        const detail = `${reason}; ROLLBACK INCOMPLETE (${err}) — rows ${positionId} and ${newId} need manual repair`;
        console.error(`[position-split] ${detail}`);
        return { ok: false, reason: detail };
      }
    }
    return { ok: false, reason };
  };

  const note = `Split from ${positionId}: ${contracts} of ${plan.remaining} contracts (broker event ${eventDate.slice(0, 10)})`;
  const ins = await sb
    .from("positions")
    .insert({
      ...omit(pos, POSITION_OMIT),
      total_contracts: contracts,
      avg_premium_sold: newAvg,
      realized_pnl: 0,
      notes: pos.notes ? `${pos.notes} | ${note}` : note,
    })
    .select("id")
    .single();
  newId = (ins.data as { id: string } | null)?.id ?? "";
  if (ins.error || !newId) return { ok: false, reason: `new row insert failed: ${ins.error?.message ?? "no id"}` };
  // Deleting the new row cascades its fills (fills_position_id_fkey).
  undo.push(() => sb.from("positions").delete().eq("id", newId).eq("user_id", userId));

  for (const m of plan.moves) {
    const f = byId.get(m.fillId)!;
    if (m.whole) {
      const u = await sb.from("fills").update({ position_id: newId }).eq("id", m.fillId).eq("user_id", userId);
      if (u.error) return rollback(`move fill ${m.fillId} failed: ${u.error.message}`);
      undo.push(() => sb.from("fills").update({ position_id: positionId }).eq("id", m.fillId).eq("user_id", userId));
    } else {
      const before = Number(f.contracts);
      const u = await sb.from("fills").update({ contracts: before - m.contracts }).eq("id", m.fillId).eq("user_id", userId);
      if (u.error) return rollback(`reduce fill ${m.fillId} failed: ${u.error.message}`);
      undo.push(() => sb.from("fills").update({ contracts: before }).eq("id", m.fillId).eq("user_id", userId));
      const ext = f.external_id ? `${f.external_id}:split:${newId.slice(0, 8)}` : null;
      const c = await sb.from("fills").insert({ ...omit(f, FILL_OMIT), position_id: newId, contracts: m.contracts, external_id: ext });
      if (c.error) return rollback(`copy fill ${m.fillId} failed: ${c.error.message}`);
    }
  }

  const upd = await sb
    .from("positions")
    .update({ total_contracts: keptOpened, avg_premium_sold: avgPremiumSold(keptFills), updated_at: new Date().toISOString() })
    .eq("id", positionId)
    .eq("user_id", userId);
  if (upd.error) return rollback(`original row update failed: ${upd.error.message}`);

  console.log(`[position-split] ${positionId} → ${newId}: ${contracts} contract(s) on ${eventDate}${plan.usedLaterFills ? " (took fills dated after the event)" : ""}`);
  return { ok: true, newPositionId: newId, newAvgPremium: newAvg, usedLaterFills: plan.usedLaterFills };
}
