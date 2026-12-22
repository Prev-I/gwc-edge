// The per-operation verdict of the abuse drill: what the deployed D1 itself
// reported, statement by statement, for one request or one cron run (the meter
// entry, scripts/g1-meter-worker.mjs, logs each statement's meta), beside the
// local figure (scripts/g1-drill-figures.json, measured through the same entry)
// and ADR-0028's allowance, compared per statement: binding, shape,
// multiplicity, rows read and rows written. Pure functions.
import { mask } from "./g1-drill-guard.mjs";

/** The statements the verdicts read by name: what the runner must hold, from the emitted set, before any run is judged. */
export const JUDGED_STATEMENTS = ["evict", "reconcile_g1"];
/** How many distinct statements a recount run is: one per counter (caches, hubs_unverified, hubs_live). */
export const RECONCILE_SHAPES = 3;

/** The emitted statements the verdicts read, by name; a missing or malformed one is an error, never an empty list. */
export function nameStatements(statements) {
  const named = Object.fromEntries(JUDGED_STATEMENTS.map((k) => [k, statements?.[k]]));
  if (typeof named.evict !== "string" || named.evict === "") throw new Error("the emitted statements hold no eviction statement");
  if (!Array.isArray(named.reconcile_g1) || !named.reconcile_g1.every((q) => typeof q === "string")) throw new Error("the emitted statements hold no list of reconcile statements");
  return named;
}

