#!/usr/bin/env node
// ADR-0028's G1 abuse drill (gate 2) against a deployed test instance.
//
//   GWC_INSTANCE=drill GWC_METER=1 GWC_G1_DATABASE_ID=<id> GWC_CANONICAL_URL=<url> GWC_PRODUCTION_URL=<production's URL> scripts/deploy.sh
//   GWC_INSTANCE=drill GWC_PRODUCTION_URL=<production's URL> node scripts/g1-drill.mjs --report-dir <dir> [options] [case ...]
//
// It runs on a test instance only (g1-drill-guard.mjs), writes fixtures into
// the instance's G1 database by SQL, acts with updates from the operator's own
// address, and reads the result back by SQL and from the Worker's log (wrangler
// tail, reduced to timestamps, labels and rows). The instance runs the meter
// entry (scripts/g1-meter-worker.mjs, deployed with GWC_METER=1) around the
// same wasm: for each D1 statement it logs the rows D1 itself reported, so the
// drill records, per operation, the rows the deployed D1 returned for each
// statement beside the local figure and the ADR's allowance. Once per run the
// hourly totals Cloudflare bills (GraphQL) are reconciled with the sum of every
// statement the drill saw in whole UTC hours. No third party is contacted:
// filler hosts are in 198.18.0.0/15, rows in the operator's /24 are never
// picked by the cron nor listed, cache URLs are names under the instance's own
// host that the local resolver does not know.
//
// Armed lifecycle: the drill runs no SQL of its own, from no path (error, signal,
// exit), until the run is armed, which happens once the lock is held, the
// account's database ids and the deployed Worker's D1 bindings match the render,
// the deployed code matches the working tree and the tail has seen a correlated,
// metered request and is still healthy. A failed preflight therefore runs none
// of the drill's SQL. The Worker's own answer to the preflight requests (the
// tail proof is a get) may still write: that is the Worker's, not the drill's.
// After the verified final scrub the run is disarmed again, before the lock is
// released.
//
// The reconciliation window is anchored to the cases: it opens at a quiet hour
// boundary after the start scrub and before the first case, and closes at the
// first quiet boundary after the final cleanup, the tail held, passive, through
// it. Every measured operation and every d1 execute of the drill after the
// opening falls inside it, or the billing result is INCONCLUSIVE.
//
// What a PASS means: the exact label of the Worker's own log line for the update
// (outcome ok, one correlated line, the meter's marker), the rows read back by
// SQL, the deployed statements and their meta equal to the local ones statement
// by statement, and, for the run, the hourly reconciliation. Anything not
// observed is a FAIL, an ERROR or INCONCLUSIVE, never a PASS. EXCEEDS (over an allowance) and DIFFERS are
// recorded outcomes: the gate recomputes its estimates. Usage and the live
// command: docs/operations.md, "Running the abuse drill".
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { CASES } from "./g1-drill-cases.mjs";
import * as F from "./g1-drill-fixtures.mjs";
import * as B from "./g1-drill-billing.mjs";
import * as V from "./g1-drill-verdict.mjs";
import { G1_CRON, GuardError, acquireLock, assertFixtureNamesFree, assertOutputDir, assertWritable, checkRemoteIds, describe, fixtureNames, maskerFor, requireHostResolves, resolveInstance, revalidateWithoutG1, safeText } from "./g1-drill-guard.mjs";
import { G2_CRON, Tail, VENDOR, curl, d1Exec, sleep, sleepSync, wrangler } from "./g1-drill-io.mjs";
import { MINUTE, MIN_GAP, OP_SPAN, QUIET, RUN_SPAN, TICK_LEAD, clearOfBoundary, iso, isoMs, lastTick, nextHour, nextTick, requiredTicks } from "./g1-drill-time.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const STAND_IN = { ip: "192.0.2.200", prefix: "192.0.2.", octet: 200 };
const FIGURES_FILE = join(root, "scripts/g1-drill-figures.json");
/** The meter entry and its wrapper: both are the deployed code the fingerprint and the figures' provenance name. */
export const METER_FILES = ["scripts/g1-meter-worker.mjs", "scripts/g1-meter-wrap.mjs"].map((f) => join(root, f));
/**
 * After a measured update, the case's checks and cleanup need this long before
 * the next cron tick. The worst cleanup that waits for the tick lead (an
 * unexpected label's removal, an admission's delete) is a curl of up to 25 s,
 * the wait for the update's line in the tail (46.5 s), TICK_LEAD and one call
 * (OP_SPAN): about 107 s, so 120 s. This covers ONE call between the update and
 * the deletion: a sensitive case makes exactly one (reads and deletion together).
 * Raising it keeps every ordinary call
 * scheduled the same way; no deletion skips the tick lead.
 */
const TAIL_ROOM = 120_000;
/** The clock the boundaries are cut by is the local one: it may differ from Cloudflare's by this much (the quiet margin is far larger). */
const MAX_SKEW = 10_000;
/** How long the tail gets to deliver the last events before the evidence is judged. */
const SETTLE = B.SETTLE;
/** A wait option stays within Node's timer range (2^31 - 1 ms is about 35791 minutes), with room for the lag and the window's own wait. */
const MAX_WAIT_MIN = 1440;

/** An address the Worker can admit as a G1 host and that is not one of the drill's fillers. The tests pass allowDocumentation. */
export function usableOperator(ip, { allowDocumentation = false } = {}) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip ?? "");
  if (!m) return null;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((x) => x > 255) || d === 0 || d === 255) return null;
  const inCidr = (base, bits) => {
    const n = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
    const mask32 = (~0 << (32 - bits)) >>> 0;
    return (n & mask32) >>> 0 === (base & mask32) >>> 0;
  };
  const docs = [[192 << 24, 24], [(192 << 24) | (2 << 8), 24], [(198 << 24) | (51 << 16) | (100 << 8), 24], [(203 << 24) | (113 << 8), 24]];
  const blocks = [[0, 8], [10 << 24, 8], [(100 << 24) | (64 << 16), 10], [127 << 24, 8], [(169 << 24) | (254 << 16), 16], [(172 << 24) | (16 << 16), 12],
    [(192 << 24) | (168 << 16), 16], [(198 << 24) | (18 << 16), 15], [224 << 24, 4], [240 << 24, 4], ...(allowDocumentation ? [] : docs)];
  if (blocks.some(([base, bits]) => inCidr(base >>> 0, bits))) return null;
  return { ip, prefix: `${a}.${b}.${c}.`, octet: d };
}

class FatalRun extends Error {}

const sha256 = (t) => createHash("sha256").update(t).digest("hex");
/** An attempt's name: the time to the millisecond and a random suffix, so two attempts never share a file. */
export const stamp = () => `${new Date().toISOString().replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}`;

/** A non-reversible fingerprint of the target: the instance, both databases, the deployed commit and the meter entry. */
export const fingerprint = (target, sha, meter = "") => sha256(JSON.stringify([target.instance, target.databaseId, target.g1DatabaseId, sha ?? "unknown", meter]));
export const meterHash = () => sha256(METER_FILES.map((f) => readFileSync(f, "utf8")).join("\0"));

/** A cron event with a usable summary line: a duration and a verification result. The one definition of a tick's summary. */
const hasSummary = (e) => Number.isFinite(e.line?.ms) && e.line.ms >= 0 && typeof e.line.verification_failed === "boolean";
const short = (sql) => (sql.length > 70 ? `${sql.slice(0, 67)}...` : sql);
const fig = (x) => (x ? `${x.reads}r/${x.writes}w` : "-");

export class Run {
  constructor({ target, opts, dry, statements, figures, outDir, named, d1 = d1Exec }) {
    Object.assign(this, { target, opts, dry, statements, figures: figures ?? {}, outDir, named: named ?? {} });
    /** The D1 executor of the drill's own calls: the real one, or a fake in the offline tests. */
    this.d1 = d1;
    // The fixtures' cache URLs are names under the instance's own host.
    this.zone = target.host;
    this.op = STAND_IN;
    this.opKnown = false;
    this.mask = maskerFor(target);
    this.ops = [];
    this.cli = [];
    this.activity = [];
    this.cases = [];
    this.cur = null;
    this.tail = null;
    this.tailReady = null;
    this.window = null;
    /** The closing hold ran to its end (the tail watched, passive, through the window's close and SETTLE): set only when it did. */
    this.holdDone = false;
    /** A signal ended the run: whatever it persists is incomplete. */
    this.interrupted = false;
    this.armedAt = 0;
    this.disarmedAt = null;
    this.finalized = false;
    this.cleanupOk = false;
    this.reserved = new Set();
    this.lastSend = 0;
    this.seq = 0;
    this.report = [];
    this.flushedAt = 0;
    this.scrubFailed = false;
    /** What the last scrubScheduled's scrub came to, also when it then re-raised a fatal condition. */
    this.scrubOk = true;
    this.armed = false;
    this.skew = null;
    this.fingerprint = null;
    this.billingStatus = null;
    this.curl = curl;
    this.retryDelay = () => 10_000 + Math.floor(Math.random() * 5000);
    this.releaseLock = () => {};
    this.runFlushed = false;
    this.fatal = false;
    /** The observations as finishRun judged them (null before). */
    this.final = null;
  }

  /** The emitted statements, and from them the ones the verdicts read (V.JUDGED_STATEMENTS): the one place the runner takes them in. */
  useStatements(statements) {
    this.statements = statements;
    this.named = V.nameStatements(statements);
  }

