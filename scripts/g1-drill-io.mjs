// The drill's I/O: wrangler (D1, d1 list, tail), curl and the tail filter.
// Every wrangler call names the validated instance render by its absolute path,
// passes an empty env file, runs from the repository root under a timeout, and
// first checks that the render is still the bytes that were validated. A D1
// target is either the instance's remote G1 database or, for the offline tests,
// a local one in a persist directory: the choice is made by the caller, never
// by a default. Nothing a child prints is relayed raw: diagnostics go through
// safeText (masked, printable, short).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { G1_CRON, assertRenderUnchanged, assertWritable, safeText } from "./g1-drill-guard.mjs";
import { aggregate } from "./g1-drill-verdict.mjs";
import { HOUR, RUN_SPAN, lastTick } from "./g1-drill-time.mjs";

export const G2_CRON = "*/10 * * * *";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A blocking sleep, for the synchronous scrub that signal handlers run. */
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A wrangler subcommand on the target, under a timeout. `run` is the spawnSync of the call (a fake in tests). */
export function wrangler(target, sub, { run = spawnSync, timeout = 120_000, ...opts } = {}) {
  assertRenderUnchanged(target);
  return run("wrangler", [...sub, ...target.wranglerArgs], { cwd: target.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20, timeout, ...opts });
}

/** `wrangler d1 execute` of one or more statements on binding G1_DB. Returns rows of the last statement, every statement's results and the billed meta. */
export function d1Exec(target, mode, statements, { run = spawnSync } = {}) {
  const sql = (Array.isArray(statements) ? statements : [statements]).join(";\n");
  const sub = ["d1", "execute", "G1_DB", mode.local ? "--local" : "--remote", "--json", "--yes", "--command", sql];
  if (mode.local) sub.push("--persist-to", mode.local);
  const r = wrangler(target, sub, { run });
  if (r.error) throw new Error(`wrangler: ${safeText(r.error.message, 120)}`);
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    throw new Error(`d1 execute failed (exit ${r.status ?? "none"}, unreadable output)`);
  }
  if (r.status !== 0 || !Array.isArray(out)) throw new Error(`d1 execute failed (exit ${r.status ?? "none"}${Array.isArray(out) ? "" : ", an error reply"})`);
  // One successful result per statement sent: anything else means the call cannot be accounted for, and the run stops.
  const sent = (Array.isArray(statements) ? statements : [statements]).length;
  if (out.length !== sent) throw new Error(`d1 execute returned ${out.length} result(s) for ${sent} statement(s)`);
  if (out.some((o) => o?.success !== true)) throw new Error("d1 execute reported a statement that did not succeed");
  // D1's own meta of each statement, for the reconciliation: all or nothing, so a missing figure is never counted as zero.
  const int = (x) => Number.isSafeInteger(x) && x >= 0;
  const bad = out.some((o) => !int(o.meta?.rows_read) || !int(o.meta?.rows_written));
  const sum = (k) => out.reduce((n, o) => n + (o.meta?.[k] ?? 0), 0);
  return { rows: out.at(-1)?.results ?? [], all: out.map((o) => o.results ?? []), statements: out.length, rowsRead: sum("rows_read"), rowsWritten: sum("rows_written"), bad };
}

// ------------------------------------------------------------------ curl

