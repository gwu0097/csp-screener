// Robinhood account courier. Runs headless Claude Code (the user's
// Claude subscription — no API key involved) to call the Robinhood MCP
// and POSTs one JSON envelope to app/api/robinhood-account/poll-
// transactions, which lands and processes it
// (lib/robinhood-account-import.ts):
//   - orders: get_option_orders' data.orders, verbatim (option fills);
//   - option_positions: get_option_positions(nonzero=true), with each
//     contract's strike/expiry from get_option_instruments(ids=...) when
//     the position rows don't carry them — the server infers
//     assignments/expirations from contracts that disappeared;
//   - equity_orders: get_equity_orders(state=filled), one row per
//     execution — sales of assigned shares;
//   - equity_positions: get_equity_positions — the share evidence an
//     assignment needs before the server records it (a vanished option
//     alone can't tell an assignment from a close placed before the
//     order window).
// Every list call follows next-page cursors.
// The two new sections use the earnings courier's compact projection +
// count pattern (lib/robinhood-courier-payload.ts validates them here and
// again on the server): an LLM transcription can truncate, so each array
// carries a count and a defect rejects that section — a rejected or
// missing positions section means no reconcile, never "everything was
// assigned". Idempotent — dedup is by execution_id on the server side,
// so an extra or late fire, or a wider lookback window, is harmless.
//
// Positions are fetched FIRST, orders after: a close that fills between
// the two calls then shows in the orders (and is imported) while the
// positions still hold it — the safe direction. The reverse order would
// show the position gone with no order to explain it.
//
// This is the one piece of the pipeline that ISN'T a plain server-side
// poll: Robinhood's official agent MCP is reached through Claude Code
// itself (proven to work headless — a `claude -p` run on this machine
// successfully called it non-interactively), not a stored OAuth token
// this script manages directly. If that MCP connection's own auth
// ever lapses, `claude -p` will fail below and this alerts via
// Discord, same as a Schwab reconnect-needed case — the user
// reconnects it once and the courier resumes.
//
// The prompt deliberately asks for only the data.orders array of
// get_option_orders, not its full tool response — the omitted "guide" field is pure LLM-facing
// instruction prose (unused by anything downstream) that's long and
// intricate enough to be exactly the kind of content an LLM can
// truncate or garble when asked to reproduce it verbatim. A
// 2026-08-26 incident traced two consecutive scheduled failures to
// this: one run wrapped the guide-inclusive response in a markdown
// fence inconsistently, the next produced genuinely truncated JSON
// mid-guide-text. Dropping the guide field shrinks the ask
// substantially and removes the hardest part to reproduce faithfully.
//
// Run via com.csp.robinhood-courier launchd agent, weekdays.
// Usage: npx tsx scripts/robinhood-courier.ts
//
// Env loading, the claude -p call + timeout diagnostics, JSON
// extraction and the state file live in scripts/courier-shared.ts,
// shared with scripts/robinhood-earnings-courier.ts.
import { resolve } from "node:path";
import { homedir } from "node:os";
import {
  authExpiry,
  createRunClock,
  extractFirstJsonValue,
  fmtClock,
  loadEnvLocal,
  ordinal,
  readState as readStateAt,
  runHeadlessClaude,
  truncateWithNote,
  writeState as writeStateAt,
  type CourierState,
  type Severity,
} from "./courier-shared";
import { splitCourierEnvelope } from "../lib/robinhood-courier-payload";

// Module-level, not inside main() — see createRunClock.
const RUN_CLOCK = createRunClock();
const SCRIPT_STARTED_AT = RUN_CLOCK.startedAt;
const elapsedSeconds = RUN_CLOCK.elapsedSeconds;

// The message posted at run start, edited in place to the final result
// at whichever exit path fires — one message per run, not two. Also
// readable from main().catch() below, which has no other way to reach
// the same message. runRowId is the equivalent thread for the DB-side
// "running" placeholder (see poll-run-start below).
let startMessageId: string | null = null;
let runRowId: string | null = null;

