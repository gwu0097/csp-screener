// Schwab Account Data auto-import — turns real transactions into
// positions by routing to the SAME mechanisms a manual/screenshot
// import already uses. No new writer: real trade fills go through
// runBulkCreate (extracted from app/api/trades/bulk-create/route.ts),
// expirations through autoExpirePosition, assignments through
// recordAssignment + createStockFromAssignment /
// reduceStockLotForCallAssignment — all pre-existing, already-correct
// logic, called in-process instead of duplicated.
//
// Scope, deliberately narrow:
//   - Only the two accounts under the Account Data Schwab connection
//     (broker="schwab" / "schwab2") are polled — Robinhood has its own
//     separate courier. A short call landed from either account is
//     redirected to broker="covered_calls" (see effectiveOptionBroker
//     below) instead of the account's own bucket — a categorical,
//     broker-agnostic rule, not an exception to the "two accounts"
//     scope above.
//   - Forward-only. The first poll run for an account establishes a
//     checkpoint at "now" and finds nothing — no historical backfill,
//     no touching positions that already exist in the Schwab accounts
//     from before this connection existed.
//   - Only transaction types that represent a real trade or an
//     assignment/expiration event (TRADE, RECEIVE_AND_DELIVER).
//     Dividends, SMA adjustments, journal entries, cash transfers are
//     landed (for the audit trail) but never turned into a position.
import { createServerClient } from "@/lib/supabase";
import { getAccountNumbers, getAccountTransactions } from "@/lib/schwab-account";
import { runBulkCreate, type TradeInput, type StockTradeInput } from "@/lib/bulk-create-trades";
import { partitionByRecordedExternalId } from "@/lib/fill-dedup";
import { autoExpirePosition, recordAssignment } from "@/lib/expire-positions";
import { reduceStockLotForCallAssignment, createStockFromAssignment } from "@/lib/positions";
import { splitPositionContracts } from "@/lib/position-split";
import { allocateEventAcrossRows, type SplitFill } from "@/lib/position-split-plan";

// Account -> broker mapping. Exactly two accounts exist under this
// connection; a hardcoded table is the right size for that, not a
// config system. Matched by the last 3 digits of Schwab's real
// (unhashed) accountNumber, which getAccountNumbers()/transactions/
// orders all return directly.
const ACCOUNT_BROKER_MAP: Array<{ lastDigits: string; broker: "schwab" | "schwab2" }> = [
  { lastDigits: "123", broker: "schwab" },
  { lastDigits: "203", broker: "schwab2" },
];

function brokerForAccountNumber(accountNumber: string): "schwab" | "schwab2" | null {
  const s = String(accountNumber);
  const match = ACCOUNT_BROKER_MAP.find((a) => s.endsWith(a.lastDigits));
  return match?.broker ?? null;
}

type TransferItem = {
  instrument: {
    assetType: string;
    symbol?: string;
    underlyingSymbol?: string;
    putCall?: "PUT" | "CALL";
    strikePrice?: number;
    expirationDate?: string;
  };
  amount?: number;
  cost?: number;
  price?: number;
  positionEffect?: "OPENING" | "CLOSING";
  feeType?: string;
};

type SchwabTransaction = {
  activityId: number;
  type: string;
  time: string;
  description?: string;
  accountNumber: string | number;
  transferItems?: TransferItem[];
};

export async function resolveAdminUserId(): Promise<string> {
  const sb = createServerClient();
  const res = await sb.from("users").select("id").eq("role", "admin").limit(1).maybeSingle();
  const row = res.data as { id: string } | null;
  if (!row) throw new Error("No admin user found — Schwab Account Data positions have no owner to stamp");
  return row.id;
}

function expiryDateOnly(iso: string): string {
  return iso.slice(0, 10);
}

// The one non-fee leg of a TRADE/RECEIVE_AND_DELIVER transaction —
// fee legs are always assetType CURRENCY, real trades have exactly one
// OPTION or EQUITY leg alongside them.
function primaryLeg(txn: SchwabTransaction): TransferItem | null {
  return txn.transferItems?.find((ti) => ti.instrument.assetType !== "CURRENCY") ?? null;
}