/** curl without its config file or any proxy, IPv4 only. The host goes through the local resolver: there is no connection override. Returns {status, headers, body}. */
export function curl(url, { run = spawnSync } = {}) {
  const args = ["-q", "-sS", "-4", "--noproxy", "*", "-i", "--http1.1", "--connect-timeout", "10", "--max-time", "25", "-A", "GWCDrill", url];
  const r = run("curl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40_000 });
  if (r.error || r.status !== 0) throw new Error(`curl failed (${r.error ? safeText(r.error.code ?? "error", 40) : `exit ${r.status}`})`);
  const cut = r.stdout.indexOf("\r\n\r\n");
  const head = r.stdout.slice(0, cut);
  return { status: Number(/^HTTP\/1\.[01] (\d+)/.exec(head)?.[1]), headers: head, body: r.stdout.slice(cut + 4) };
}

// ------------------------------------------------------------------ tail

/**
 * Wrangler prints each tail event as `JSON.stringify(event, null, 4)`: one
 * object over many lines, objects one after another. This reads such a stream
 * in arbitrary chunks, tracking strings and escapes, and hands over each
 * complete top-level object as text. Anything between objects is skipped. An
 * object over the size limit is dropped as it grows, and `onProblem` hears of
 * it: a stream that lost an event is not a stream to trust.
 */
export class JsonStream {
  constructor(onObject, { maxBytes = 8 << 20, onProblem = () => {} } = {}) {
    this.onObject = onObject;
    this.maxBytes = maxBytes;
    this.onProblem = onProblem;
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.dropping = false;
    this.buf = [];
    this.size = 0;
  }

  push(chunk) {
    let start = -1;
    const flush = (end) => {
      if (start < 0) return;
      const n = end - start;
      if (!this.dropping) {
        if (this.size + n > this.maxBytes) {
          this.dropping = true;
          this.buf = [];
          this.size = 0;
          this.onProblem("an event exceeded the size limit and was dropped");
        } else {
          this.buf.push(chunk.slice(start, end));
          this.size += n;
        }
      }
      start = -1;
    };
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (this.depth === 0) {
        if (c !== "{") continue;
        this.depth = 1;
        this.inString = false;
        this.escaped = false;
        this.dropping = false;
        this.buf = [];
        this.size = 0;
        start = i;
        continue;
      }
      if (start < 0) start = i;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === "\\") this.escaped = true;
        else if (c === '"') this.inString = false;
      } else if (c === '"') this.inString = true;
      else if (c === "{") this.depth++;
      else if (c === "}" && --this.depth === 0) {
        flush(i + 1);
        const text = this.dropping ? null : this.buf.join("");
        this.buf = [];
        this.size = 0;
        this.dropping = false;
        if (text !== null) this.onObject(text);
      }
    }
    flush(chunk.length);
  }

  /** Whether the stream ended inside an object. */
  get incomplete() {
    return this.depth > 0;
  }
}

/** Fields of the Worker's log lines the report may hold, each with the one type it is kept as. Nothing a client chose, nothing that names a place. */
const CRON_FIELDS = { picked: "number", verified: "number", alive_full: "number", dead: "number", deleted: "number", candidates_added: "number", purged: "number", evicted: "number",
  caches_pinged: "number", caches_verified: "number", caches_failed: "number", skipped_budget: "number", leaked_sockets: "number", slot_wait_ms: "number", verification_failed: "boolean",
  subrequests: "number", ms: "number" };
const REQUEST_FIELDS = { kind: "label", net: "label", outcome: "label", update: "label", hosts_sent: "number", caches_sent: "number", rate_limit: "label" };
const BINDINGS = new Set(["DB", "G1_DB"]);
const KEPT_EVENTS = new Set(["d1_error", "rate_limiter_unavailable", "cron_misconfigured", "cron_failed", "snapshot_unparsable", "rows_dropped", "count_rows_written", "internal_error"]);
/** The vendor code the drill's requests carry. */
export const VENDOR = "GWCD";

const typed = (v, type) => (type === "label" ? typeof v === "string" && v.length <= 80 : type === "number" ? Number.isFinite(v) : typeof v === "boolean");
const pick = (m, fields) => Object.fromEntries(Object.entries(fields).filter(([f, type]) => m[f] !== undefined && typed(m[f], type)).map(([f]) => [f, m[f]]));

/**
 * One log message reduced to its whitelisted fields, or null when it is not one
 * the drill reads. A request line is kept only when its version is exactly one
 * the run issued (`issued`, a Set) and its vendor is the drill's: any other
 * client's line is dropped whole.
 */
export function reduceMessage(m, issued) {
  if (!m || typeof m !== "object") return null;
  if (m.outcome !== undefined) {
    if (!(issued instanceof Set) || typeof m.version !== "string" || !issued.has(m.version) || m.client !== VENDOR) return null;
    return { ...pick(m, REQUEST_FIELDS), client: VENDOR, version: m.version };
  }
  if (m.kind === "cron_g1" || m.kind === "cron" || m.kind === "cron_leaks") {
    if (m.event === "cron_failed" || m.event === "cron_misconfigured") return { kind: m.kind, event: m.event };
    return { kind: m.kind, ...pick(m, CRON_FIELDS) };
  }
  if (KEPT_EVENTS.has(m.event)) return { event: m.event, ...(typeof m.statement === "string" && m.statement.length <= 40 ? { statement: m.statement } : {}) };
  return null;
}