const POLL_URL = "https://csp-screener.vercel.app/api/robinhood-account/poll-transactions";
const ATTEMPT_URL = "https://csp-screener.vercel.app/api/robinhood-account/poll-attempt";
const RUN_START_URL = "https://csp-screener.vercel.app/api/robinhood-account/poll-run-start";
// Was 170_000 (raised once already from 90_000 after a 2026-08-27
// diagnostic clocked a good run at 93.6s). Round-trip latency has
// roughly doubled again since then — a live repro on 2026-09-04
// completed successfully in 173.8s, and the same day's scheduled runs
// were landing right on the 170s line (one killed at 170.4s, one
// succeeded at 173.8s, same latency either way). 500s is a safety
// valve against a run that's genuinely wedged, not a drift-detection
// mechanism — the start/finish Discord messages and the 80%-budget
// warning below do the actual detecting, so the ceiling itself doesn't
// need to be tight.
const CLAUDE_TIMEOUT_MS = 500_000;
const BUDGET_WARNING_RATIO = 0.8;
// 7-day rolling lookback, not a strict cursor — an order created days
// ago can still fill today, and idempotency is entirely execution_id
// dedup on the server, so overlap is intentional. See
// migrations/2026-08-21-robinhood-account-transactions.sql.
const LOOKBACK_DAYS = 7;

// All five are read-only. Passed as one comma-separated --allowedTools
// value (the CLI accepts a comma- or space-separated list).
const ALLOWED_TOOLS = [
  "mcp__robinhood__get_option_positions",
  "mcp__robinhood__get_option_instruments",
  "mcp__robinhood__get_option_orders",
  "mcp__robinhood__get_equity_orders",
  "mcp__robinhood__get_equity_positions",
].join(",");

// Field names are the ones in real MCP responses (fetched 2026-12-17 by
// the coordinator): get_option_positions data.positions[] has option_id,
// chain_symbol, type ("short"/"long"), quantity ("6.0000"),
// expiration_date and the pending_*_quantity fields, but NO strike — so
// the strike (and put/call) come from get_option_instruments by option_id,
// one call for all of them (its documented `ids` filter).
// get_equity_positions data.positions[] has symbol, quantity (fractional)
// and shares_pending_from_options_events; get_equity_orders executions[]
// have id, price, quantity, timestamp. A pending_* field the model can't
// find must come through as null, which rejects the list on the server
// (lib/robinhood-courier-payload.ts) — never a silent 0.
function buildPrompt(accountNumber: string, lookbackSince: string): string {
  return [
    `Use only these read-only robinhood MCP tools; never place, cancel or modify anything.`,
    `Make the calls one after another in this order, not in parallel:`,
    `(1) get_option_positions with account_number="${accountNumber}" and nonzero=true; if the result`,
    `has a next-page cursor, call again with it until there is none, and use all pages (data.positions).`,
    `(2) get_option_instruments with ids set to the comma-separated option_id values of all those`,
    `positions, to get each contract's strike_price and type (put/call); for any id not returned, call it`,
    `again for those ids with state="expired".`,
    `(3) get_option_orders with account_number="${accountNumber}" and created_at_gte="${lookbackSince}",`,
    `following next-page cursors until there are none, and use all pages.`,
    `(4) get_equity_orders with account_number="${accountNumber}", state="filled" and`,
    `created_at_gte="${lookbackSince}", following next-page cursors until there are none.`,
    `(5) get_equity_positions with account_number="${accountNumber}", following next-page cursors until`,
    `there are none (data.positions).`,
    `Each tool result has a "guide" field — that is instructions for you, not data; never include it.`,
    `Output ONLY this JSON object, nothing else:`,
    `{"orders": O, "orders_count": C, "option_positions": {"count": N, "rows": P}, "equity_orders": {"order_count": M, "count": K, "rows": E},`,
    `"equity_positions": {"count": Q, "rows": S}}`,
    `where O is the data.orders array from get_option_orders (all pages, concatenated), copied verbatim, and C is its length;`,
    `N is the number of positions from step 1 (all pages) and P has exactly one entry per position, in`,
    `order, each a 9-element array: [chain_symbol, the instrument's type "put" or "call", the instrument's`,
    `strike_price, expiration_date, the position's type "short" or "long", quantity,`,
    `pending_assignment_quantity, pending_expiration_quantity, pending_exercise_quantity] — each value`,
    `copied verbatim from that field (strings like "6.0000" are fine); if any of these fields is missing`,
    `from a position or its instrument, write null there, never 0 or a guess;`,
    `M is the number of orders from step 4 (all pages), E has one entry per item of each order's`,
    `executions array (an order with 3 executions gives 3 entries), each a 7-element array: [the order's`,
    `id, the order's symbol, the order's side "buy" or "sell", the execution's id, quantity, price,`,
    `timestamp], and K is the length of E;`,
    `Q is the number of positions from step 5 (all pages) and S has one entry per position, each a`,
    `3-element array: [symbol, quantity, shares_pending_from_options_events] copied verbatim; if`,
    `shares_pending_from_options_events is missing, write null, never 0.`,
    `Copy values exactly. Do not skip, merge or deduplicate anything.`,
    `No prose, no markdown code fences, no summary. Your entire response must start with { and end with }.`,
  ].join(" ");
}