// A short call is categorically a covered call, never a CSP — the same
// broker-agnostic signal already used to exclude covered calls from
// lib/trade-chains.ts's classifier. Landing it under the account's own
// broker (schwab/schwab2) required a manual "Move Account" to the
// covered_calls bucket, and a 2026-08-30 incident showed why that's
// dangerous: once moved, every future broker-reported event on that
// SAME contract (a roll, a close, an assignment) still auto-imports
// tagged with the real account's broker, so broker-scoped position
// matching can never find it — in that incident, a roll's close leg
// silently misattached to an unrelated freshly-opened position instead
// (lib/bulk-create-trades.ts's fuzzy close-fallback found a same-strike
// "nearest expiry" candidate in the wrong broker bucket and accepted
// it). Routing short calls to covered_calls at the source, instead of
// after the fact, closes that gap for good: the position is born in
// the bucket every later event will also resolve to.
//
// A long call (buying, not writing) isn't a covered call and keeps the
// account's normal broker. Puts are always CSPs and are never
// affected.
function effectiveOptionBroker(
  accountBroker: "schwab" | "schwab2",
  optionType: "put" | "call",
  direction: "short" | "long",
): string {
  return optionType === "call" && direction === "short" ? "covered_calls" : accountBroker;
}

// Close-fill counterpart, deliberately NOT taking `direction` — fixed
// 2026-09-04 after a CRM close landed under broker=schwab2 while its
// open sat under covered_calls, so the close matcher's exact-broker
// filter (lib/bulk-create-trades.ts) found nothing. `direction` above
// is the sign of the CURRENT fill's cash flow, not the position's held
// direction: correct at open time (sell-to-open a call IS a short
// call), but for a close it's the mechanical opposite (buy-to-close a
// short call has positive amount, i.e. computes as "long") — feeding
// that into the same check as opens silently un-routes the position
// from covered_calls back to the plain account broker. A call is
// categorically a covered call once it exists as a position, regardless
// of which fill is being processed right now — same rule the
// RECEIVE_AND_DELIVER branch below already uses for assignment/expiry
// (rdBroker), which is why that branch was never affected by this bug.
function effectiveOptionBrokerForClose(
  accountBroker: "schwab" | "schwab2",
  optionType: "put" | "call",
): string {
  return optionType === "call" ? "covered_calls" : accountBroker;
}

export type PollReport = {
  broker: "schwab" | "schwab2";
  accountNumber: string;
  windowStart: string;
  windowEnd: string;
  transactionsSeen: number;
  transactionsLanded: number;
  tradesSubmitted: number;
  expirationsRecorded: number;
  assignmentsRecorded: number;
  skipped: number;
  errors: string[];
  ok: boolean;
  // Symbols whose post-import enrichment was deferred — the trigger
  // calls POST /api/schwab-account/enrich-imports for each.
  enrichSymbols: string[];
  // Phase timings for diagnosing the 60s limit: Schwab fetch + landing
  // rows, bulk-create (incl. any per-row retry), whole account.
  timingsMs: { fetch: number; bulk: number; total: number };
};

// onlyBroker: poll just that account. The Mac trigger calls once per
// account so each gets its own 60s Hobby-plan budget — polling both in
// one request ran out of time when trades were waiting (2026-10-14
// 1pm: schwab took ~38s, schwab2 then hit FUNCTION_INVOCATION_TIMEOUT).
export async function pollSchwabAccountTransactions(
  onlyBroker?: "schwab" | "schwab2",
): Promise<PollReport[]> {
  const sb = createServerClient();
  const adminUserId = await resolveAdminUserId();
  const accounts = await getAccountNumbers();

  const reports: PollReport[] = [];
  for (const acct of accounts) {
    const broker = brokerForAccountNumber(acct.accountNumber);
    if (!broker) continue; // an account outside the known 2 — never touched
    if (onlyBroker && broker !== onlyBroker) continue;

    const report = await pollOneAccount(sb, adminUserId, acct.accountNumber, acct.hashValue, broker);
    reports.push(report);

    await sb.from("schwab_account_poll_runs").insert({
      account_number: acct.accountNumber,
      broker,
      window_start: report.windowStart,
      window_end: report.windowEnd,
      transactions_seen: report.transactionsSeen,
      transactions_landed: report.transactionsLanded,
      fills_created: report.tradesSubmitted,
      expirations_recorded: report.expirationsRecorded,
      assignments_recorded: report.assignmentsRecorded,
      skipped_count: report.skipped,
      error_count: report.errors.length,
      errors: report.errors.length > 0 ? report.errors : null,
      ok: report.ok,
      run_finished_at: new Date().toISOString(),
    });
  }
  return reports;
}