  // ------------------------------------------------------------ output
  say(line) {
    const text = this.dry ? this.mask(line).replaceAll(this.op.prefix, "<operator /24>.") : this.mask(line);
    console.log(text);
    this.report.push(text);
    this.cur?.evidence.push(text);
  }
  note(s) { this.say(`  ${s}`); }
  /** A diagnostic on stderr: structured text only (masked, printable, short), never a child's raw output. */
  diag(s) {
    const text = safeText(this.mask(s), 400);
    console.error(`g1-drill: ${text}`);
    this.report.push(`DIAG ${text}`);
  }
  iso(ms) { return iso(ms); }
  table(head, rows) {
    for (const r of [head, ...rows]) this.say(`  | ${r.join(" | ")} |`);
  }
  check(ok, msg) {
    if (this.dry) return this.say(`  EXPECT ${msg}`);
    this.cur.checks.push(ok === true);
    this.say(`  [${ok === true ? "PASS" : "FAIL"}] ${msg}`);
  }
  skip(reason) { this.cur.skip = reason; this.say(`  SKIP: ${reason}`); }
  labelsSeen(pred) {
    let n = 0;
    for (const r of this.tail?.records ?? []) for (const m of r.messages) if (m.update && pred(m.update)) n++;
    return n;
  }
  cronEvents() { return this.tail?.cronEvents() ?? []; }

  /** Claim a file name before the work that fills it begins (an attempt's file exists from its start); never overwrites another file. */
  reserve(name) {
    if (!this.outDir) return;
    const file = join(this.outDir, name);
    assertWritable(file);
    writeFileSync(file, "", { flag: "wx" });
    this.reserved.add(name);
  }
  /** Write a file of the report directory: new, or the one reserved for it; never another's. */
  write(name, text) {
    const file = join(this.outDir, name);
    assertWritable(file);
    writeFileSync(file, text, { flag: this.reserved.has(name) ? "w" : "wx" });
  }
  /** Write the lines said since the last segment to a new file; never overwrites. */
  segment(name) {
    if (!this.outDir) return;
    this.write(name, `${this.report.slice(this.flushedAt).join("\n")}\n`);
    this.flushedAt = this.report.length;
  }

  // --------------------------------------------------------------- SQL
  arm() {
    this.armed = true;
    this.armedAt = Date.now();
    this.disarmedAt = null;
  }
  disarm() {
    this.armed = false;
    this.disarmedAt ??= Date.now();
  }
  /**
   * One call on the instance's G1 database. Its time and the meta D1 returned
   * for each of its statements are kept: the reconciliation counts them as the
   * drill's own. Only an armed run may call it. A call that fails or returns no
   * usable meta is kept as unreliable, so an hour holding it is INCONCLUSIVE.
   */
  sql(stmts) {
    if (!this.armed) throw new Error("the run is not armed: no SQL before the lock, the database ids, the deployed code and the tail are proven");
    const start = Date.now();
    try {
      const r = this.d1(this.target, { local: null }, stmts);
      this.cli.push({ t: start, end: Date.now(), n: r.statements, r: r.rowsRead, w: r.rowsWritten, bad: r.bad });
      return r;
    } catch (e) {
      this.cli.push({ t: start, end: Date.now(), n: 0, r: 0, w: 0, bad: true });
      // A drill call that failed leaves its effect unknown (it may have written): the run stops, with cleanup, which is tried on its own.
      throw new FatalRun(`a d1 call of the drill failed (${safeText(e.message, 200)}): the run stops, with cleanup`);
    } finally {
      this.activity.push([start, Date.now()]);
    }
  }
  /** Wait until a call of `span` ms may start: not before `minStart` (pacing), clear of the hour boundaries, away from a cron tick and its run. */
  async ready(span = OP_SPAN, minStart = 0) {
    for (;;) {
      this.assertTail();
      const now = Date.now();
      const t = this.earliest(Math.max(now, minStart), span);
      if (t <= now + 50) return;
      await sleep(Math.min(t - now, 2000));
    }
  }
  /** `span`: how long the whole call (or run of calls) lasts, for the hour boundaries; `callSpan`: how long one call lasts, for the tick. */
  earliest(t, span, callSpan = span) {
    for (let i = 0; i < 20; i++) {
      const a = clearOfBoundary(t, span);
      const b = this.cronClear(a, callSpan);
      if (a === t && b === t) return t;
      t = Math.max(a, b);
    }
    return t;
  }
  /**
   * No drill call from just before a tick (a call of `span` ms must end TICK_LEAD
   * before it) until that run's summary has been seen. There is no timeout path
   * to ordinary SQL: a run whose summary does not come within RUN_SPAN ends the
   * run (FatalRun), and cleanup goes through the emergency scrub. A tick before
   * the tail was attached cannot be observed, so it is waited out instead.
   */
  cronClear(t, span = OP_SPAN) {
    const tick = lastTick(t);
    if (!this.cronSummarised(tick)) {
      if (tick >= this.tailReady) {
        this.requireCron(tick);
        return t + 1000;
      }
      if (t - tick < RUN_SPAN) return tick + RUN_SPAN + 1000;
    }
    const next = nextTick(t);
    return next - t < TICK_LEAD + span ? next + 1000 : t;
  }
  /**
   * Whether the cron run of `tick` has been seen to finish: an event for it with
   * its summary line in the expected structure (a usable duration and a
   * verification result). A bare invocation, a failure line or a reduced summary
   * clear nothing. The one predicate of cronClear, afterTick and waitCron.
   */
  cronSummarised(tick) {
    return this.cronEvents().some((e) => e.tick === tick && hasSummary(e));
  }
  /** The one deadline of a tick's summary: RUN_SPAN after the tick. */
  cronDeadline(tick) {
    return tick + RUN_SPAN;
  }
  /** The local receipt time of the first valid summary of a tick, or null: the one fact a deadline is judged on. */
  cronReceipt(tick, events = this.cronEvents()) {
    let first = null;
    for (const e of events) {
      if (e.tick === tick && hasSummary(e) && Number.isFinite(e.recv)) first = first === null ? e.recv : Math.min(first, e.recv);
    }
    return first;
  }
  /** Why a tick's summary missed its deadline (never received, or received after it), or null: still open, or in time. */
  cronMiss(tick, events = this.cronEvents(), now = Date.now()) {
    const deadline = this.cronDeadline(tick);
    const at = this.cronReceipt(tick, events);
    if (at !== null && at > deadline) return `the summary of the cron run of the tick at ${iso(tick)} was received ${at - deadline} ms after its deadline (${isoMs(at)}, the deadline ${isoMs(deadline)})`;
    if (at === null && now >= deadline) return `no summary was seen for the cron run of the tick at ${iso(tick)} within ${RUN_SPAN / MINUTE} minutes`;
    return null;
  }
  /**
   * A tick the tail could observe whose summary is missing at its deadline, or
   * was received after it, ends the run (FatalRun, and the emergency cleanup
   * follows): whatever the next tick shows, this one was not seen to finish, so
   * nothing about the state it would have consumed can be claimed.
   */
  requireCron(tick) {
    if (tick < this.tailReady) return;
    const why = this.cronMiss(tick);
    if (why) throw new FatalRun(`${why}: the run stops, with cleanup`);
  }
  /**
   * The first G1 tick from the one the tail was attached for, up to `until`,
   * that missed its deadline, as a message, or null. Every tick counts, in
   * order: waiting for a later one never makes up for it.
   */
  cronOverdue(until = Date.now(), now = Date.now()) {
    if (!Number.isFinite(this.tailReady) || !this.tail) return null;
    const events = this.cronEvents();
    for (let tick = nextTick(this.tailReady - 1); tick <= until && this.cronDeadline(tick) <= now; tick += 10 * MINUTE) {
      const why = this.cronMiss(tick, events, now);
      if (why) return why;
    }
    return null;
  }
  /** Every required tick (arming to disarming) is in time, or the run ends: checked before any ordinary SQL, while waiting and while holding. */
  assertCronDeadlines() {
    const why = this.cronOverdue(this.disarmedAt ?? Date.now());
    if (why) throw new FatalRun(`${why}: the run stops, with cleanup`);
  }
  async exec(label, stmts) {
    const list = [].concat(stmts);
    this.say(`  SQL ${label} (${list.length} statement${list.length === 1 ? "" : "s"})`);
    if (this.dry) { for (const s of list) this.say(`      ${s.slice(0, 200)}`); return; }
    await this.ready();
    this.sql(list);
  }
  /** As exec, and the results of every statement: an array of row arrays. */
  async execAll(label, stmts) {
    const list = [].concat(stmts);
    this.say(`  SQL ${label} (${list.length} statements, one call)`);
    if (this.dry) return Array.from({ length: list.length }, () => []);
    await this.ready();
    return this.sql(list).all;
  }
  async rows(label, sql) {
    if (this.dry) { this.say(`  SQL read: ${label}`); return []; }
    await this.ready();
    return this.sql([sql]).rows;
  }
  async scalar(label, sql, col) { return (await this.rows(label, sql))[0]?.[col] ?? null; }
  async expectHubs(msg, sql, want) { this.check((await this.scalar(msg, sql, "n")) === want, `${msg} (${want})`); }
  async expectCaches(msg, sql, want) { return this.expectHubs(msg, sql, want); }
  /**
   * The read-backs after a measured attempt, in one call: the operator's host
   * row (`host` rows expected), the exact cache URL nx<k> (`url` rows, when
   * `nx` names one), the counters.
   */
  async state(msg, { host, url, nx, counters }) {
    const r = await this.execAll(`read back: ${msg}`, F.probe(this.op, this.zone, nx));
    this.check(r[0]?.[0]?.n === host, `${msg}: ${host} row(s) for the operator's address`);
    if (nx !== null && url !== null) this.check(r[1]?.[0]?.n === url, `${msg}: ${url} row(s) for the exact cache URL`);
    this.check(r[2]?.[0]?.c === counters, `${msg}: counters ${counters}`);
  }
  async explain(sql) {
    this.say("  SQL EXPLAIN QUERY PLAN of the eviction statement (text from store.rs)");
    if (this.dry) return null;
    const rows = await this.rows("explain", `EXPLAIN QUERY PLAN ${sql}`);
    return rows.map((r) => r.detail).join("\n");
  }
  async neverDialed() {
    this.say("  CHECK the cron's own queue statement picks nothing in the operator's /24");
    if (this.dry) return;
    const picks = (await this.rows("queue check", F.queueAsSql(this.statements.queue_hubs))).map((r) => r.ip);
    this.check(!picks.some((ip) => ip.startsWith(this.op.prefix)), `the cron's queue statement picks ${picks.length} rows, none in the operator's /24`);
  }