/** A statement's text reduced for comparison: addresses masked, comments and whitespace gone, lower case, numbered placeholders plain. */
export const shape = (sql) => mask(sql).replace(/\/\*[^*]*\*\//g, "").replace(/\s+/g, " ").trim().toLowerCase().replace(/\?\d+/g, "?");

/** The sampled request counter and the health flush: the one statement that writes request_log. They run after the response. */
const POST_RESPONSE = /^insert into request_log\b/;
export const isPostResponse = (sql) => POST_RESPONSE.test(shape(sql));

/** Statements [{db, sql, r, w}] aggregated by database and shape: [{db, sql, n, r, w}], sorted. */
export function aggregate(statements) {
  const by = new Map();
  for (const s of statements) {
    const key = `${s.db}\0${shape(s.sql)}`;
    const a = by.get(key) ?? { db: s.db, sql: shape(s.sql), n: 0, r: 0, w: 0 };
    a.n++;
    a.r += s.r;
    a.w += s.w;
    by.set(key, a);
  }
  return [...by.values()].sort((a, b) => (a.sql < b.sql ? -1 : a.sql > b.sql ? 1 : a.db < b.db ? -1 : 1));
}

/** A statement that changes rows: each one an admission observed must have written one. */
const MUTATION = /^(insert|update|delete)\b/;
/** Statements on a binding other than G1_DB that the local figure does not hold: nothing local explains them. */
const unexplainedOther = (statements, local) => statements.filter((s) => s.db !== "G1_DB" && !(local?.statements ?? []).some((l) => l.db === s.db && l.sql === s.sql));

const total = (list) => list.reduce((t, s) => ({ reads: t.reads + s.r, writes: t.writes + s.w }), { reads: 0, writes: 0 });
const validInt = (x) => Number.isSafeInteger(x) && x >= 0;
const byKey = (a, b) => (a.sql < b.sql ? -1 : a.sql > b.sql ? 1 : a.db < b.db ? -1 : a.db > b.db ? 1 : 0);
/** Same binding, shape and multiplicity, statement by statement. */
const same = (a, b) => a.length === b.length && a.every((s, i) => s.db === b[i].db && s.sql === b[i].sql && s.n === b[i].n);
/** The statements whose rows differ from the local ones (same list, as `same` says): [{sql, deployed: {r, w}, local: {r, w}}]. */
const rowDiffs = (a, b) => a.flatMap((s, i) => (s.r === b[i].r && s.w === b[i].w ? [] : [{ sql: s.sql, deployed: { r: s.r, w: s.w }, local: { r: b[i].r, w: b[i].w } }]));

/**
 * One request's verdict. `statements` are the aggregated statements of the
 * Worker's own line for it (all of them, post-response ones included). The
 * request's own list leaves out the post-response statements, as the local
 * figure does; they stay in the reconciliation. A statement on the instance's
 * other database is unexplained: no local run of these operations makes one.
 *
 * op: {expectWrites: 'none'|'some', allow: {reads, writes}|null}; local: {reads, writes, statements: [{db, sql, n, r, w}]}|null
 * Status: PASS (same statements, each with the rows of its local one, within the allowance), DIFFERS
 * (same statements, some rows differ, within the allowance), EXCEEDS (over the allowance:
 * recorded, the gate recomputes its estimates), FAIL (a refusal that wrote, an admission that
 * did not), INCONCLUSIVE (the evidence is missing or not comparable).
 */
export function assessRequest(op, statements, local) {
  const own = statements.filter((s) => s.db === "G1_DB" && !isPostResponse(s.sql)).sort(byKey);
  const out = { status: "INCONCLUSIVE", deployed: total(own), statements: own, localStatements: local?.statements ?? null, diffs: [], why: null };
  if (own.length === 0) return { ...out, why: "the deployed Worker reported no statement for this request" };
  if (statements.some((s) => s.db !== "G1_DB")) return { ...out, why: "a statement on the instance's other database: no local run of this operation makes one" };
  if (!own.every((s) => validInt(s.r) && validInt(s.w))) return { ...out, why: "a statement's meta is missing or not an integer" };
  if (!local || !Array.isArray(local.statements)) return { ...out, why: "no local figure for this operation" };
  const want = [...local.statements].sort(byKey);
  if (!same(own, want)) return { ...out, why: "the deployed statements are not the local ones (another build, another fixture or another multiplicity)" };
  const { reads, writes } = out.deployed;
  if (op.expectWrites === "none" && writes !== 0) return { ...out, status: "FAIL", why: "a refusal wrote rows" };
  if (op.expectWrites === "some" && writes === 0) return { ...out, status: "FAIL", why: "an admission wrote no row" };
  if (op.expectWrites === "some" && own.some((s) => MUTATION.test(s.sql) && s.w === 0)) return { ...out, status: "FAIL", why: "an admission's insert or update statement reports no written row: the measurement contradicts what was observed" };
  const over = (a) => a && (reads > a.reads || writes > a.writes);
  if (over(op.allow)) return { ...out, status: "EXCEEDS", why: null };
  out.diffs = rowDiffs(own, want);
  out.status = out.diffs.length === 0 ? "PASS" : "DIFFERS";
  return out;
}

/**
 * The cron run's verdict: exactly one execution of its eviction statement,
 * its rows consistent with the number of rows the run says it evicted (every
 * deleted row is a written row), against the allowance and the local figure.
 */
export function assessCron(op, statements, local, evictSql, evicted) {
  const want = shape(evictSql ?? "\0");
  const ev = statements.filter((s) => s.db === "G1_DB" && s.sql === want);
  const out = { status: "INCONCLUSIVE", deployed: total(ev), statements: ev, localStatements: local?.statements ?? null, diffs: [], why: null };
  if (unexplainedOther(statements, local).length) return { ...out, why: "a statement on the instance's other database: nothing local explains it" };
  if (ev.length === 0) return { ...out, why: "the deployed run reported no eviction statement" };
  if (ev.length !== 1 || ev[0].n !== 1) return { ...out, why: `the eviction statement ran ${ev.reduce((n, s) => n + s.n, 0)} times in the run, not once` };
  if (!ev.every((s) => validInt(s.r) && validInt(s.w))) return { ...out, why: "a statement's meta is missing or not an integer" };
  if (!validInt(evicted)) return { ...out, why: "the run's summary carries no evicted count" };
  const { reads, writes } = out.deployed;
  if (writes < evicted) return { ...out, status: "FAIL", why: `the run says it evicted ${evicted} rows but its eviction statement wrote ${writes}` };
  if (!local) return { ...out, why: "no local figure for this operation" };
  const over = (a) => a && (reads > a.reads || writes > a.writes);
  if (over(op.allow)) return { ...out, status: "EXCEEDS", why: null };
  out.diffs = reads === local.reads && writes === local.writes ? [] : [{ sql: ev[0].sql, deployed: { r: reads, w: writes }, local: { r: local.reads, w: local.writes } }];
  out.status = out.diffs.length === 0 ? "PASS" : "DIFFERS";
  return out;
}

/**
 * The recount run: the G1 reconcile statements (emitted from store.rs, one per
 * counter) must each have run once, and they are recorded with their rows,
 * beside the local ones. Statements that are not the local ones, or no local
 * figure at all, make it INCONCLUSIVE (another build or fixture): nothing is
 * recorded as if it were comparable. `repairs` names a counter whose repair the case
 * observed (by SQL): the statement for it must report written rows, the others
 * may report none.
 */
export function assessRecount(statements, local, reconcileSql, repairs = null) {
  const wanted = (Array.isArray(reconcileSql) ? reconcileSql : []).map((q) => shape(q));
  const found = wanted.map((w) => statements.filter((s) => s.db === "G1_DB" && s.sql === w));
  const out = { status: "INCONCLUSIVE", deployed: null, statements: [], localStatements: local?.statements ?? null, diffs: [], why: null };
  if (unexplainedOther(statements, local).length) return { ...out, why: "a statement on the instance's other database: nothing local explains it" };
  if (new Set(wanted).size !== RECONCILE_SHAPES || wanted.length !== RECONCILE_SHAPES) return { ...out, why: `the expected reconcile statements are not exactly ${RECONCILE_SHAPES} distinct shapes (${wanted.length} given)` };
  const missing = found.filter((f) => f.length === 0).length;
  if (missing) return { ...out, why: `${missing} of the ${wanted.length} reconcile statements are missing from the run` };
  if (found.some((f) => f.length !== 1 || f[0].n !== 1)) return { ...out, why: "a reconcile statement did not run exactly once" };
  const own = found.map((f) => f[0]).sort(byKey);
  out.statements = own;
  out.deployed = total(own);
  if (!own.every((s) => validInt(s.r) && validInt(s.w))) return { ...out, why: "a statement's meta is missing or not an integer" };
  const at = repairs === null ? -1 : wanted.findIndex((w) => w.includes(repairs));
  const repairProblem = repairs !== null && at < 0 ? { ...out, why: `no reconcile statement names the counter ${repairs}` }
    : at >= 0 && found[at][0].w === 0 ? { ...out, status: "FAIL", why: `the case observed the ${repairs} repair but its reconcile statement reports no written row: the measurement contradicts what was observed` } : null;
  if (Array.isArray(local?.statements)) {
    const wantLocal = [...local.statements].sort(byKey);
    if (same(own, wantLocal)) out.diffs = rowDiffs(own, wantLocal);
    else return { ...out, why: "the deployed statements are not the local ones (another build, another fixture or another multiplicity)" };
    if (repairProblem) return repairProblem;
    out.status = out.diffs.length === 0 ? "PASS" : "DIFFERS";
    return out;
  }
  if (repairProblem) return repairProblem;
  // A recount with no local figure to compare with is not a comparison: the deployed figures stay in `deployed`, the verdict is not a pass of any kind.
  return { ...out, why: "no local figure for the recount: nothing to compare the deployed statements with" };
}

/**
 * Problems in a set of cron_g1 events ({scheduled, start, end}): unusable or
 * inconsistent timestamps, a tick that ran twice, a run that started before
 * the previous one ended. Judged on the settled set, in start order.
 */
export function overlapProblems(events) {
  const problems = [];
  const sorted = [...events].sort((a, b) => a.start - b.start);
  for (const [i, e] of sorted.entries()) {
    if (![e.scheduled, e.start, e.end].every(Number.isFinite)) problems.push("an event has no usable timestamp");
    else {
      if (e.end < e.start) problems.push("an event ends before it starts");
      if (e.start < e.scheduled - 5000 || e.start - e.scheduled > 5 * 60_000) problems.push("an event's start is not near its scheduled time");
      if (i > 0 && Number.isFinite(sorted[i - 1].end) && e.start <= sorted[i - 1].end) problems.push("a run started before the previous one ended");
    }
  }
  if (new Set(sorted.map((e) => e.tick ?? e.scheduled)).size !== sorted.length) problems.push("a tick ran twice");
  return [...new Set(problems)];
}

/** A cron_g1 run longer than this breaks the drill's cron waits (the run span is five minutes). */
export const CRON_BOUND = 5 * 60_000;

/**
 * The cron_g1 runs a fresh tail saw after the G1 schedule left Cloudflare's list at `gone`, sorted three ways:
 * - inFlight: a tick before the removal, dispatched late (a scheduledTime trailed its tick by 46 s live);
 * - stale: a tick after it, run by the redeployed Worker, which has G1 off (no G1=on, no G1_DB), so cron.rs logs
 *   cron_misconfigured and returns before any D1 call; it must carry no summary line and no metered statement
 *   (the schedule fired once more 108 s after the list dropped it, 2026-12-22);
 * - late: any other run, which the switch-off counts against the removal.
 */
export function switchOffRuns(events, gone) {
  const inFlight = events.filter((e) => e.tick !== null && e.tick < gone);
  const stale = events.filter((e) => e.tick !== null && e.tick >= gone && e.why === "cron_misconfigured" && e.line === null && (e.statements ?? []).length === 0 && e.outcome === "ok" && e.exceptions === false);
  const late = events.filter((e) => !inFlight.includes(e) && !stale.includes(e));
  return { inFlight, stale, late };
}

/**
 * The cron-overlap case's assessment, one function for the case and for the
 * final set of events: every event a successful summary, every duration finite,
 * non-negative and below CRON_BOUND, and the timestamps consistent without
 * overlap (overlapProblems).
 */
export function cronProblems(events) {
  const problems = [];
  for (const e of events) {
    if (!e.ok) problems.push(`a run is not a successful summary (${e.why ?? "unknown"})`);
    const ms = e.line?.ms;
    if (!Number.isFinite(ms) || ms < 0 || ms >= CRON_BOUND) problems.push("a run's duration is not finite, non-negative and below five minutes");
  }
  return [...new Set([...problems, ...overlapProblems(events)])];
}