async function pollOneAccount(
  sb: ReturnType<typeof createServerClient>,
  adminUserId: string,
  accountNumber: string,
  accountHash: string,
  broker: "schwab" | "schwab2",
): Promise<PollReport> {
  const errors: string[] = [];
  const startedMs = Date.now();
  const windowEnd = new Date().toISOString();

  const lastRun = await sb
    .from("schwab_account_poll_runs")
    .select("window_end")
    .eq("broker", broker)
    .order("window_end", { ascending: false })
    .limit(1)
    .maybeSingle();
  // First run for this broker ever: checkpoint starts at "now" — no
  // backfill of whatever already exists in the account.
  const windowStart = (lastRun.data as { window_end: string } | null)?.window_end ?? windowEnd;

  const base: PollReport = {
    broker,
    accountNumber,
    windowStart,
    windowEnd,
    transactionsSeen: 0,
    transactionsLanded: 0,
    tradesSubmitted: 0,
    expirationsRecorded: 0,
    assignmentsRecorded: 0,
    skipped: 0,
    errors,
    ok: true,
    enrichSymbols: [],
    timingsMs: { fetch: 0, bulk: 0, total: 0 },
  };

  if (windowStart === windowEnd) {
    // Same-instant window (first-ever run establishing the checkpoint) —
    // nothing to fetch.
    return base;
  }

  let transactions: SchwabTransaction[];
  try {
    transactions = (await getAccountTransactions(accountHash, {
      startDate: windowStart,
      endDate: windowEnd,
    })) as SchwabTransaction[];
  } catch (e) {
    errors.push(`transactions fetch failed: ${e instanceof Error ? e.message : String(e)}`);
    return { ...base, ok: false };
  }
  base.transactionsSeen = transactions.length;

  // Land every transaction (full audit trail, including types we'll
  // never act on) — insert-only, unique on activity_id, so a re-poll
  // of an overlapping window is a no-op here regardless of what
  // happens downstream.
  for (const txn of transactions) {
    const ins = await sb
      .from("schwab_account_transactions")
      .insert({
        account_number: accountNumber,
        broker,
        activity_id: txn.activityId,
        type: txn.type,
        transaction_time: txn.time,
        raw: txn,
      })
      .select("id")
      .maybeSingle();
    if (ins.error) {
      // Unique-violation on activity_id means already landed by a
      // prior (possibly overlapping) run — expected, not an error.
      if (!ins.error.message.includes("duplicate key")) {
        errors.push(`land ${txn.activityId} failed: ${ins.error.message}`);
      }
      continue;
    }
    base.transactionsLanded += 1;
  }

  // Process only rows this run actually landed (unprocessed rows from
  // a prior failed run get picked up too, via the `processed=false`
  // filter, not just this run's fresh set).
  base.timingsMs.fetch = Date.now() - startedMs;
  const unprocessedRes = await sb
    .from("schwab_account_transactions")
    .select("id,activity_id,type,transaction_time,raw")
    .eq("broker", broker)
    .eq("processed", false)
    .lte("transaction_time", windowEnd)
    // Oldest first: a later event can depend on an earlier one (a
    // second partial assignment on the rows the first one split).
    .order("transaction_time", { ascending: true });
  const unprocessed = (unprocessedRes.data ?? []) as Array<{
    id: string;
    activity_id: number;
    type: string;
    transaction_time: string;
    raw: SchwabTransaction;
  }>;

  // Carries each synthesized TradeInput/StockTradeInput together with
  // the landed row it came from — a single array, not three parallel
  // ones, so an individual retry (see below) can always submit the
  // exact same payload attributed back to the exact same row.
  type PendingSubmission =
    | { kind: "trade"; row: { id: string; activity_id: number }; input: TradeInput }
    | { kind: "stock"; row: { id: string; activity_id: number }; input: StockTradeInput };
  const pending: PendingSubmission[] = [];

  for (const row of unprocessed) {
    const txn = row.raw;
    if (txn.type === "TRADE") {
      const leg = primaryLeg(txn);
      if (!leg) {
        await markProcessed(sb, row.id, "skipped_no_leg", "no non-fee transferItem found");
        base.skipped += 1;
        continue;
      }
      if (leg.instrument.assetType === "OPTION") {
        const action = leg.positionEffect === "OPENING" ? "open" : "close";
        const amount = leg.amount ?? 0;
        const direction: "short" | "long" = amount < 0 ? "short" : "long";
        const optionType: "put" | "call" = leg.instrument.putCall === "CALL" ? "call" : "put";
        pending.push({
          kind: "trade",
          row: { id: row.id, activity_id: txn.activityId },
          input: {
            symbol: leg.instrument.underlyingSymbol ?? "",
            action,
            contracts: Math.abs(amount),
            strike: leg.instrument.strikePrice ?? 0,
            expiry: expiryDateOnly(leg.instrument.expirationDate ?? txn.time),
            optionType,
            ...(action === "open" ? { direction } : {}),
            premium: Math.abs(leg.price ?? 0),
            broker:
              action === "open"
                ? effectiveOptionBroker(broker, optionType, direction)
                : effectiveOptionBrokerForClose(broker, optionType),
            timePlaced: txn.time.replace(/\+0000$/, ""),
            notes: `Schwab auto-import (activity ${txn.activityId})`,
            // Schwab's own unique id for this transaction — one TRADE
            // transaction is one real fill, so this maps 1:1. Lets
            // duplicate detection in runBulkCreate prove two fills
            // with identical contracts/premium/date are genuinely
            // separate executions rather than guessing from economic
            // terms alone.
            externalId: String(txn.activityId),
          },
        });
      } else if (leg.instrument.assetType === "EQUITY" && (leg.amount ?? 0) < 0) {
        // A stock SELL — the only stock-side case bulk-create accepts
        // (shares only ever arrive via assignment, handled separately
        // below). A stock BUY that isn't an assignment consequence
        // isn't a CSP-journal event this app models; skip it.
        pending.push({
          kind: "stock",
          row: { id: row.id, activity_id: txn.activityId },
          input: {
            symbol: leg.instrument.symbol ?? "",
            action: "sell",
            shares: Math.abs(leg.amount ?? 0),
            price: leg.price ?? 0,
            date: expiryDateOnly(txn.time),
            broker,
            externalId: String(txn.activityId),
          },
        });
      } else {
        await markProcessed(sb, row.id, "skipped_unhandled_leg", `assetType=${leg.instrument.assetType} amount=${leg.amount}`);
        base.skipped += 1;
      }
      continue;
    }

    if (txn.type === "RECEIVE_AND_DELIVER") {
      const leg = primaryLeg(txn);
      const desc = txn.description ?? "";
      if (!leg || leg.instrument.assetType !== "OPTION") {
        await markProcessed(sb, row.id, "skipped_unhandled", "RECEIVE_AND_DELIVER with no option leg");
        base.skipped += 1;
        continue;
      }
      const symbol = leg.instrument.underlyingSymbol ?? "";
      const strike = leg.instrument.strikePrice ?? 0;
      const expiry = expiryDateOnly(leg.instrument.expirationDate ?? txn.time);
      const optionType: "put" | "call" = leg.instrument.putCall === "CALL" ? "call" : "put";
      // RECEIVE_AND_DELIVER (assignment/expiration) only ever describes
      // an event on the option WRITER's position — there's no "long"
      // case here — so a call is unconditionally a covered call, same
      // rule as the TRADE branch above.
      const rdBroker = optionType === "call" ? "covered_calls" : broker;

      // Every open row for this contract, oldest first — the same
      // contract can be split across rows (separate orders), and Schwab
      // reports the event once for the whole quantity. The old
      // .limit(1) applied it to the first row only: CELH 2026-10-09,
      // 3 puts assigned as a 1-row + 2-row pair, recorded 1 contract /
      // 100 shares and left 2 contracts "open".
      const posRes = await sb
        .from("positions")
        .select("id,avg_premium_sold,created_at")
        .eq("user_id", adminUserId)
        .eq("broker", rdBroker)
        .eq("symbol", symbol)
        .eq("strike", strike)
        .eq("expiry", expiry)
        .eq("option_type", optionType)
        .eq("status", "open")
        .order("created_at", { ascending: true });
      const candidates = (posRes.data ?? []) as Array<{ id: string; avg_premium_sold: number | null }>;
      if (candidates.length === 0) {
        await markProcessed(
          sb,
          row.id,
          "error_no_matching_position",
          `no open ${rdBroker} position for ${symbol} $${strike}${optionType === "call" ? "C" : "P"} ${expiry}`,
        );
        errors.push(`activity ${txn.activityId}: no matching open position for ${symbol} $${strike} ${expiry}`);
        continue;
      }

      // Market (Eastern) date of the event. Schwab posts assignments and
      // expirations overnight (~06:40 UTC); Eastern keeps that on the
      // right day.
      const eventDateEt = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/New_York",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(txn.time));

      // recordAssignment / autoExpirePosition close a row's entire
      // remainder, so the event is first spread across the open rows by
      // contract age (lib/position-split-plan.ts allocateEventAcrossRows:
      // the oldest contracts that existed on the event date go first,
      // wherever they sit), and a row the event only partly covers has
      // its share split into its own row (lib/position-split.ts). Partial
      // early assignments are routine on deep-ITM puts: NOW $122P 11/13
      // was assigned 2 of 12 on 11-07, then 10 on 11-10. A quantity larger
      // than every row combined is still refused for manual review.
      const eventContracts = Math.abs(leg.amount ?? 0);
      const fillsRes = await sb
        .from("fills")
        .select("id,position_id,fill_type,contracts,premium,fill_date,fill_time")
        .in("position_id", candidates.map((c) => c.id))
        .eq("user_id", adminUserId);
      if (fillsRes.error) {
        // Unknown remainders: leave the row unprocessed for the next run.
        errors.push(`activity ${txn.activityId}: fills read failed: ${fillsRes.error.message}`);
        continue;
      }
      const fillsByRow = new Map<string, SplitFill[]>();
      for (const f of (fillsRes.data ?? []) as Array<SplitFill & { position_id: string }>) {
        fillsByRow.set(f.position_id, [...(fillsByRow.get(f.position_id) ?? []), f]);
      }
      const remainingOf = (id: string) =>
        (fillsByRow.get(id) ?? []).reduce((s, f) => s + (f.fill_type === "open" ? 1 : -1) * Number(f.contracts), 0);
      const targets: Array<{ id: string; avg_premium_sold: number | null; remaining: number }> = [];
      if (eventContracts === 0) {
        // No quantity on the event: apply to every open row, as before.
        for (const c of candidates) {
          const remaining = Math.max(0, remainingOf(c.id));
          if (remaining > 0) targets.push({ ...c, remaining });
        }
      } else {
        const alloc = allocateEventAcrossRows(
          candidates.map((c) => ({ rowId: c.id, fills: fillsByRow.get(c.id) ?? [] })),
          eventContracts,
          eventDateEt,
        );
        if (!alloc.ok) {
          const detail = `${symbol} $${strike}${optionType === "call" ? "C" : "P"} ${expiry}: Schwab reports ${eventContracts} contract(s) — ${alloc.error}; review manually`;
          await markProcessed(sb, row.id, "error_quantity_mismatch", detail);
          errors.push(`activity ${txn.activityId}: ${detail}`);
          continue;
        }
        let splitError: string | null = null;
        for (const a of alloc.allocations) {
          const c = candidates.find((x) => x.id === a.rowId)!;
          if (a.whole) {
            targets.push({ ...c, remaining: a.contracts });
            continue;
          }
          const split = await splitPositionContracts(sb, adminUserId, a.rowId, a.contracts, eventDateEt);
          if (!split.ok) {
            splitError = `${symbol} $${strike}${optionType === "call" ? "C" : "P"} ${expiry}: couldn't split ${a.contracts} contract(s) off ${a.rowId}: ${split.reason}`;
            break;
          }
          targets.push({ id: split.newPositionId, avg_premium_sold: split.newAvgPremium, remaining: a.contracts });
        }
        if (splitError) {
          // Rows split before the failure stay split (two open rows with
          // the same total) — harmless; the event is left for review.
          await markProcessed(sb, row.id, "error_split_failed", splitError);
          errors.push(`activity ${txn.activityId}: ${splitError}`);
          continue;
        }
      }
      const targetIds = targets.map((t) => t.id).join(", ");

      if (desc.includes("Expiration")) {
        const failures: string[] = [];
        for (const t of targets) {
          const result = await autoExpirePosition(t.id, adminUserId);
          if (!result.ok) failures.push(`${t.id}: ${result.reason ?? "unknown"}`);
        }
        if (failures.length === 0) {
          base.expirationsRecorded += 1;
          await markProcessed(sb, row.id, "expired", `position ${targetIds}`);
        } else {
          await markProcessed(sb, row.id, "error_expire_failed", failures.join("; "));
          errors.push(`activity ${txn.activityId}: autoExpirePosition failed (${failures.join("; ")})`);
        }
        continue;
      }

      if (desc.includes("Assignment")) {
        // Assignment always transacts at the strike — confirmed live
        // against real data (the paired stock leg's price equals the
        // option's strike exactly), so there's no separate "market
        // price at assignment" to look up.
        const assigned: Array<{ id: string; avg_premium_sold: number | null; contracts: number }> = [];
        const failures: string[] = [];
        for (const t of targets) {
          const assignResult = await recordAssignment(t.id, strike, adminUserId, eventDateEt);
          if (!assignResult.ok) failures.push(`${t.id}: ${assignResult.reason ?? "unknown"}`);
          else assigned.push({ id: t.id, avg_premium_sold: t.avg_premium_sold, contracts: assignResult.contracts_closed });
        }
        if (assigned.length === 0) {
          await markProcessed(sb, row.id, "error_assignment_failed", failures.join("; "));
          errors.push(`activity ${txn.activityId}: recordAssignment failed (${failures.join("; ")})`);
          continue;
        }
        if (failures.length > 0) {
          errors.push(`activity ${txn.activityId}: recordAssignment partially failed (${failures.join("; ")})`);
        }
        if (optionType === "put") {
          const created = await createStockFromAssignment(adminUserId, assigned.map((a) => a.id));
          if (created.status !== 200) {
            errors.push(`activity ${txn.activityId}: createStockFromAssignment failed (status ${created.status})`);
          } else {
            // createStockFromAssignment always returns HTTP 200 even
            // when it skips every parent — the caller has to read the
            // body to find out (2026-09-18 FN incident: a skip here
            // was silently treated as success, and the resulting
            // missing stock position meant the follow-on stock-sale
            // fills failed with "no open stock_long position" days
            // later with no link back to this root cause). "already
            // exists" is the one skip reason that's a normal,
            // idempotent no-op (a retry of an already-processed
            // assignment) — anything else means the stock position
            // this assignment should have created is missing.
            const body = (await created.clone().json()) as {
              skipped?: Array<{ parentId: string; reason: string }>;
            };
            const realSkips = (body.skipped ?? []).filter(
              (s) => !s.reason.includes("already exists"),
            );
            if (realSkips.length > 0) {
              errors.push(
                `activity ${txn.activityId}: createStockFromAssignment skipped ${realSkips.map((s) => `${s.parentId} — ${s.reason}`).join("; ")}`,
              );
            }
          }
        } else {
          for (const a of assigned) {
            const premiumPerShare = a.avg_premium_sold !== null ? Number(a.avg_premium_sold) : 0;
            const reduced = await reduceStockLotForCallAssignment(
              sb,
              adminUserId,
              symbol,
              a.contracts * 100,
              strike,
              expiry,
              premiumPerShare,
            );
            if (!reduced.ok) {
              errors.push(`activity ${txn.activityId}: reduceStockLotForCallAssignment failed (${reduced.reason})`);
            }
          }
        }
        base.assignmentsRecorded += 1;
        await markProcessed(sb, row.id, failures.length > 0 ? "error_assignment_failed" : "assigned", `position ${assigned.map((a) => a.id).join(", ")}${failures.length > 0 ? `; failed: ${failures.join("; ")}` : ""}`);
        continue;
      }

      await markProcessed(sb, row.id, "skipped_unhandled", `unrecognized RECEIVE_AND_DELIVER description: ${desc}`);
      base.skipped += 1;
      continue;
    }

    // Every other type — dividends, SMA adjustments, journal entries,
    // cash transfers — isn't a position event in this app's model.
    await markProcessed(sb, row.id, "skipped_irrelevant_type", txn.type);
    base.skipped += 1;
  }

  type BulkCreateJson = {
    errors?: string[];
    skipped?: string[];
    duplicates?: string[];
    requires_confirmation?: boolean;
    positions_created?: number;
    fills_inserted?: number;
    enrich_symbols?: string[];
  };
  const noteEnrich = (json: BulkCreateJson) => {
    for (const sym of json.enrich_symbols ?? []) {
      if (!base.enrichSymbols.includes(sym)) base.enrichSymbols.push(sym);
    }
  };

  // Rows whose Schwab activity id is already on a fill were imported by
  // an earlier run that died before marking them processed (a 504 on
  // 2026-10-20 left an ISRG close that the next run then flagged as an
  // over-close). Skip them before bulk-create touches anything.
  const pendingIds = pending.map((p) => p.input.externalId).filter((id): id is string => !!id);
  if (pendingIds.length > 0) {
    const recordedRes = await sb
      .from("fills")
      .select("external_id")
      .eq("user_id", adminUserId)
      .in("external_id", pendingIds);
    if (recordedRes.error) {
      // Unknown state: leave every row unprocessed for the next run
      // rather than risk importing a fill twice.
      errors.push(`recorded-fill lookup failed: ${recordedRes.error.message}`);
      base.ok = false;
      return base;
    }
    const recordedIds = new Set(
      ((recordedRes.data ?? []) as Array<{ external_id: string | null }>)
        .map((r) => r.external_id)
        .filter((id): id is string => !!id),
    );
    const { recorded, fresh } = partitionByRecordedExternalId(pending, recordedIds);
    for (const p of recorded) {
      base.skipped += 1;
      await markProcessed(sb, p.row.id, "skipped_duplicate", `fill with Schwab activity ${p.input.externalId} already recorded by an earlier run`);
    }
    pending.splice(0, pending.length, ...fresh);
  }

  const bulkStartedMs = Date.now();
  if (pending.length > 0) {
    const result = await runBulkCreate(adminUserId, {
      trades: pending.filter((p) => p.kind === "trade").map((p) => p.input as TradeInput),
      stockTrades: pending.filter((p) => p.kind === "stock").map((p) => p.input as StockTradeInput),
      sourceTimezone: "UTC",
      // Never auto-confirm: a duplicate warning from bulk-create means
      // this exact fill was already recorded (by a prior run or a
      // manual entry) — the correct response is to leave it alone, not
      // push a second fill through.
      confirmDuplicates: false,
      // Enrichment runs in its own request (lib/import-enrichment.ts) so
      // this one stays inside the 60s limit.
      deferEnrichment: true,
    });
    const json = (await result.json()) as BulkCreateJson;
    noteEnrich(json);

    // bulk-create answers 200 even when it skipped rows (bad dates), so a
    // skip must surface as an error, not hide behind "submitted".
    for (const sk of json.skipped ?? []) errors.push(`bulk-create skipped a row: ${sk}`);
    if (result.status === 200) {
      base.tradesSubmitted = pending.length;
      for (const p of pending) {
        await markProcessed(sb, p.row.id, "submitted", `bulk-create ok — fills_inserted=${json.fills_inserted ?? 0}`);
      }
    } else {
      // The batch was rejected — either a real validation error on one
      // leg, or a suspected duplicate somewhere in it. bulk-create has
      // no partial success, so ALL of it got rejected together, but
      // that doesn't mean every row was actually the problem: a
      // 2026-08-26 incident found an unrelated, perfectly valid SNPS
      // open marked error_bulk_create_failed with an ELF close's error
      // message, purely because they landed in the same batch. Retry
      // each row individually so only the row(s) that genuinely fail
      // get an error/duplicate outcome — and one attributed to THAT
      // row, not whichever error string the batch call happened to
      // return first.
      //
      // Opens-phase, then closes-phase — NOT one flat sequential loop.
      // A close may depend on a position an open in this SAME batch
      // just created, so every open must fully commit before any close
      // runs; within a phase, items are independent of each other and
      // run concurrently. A 2026-08-27 incident found 6 sequential
      // individual retries (each doing a live options-chain lookup +
      // entry-context stamp + chain/campaign classification) blew past
      // the route's 60s Vercel timeout — this parallelizes each phase
      // so wall-clock scales with the SLOWEST item in a phase, not the
      // sum of all of them. No explicit concurrency cap: realistic
      // batch-failure sizes here are a handful of items, not hundreds.
      const retryOne = async (p: PendingSubmission): Promise<void> => {
        const singleResult = await runBulkCreate(adminUserId, {
          trades: p.kind === "trade" ? [p.input] : [],
          stockTrades: p.kind === "stock" ? [p.input] : [],
          sourceTimezone: "UTC",
          confirmDuplicates: false,
          deferEnrichment: true,
        });
        const singleJson = (await singleResult.json()) as BulkCreateJson;
        noteEnrich(singleJson);
        if (singleResult.status === 200) {
          base.tradesSubmitted += 1;
          await markProcessed(sb, p.row.id, "submitted", `bulk-create ok (individual retry after batch failure) — fills_inserted=${singleJson.fills_inserted ?? 0}`);
        } else if (singleResult.status === 409 || singleJson.requires_confirmation) {
          base.skipped += 1;
          await markProcessed(
            sb,
            p.row.id,
            "skipped_duplicate",
            (singleJson.duplicates ?? []).join("; ") || "bulk-create reported a suspected duplicate",
          );
        } else {
          const detail = (singleJson.errors ?? []).join("; ") || `status ${singleResult.status}`;
          errors.push(`activity ${p.row.activity_id}: ${detail}`);
          await markProcessed(sb, p.row.id, "error_bulk_create_failed", detail);
        }
      };
      const isOpen = (p: PendingSubmission) => p.kind === "trade" && p.input.action === "open";
      const opens = pending.filter(isOpen);
      const closes = pending.filter((p) => !isOpen(p));
      await Promise.all(opens.map(retryOne));
      await Promise.all(closes.map(retryOne));
    }
  }

  base.timingsMs.bulk = Date.now() - bulkStartedMs;
  base.timingsMs.total = Date.now() - startedMs;
  base.ok = errors.length === 0;
  return base;
}

async function markProcessed(
  sb: ReturnType<typeof createServerClient>,
  id: string,
  outcome: string,
  detail: string,
): Promise<void> {
  const res = await sb
    .from("schwab_account_transactions")
    .update({ processed: true, processed_at: new Date().toISOString(), process_outcome: outcome, process_detail: detail })
    .eq("id", id);
  if (res.error) {
    console.warn(`[schwab-account-import] markProcessed(${id}) failed: ${res.error.message}`);
  }
}