  /** Remove everything the drill put in the instance's G1 database, and check it is empty. Synchronous: signal handlers call it. */
  scrub(why) {
    const r = this.sql(F.reset().concat(F.syncCounters(), F.emptiness()));
    const e = r.rows[0] ?? {};
    const empty = e.hubs === 0 && e.caches === 0 && e.dead === 0 && e.counted === 0;
    this.note(`scrub (${why}): ${empty ? "the instance's G1 database is empty and its counters are 0" : "NOT EMPTY"}`);
    if (!empty) throw new Error("the scrub left rows or counters behind");
  }
  /**
   * A scrub that never throws and does nothing unless the run is armed. It
   * retries three times, 10 to 15 s apart. When all three fail, a narrow delete
   * (the operator's /24 and every unchecked pending row, the rows a cron run
   * would dial) is tried alone; either way the failure is loud, remembered and
   * stops everything else.
   */
  safeScrub(why) {
    if (this.dry || !this.armed) return true;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.scrub(why);
        return true;
      } catch (e) {
        this.diag(`scrub (${why}) attempt ${attempt} of 3 failed: ${e.message}`);
        if (attempt < 3) sleepSync(this.retryDelay());
      }
    }
    let narrow = "the narrow delete failed too";
    try {
      this.sql([F.narrowDelete(this.opKnown ? this.op : null)]);
      narrow = "only the narrow delete (the operator's /24 and unchecked pending rows) ran";
    } catch {
      /* said above */
    }
    this.scrubFailed = true;
    this.fatal = true;
    const tick = nextTick(Date.now());
    const msg = `THE SCRUB FAILED (${why}); ${narrow}; the next G1 cron tick is at ${iso(tick)}`;
    console.error(`\n*** g1-drill: ${msg}\n*** Fixture rows may remain in the instance's G1 database, some of them dialable by its cron.\n*** Run scripts/teardown.sh ${this.target.instance} now, or clear the database by hand.\n`);
    this.report.push(`*** ${msg}; run scripts/teardown.sh ${this.target.instance}`);
    return false;
  }
  /**
   * A normal scrub (after a case, at the start, at the end): scheduled like any
   * other call, clear of the hour boundaries and of a cron run. The emergency
   * scrub (an error, a signal, an exit, finalCleanup) never waits, and neither
   * does the scrub of a case whose sensitive interval is still open: its rows
   * must go before the next tick whatever that costs.
   */
  async scrubScheduled(why) {
    this.scrubOk = true;
    if (this.dry || !this.armed || this.scrubFailed) return true;
    let fatal = null;
    if (!(this.cur?.sensitiveFrom && this.cur.sensitiveTo === null)) {
      try {
        await this.ready();
      } catch (e) {
        this.diag(`the scrub (${why}) goes ahead without scheduling room: ${e.message}`);
        if (e instanceof FatalRun) fatal = e;
      }
    }
    this.scrubOk = this.safeScrub(why);
    // The emergency cleanup has run; the condition that made scheduling impossible still ends the run.
    if (fatal) {
      this.fatal = true;
      throw fatal;
    }
    return this.scrubOk;
  }
  /** The cleanup of an ending run: one verified scrub if armed, then disarmed for good. */
  finalCleanup(why) {
    if (this.armed && !this.scrubFailed) this.safeScrub(why);
    this.disarm();
  }

  // ------------------------------------------------------------- tail
  assertTail() {
    if (this.dry) return;
    if (!this.tail) throw new FatalRun("there is no tail: nothing can be observed");
    if (this.tail.failure) throw new FatalRun(`the tail's reader failed (${safeText(this.tail.failure.message, 120)}): the run stops, with cleanup`);
    if (this.tail.problems.length) throw new FatalRun(`the tail stream is unreliable (${this.tail.problems.join("; ")}): the run stops, with cleanup`);
    if (this.tail.exited && !this.tail.stoppedAt) throw new FatalRun("the tail ended: nothing more can be observed, so the run stops (with cleanup)");
    if (this.tail.broken) throw new FatalRun(`the tail failed (${safeText(this.tail.failedAt?.why ?? "unknown", 120)}): the run stops, with cleanup`);
    this.assertCronDeadlines();
  }
  sleepUntil(ms) {
    const d = ms - Date.now();
    return d > 0 ? sleep(d) : Promise.resolve();
  }

  // ------------------------------------------------------------- timing
  /** Wait for the cron tick's run to show up in the tail (or time out), then a moment. */
  async afterTick(tick) {
    await this.tail.until(() => (this.assertCronDeadlines(), this.cronSummarised(tick)), this.cronDeadline(tick) - Date.now() + 1);
    this.assertTail();
    this.requireCron(tick);
    await sleep(3000);
  }
  /**
   * Wait until `n` measured updates, the checks after them and the cleanup fit
   * between now and the next cron tick (and clear of the hour boundaries): a
   * case whose state a run would consume (pending fillers, an admitted host)
   * starts right after a run and ends before the next tick. A seconds count,
   * not a minute grid.
   */
  async fit(n, why) {
    this.say(`  WAIT until ${n} measured update${n === 1 ? "" : "s"} fit before the next cron tick (${why})`);
    if (this.dry) return;
    for (;;) {
      this.assertTail();
      const now = Date.now();
      const need = Math.max(0, this.lastSend + MIN_GAP - now) + n * MIN_GAP + TAIL_ROOM;
      const start = this.earliest(now, need, OP_SPAN);
      if (start > now + 50) { await sleep(Math.min(start - now, 2000)); continue; }
      const tick = nextTick(now);
      if (now + need <= tick) return;
      this.note(`not enough room before the tick at ${iso(tick)}: waiting for it and its run`);
      await this.afterTick(tick);
    }
  }
  /**
   * The state a cron run would consume starts here: from now to the end of
   * the case (cleanup included) no G1 cron run may have been going on. The
   * interval starts after fit() has finished waiting, right before the
   * fixtures are loaded; the check matches runs by their scheduled time.
   */
  beginSensitive() {
    this.say("  SENSITIVE from here until the state is verified gone: no cron_g1 run may be going on");
    if (this.dry) return;
    this.cur.sensitiveFrom = Date.now();
    this.cur.sensitiveTo = null;
  }
  /** The state a run would consume is verifiably gone: the sensitive interval ends here, not at the end of the case. */
  endSensitive() {
    this.say("  SENSITIVE ends: the rows a cron run would dial are verified deleted");
    if (this.dry || this.cur.sensitiveFrom === null) return;
    this.cur.sensitiveTo = Date.now();
  }
  /** The cron_g1 events whose run overlapped [from, to], or whose scheduled tick lies in it. */
  cronsIn(from, to) {
    return this.cronEvents().filter((e) => (e.tick !== null && e.tick >= from && e.tick <= to) || (e.start <= to && e.end >= from));
  }
  /** Wait for the next cron run to finish, so the fixture is loaded right after one. */
  async syncToCron() {
    this.say("  WAIT for a cron_g1 run to finish, so the fixture is loaded right after one (the next is 10 minutes away)");
    if (this.dry) return;
    this.assertTail();
    const last = this.tail.cronEvents().at(-1);
    if (last && Date.now() - last.end < 3 * MINUTE && nextTick(Date.now()) - Date.now() > 6 * MINUTE) {
      this.note("a run ended less than 3 minutes ago and the next tick is more than 6 minutes away: loading now");
      return;
    }
    const tick = nextTick(Date.now());
    await this.afterTick(tick);
    if (!this.tail.cronEvents().some((e) => e.tick === tick)) throw new Error(`no cron_g1 run for the tick at ${iso(tick)} (is the G1 schedule deployed? is the tail attached?)`);
  }
  /**
   * Wait for the next tick's run: matched by its scheduled time (the tick
   * after the fixture was ready), a successful cron_g1 summary, the only one
   * for that tick. Registers the run as a measured operation: its eviction
   * statement (`statement: "evict"`) is judged beside the allowance and the
   * local figure; a run with no `statement` is only recorded.
   */
  async waitCron(label, { key, statement = null, allow = null, repairs = null } = {}) {
    this.say(`  WAIT for the next cron_g1 run: ${label}`);
    if (this.dry) return null;
    this.assertTail();
    const ready = Date.now();
    let tick = nextTick(ready);
    if (tick - ready < 5000) {
      // A tick this close ran (or is running) on the fixture just loaded: the case cannot say what it did.
      if (this.cur?.sensitiveFrom != null && this.cur.sensitiveTo === null) throw new Error(`the tick at ${iso(tick)} is less than 5 s away and the fixture is loaded: it may have been consumed by that run, so the case ends`);
      tick = nextTick(tick);
    }
    await this.tail.until(() => (this.assertCronDeadlines(), this.cronSummarised(tick)), this.cronDeadline(tick) - Date.now() + 1);
    this.assertTail();
    this.requireCron(tick);
    const found = this.tail.cronEvents().find((e) => e.tick === tick) ?? null;
    this.check(found !== null, `${label}: a cron_g1 run was observed for the tick at ${iso(tick)} (matched by its scheduled time)`);
    if (!found) return null;
    await sleep(4000);
    const same = this.tail.cronEvents().filter((e) => e.tick === tick);
    this.check(same.length === 1, `${label}: exactly one run for that tick (${same.length})`);
    this.check(found.ok, `${label}: the run is a successful summary${found.ok ? "" : ` (${found.why})`}`);
    this.ops.push({ case: this.cur.name, label, kind: "cron", key, statement, allow: this.gate(key, allow), adr: allow && allow !== "local" ? allow : null, scheduled: tick, t: found.start, repairs });
    if (found.line) this.note(`${label}: started ${iso(found.start)}, ${found.line.ms} ms; picked ${found.line.picked}, dead ${found.line.dead}, evicted ${found.line.evicted}, subrequests ${found.line.subrequests}`);
    return found.ok ? found : null;
  }
  /** Wait until two successful runs on consecutive ticks (10 minutes apart) have been observed; the pair or null. */
  async cronConsecutive() {
    this.say("  WAIT until two cron_g1 runs on consecutive ticks have been observed as successful");
    if (this.dry) return null;
    this.assertTail();
    const find = () => {
      const ok = this.tail.cronRuns().sort((a, b) => a.tick - b.tick);
      for (let i = 0; i + 1 < ok.length; i++) if (ok[i + 1].tick - ok[i].tick === 10 * MINUTE) return [ok[i], ok[i + 1]];
      return null;
    };
    const pair = await this.tail.until(() => (this.assertCronDeadlines(), find()), 25 * MINUTE);
    this.assertTail();
    return pair;
  }

  /** The gate an operation is compared with: ADR-0028's allowance (an object), or "local": the local figure. */
  gate(key, allow) {
    const local = (key && this.figures[key]) || null;
    return allow === "local" ? (local ? { reads: local.reads, writes: local.writes } : null) : (allow ?? null);
  }

  // ------------------------------------------------------------ updates
  /**
   * One update from the operator's address, at least 61 s after the previous
   * one, clear of the hour boundaries and of a cron run. The Worker's own
   * request line is its witness: one line carrying this run's nonce, vendor,
   * network and kind, with the label `expect` and outcome ok, from an
   * invocation that did not fail. A rate-limited reply (kind limited) is a
   * pacing bug, not a result. A label other than the expected one in a case that
   * does not expect an admission removes anything the operator's address may
   * have added right after the update, before anything else. The statements the
   * deployed D1 reported for it are judged when the run ends (finalizeOps).
   */
  async update(label, { url, noHost = false, expect, admits = false, key, allow, sensitive = false } = {}) {
    const version = this.tail ? this.tail.version(++this.seq) : `dry${String(++this.seq).padStart(3, "0")}`;
    const query = `client=${VENDOR}&version=${version}&net=gnutella${noHost ? "" : `&ip=${this.op.ip}:6346`}${url ? `&url=${encodeURIComponent(url)}` : ""}`;
    this.say(`  UPDATE from the operator's address: ${label} (${noHost ? "url only" : "host"}${url ? " + url" : ""})`);
    if (this.dry) { this.say(`  EXPECT update label ${expect} with outcome ok, one correlated line, and the deployed statements beside the local figure`); return { label: null, line: null }; }
    for (;;) {
      await this.ready(OP_SPAN, this.lastSend + MIN_GAP);
      if (noHost) break;
      // An update that carries an address may leave a row a run would dial: it goes out only with room for the checks and the cleanup before the next tick.
      const now = Date.now();
      if (now + TAIL_ROOM <= nextTick(now)) break;
      if (sensitive) throw new Error(`no room for ${label} before the next cron tick (the case's state would be consumed): ending the case`);
      this.note(`not enough room before the tick at ${iso(nextTick(now))} for an update carrying an address: waiting for it and its run`);
      await this.afterTick(nextTick(now));
    }
    const start = Date.now();
    this.lastSend = start;
    let res;
    try {
      res = this.curl(`${this.target.canonicalUrl}?${query}`);
    } catch (e) {
      this.activity.push([start, Date.now()]);
      throw e;
    }
    const { line, count } = await this.tail.request(version, ["update", "limited"], 45_000);
    this.activity.push([start, Date.now()]);
    this.assertTail();
    if (line?.kind === "limited" || line?.outcome === "rate_limited") throw new Error(`the update was rate limited: a pacing bug, not a result (${label})`);
    const ok = res.status === 200 && /^I\|update\|OK\r?$/m.test(res.body);
    this.check(ok, `reply HTTP ${res.status}, ${ok ? "I|update|OK" : "unexpected body"}`);
    if (!line) this.check(false, "no request line for this update in the tail within 45 s");
    else {
      this.check(count === 1, `exactly one request line matches this update (vendor, network, kind, nonce): ${count}`);
      this.check(line.invocation === "ok" && line.threw === false, `the invocation succeeded (outcome ${line.invocation ?? "?"}, exceptions ${line.threw === false ? "none" : "?"})`);
    }
    this.note(`${label}: update label ${line?.update ?? "(not observed)"}, outcome ${line?.outcome ?? "-"}, sent ${iso(start)}`);
    const got = line?.update ?? null;
    const labelOk = line?.outcome === "ok" && got === expect;
    this.check(labelOk, `update label ${got ?? "(not observed)"}, outcome ${line?.outcome ?? "-"} (expected ${expect}, outcome ok)`);
    this.ops.push({ case: this.cur.name, label, kind: "request", key, allow: this.gate(key, allow), adr: allow && allow !== "local" ? allow : null, expect, expectWrites: admits ? "some" : "none", version, t: start });
    if (!labelOk && !admits) {
      this.note("unexpected outcome: the operator's address may have added rows; removing them before anything else");
      await this.exec("remove the operator's rows and the drill's URLs", F.cleanOperator(this.op, this.zone));
    }
    return { label: got, line };
  }

  // ------------------------------------------------------------- cases
  async runCase(c) {
    const cur = { name: c.name, evidence: [], checks: [], skip: null, error: null, start: Date.now(), sensitiveFrom: null, sensitiveTo: null };
    this.cur = cur;
    this.say(`\n=== ${c.name}: ${c.summary}`);
    this.say(`  start ${iso(cur.start)}`);
    try {
      this.assertTail();
      await c.run(this);
    } catch (e) {
      cur.error = e.message;
      this.say(`  ERROR ${e.message}`);
      if (e instanceof FatalRun) this.fatal = true;
    } finally {
      this.say("  cleanup");
      try {
        if (!(await this.scrubScheduled(`after ${c.name}`))) this.fatal = true;
      } catch (e) {
        if (!(e instanceof FatalRun)) throw e;
        this.fatal = true;
        cur.error ??= e.message;
        this.say(`  ERROR ${e.message}`);
      }
    }
    cur.end = Date.now();
    if (!this.dry && cur.sensitiveFrom !== null && !cur.skip) this.sensitiveCheck(cur);
    cur.status = this.dry ? "dry" : cur.error ? "ERROR" : cur.skip ? "SKIP" : cur.checks.includes(false) ? "FAIL" : cur.checks.length === 0 ? "ERROR" : "PASS";
    this.say(`  end ${iso(cur.end)}  ->  ${c.name}: ${this.dry ? "(dry run)" : cur.status}`);
    this.cases.push({ name: c.name, status: cur.status, start: cur.start, end: cur.end, sensitiveFrom: cur.sensitiveFrom, sensitiveTo: cur.sensitiveTo });
    this.cur = null;
    return cur.status;
  }
  /** No cron_g1 run may overlap a case's sensitive interval (its state would have been consumed or dialled). */
  sensitiveCheck(cur) {
    const bad = this.cronsIn(cur.sensitiveFrom, cur.sensitiveTo ?? cur.end);
    this.check(bad.length === 0, `no cron_g1 run overlapped the sensitive interval from fixture loading to the verified deletion (${bad.length})`);
  }

  /** One measured operation's verdict, from what the tail saw. */
  judge(op) {
    const local = (op.key && this.figures[op.key]) || null;
    const inconclusive = (why) => ({ status: "INCONCLUSIVE", why, statements: [], localStatements: null, deployed: null, diffs: [] });
    if (op.kind === "request") {
      const lines = [];
      for (const r of this.tail.records) for (const m of r.messages) if (m.outcome !== undefined && m.version === op.version && m.kind !== undefined) lines.push({ r, m });
      if (lines.length !== 1) return inconclusive(`${lines.length} request lines carry this update's nonce`);
      const { r, m } = lines[0];
      if (r.marker !== "fetch") return inconclusive("the invocation carries no fetch marker of the meter entry");
      if (r.badMeter) return inconclusive("the invocation carries a malformed or rejected meter line");
      if (r.outcome !== "ok" || r.exceptions !== false) return inconclusive("the invocation failed");
      if (m.kind !== "update" || m.outcome !== "ok" || m.update !== op.expect) return inconclusive(`the request line is not an ok update labelled ${op.expect}`);
      return V.assessRequest(op, r.statements, local);
    }
    const ev = this.tail.cronEvents().filter((e) => e.tick === op.scheduled);
    if (ev.length !== 1) return inconclusive(`${ev.length} runs for this tick`);
    if (!ev[0].ok) return inconclusive(`the run is not a successful summary (${ev[0].why})`);
    if (ev[0].marker !== "scheduled") return inconclusive("the invocation carries no scheduled marker of the meter entry");
    if (ev[0].badMeter) return inconclusive("the invocation carries a malformed or rejected meter line");
    if (op.statement === "evict") return V.assessCron(op, ev[0].statements, local, this.named.evict, ev[0].line?.evicted);
    if (op.statement === "recount") return V.assessRecount(ev[0].statements, local, this.named.reconcile_g1, op.repairs ?? null);
    return { status: "RECORDED", deployed: null, statements: ev[0].statements, localStatements: null, diffs: [], why: null };
  }

  /**
   * The verdict of every measured operation, from what the tail saw (judged
   * once, when the run's evidence is settled): the deployed statements and their
   * meta, statement by statement, against the local figure and the allowance.
   * An operation that fails makes its case a FAIL; one that cannot be judged
   * makes it INCONCLUSIVE. The cron-overlap and sensitive-interval checks are
   * made again on the final set of events.
   */
  finalizeOps() {
    if (this.finalized || this.dry || !this.tail) return;
    this.finalized = true;
    for (const op of this.ops) {
      op.verdict = this.judge(op);
      const c = this.cases.find((x) => x.name === op.case);
      if (c && op.verdict.status === "FAIL") c.status = "FAIL";
      if (c && op.verdict.status === "INCONCLUSIVE" && c.status === "PASS") c.status = "INCONCLUSIVE";
    }
    this.say("\n=== deployed statements: the rows D1 itself reported to the deployed Worker, statement by statement, beside the local figure and the ADR's allowance");
    for (const op of this.ops) {
      const v = op.verdict;
      this.say(`  ${v.status.padEnd(12)} ${op.case} / ${op.label}  [${op.kind}]`);
      this.note(`  deployed ${fig(v.deployed)} | local ${fig((op.key && this.figures[op.key]) || null)} | ADR ${fig(op.adr)} | gate ${fig(op.allow)}${v.why ? ` | ${v.why}` : ""}`);
      for (const s of (v.statements ?? []).slice(0, 12)) {
        const l = (v.localStatements ?? []).find((x) => x.db === s.db && x.sql === s.sql);
        this.note(`    ${s.db} ${String(s.n).padStart(3)} x ${s.r}r/${s.w}w  ${short(s.sql)}${l ? `   (local ${l.n} x ${l.r}r/${l.w}w)` : ""}`);
      }
      if (v.status === "EXCEEDS") this.note("  a figure exceeds its allowance: recompute the estimates before the switch (ADR-0028, gate 2)");
    }
    const overlap = this.cases.find((c) => c.name === "cron-overlap");
    if (overlap?.status === "PASS") {
      const problems = V.cronProblems(this.cronEvents());
      if (problems.length) {
        this.note(`cron-overlap: the final set of events shows ${problems.join("; ")}: the case is a FAIL`);
        overlap.status = "FAIL";
      }
    }
    for (const c of this.cases) {
      if (c.sensitiveFrom === null || c.status !== "PASS") continue;
      if (this.cronsIn(c.sensitiveFrom, c.sensitiveTo ?? c.end).length) {
        this.note(`${c.name}: a cron_g1 run overlapped its sensitive interval (seen late): the case is a FAIL`);
        c.status = "FAIL";
      }
    }
  }
  /** Whether the operations' evidence is complete and clean: no FAIL, no INCONCLUSIVE. EXCEEDS and DIFFERS are recorded outcomes. */
  opsOk() {
    return this.ops.every((o) => o.verdict && !["FAIL", "INCONCLUSIVE"].includes(o.verdict.status));
  }

  // ------------------------------------------------------ the window

  /** Wait, with the tail watched, until `ms`. */
  async holdUntil(ms) {
    for (;;) {
      this.assertTail();
      const d = ms - Date.now();
      if (d <= 0) return;
      await sleep(Math.min(d, 2000));
    }
  }
  /**
   * The reconciliation window opens before the first case, at the first hour
   * boundary QUIET after everything the drill has done so far (the proof, the
   * start scrub); the first case starts QUIET after it. Nothing of the drill's
   * runs while the boundary is waited for.
   */
  async openWindow() {
    this.say("\nreconciliation window: opening it at the next quiet hour boundary, before the first case");
    if (this.dry) return;
    const lastEnd = Math.max(Date.now(), ...this.activity.map((a) => a[1]));
    const from = nextHour(lastEnd + QUIET);
    this.window = { from, to: null };
    this.say(`the window opens at ${iso(from)}: waiting for it, with nothing of the drill's running (the first case starts ${QUIET / MINUTE} minutes after it)`);
    await this.holdUntil(from + QUIET);
  }
  /**
   * After the final cleanup: the window closes at the first hour boundary QUIET
   * after the last thing the drill did, and the tail is held, passive, until it
   * has delivered SETTLE past it. A tail that fails during the hold ends it: the
   * failure is kept, and billing is INCONCLUSIVE.
   */
  async closeWindow() {
    if (this.dry || !this.tail) return;
    if (!this.window) {
      this.say("\nno reconciliation window was opened");
      if (!this.tail.broken) await sleep(SETTLE);
      return;
    }
    const lastEnd = Math.max(Date.now(), ...this.activity.map((a) => a[1]));
    this.window.to = nextHour(lastEnd + QUIET);
    this.say(`\nthe window closes at ${iso(this.window.to)}: holding the tail, with nothing of the drill's running, until ${iso(this.window.to + SETTLE)}`);
    while (Date.now() < this.window.to + SETTLE + 1000 && !this.tail.broken && !this.interrupted) {
      // The run is over and disarmed: a tick that misses its deadline now is not a stop but a recorded reliability failure, which makes the evidence incomplete.
      const why = this.cronOverdue();
      if (why) this.tail.fail(why);
      else await sleep(2000);
    }
    // A timer that overshot the loop's end (a suspended machine, a stalled process) must not skip the last check.
    const final = this.tail.broken ? null : this.cronOverdue();
    if (final) this.tail.fail(final);
    this.holdDone = !this.tail.broken && !this.interrupted && Date.now() >= this.window.to + SETTLE;
    this.say(this.tail.broken ? `the tail failed during the hold (${this.tail.failedAt?.why ?? "unknown"}): the evidence is not complete` : `reconciliation window: whole UTC hours ${iso(this.window.from)} to ${iso(this.window.to)}`);
  }

  /** What the run observed, as persisted: the reconciliation and the later billing and switch-off steps read it back. */
  observations() {
    // `recv`: when the drill received the first valid summary line of that run (null when it has none): the deadlines are validated on it.
    const crons = this.tail ? this.tail.cronEvents().map((e) => ({ scheduled: e.scheduled, tick: e.tick, start: e.start, end: e.end, outcome: e.outcome, exceptions: e.exceptions, ok: e.ok, recv: hasSummary(e) && Number.isFinite(e.recv) ? e.recv : null })) : [];
    const ops = this.ops.map((o) => ({ case: o.case, label: o.label, kind: o.kind, key: o.key, t: o.t, allow: o.allow, adr: o.adr, verdict: o.verdict ?? null }));
    const stopped = this.tail?.stoppedAt ?? null;
    // The drained evidence is judged once more, to the stop: a summary that came in the drain, or never, is a failure of the evidence whatever the closing hold saw.
    const overdue = stopped !== null && !this.tail.failedAt ? this.cronOverdue(stopped, stopped) : null;
    const reliability = this.tail?.failedAt ?? (overdue ? { at: stopped, why: overdue } : null);
    const ticks = requiredTicks(this.tailReady, stopped);
    // Complete only on observed evidence: the closing hold ran to its end, the tail was healthy from its proof to its drained stop, and the stop came after the window's close and SETTLE.
    const covered = this.window?.to != null && this.tailReady !== null && this.holdDone === true && !this.interrupted && stopped !== null && stopped >= this.window.to + SETTLE && this.tail?.closed === true;
    return {
      version: 7, fingerprint: this.fingerprint, skewMs: this.skew, tailProblems: this.tail?.problems ?? [], reliability, tailReady: this.tailReady, tailStopped: stopped, holdDone: this.holdDone, interrupted: this.interrupted,
      tailClosed: this.tail?.closed ?? false, window: this.window, ticks, hours: this.tail?.hours ?? {}, cli: this.cli, activity: this.activity, cases: this.cases, ops, crons,
      cleanup: { final: this.cleanupOk, scrubFailed: this.scrubFailed },
      complete: this.cleanupOk && !this.scrubFailed && !this.fatal && covered && reliability === null,
    };
  }

  /** The run's evidence, written once: the operations judged once, then observations.json and report.md (never overwritten). */
  finishRun() {
    if (this.runFlushed || this.dry) return;
    this.finalizeOps();
    this.final = this.observations();
    if (!this.outDir) return;
    this.runFlushed = true;
    this.write("observations.json", this.mask(JSON.stringify(this.final, null, 1)));
    this.segment("report.md");
  }
}