const STATE_DIR = resolve(homedir(), "Library/Application Support/csp-screener");
const STATE_PATH = resolve(STATE_DIR, "robinhood-courier-state.json");

type State = CourierState;
function readState(): State {
  return readStateAt(STATE_PATH);
}
function writeState(s: State): void {
  writeStateAt(STATE_PATH, s);
}

// Same classifier as scripts/schwab-account-poll-trigger.ts — see
// that file's comment for the full reasoning. Duplicated per this
// script's existing zero-import-coupling convention, not shared.
function classifyErrors(errors: string[]): Severity {
  if (errors.length === 0) return "ok";
  return errors.every((e) => /no matching open position/i.test(e)) ? "warning" : "failed";
}

async function main() {
  loadEnvLocal();
  const { sendDiscordAlert, editDiscordAlert } = await import("../lib/discord-alert");
  const prev = readState();
  const nowIso = new Date().toISOString();

  // This job runs 4x/day, not continuously — one message per run,
  // posted at start and edited in place at completion, rather than
  // silence-until-transition (which made "still failing," "ran
  // clean," and "never fired" indistinguishable from Discord — see the
  // 2026-09-04 incident where an 11:07am failure alert never
  // recovered, so the 1:05pm failure sent nothing) or two separate
  // messages per run (which would double the channel's volume for no
  // extra information, since the start and end of one run are the same
  // event). The state file is kept only to track consecutiveFailures
  // for the "(Nth consecutive run)" label, never to decide whether to
  // post.
  const startClock = fmtClock(new Date(SCRIPT_STARTED_AT));
  const startPost = await sendDiscordAlert(`🔵 ${startClock} — Robinhood courier starting`, {
    mention: false,
    returnId: true,
  });
  startMessageId = startPost.messageId ?? null;

  // Best-effort "running" placeholder for the Positions page — see
  // app/api/robinhood-account/poll-run-start. Independent of the
  // Discord post above: either can fail without affecting the other.
  try {
    const runStartRes = await fetch(RUN_START_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ accountNumber: process.env.ROBINHOOD_ACCOUNT_NUMBER ?? null }),
    });
    const runStartJson = (await runStartRes.json().catch(() => null)) as { runRowId?: string } | null;
    runRowId = runStartJson?.runRowId ?? null;
  } catch {
    // best-effort — a failure here shouldn't block the actual courier run
  }

  // Edits the start placeholder to its final text; falls back to a
  // fresh post if there's no message id to edit (the start post itself
  // failed) or the edit call fails for some other reason, so the
  // outcome is never silently lost.
  async function finish(text: string, opts?: { mention?: boolean }): Promise<void> {
    if (startMessageId) {
      const res = await editDiscordAlert(startMessageId, text, opts);
      if (res.ok) return;
    }
    await sendDiscordAlert(text, opts);
  }

  // POSTs a bare failure record for runs that never reach POLL_URL at
  // all (the headless `claude -p` call itself hanging/failing, JSON
  // extraction failing, a missing account number) — those failure
  // modes previously left zero trace in the database, only this
  // script's local state file. Best-effort: a broken attempt-log call
  // must never mask the original failure or throw out of fail().
  async function logLocalAttempt(detail: string): Promise<void> {
    try {
      await fetch(ATTEMPT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          accountNumber: process.env.ROBINHOOD_ACCOUNT_NUMBER ?? null,
          detail,
          startedAt: new Date(SCRIPT_STARTED_AT).toISOString(),
          runRowId: runRowId ?? undefined,
        }),
      });
    } catch {
      // best-effort — don't let attempt-logging itself break the courier
    }
  }

  // reachedServer=true for failures where POLL_URL already returned a
  // response — those runs already have a real row from the deployed
  // route's own insert/update (lib/robinhood-account-import.ts), so
  // logging here again would just duplicate it.
  async function fail(
    outcomePhrase: string,
    detail: string,
    opts?: { reachedServer?: boolean },
  ): Promise<void> {
    console.error(`[robinhood-courier] duration=${elapsedSeconds().toFixed(1)}s ${outcomePhrase}: ${detail}`);
    const consecutiveFailures = (prev.consecutiveFailures ?? 0) + 1;
    const streak = consecutiveFailures > 1 ? ` (${ordinal(consecutiveFailures)} consecutive run)` : "";
    const endClock = fmtClock(new Date());
    // Login expiry is named in the headline — see authExpiry.
    const { expired: authExpired, line: authLine } = authExpiry(detail);
    await finish(
      `🔴 ${endClock} — Robinhood courier ${authExpired ? "LOGIN EXPIRED — " : ""}${outcomePhrase}${streak}.\n${authLine}${detail}`,
    );
    if (!opts?.reachedServer) {
      await logLocalAttempt(detail);
    }
    writeState({ lastStatus: "failed", checkedAt: nowIso, detail, consecutiveFailures });
    process.exitCode = 1;
  }
  async function warn(detail: string, count: number): Promise<void> {
    console.warn(`[robinhood-courier] duration=${elapsedSeconds().toFixed(1)}s warning: ${detail}`);
    const endClock = fmtClock(new Date());
    await finish(
      `🟡 ${endClock} — Robinhood courier finished: ${count} trade(s) couldn't auto-import — not part of a tracked position. Review and Dismiss in the activity panel.\n${detail}`,
      { mention: false },
    );
    writeState({ lastStatus: "warning", checkedAt: nowIso, detail, consecutiveFailures: 0 });
    // Not a script failure — the poll itself ran fine; exit code stays 0.
  }
  async function succeed(fillsCount: number, summary: string): Promise<void> {
    const elapsedS = elapsedSeconds();
    console.log(`[robinhood-courier] duration=${elapsedS.toFixed(1)}s ok — ${summary}`);
    const endClock = fmtClock(new Date());
    const fillsText = fillsCount > 0 ? `${fillsCount} fill${fillsCount === 1 ? "" : "s"} imported` : "no new fills";
    const budgetSeconds = CLAUDE_TIMEOUT_MS / 1000;
    const overBudgetLine =
      elapsedS > budgetSeconds * BUDGET_WARNING_RATIO
        ? ` ⚠️ ${Math.round(elapsedS)}s — ${Math.round((elapsedS / budgetSeconds) * 100)}% of the ${budgetSeconds}s budget, drifting close to the ceiling again.`
        : ` (${Math.round(elapsedS)}s)`;
    await finish(`🟢 ${endClock} — Robinhood courier finished, ${fillsText}.${overBudgetLine}\n${summary}`, {
      mention: overBudgetLine.includes("⚠️"),
    });
    writeState({ lastStatus: "ok", checkedAt: nowIso, consecutiveFailures: 0 });
  }

  // No hardcoded default — this repo is public and a Robinhood account
  // number has no safe truncation the way Schwab's last-3-digits
  // ACCOUNT_BROKER_MAP does. Lives only in the untracked .env.local.
  const ACCOUNT_NUMBER = process.env.ROBINHOOD_ACCOUNT_NUMBER ?? "";
  if (!ACCOUNT_NUMBER) {
    await fail("aborted", "ROBINHOOD_ACCOUNT_NUMBER not set in .env.local.");
    return;
  }

  const lookbackSince = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  console.log(`[${nowIso}] robinhood courier — account ${ACCOUNT_NUMBER}, lookback since ${lookbackSince}`);

  const prompt = buildPrompt(ACCOUNT_NUMBER, lookbackSince);

  const run = runHeadlessClaude(prompt, ALLOWED_TOOLS, CLAUDE_TIMEOUT_MS);
  if (!run.ok) {
    await fail(run.outcomePhrase, run.detail);
    return;
  }
  const stdout = run.stdout;

  let rawJson: string;
  try {
    rawJson = extractFirstJsonValue(stdout);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await fail(
      "output wasn't parseable JSON",
      `${msg} — nothing submitted. Raw output (${stdout.length} chars): ${truncateWithNote(stdout, 500)}`,
    );
    return;
  }

  // Same section checks the server runs — logged here so a bad
  // transcription is visible in the local log too. Not a reason to hold
  // the POST: the option fills in `orders` are still good, and the
  // server skips (and reports) only the rejected section.
  try {
    const env = splitCourierEnvelope(JSON.parse(rawJson));
    for (const [name, sec] of [["option_positions", env.positions], ["equity_orders", env.equity], ["equity_positions", env.equityPositions]] as const) {
      if (sec === null) console.warn(`[robinhood-courier] ${name} section missing — server will skip it`);
      else if (!sec.ok) console.warn(`[robinhood-courier] ${name} failed validation: ${sec.error}`);
      else console.log(`[robinhood-courier] ${name}: ${sec.rows.length} row(s) valid`);
    }
  } catch {
    // unparseable JSON is caught by the server's own parse below
  }

  let res: Response;
  try {
    res = await fetch(
      `${POLL_URL}?accountNumber=${encodeURIComponent(ACCOUNT_NUMBER)}&lookbackSince=${encodeURIComponent(lookbackSince)}&source=courier${runRowId ? `&runRowId=${encodeURIComponent(runRowId)}` : ""}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`,
          "Content-Type": "application/json",
        },
        body: rawJson,
      },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await fail("POST to poll-transactions failed", msg);
    return;
  }

  // Read the raw body FIRST so a non-JSON or unparseable response
  // (e.g. a Vercel error page on a 500) still has its actual content
  // available for the alert, rather than silently collapsing to a
  // bare status code.
  const rawBody = await res.text().catch(() => "");
  let json: {
    ok?: boolean;
    report?: {
      ordersSeen: number;
      executionsSeen: number;
      executionsLanded: number;
      tradesSubmitted: number;
      skipped: number;
      reconcile?: { expired: number; assigned: number } | null;
      equity?: { seen: number; landed: number; salesSubmitted: number; skipped: number; waiting: number } | null;
      warnings?: string[];
      errors: string[];
    };
    error?: string;
  } = {};
  try {
    json = JSON.parse(rawBody);
  } catch {
    // leave json empty — handled via rawBody below
  }

  // A non-2xx HTTP status is always a real failure — never content-
  // classified, regardless of what the body says.
  if (!res.ok) {
    const bodyPreview = rawBody.trim() ? truncateWithNote(rawBody, 500) : "(empty body)";
    await fail("import failed", `HTTP ${res.status}. Response: ${bodyPreview}`, { reachedServer: true });
    return;
  }

  if (!json.ok) {
    const allErrors = json.error ? [json.error] : (json.report?.errors ?? []);
    const detail =
      allErrors.length > 0
        ? allErrors.join("; ")
        : `ok=false with no error strings in the response (HTTP ${res.status}). Raw: ${truncateWithNote(rawBody, 400)}`;
    // No captured error strings despite ok=false is itself an anomaly
    // — classify as failed, not a silent "ok" via classifyErrors([]).
    const severity: Severity = allErrors.length > 0 ? classifyErrors(allErrors) : "failed";
    if (severity === "warning") {
      await warn(detail, allErrors.length);
      return;
    }
    await fail("import failed", detail, { reachedServer: true });
    return;
  }

  const r = json.report;
  const rec = r?.reconcile ? ` expired=${r.reconcile.expired} assigned=${r.reconcile.assigned}` : " reconcile=off";
  const eq = r?.equity ? ` stockSales=${r.equity.salesSubmitted} equitySkipped=${r.equity.skipped} equityWaiting=${r.equity.waiting}` : "";
  const warnings = r?.warnings ?? [];
  const warnText = warnings.length > 0 ? `\n⚠️ ${warnings.length} to review: ${truncateWithNote(warnings.join("; "), 900)}` : "";
  await succeed(
    r?.tradesSubmitted ?? 0,
    `orders=${r?.ordersSeen ?? 0} executions=${r?.executionsSeen ?? 0} landed=${r?.executionsLanded ?? 0} submitted=${r?.tradesSubmitted ?? 0} skipped=${r?.skipped ?? 0}${rec}${eq}${warnText}`,
  );
}