// A time the Date range can hold: anything else (1e300) is not a time, and would make the tick helpers loop.
const asMs = (v) => (typeof v === "number" && Number.isFinite(new Date(v).getTime()) ? v : typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

/**
 * The meter lines of one tail event (scripts/g1-meter-worker.mjs): its marker
 * ({inv}) and its statements [{db, sql, r, w}]. A malformed line, a statement
 * the entry marked unusable (no meta, or rejected by D1), or a statement whose
 * figures are not non-negative integers, counts in `bad` (`badG2` when the line names the instance's G2 database).
 */
export function meterOf(ev) {
  const out = { marker: null, statements: [], bad: 0, badG2: 0 };
  for (const l of ev.logs ?? []) {
    let m;
    try {
      m = JSON.parse(Array.isArray(l.message) ? l.message[0] : l.message);
    } catch {
      continue;
    }
    if (m?.meter !== 1) continue;
    if (typeof m.inv === "string") out.marker = m.inv;
    else if (m.bad === undefined && BINDINGS.has(m.db) && typeof m.sql === "string" && Number.isSafeInteger(m.r) && m.r >= 0 && Number.isSafeInteger(m.w) && m.w >= 0) out.statements.push({ db: m.db, sql: m.sql, r: m.r, w: m.w });
    else if (m.db === "DB") out.badG2++;
    else out.bad++;
  }
  return out;
}

/**
 * One tail event reduced to what the report may hold: timestamps, the cron's
 * schedule string, its outcome, whether it threw, and the whitelisted messages.
 * Only the drill's own correlated requests and the two known schedules survive;
 * the requester's address, headers and URL are dropped, `clientIp` is returned
 * apart for the operator-address discovery only and is never persisted. The
 * statements of the event (SQL text with placeholders, rows) are aggregated by
 * shape into `statements`, for the operations the drill measures.
 */
export function reduceTailEvent(ev, issued) {
  const messages = [];
  let lastLog = null;
  for (const l of ev.logs ?? []) {
    lastLog = Math.max(lastLog ?? 0, l.timestamp ?? 0);
    try {
      const m = reduceMessage(JSON.parse(Array.isArray(l.message) ? l.message[0] : l.message), issued);
      if (m) messages.push(m);
    } catch {
      // not JSON: not ours
    }
  }
  const cron = typeof ev.event?.cron === "string" && (ev.event.cron === G1_CRON || ev.event.cron === G2_CRON) ? ev.event.cron : null;
  // A cron line is only trusted from an invocation of a known schedule.
  if (cron === null) messages.splice(0, messages.length, ...messages.filter((m) => m.outcome !== undefined));
  if (messages.length === 0 && cron === null) return null;
  const clientIp = ev.event?.request?.headers?.["cf-connecting-ip"] ?? null;
  const meter = meterOf(ev);
  const record = {
    t: asMs(ev.eventTimestamp),
    end: lastLog,
    cron,
    scheduled: cron === null ? null : asMs(ev.event?.scheduledTime),
    outcome: typeof ev.outcome === "string" && ev.outcome.length <= 24 ? ev.outcome : null,
    exceptions: Array.isArray(ev.exceptions) ? ev.exceptions.length > 0 : null,
    messages,
    marker: meter.marker,
    statements: aggregate(meter.statements),
    badMeter: meter.bad + meter.badG2,
  };
  return { record, clientIp };
}

/** The words of a line that says events were lost. After a stop request these alone fail the tail. */
const LOSS_WORDS = "overload|sampl|dropp|reconnect|connection lost";
/**
 * Before a stop request any of these fails the tail: the loss words and every
 * other word of trouble (a closed or dropped connection, an error, a warning).
 * Built from LOSS_WORDS, so a line the stop's rules would reject is never
 * accepted before it.
 */
const STREAM_TROUBLE = new RegExp(`${LOSS_WORDS}|disconnect|websocket|closed|error|fail|warn|⚠|✘`, "i");
const LOSS_TROUBLE = new RegExp(LOSS_WORDS, "i");
/**
 * The log level wrangler tail runs at. Its JSON events are printed straight to
 * stdout whatever the level (logger.json, console.log, wrangler 4.152
 * cli.js:69815 and :309545), while its reconnect and keep-alive warnings
 * (cli.js:356042, :356334) are logger.warn and are dropped by an inherited
 * `error` or `none`. `warn` keeps them, drops info, log and debug chatter, and
 * changes no event.
 */
const TAIL_LOG_LEVEL = "warn";
/** The most unterminated stderr text kept: a longer fragment is judged and dropped. */
const ERR_BUFFER_MAX = 64 * 1024;
/**
 * What the drill's own stop (SIGTERM) is known to print, for reading the code
 * and the tests: a signal notice, a shutdown notice, "Tail closed", the
 * connection closing at our request. None of it contains a LOSS_TROUBLE word,
 * so after the stop it passes without being recognised; a line that says
 * events were lost fails whatever else it says ("disconnected, reconnecting").
 */


/**
 * A running `wrangler tail`. Its reduced records (the drill's own requests, the
 * cron runs) are kept in memory and written to a file; every invocation it
 * sees is also counted by UTC hour (counts only), so the reconciliation holds
 * everyone's statements. Anything that makes the stream untrustworthy (an
 * exit nobody asked for, a reconnect, an overload notice, an overflow, a
 * malformed event, a failure in this class's own callbacks) is one
 * irreversible reliability failure, `failedAt`: the first one's time and
 * category. It lands in `problems` or `failure` too, and ends waits. A
 * termination the drill asked for (`stoppedAt`) is not a failure; but "requested" is not "drained": until the
 * child's `close` (its output ended) every failure of the content (an overload
 * notice, invalid JSON, a missing timestamp, a reader exception, a dropped
 * event, a stream that ends inside an event) still counts, and so does a
 * stderr line that says events were lost. stderr is judged by line
 * (\r\n, \r or \n), whatever the chunking, and by the rules of the time its
 * text arrived: text received before the stop request keeps the strict
 * pre-stop rules even when its line ends after it, and an unterminated
 * fragment is tested on every chunk, so a warning without a newline fails the
 * tail at once. A child or stream `error` is a failure, not a close.
 */
export class Tail {
  constructor(target, file, { spawnImpl = spawn, nonce = randomBytes(4).toString("hex") } = {}) {
    this.target = target;
    this.file = file;
    this.spawnImpl = spawnImpl;
    /** The per-run version prefix: `g` and 8 hex digits, followed by a 3-digit sequence (12 of the 16 version characters). */
    this.prefix = `g${nonce}`;
    /** Every version this run issued: only these are correlated. */
    this.issued = new Set();
    this.records = [];
    /** Every invocation the tail saw, counted by UTC hour: statements, rows and anything unmetered. Counts only, nothing a requester sent. */
    this.hours = {};
    this.ips = new Map(); // version -> address, memory only
    this.problems = [];
    this.failure = null;
    /** The first reliability failure, {at, why}, or null. */
    this.failedAt = null;
    this.child = null;
    this.exited = false;
    /** The child's output has ended (its streams are closed): everything it wrote has been delivered. */
    this.closed = false;
    this.drained = false;
    this.stoppedAt = null;
    this.fd = null;
  }

  version(n) {
    const v = `${this.prefix}${String(n).padStart(3, "0")}`;
    this.issued.add(v);
    return v;
  }

  /** The first reliability failure. */
  fail(why) {
    this.failedAt ??= { at: Date.now(), why };
  }

  problem(what) {
    if (!this.problems.includes(what)) this.problems.push(what);
    this.fail(what);
  }

  get broken() {
    return this.failedAt !== null;
  }

  start() {
    if (this.file) {
      assertWritable(this.file);
      this.fd = openSync(this.file, "wx");
    }
    assertRenderUnchanged(this.target);
    this.child = this.spawnImpl("wrangler", ["tail", this.target.worker, "--format", "json", ...this.target.wranglerArgs], { cwd: this.target.root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_LOG: TAIL_LOG_LEVEL } });
    this.stream = new JsonStream((text) => this.#event(text), { onProblem: (w) => this.problem(w) });
    const decoder = new StringDecoder("utf8");
    this.child.stdout.on("data", (d) => {
      try {
        this.stream.push(typeof d === "string" ? d : decoder.write(d));
      } catch (e) {
        this.failure = e;
        this.fail("the reader failed");
      }
    });
    // A stream error is a failure: what the stream would have carried is unknown.
    this.child.stdout.on("error", () => this.fail("the tail's output stream reported an error"));
    const errDecoder = new StringDecoder("utf8");
    let errBuffer = "";
    /** The text of the unterminated fragment arrived before the stop request. */
    let fragmentPre = false;
    const judgeLine = (line, pre) => {
      if (pre) {
        const trouble = STREAM_TROUBLE.exec(line);
        if (trouble) this.problem(`wrangler tail reported trouble on its error stream (${trouble[0].toLowerCase()})`);
        return;
      }
      // After the stop request the shutdown's own lines are fine; a line that says events were lost is not.
      const loss = LOSS_TROUBLE.exec(line);
      if (loss) this.problem(`wrangler tail reported trouble on its error stream during the shutdown (${loss[0].toLowerCase()})`);
    };
    const flushErr = () => {
      const rest = errBuffer + errDecoder.end();
      errBuffer = "";
      if (rest !== "") judgeLine(rest, this.stoppedAt === null || fragmentPre);
      fragmentPre = false;
    };
    this.child.stderr.on("data", (d) => {
      const pre = this.stoppedAt === null;
      const carried = fragmentPre;
      errBuffer += typeof d === "string" ? d : errDecoder.write(d);
      const lines = errBuffer.split(/\r\n|\r|\n/);
      errBuffer = lines.pop();
      // Only the first line can hold the earlier fragment.
      lines.forEach((l, i) => judgeLine(l, pre || (i === 0 && carried)));
      fragmentPre = errBuffer !== "" && (pre || (lines.length === 0 && carried));
      if (pre && errBuffer !== "") judgeLine(errBuffer, true);
      if (errBuffer.length > ERR_BUFFER_MAX) {
        judgeLine(errBuffer, pre || fragmentPre);
        errBuffer = "";
        fragmentPre = false;
      }
    });
    this.child.stderr.on("error", () => this.fail("the tail's error stream reported an error"));
    const ended = () => {
      this.exited = true;
      if (this.stoppedAt !== null) return; // the drill asked for it: whatever the cut left half-read is judged when the output is drained
      if (this.stream.incomplete) this.problem("the stream ended inside an event");
      this.fail("the tail exited unexpectedly");
    };
    this.child.on("exit", ended);
    // An error is not a close: the child's output may still hold events, and only `close` says it has ended.
    this.child.on("error", () => this.fail("the tail process reported an error"));
    this.child.on("close", () => {
      flushErr();
      this.closed = true;
      ended();
    });
  }

  #event(text) {
    let ev;
    try {
      ev = JSON.parse(text);
    } catch {
      this.problem("a complete event was not valid JSON");
      return;
    }
    try {
      // Stream-control notices share the JSON stream with the events, nested as wrangler forwards them ({event: {type, message}}): events were skipped or may be.
      const control = ev.event?.type;
      if (control === "overload" || control === "overload-stop") {
        this.problem(`the tail reported ${control}: events were skipped`);
        return;
      }
      const t = asMs(ev.eventTimestamp);
      if (t === null) {
        this.problem("an event carries no usable timestamp");
        return;
      }
      const m = meterOf(ev);
      const expected = ev.event?.cron !== undefined ? "scheduled" : ev.event?.request ? "fetch" : null;
      const h = (this.hours[Math.floor(t / HOUR) * HOUR] ??= { DB: { n: 0, r: 0, w: 0 }, G1_DB: { n: 0, r: 0, w: 0 }, invocations: 0, unmetered: 0, bad: 0, badG2: 0 });
      h.invocations++;
      if (m.marker === null || (expected !== null && m.marker !== expected)) h.unmetered++;
      h.bad += m.bad;
      h.badG2 += m.badG2;
      for (const s of m.statements) {
        h[s.db].n++;
        h[s.db].r += s.r;
        h[s.db].w += s.w;
      }
      const r = reduceTailEvent(ev, this.issued);
      if (!r) return;
      const req = r.record.messages.find((x) => x.outcome !== undefined);
      if (req && r.clientIp) this.ips.set(req.version, r.clientIp);
      r.record.recv = Date.now(); // when the drill received it: a deadline is judged on this, not on the event's own time
      this.records.push(r.record);
      if (this.fd !== null) writeSync(this.fd, `${JSON.stringify(r.record)}\n`);
    } catch (e) {
      this.failure = e;
      this.fail("the reader failed");
    }
  }

  /**
   * The drill's own request lines for this version: vendor GWCD, one of
   * `kinds` and network gnutella (any kind and network with `any`). Waits for
   * the first, a moment for a second, and returns {line, count}; line carries
   * the event time `t`.
   */
  async request(version, kinds, timeoutMs = 45000, { any = false } = {}) {
    const find = () => {
      const out = [];
      for (const r of this.records) for (const m of r.messages) if (m.outcome !== undefined && m.version === version && m.client === VENDOR && (any || (m["net"] === "gnutella" && kinds.includes(m.kind)))) out.push({ ...m, t: r.t, invocation: r.outcome, threw: r.exceptions, marker: r.marker, statements: r.statements });
      return out;
    };
    const first = await this.until(() => find()[0] ?? null, timeoutMs);
    if (!first) return { line: null, count: 0 };
    await sleep(1500);
    const all = find();
    return { line: all[0], count: all.length };
  }

  /**
   * Every cron_g1 event seen, in order: {scheduled, tick, start, end, outcome,
   * exceptions, ok, why, line}. `ok` needs the summary line, no failure line, a
   * numeric duration, verification_failed false, outcome ok, no exception and a
   * scheduled time within RUN_SPAN of a G1 tick (minute 5 of a ten). `tick` is
   * that nominal tick: Cloudflare's scheduledTime can trail it by seconds (46 s
   * seen live), so runs are matched by tick, never by scheduledTime itself.
   */
  cronEvents() {
    return this.records
      .filter((r) => r.cron === G1_CRON)
      .map((r) => {
        const line = r.messages.find((m) => m.kind === "cron_g1" && m.event === undefined) ?? null;
        const failure = r.messages.find((m) => m.event === "cron_failed" || m.event === "cron_misconfigured");
        const s = r.scheduled;
        const tick = s === null ? null : lastTick(s);
        const why = failure ? failure.event
          : !line ? "no summary line"
          : line.verification_failed !== false ? "verification failed or unknown"
          : typeof line.ms !== "number" ? "no duration"
          : r.outcome !== "ok" ? `invocation outcome ${r.outcome ?? "unknown"}`
          : r.exceptions !== false ? "the invocation threw or its exceptions are unknown"
          : tick === null || s - tick >= RUN_SPAN ? "the scheduled time is not near a G1 tick"
          : null;
        return { scheduled: s, tick, start: r.t, end: Math.max(r.end ?? 0, (r.t ?? 0) + (line?.ms ?? 0)), outcome: r.outcome, exceptions: r.exceptions, marker: r.marker, ok: why === null, why, line, recv: r.recv ?? null, statements: r.statements, badMeter: r.badMeter };
      });
  }

  /** The successful runs only. */
  cronRuns() {
    return this.cronEvents().filter((e) => e.ok);
  }

  /** The G2 runs (the other schedule) with a valid summary: the schedule string, a successful invocation, a summary line with a duration. */
  g2Runs() {
    return this.records
      .filter((r) => r.cron === G2_CRON && r.outcome === "ok" && r.exceptions === false && r.messages.some((m) => m.kind === "cron" && m.event === undefined && typeof m.ms === "number" && m.verification_failed === false) && !r.messages.some((m) => m.event === "cron_failed"))
      .map((r) => ({ scheduled: r.scheduled, start: r.t }));
  }

  async until(fn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > deadline || this.broken) return null;
      await sleep(500);
    }
  }

  /** Ask the child to end. The evidence file stays open: events still in flight are written until the output has closed (closeFile). */
  stop() {
    this.stoppedAt ??= Date.now();
    if (this.child && !this.exited) this.child.kill("SIGTERM");
  }

  closeFile() {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch {
      /* closed */
    }
    this.fd = null;
  }

  /**
   * Stop it and wait for its output to end (the child's streams close, not only
   * its exit), so every event it had in flight is read before anything is
   * judged. A timeout, or an event left half-read when the output ended, is a
   * reliability failure: the evidence may be missing its last events.
   */
  async stopAndDrain(timeoutMs = 10_000) {
    this.stop();
    if (this.child) {
      for (let waited = 0; !this.closed && waited < timeoutMs; waited += 100) await sleep(100);
    }
    if (this.child && !this.closed) this.failedAt ??= { at: Date.now(), why: "the tail's output did not end within the drain time" };
    else if (this.stream?.incomplete) this.failedAt ??= { at: Date.now(), why: "the stream ended inside an event" };
    this.drained = true;
    this.closeFile();
  }
}