// ----------------------------------------------------------------- billing

/** The bytes of the run's observations: a billing attempt is about exactly these. */
const observationsFile = (run) => join(run.outDir, "observations.json");
const digestOf = (run) => {
  try {
    return sha256(readFileSync(observationsFile(run)));
  } catch {
    return null;
  }
};

/** The reconciliation: once per run, retryable apart from the cases, whole UTC hours of the instance's two databases. */
export async function billing(run) {
  const c = { name: "billing", evidence: [], checks: [], skip: null, start: Date.now() };
  run.cur = c;
  run.say("\n=== billing: the hourly totals Cloudflare bills for the instance's databases, reconciled hour by hour with every statement the drill saw in the window");
  if (run.dry) {
    run.say(`  QUERY ${B.DATASET} (rowsRead, rowsWritten, readQueries, writeQueries by datetimeHour and databaseId) for the window's whole hours, twice, some minutes apart`);
    run.say("  the G1 database is the gate: each hour's billed statement count must equal the summed meta of the tail and of the drill's own d1 calls, its rows up to 1% (the delta shown); the instance's other database is shown");
    run.cur = null;
    return "dry";
  }
  const attempt = stamp();
  const name = `billing-${attempt}.json`;
  let status = "ERROR";
  let result = null;
  let digest = null;
  try {
    run.reserve(name);
    digest = digestOf(run);
    if (digest === null) throw new Error("the report directory has no observations.json to reconcile");
    const obs = JSON.parse(readFileSync(observationsFile(run), "utf8"));
    const window = obs.window;
    if (obs.complete !== true) {
      result = { status: "INCONCLUSIVE", why: "the run did not complete: the final cleanup, the window or the tail's reliability is missing from its observations", hours: [], dbs: {} };
    } else {
      const lag = Number(run.opts["billing-lag"]) * MINUTE;
      const stable = Number(run.opts["stable-wait"]) * MINUTE;
      const wait = window.to + SETTLE + lag - Date.now();
      if (wait > 0) { run.note(`analytics lag: waiting ${Math.ceil(wait / MINUTE)} min after the window's last hour`); await sleep(wait); }
      const token = B.readToken(process.env, run.target);
      const account = await B.accountId(token, process.env);
      const gql = (query, variables) => B.api(token, "/graphql", { query, variables: variables ?? { a: account } });
      // A schema that could not be read is not a schema without sampleInterval: it is INCONCLUSIVE, with its error codes only.
      let found = null;
      let problem = null;
      try {
        found = await B.discover((q) => gql(q, {}), B.DATASET);
        problem = B.schemaProblem(found);
      } catch (e) {
        problem = `the schema could not be read (${safeText(e.message, 200)})`;
      }
      if (problem) result = { status: "INCONCLUSIVE", why: `the analytics schema cannot give hourly figures: ${problem}`, hours: [], dbs: {} };
      else {
        const sampling = found.avgs.includes("sampleInterval");
        if (!sampling) run.note("the analytics offers no sampleInterval: sampling cannot be excluded by it");
        const ids = { DB: run.target.databaseId, G1_DB: run.target.g1DatabaseId };
        const read = () => B.fetchHours(gql, found, [ids.DB, ids.G1_DB], window.from, window.to);
        const deadline = Date.now() + 25 * MINUTE;
        let again = await read();
        for (;;) {
          const rows = again;
          run.note(`two readings ${Math.round(stable / MINUTE)} min apart must be equal: waiting`);
          await sleep(stable);
          again = await read();
          result = B.reconcile({ obs, window, rows, again, ids, sampling });
          if (!result.why?.startsWith("two readings") || Date.now() + stable > deadline) break;
        }
      }
    }
    status = result.status;
    run.say(`  window: whole UTC hours ${iso(window?.from)} to ${iso(window?.to)}`);
    for (const [binding, d] of Object.entries(result.dbs)) {
      const f = (x) => `${x.queries} statements, ${x.reads} read, ${x.writes} written`;
      run.say(`  ${binding === "G1_DB" ? "gate" : "info"} ${binding.padEnd(6)} ${d.status.padEnd(6)} observed ${f(d.observed)} | billed ${f(d.billed)} | delta ${d.delta.queries}/${d.delta.reads}/${d.delta.writes}${d.why ? ` | ${d.why}` : ""}`);
    }
    if (result.g2Stable !== undefined || result.badG2 !== undefined) run.say(`  info DB: its two readings ${result.g2Stable === false ? "differ (UNSTABLE)" : result.g2Stable === true ? "are equal" : "were not compared"}; malformed meter statements on it: ${result.badG2 ?? "-"}. Informational only: it never decides the gate`);
    for (const h of result.hours) run.note(`${iso(h.hour)} ${h.binding}: ${h.status}, observed ${h.observed.queries} statements ${h.observed.reads}r/${h.observed.writes}w, billed ${h.billed.queries} statements ${h.billed.reads}r/${h.billed.writes}w`);
    const inside = obs.ops.filter((o) => window && o.t >= window.from && o.t < window.to).length;
    run.note(`${inside} of ${obs.ops.length} measured operations fall inside the window; each is also judged by its own meta`);
    if (result.sampling !== undefined) {
      run.say(`  sampling, schema: the analytics ${result.sampling ? "offers" : "does not offer"} sampleInterval`);
      run.say(`  sampling, readings: ${!result.sampling ? "nothing to validate: exact agreement of the statement counts without sampling metadata is the evidence threshold the owner accepted, not a proof (docs/operations.md)" : result.samplingChecked ? "every group of both readings of the gate database carried sampleInterval 1" : "not validated (see the result)"}`);
    }
    if (result.why) run.say(`  ${status}: ${result.why}`);
    if (status === "OPEN") run.note("billed rows differ from the observed meta by more than 1% in an hour: the gate stays open until the difference is explained");
    run.check(status === "PASS", `every hour's billed statements equal the deployed D1's own meta and its rows agree${result.gate === "WITHIN" ? " (within 1%, the delta shown)" : ""} (${status})`);
  } catch (e) {
    run.say(`  ERROR ${safeText(e.message, 300)}`);
    status = "ERROR";
  }
  try {
    if (run.outDir) run.write(name, run.mask(JSON.stringify({ attempt, fingerprint: run.fingerprint, observations: digest, status, result }, null, 1)));
  } catch (e) { run.say(`  ERROR could not write the billing file: ${safeText(e.message, 200)}`); status = "ERROR"; }
  run.say(`  billing: ${status}`);
  run.billingStatus = status;
  run.cases.push({ name: "billing", status, start: c.start, end: Date.now() });
  run.cur = null;
  run.segment(`billing-${attempt}.md`);
  return status;
}