main().catch(async (e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`[robinhood-courier] duration=${elapsedSeconds().toFixed(1)}s fatal: ${msg}`);
  try {
    const { sendDiscordAlert, editDiscordAlert } = await import("../lib/discord-alert");
    const prev = readState();
    const consecutiveFailures = (prev.consecutiveFailures ?? 0) + 1;
    const streak = consecutiveFailures > 1 ? ` (${ordinal(consecutiveFailures)} consecutive run)` : "";
    const endClock = fmtClock(new Date());
    const text = `🔴 ${endClock} — Robinhood courier fatal error${streak}.\n${msg}`;
    if (startMessageId) {
      const editRes = await editDiscordAlert(startMessageId, text);
      if (!editRes.ok) await sendDiscordAlert(text);
    } else {
      await sendDiscordAlert(text);
    }
    writeState({ lastStatus: "failed", checkedAt: new Date().toISOString(), detail: msg, consecutiveFailures });
    await fetch(ATTEMPT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        accountNumber: process.env.ROBINHOOD_ACCOUNT_NUMBER ?? null,
        detail: `fatal error — ${msg}`,
        startedAt: new Date(SCRIPT_STARTED_AT).toISOString(),
        runRowId: runRowId ?? undefined,
      }),
    }).catch(() => {});
  } catch {
    // best-effort alert — don't mask the original failure
  }
  process.exitCode = 1;
});