/**
 * Whether the latest billing attempt of this report directory is a PASS for
 * this very target and for exactly these observations (their digest), and those
 * observations are version 7, complete and pass the observation validation: an
 * earlier PASS never stands in for a later attempt that was not.
 */
export function billingPassed(run) {
  if (!run.outDir || !existsSync(run.outDir)) return false;
  const digest = digestOf(run);
  const files = readdirSync(run.outDir).filter((f) => /^billing-.*\.json$/.test(f)).sort();
  if (digest === null || files.length === 0) return false;
  try {
    const b = JSON.parse(readFileSync(join(run.outDir, files.at(-1)), "utf8"));
    if (!(b.status === "PASS" && b.fingerprint === run.fingerprint && b.observations === digest)) return false;
    // The observations themselves must be of this format, complete and valid: a PASS recorded against an older format or an incomplete run authorises nothing.
    const obs = JSON.parse(readFileSync(observationsFile(run), "utf8"));
    return obs.version === 7 && obs.complete === true && B.observationProblems(obs).length === 0;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------- switch-off

async function switchOff(run, env) {
  const c = { name: "switch-off", evidence: [], checks: [], skip: null, start: Date.now(), inconclusive: null };
  run.cur = c;
  run.say("\n=== switch-off: redeploy without GWC_G1_DATABASE_ID (and without the meter entry), time until the G1 schedule is gone");
  run.note("Observed with Cloudflare's own list of the Worker's schedules (GET .../schedules, polled every 5 s), then with a fresh tail started after deploy.sh exits and proven by a correlated request: the exact G2 schedule (*/10 * * * *) must run with a valid summary after the removal and no cron_g1 run may appear. The schedules are asked again at the end, and the tail and the absence of G1 runs are checked once more after that. Billing runs before this, and switch-off refuses without a billing PASS for this target and these observations (--force-switch-off overrides).");
  if (run.dry) { run.say("  RUN scripts/deploy.sh with GWC_INSTANCE, GWC_CANONICAL_URL, GWC_PRODUCTION_URL, no GWC_G1_DATABASE_ID, no GWC_METER, GWC_SKIP_SMOKE=1, holding no lock"); run.cur = null; return "dry"; }
  let status = "ERROR";
  let tail2 = null;
  let child = null;
  const attempt = stamp();
  try {
    run.reserve(`switch-off-${attempt}.md`);
    if (!billingPassed(run) && !run.opts["force-switch-off"]) {
      throw new Error("the latest billing attempt is not a PASS for this target and these observations: switch-off removes the G1 binding that billing needs. Run billing first, or give --force-switch-off");
    }
    const token = B.readToken(env, run.target);
    const account = await B.accountId(token, env);
    const before = await B.schedules(token, account, run.target.worker);
    run.check(before.includes(G1_CRON), "the G1 schedule is present before the redeploy");
    run.check(before.includes(G2_CRON), "the G2 schedule is present before the redeploy");
    if (!before.includes(G1_CRON)) throw new Error("the G1 schedule is not there to remove");
    run.tail?.stop();
    const denv = { ...env, GWC_INSTANCE: run.target.instance, GWC_CANONICAL_URL: run.target.canonicalUrl, GWC_PRODUCTION_URL: run.target.productionUrl, GWC_SKIP_SMOKE: "1" };
    for (const k of ["GWC_G1_DATABASE_ID", "GWC_ADVERTISE", "GWC_METER"]) delete denv[k];
    run.releaseLock(); // deploy.sh takes the same lock
    const t0 = Date.now();
    child = spawn("bash", ["scripts/deploy.sh"], { cwd: root, env: denv, stdio: ["ignore", "ignore", "ignore"] });
    let exit = null;
    child.on("exit", (code) => (exit = code ?? 1));
    child.on("error", () => (exit = 1));
    let gone = null;
    while ((gone === null || exit === null) && Date.now() - t0 < 20 * MINUTE) {
      await sleep(5000);
      if (gone === null) {
        try { if (!(await B.schedules(token, account, run.target.worker)).includes(G1_CRON)) gone = Date.now(); } catch { /* keep polling */ }
      }
      if (exit !== null && exit !== 0) throw new Error(`deploy.sh failed (exit ${exit})`);
    }
    if (exit === null) child.kill("SIGTERM");
    run.check(exit === 0, `deploy.sh exited successfully (${exit ?? "still running: stopped"})`);
    run.check(gone !== null, "the G1 schedule disappeared from Cloudflare's list");
    if (exit === 0 && gone !== null) {
      run.note(`redeploy started ${iso(t0)}; schedule gone at ${iso(gone)} (${Math.round((gone - t0) / 1000)} s after the start)`);
      // A fresh tail, started now that the deploy is over: the old one may have missed the swap. It must be shown to see a correlated request before the ticks it must see are chosen.
      const target2 = revalidateWithoutG1(run.target);
      tail2 = new Tail(target2, join(run.outDir, `tail-switch-${attempt}.ndjson`));
      tail2.start();
      let provenAt = null;
      for (let i = 0; i < 4 && provenAt === null && !tail2.broken; i++) {
        const version = tail2.version(950 + i);
        run.curl(`${run.target.canonicalUrl}?ping=1&client=${VENDOR}&version=${version}`);
        const { line, count } = await tail2.request(version, null, 40_000, { any: true });
        if (line && count === 1 && line.invocation === "ok" && line.threw === false && !tail2.broken) provenAt = Date.now();
        else await sleep(25_000);
      }
      run.check(provenAt !== null, "the fresh tail saw a correlated request once, before the observation began");
      if (provenAt === null) throw new Error("the fresh tail could not be proven: no claim about the schedule can rest on it");
      const tick = nextTick(Math.max(gone, provenAt));
      const g2tick = (() => { let t = provenAt; for (;;) { t = Math.floor(t / MINUTE) * MINUTE + MINUTE; if (new Date(t).getUTCMinutes() % 10 === 0) return t; } })();
      const g2 = await tail2.until(() => tail2.g2Runs().find((r) => r.scheduled !== null && r.scheduled >= g2tick) ?? null, g2tick - Date.now() + 3 * MINUTE);
      if (!tail2.broken) run.check(g2 !== null, `the exact G2 schedule (${G2_CRON}) ran with a valid summary (invocation ok, verification not failed) after the removal (tick at ${iso(g2tick)})`);
      // Also let the G1 tick that would have fired pass, its run's span end and the stream settle, if that comes after the G2 evidence is in: the drill's own bound for a G1 run to appear.
      const observeTo = tick + RUN_SPAN + SETTLE;
      if (observeTo > Date.now()) await tail2.until(() => Date.now() > observeTo, observeTo - Date.now() + 5000);
      const again = await B.schedules(token, account, run.target.worker);
      run.check(!again.includes(G1_CRON) && again.includes(G2_CRON), "after the observation the schedules are asked again: the G1 schedule is gone and the G2 schedule is still there");
      await sleep(5000); // what the stream still held when the last call returned
      await tail2.stopAndDrain(); // then the stream ends and is read to its end, before absence or health are judged
      const { inFlight, stale, late } = V.switchOffRuns(tail2.cronEvents(), gone);
      if (inFlight.length) run.note(`the fresh tail saw ${inFlight.length} cron_g1 run(s) of a tick before the removal, dispatched late: not counted`);
      if (stale.length) run.note(`the removed G1 schedule still fired ${stale.length} time(s) after the list dropped it (${stale.map((e) => iso(e.scheduled)).join(", ")}): the redeployed Worker, with G1 off, logged cron_misconfigured and ran no G1 work`);
      run.check(late.length === 0, `no cron_g1 run, other than a stale trigger the redeployed Worker refused, was seen by the fresh tail, the tick at ${iso(tick)} included, up to after the last API call: ${late.length}`);
      if (tail2.broken) {
        c.inconclusive = `the fresh tail was not continuous (${tail2.failedAt?.why ?? "unknown"}): no claim about the schedule can rest on it`;
        run.note(c.inconclusive);
      }
    }
    run.note("the instance now runs without G1 and without the meter entry: redeploy with GWC_METER=1 and GWC_G1_DATABASE_ID before another drill");
    status = c.checks.includes(false) ? "FAIL" : c.inconclusive ? "INCONCLUSIVE" : "PASS";
    if (c.inconclusive) run.say("  INCONCLUSIVE: the fresh tail did not stay healthy; only a G1 run actually seen, or a schedule still listed, is a FAIL");
  } catch (e) {
    run.say(`  ERROR ${safeText(e.message, 300)}`);
    status = "ERROR";
  } finally {
    tail2?.stop();
    tail2?.closeFile();
    if (child && child.exitCode === null) child.kill("SIGTERM");
  }
  run.cases.push({ name: "switch-off", status, start: c.start, end: Date.now() });
  run.say(`  switch-off: ${status}`);
  run.cur = null;
  run.segment(`switch-off-${attempt}.md`);
  return status;
}

// -------------------------------------------------------------------- main

const USAGE = `usage: GWC_INSTANCE=<name> GWC_PRODUCTION_URL=<url> node scripts/g1-drill.mjs --report-dir <dir> [--operator-ip <ipv4>]
         [--allow-code-mismatch] [--billing-lag <minutes>] [--stable-wait <minutes>] [--force-switch-off] [--dry-run] [case ...]
       node scripts/g1-drill.mjs --list`;

export async function main(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      list: { type: "boolean" }, "dry-run": { type: "boolean" }, "report-dir": { type: "string" },
      "operator-ip": { type: "string" }, "allow-code-mismatch": { type: "boolean" }, "billing-lag": { type: "string", default: "8" }, "stable-wait": { type: "string", default: "5" }, "force-switch-off": { type: "boolean" },
    } });
  } catch (e) {
    console.error(`g1-drill: ${safeText(e.message, 200)}\n${USAGE}`);
    return 2;
  }
  const { values: opts, positionals } = parsed;
  if (opts.list) {
    for (const c of CASES) console.log(`${c.name.padEnd(16)}${c.optIn ? "(only when named) " : ""}${c.summary}`);
    return 0;
  }
  const unknown = positionals.filter((n) => !CASES.some((c) => c.name === n));
  if (unknown.length) { console.error(`g1-drill: unknown case ${unknown.join(", ")}; see --list`); return 2; }
  // Always in --list order, whatever order was given; switch-off is last in it.
  const names = CASES.filter((c) => (positionals.length ? positionals.includes(c.name) : !c.optIn)).map((c) => c.name);
  if (!opts["report-dir"] && !opts["dry-run"]) { console.error(`g1-drill: --report-dir is required\n${USAGE}`); return 2; }
  if (!(Number(opts["billing-lag"]) >= 0 && Number(opts["billing-lag"]) <= MAX_WAIT_MIN)) { console.error(`g1-drill: --billing-lag is a number of minutes, 0 to ${MAX_WAIT_MIN}`); return 2; }
  if (!(Number(opts["stable-wait"]) >= 1 && Number(opts["stable-wait"]) <= MAX_WAIT_MIN)) { console.error(`g1-drill: --stable-wait is a number of minutes, 1 to ${MAX_WAIT_MIN}: two readings must be some time apart`); return 2; }
  const dry = Boolean(opts["dry-run"]);
  const special = (n) => CASES.find((c) => c.name === n).special;
  const measures = names.some((n) => !special(n));
  const switching = names.includes("switch-off");
  let target;
  let outDir = null;
  try {
    target = resolveInstance({ env, root, live: !dry });
    if (opts["report-dir"]) outDir = assertOutputDir(opts["report-dir"]);
  } catch (e) {
    if (e instanceof GuardError) { console.error(`g1-drill: ${safeText(e.message, 400)}`); return 2; }
    throw e;
  }
  if (!dry) {
    mkdirSync(outDir, { recursive: true });
    const has = (f) => existsSync(join(outDir, f));
    if (measures && (has("observations.json") || has("report.md"))) { console.error("g1-drill: that report directory already holds a run: its evidence is never overwritten; give a new directory"); return 2; }
    if (!measures && !has("observations.json")) { console.error("g1-drill: billing and switch-off alone need the report directory of an earlier run (observations.json)"); return 2; }
  }

  const run = new Run({ target, opts, dry, statements: null, figures: loadFigures(), outDir });
  run.say(`g1-drill ${dry ? "dry run " : ""}${iso(Date.now())}: instance ${JSON.stringify(describe(target))}`);
  let tmp = null;
  let code = 0;
  let emergency = false;

  const cleanup = () => {
    run.tail?.stop();
    run.tail?.closeFile();
    run.releaseLock();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  };
  const onSignal = (sig) => () => {
    if (emergency) return;
    emergency = true;
    run.interrupted = true;
    console.error(`\ng1-drill: ${sig}: cleaning up`);
    run.finalCleanup(`after ${sig}`);
    try { run.finishRun(); } catch { /* best effort */ }
    cleanup();
    process.exit(130);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, onSignal(sig));
  process.on("exit", () => {
    if (!emergency) run.finalCleanup("at exit");
    run.tail?.stop();
    run.tail?.closeFile();
    run.releaseLock();
  });

  try {
    if (dry) {
      run.statements = { evict: "<eviction statement from store.rs>", queue_hubs: "<queue statement from store.rs>" };
      run.say(`dry run: the operator's address stands in as ${STAND_IN.ip} (documentation range); nothing is sent, no wrangler call is made, no file is written`);
    } else {
      // Preflight: the drill runs no SQL of its own here (the Worker's answer to a request may still write). The run is armed only at the end of it.
      run.releaseLock = acquireLock(target);
      const listing = wrangler(target, ["d1", "list", "--json"], { timeout: 60_000 });
      if (listing.error || listing.status !== 0) throw new GuardError("wrangler d1 list failed");
      try { checkRemoteIds(target, JSON.parse(listing.stdout)); } catch (e) {
        throw e instanceof GuardError ? e : new GuardError("wrangler d1 list gave unreadable output");
      }
      // Before the first HTTP request: the deployed Worker must use exactly these two databases (a read-only call; the entry it runs is proven by the meter marker later).
      let bindings;
      try {
        const token = B.readToken(env, target);
        bindings = await B.d1Bindings(token, await B.accountId(token, env), target.worker);
      } catch (e) { throw new GuardError(`could not read the deployed Worker's settings: ${safeText(e.message, 200)}`); }
      const wrong = B.bindingsProblem(target, bindings);
      if (wrong) throw new GuardError(wrong);
      run.say("the deployed Worker's D1 bindings are exactly the instance's DB and G1_DB");
      requireHostResolves(target);
      if (measures) assertFixtureNamesFree(target, fixtureNames(target, F.NX_COUNT));
      if (measures) {
        tmp = mkdtempSync(join(tmpdir(), "g1-drill-"));
        run.useStatements(emitStatements(tmp, env));
      }
      const sha = deployedSha(target);
      if (measures || switching) {
        const problem = codeMismatch(target, opts, { sha });
        if (problem) throw new GuardError(problem);
      }
      run.fingerprint = fingerprint(target, sha, meterHash());
      if (!measures) {
        run.runFlushed = true;
        const prior = JSON.parse(readFileSync(join(outDir, "observations.json"), "utf8"));
        if (prior.fingerprint !== run.fingerprint) throw new GuardError("this report directory belongs to another target: the instance, a database, the deployed commit or the meter entry differs from the run's");
        run.cases = prior.cases;
        run.named = {};
      }
      if (measures) {
        run.tail = new Tail(target, join(outDir, `tail-${stamp()}.ndjson`));
        run.tail.start();
        const proof = await proveTail(run);
        const op = usableOperator(opts["operator-ip"] ?? proof.ip);
        if (!op) throw new GuardError("the operator's address is not a public IPv4 address (the Worker's view of the drill's request, or --operator-ip): use an IPv4 connection");
        if (opts["operator-ip"] && proof.ip && opts["operator-ip"] !== proof.ip) throw new GuardError("--operator-ip differs from the address the Worker saw");
        run.op = op;
        run.opKnown = true;
        run.skew = proof.skew;
        run.tailReady = Date.now();
        run.say("the operator's address is known (never printed)");
        // The tail must still be healthy at the moment of arming, not only when the proof was seen.
        if (run.tail.broken) throw new GuardError("the tail broke during the proof: nothing is armed");
        run.say("preflight passed: the lock is held, the database ids, the deployed code and the tail are proven; arming");
        run.arm();
        run.say("start scrub: the instance's G1 database is cleared of anything a crashed run left");
        run.cur = { name: "start", evidence: [], checks: [] };
        if (!(await run.scrubScheduled("start"))) throw new FatalRun("the start scrub failed");
        run.cur = null;
        await run.openWindow();
      }
    }

    for (const name of names) {
      if (run.fatal) { run.say(`\nthe run stopped before ${name}`); code = 1; break; }
      const c = CASES.find((x) => x.name === name);
      if (c.special === "billing") {
        if (measures) await runEnd(run);
        if (run.fatal) { code = 1; break; }
        const s = await billing(run);
        if (s !== "PASS" && s !== "dry") code = 1;
      } else if (c.special === "switch-off") {
        if (measures) await runEnd(run);
        if (run.fatal) { code = 1; break; }
        const s = await switchOff(run, env);
        if (s !== "PASS" && s !== "dry") code = 1;
      } else {
        const s = await run.runCase(c);
        if (s === "FAIL" || s === "ERROR") code = 1;
      }
    }
    if (measures && !run.fatal) await runEnd(run);
    if (run.scrubFailed || (measures && (run.cases.some((c) => ["FAIL", "ERROR", "INCONCLUSIVE"].includes(c.status)) || !run.opsOk()))) code = 1;
  } catch (e) {
    code = e instanceof GuardError ? 2 : 1;
    // A category and a short masked message, never a stack: nothing a child printed reaches the report raw.
    run.diag(e instanceof GuardError || e instanceof FatalRun ? e.message : `internal error (${safeText(e.name, 40)}): ${e.message}`);
    run.finalCleanup("after an error");
  } finally {
    run.finalCleanup("on the way out");
    try { await run.tail?.stopAndDrain?.(); run.finishRun(); } catch (e) { run.diag(`could not write the report: ${e.message}`); code = 1; }
    cleanup();
  }
  const finished = exitStatus(code, { dry, measures, complete: run.final?.complete === true });
  if (finished !== code) run.diag("the measurement is not complete (see observations.json): exit status 1");
  code = finished;
  if (!dry) {
    console.log("\n=== summary");
    for (const c of run.cases) console.log(`  ${c.status.padEnd(12)} ${c.name}  ${iso(c.start)} - ${iso(c.end)}`);
    const recorded = run.ops.filter((o) => ["EXCEEDS", "DIFFERS"].includes(o.verdict?.status));
    const open = run.ops.filter((o) => o.verdict?.status === "INCONCLUSIVE");
    if (open.length) console.log(`  ${open.length} operation(s) INCONCLUSIVE: their cases are INCONCLUSIVE, rerun them`);
    if (recorded.length) console.log(`  ${recorded.length} operation(s) EXCEEDS or DIFFERS: recorded, the gate recomputes its estimates`);
  }
  return code;
}

/** A live measurement that is not complete never exits 0, with or without billing: its evidence is missing something. */
export const exitStatus = (code, { dry, measures, complete }) => (!dry && measures && code === 0 && !complete ? 1 : code);

/**
 * The end of the measured part: the final scrub is verified (a failure stops
 * the run here, before billing or switch-off) and the run is disarmed. The
 * window then closes at the next quiet hour boundary with the tail held,
 * passive, through it; the tail is stopped and drained; the operations are
 * judged once, on the settled evidence, and the evidence is written once.
 */
export async function runEnd(run) {
  if (run.runFlushed || run.dry) return;
  run.say("\nend scrub");
  run.cur = { name: "end", evidence: [], checks: [] };
  let fatal = null;
  try {
    await run.scrubScheduled("end");
  } catch (e) {
    if (!(e instanceof FatalRun)) throw e;
    fatal = e;
  }
  run.disarm(); // after the verified final scrub, before the lock is released
  run.cleanupOk = run.scrubOk && fatal === null;
  run.cur = null;
  if (fatal) throw fatal;
  if (!run.scrubOk) throw new FatalRun("the end scrub failed: no billing, no switch-off");
  await run.closeWindow();
  await run.tail?.stopAndDrain?.();
  run.finishRun();
}

function loadFigures() {
  try {
    return JSON.parse(readFileSync(FIGURES_FILE, "utf8")).figures ?? {};
  } catch {
    return {};
  }
}

/** The statements come from store.rs by an ignored test, so they cannot drift from the code. */
export function emitStatements(dir, env) {
  const out = join(dir, "statements.json");
  const c = spawnSync("cargo", ["test", "-q", "-p", "gwc-worker", "--lib", "emit_g1_statements_for_the_drill", "--", "--ignored"],
    { cwd: root, encoding: "utf8", env: { ...env, G1_DRILL_SQL_OUT: out }, timeout: 20 * MINUTE });
  // A category, never cargo's own output: it can name paths and hosts.
  if (c.status !== 0) throw new Error(`could not emit the statements (cargo ${c.error ? safeText(c.error.code ?? "error", 40) : `exit ${c.status ?? "none"}`}): run the ignored test by hand to see why`);
  return JSON.parse(readFileSync(out, "utf8"));
}

/** The commit the deployed Worker says it runs (/stats), or null (before its first cron run, or unreadable). */
export function deployedSha(target, { fetchStats = curl } = {}) {
  try {
    const sha = JSON.parse(fetchStats(new URL("/stats", target.canonicalUrl).href).body).git_sha;
    return typeof sha === "string" ? sha : null;
  } catch {
    return null;
  }
}

/** The deployed Worker must be the code the emitted statements come from: the working tree's crates, migrations and lockfile equal those of its commit. */
function codeMismatch(target, opts, { run = spawnSync, fetchStats = curl, sha } = {}) {
  if (sha === undefined) sha = deployedSha(target, { fetchStats });
  if (opts["allow-code-mismatch"]) return null;
  if (!sha || !/^[0-9a-f]{7,40}$/.test(sha)) return "the deployed code's commit is unknown or malformed (/stats gives no git_sha before the first cron run); wait for a run, or pass --allow-code-mismatch";
  const git = (args, o = {}) => run("git", args, { cwd: root, timeout: 30_000, ...o });
  const known = git(["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
  const diff = git(["diff", "--quiet", sha, "--", "crates", "migrations", "Cargo.toml", "Cargo.lock"]);
  const extra = git(["ls-files", "--others", "--exclude-standard", "--", "crates", "migrations"], { encoding: "utf8" });
  if (known.status === 0 && diff.status === 0 && extra.status === 0 && extra.stdout.trim() === "") return null;
  return `the deployed Worker (${sha}) differs from this working tree in crates/, migrations/ or Cargo.*, or is unknown to git: check out its commit, or pass --allow-code-mismatch`;
}
export { codeMismatch };

/**
 * The tail must work before any fixture is loaded: a correlated get from the
 * drill has to show up in it, once, with outcome ok, and its event time must
 * agree with the local clock to within MAX_SKEW (the hour boundaries are cut
 * by the local clock). Returns the address the Worker saw (memory only), or
 * null when the event carries none, and the measured skew.
 */
async function proveTail(run) {
  run.say("proving the tail: one correlated get must show up in it before any fixture is loaded; the clock skew is measured with it");
  for (let attempt = 0; attempt < 4; attempt++) {
    if (run.tail.broken) break;
    const version = run.tail.version(900 + attempt);
    const t0 = Date.now();
    run.activity.push([t0, t0 + 30_000]);
    try { curl(`${run.target.canonicalUrl}?get=1&ping=1&net=gnutella&client=${VENDOR}&version=${version}`); } catch (e) {
      throw new Error(`the first request failed (${safeText(e.message, 200)})`);
    }
    const t1 = Date.now();
    const { line, count } = await run.tail.request(version, ["ping", "hostfile", "urlfile"], 40_000);
    if (run.tail.broken) break;
    if (line && count === 1 && line.outcome === "ok" && line.invocation === "ok" && line.marker === "fetch" && t1 - t0 <= 3000) {
      const skew = line.t < t0 ? line.t - t0 : line.t > t1 ? line.t - t1 : 0;
      run.say(`  the tail saw the request once; clock skew against the Worker's event time: ${skew} ms`);
      if (Math.abs(skew) > MAX_SKEW) throw new GuardError(`this machine's clock differs from the Worker's by ${skew} ms (more than ${MAX_SKEW}): fix the clock, the hour boundaries are cut by it`);
      return { ip: run.tail.ips.get(version) ?? null, skew };
    }
    await sleep(25_000);
  }
  throw new GuardError("the tail never showed the drill's own request once, with outcome ok, a healthy stream and the meter marker (is the instance deployed with GWC_METER=1?): nothing could be observed, so nothing was loaded");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`g1-drill: internal error (${safeText(e.name, 40)}): ${safeText(e.message, 300)}`); process.exit(1); });
}
