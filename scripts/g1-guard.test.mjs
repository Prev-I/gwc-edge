// Tests for g1-guard.mjs, with the API mocked: `node --test scripts/*.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_URL,
  LIMITS,
  TAG_WALK_LIMIT,
  buildRequest,
  check,
  decide,
  main,
  parseReply,
  pickTag,
  rankReleases,
  releaseTag,
  report,
  windowFor,
} from "./g1-guard.mjs";

const HOUR = 3_600_000;
const DAY0 = Date.UTC(2026, 11, 22); // 2026-12-22 00:00 UTC, a Tuesday
const at = (h, min = 0, ms = 0, day = DAY0) => new Date(day + h * HOUR + min * 60_000 + ms);
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const KEYS = LIMITS.map((l) => l.key);

/** Usage as parseReply returns it: `{ rowsRead: { 13: 5 } }` is 5 rows read in the hour 13:00 of the day. */
const usage = (spec = {}, day = DAY0) =>
  Object.fromEntries(KEYS.map((k) => [k, new Map(Object.entries(spec[k] ?? {}).map(([h, n]) => [day + Number(h) * HOUR, n]))]));
const metric = (d, key) => d.metrics.find((m) => m.key === key);

test("the limits are the quotas less the baseline reserves of ADR-0028", () => {
  assert.deepEqual(
    LIMITS.map((l) => [l.label, l.quota, l.reserve, l.quota - l.reserve]),
    [
      ["D1 rows read", 5_000_000, 9_941, 4_990_059],
      ["D1 rows written", 100_000, 155, 99_845],
      ["Worker requests", 100_000, 2_303, 97_697],
    ],
  );
});

test("the figures are the ones in the table of docs/operations.md", () => {
  const doc = readFileSync(new URL("../docs/operations.md", import.meta.url), "utf8");
  const n = (s) => Number(s.replaceAll(",", ""));
  for (const l of LIMITS) {
    const rows = [...doc.matchAll(new RegExp(`^\\| ${l.label} \\| ([0-9,]+) \\| ([0-9,]+) \\|$`, "gm"))];
    assert.equal(rows.length, 1, `the table has one row for ${l.label}`);
    assert.deepEqual([n(rows[0][1]), n(rows[0][2])], [l.quota, l.reserve], l.label);
  }
});

// The hours of the day, from the edges.
test("windowFor counts hours from the end of the last complete hour", () => {
  const cases = [
    // [time, hour, hours remaining, from, to]
    [at(0), 0, 24, at(-1), at(0)],
    [at(0, 12), 0, 24, at(-1), at(0)],
    [at(0, 59, 999), 0, 24, at(-1), at(0)],
    [at(1), 1, 23, at(0), at(1)],
    [at(1, 12), 1, 23, at(0), at(1)],
    [at(14, 12), 14, 10, at(0), at(14)],
    [at(22, 59, 999), 22, 2, at(0), at(22)],
    [at(23), 23, 1, at(0), at(23)],
    [at(23, 12), 23, 1, at(0), at(23)],
    [at(23, 59, 59 * 1000 + 999), 23, 1, at(0), at(23)],
    [at(24), 0, 24, at(23), at(24)],
  ];
  for (const [now, hour, remaining, from, to] of cases) {
    const w = windowFor(now);
    const what = now.toISOString();
    assert.deepEqual([w.hour, w.hoursRemaining, w.from, w.to], [hour, remaining, from.getTime(), to.getTime()], what);
    assert.equal(w.hourStart, to.getTime(), what);
    assert.equal(w.lastHour, to.getTime() - HOUR, what);
    assert.equal(w.dayStart, Math.floor(now.getTime() / (24 * HOUR)) * 24 * HOUR, what);
  }
});

test("windowFor needs a real time", () => {
  for (const bad of [new Date(NaN), 1_700_000_000_000, "2026-12-22T14:12:00Z", null, undefined]) {
    assert.throws(() => windowFor(bad), /no valid time/);
  }
});

test("projection: usage since 00:00 plus the last hour times the hours remaining", () => {
  // 14:12. Hours 0 to 12 used 10 rows each, hour 13 used 100: 130 + 100 since midnight,
  // and hours 14 to 23 (10 of them) at the last hour's 100.
  const spec = { rowsRead: { 13: 100 } };
  for (let h = 0; h <= 12; h += 1) spec.rowsRead[h] = 10;
  const m = metric(decide(at(14, 12), usage(spec)), "rowsRead");
  assert.equal(m.sinceMidnight, 230);
  assert.equal(m.lastHour, 100);
  assert.equal(m.hoursRemaining, 10);
  assert.equal(m.projection, 230 + 100 * 10);
  assert.equal(m.lastHourSeen, true);
});

test("the partial hour in progress is not counted, nor read as the last hour", () => {
  const d = decide(at(14, 59), usage({ rowsRead: { 12: 7, 13: 3, 14: 1_000_000_000 } }));
  const m = metric(d, "rowsRead");
  assert.deepEqual([m.sinceMidnight, m.lastHour, m.projection], [10, 3, 10 + 3 * 10]);
  assert.equal(d.asOf, "2026-12-22T14:00:00Z");
  assert.equal(d.lastHourStart, "2026-12-22T13:00:00Z");
});

test("at 00:xx nothing is used since midnight and the last hour is yesterday's 23:00", () => {
  const yesterday = DAY0 - 24 * HOUR;
  const u = usage({ rowsRead: { 23: 50, 22: 9_999 } }, yesterday);
  // Today's own first partial hour is out of the window and out of the sum.
  u.rowsRead.set(DAY0, 1_000_000_000);
  const m = metric(decide(at(0, 12), u), "rowsRead");
  assert.deepEqual([m.sinceMidnight, m.lastHour, m.hoursRemaining, m.projection], [0, 50, 24, 1200]);
  assert.equal(m.lastHourSeen, true);
});

test("at 01:xx the last hour is 00:00 and it is also all that was used", () => {
  const m = metric(decide(at(1, 12), usage({ rowsRead: { 0: 40 } })), "rowsRead");
  assert.deepEqual([m.sinceMidnight, m.lastHour, m.hoursRemaining, m.projection], [40, 40, 23, 40 + 40 * 23]);
});

test("at 23:xx one hour remains: usage through 22:59 plus the last hour once", () => {
  const spec = { rowsRead: { 0: 5, 21: 6, 22: 7, 23: 1_000_000_000 } };
  const m = metric(decide(at(23, 12), usage(spec)), "rowsRead");
  assert.deepEqual([m.sinceMidnight, m.lastHour, m.hoursRemaining, m.projection], [18, 7, 1, 25]);
});

test("an hour with no row is an hour with no usage, and the decision says so", () => {
  const m = metric(decide(at(14, 12), usage({ rowsRead: { 5: 100 } })), "rowsRead");
  assert.deepEqual([m.sinceMidnight, m.lastHour, m.lastHourSeen, m.projection], [100, 0, false, 100]);
  const none = decide(at(14, 12), usage());
  assert.deepEqual(none.metrics.map((x) => [x.projection, x.lastHourSeen]), [[0, false], [0, false], [0, false]]);
  assert.equal(none.switchOff, false);
});

test("a projection that reaches quota minus reserve switches G1 off, one below it does not", () => {
  // 12:12: 12 hours remain. Hour 0 holds r, hour 11 (the last) holds q: projection = r + q + 12 q.
  const q = 1000;
  for (const l of LIMITS) {
    const limit = l.quota - l.reserve;
    const at12 = (r) => decide(at(12, 12), usage({ [l.key]: { 0: r, 11: q } }));
    const exact = at12(limit - 13 * q);
    assert.equal(metric(exact, l.key).projection, limit, l.label);
    assert.equal(metric(exact, l.key).over, true, `${l.label} reaches its limit`);
    assert.equal(exact.switchOff, true, l.label);
    const below = at12(limit - 13 * q - 1);
    assert.equal(metric(below, l.key).projection, limit - 1, l.label);
    assert.equal(metric(below, l.key).over, false, `${l.label} one below its limit`);
    assert.equal(below.switchOff, false, l.label);
    // Only this metric is over.
    assert.deepEqual(exact.metrics.filter((m) => m.over).map((m) => m.key), [l.key]);
  }
});

test("each metric reads only its own usage", () => {
  const d = decide(at(12, 12), usage({ rowsWritten: { 11: 9_000 } }));
  assert.deepEqual(d.metrics.map((m) => m.dataset), ["d1", "d1", "w"]);
  assert.deepEqual(d.metrics.map((m) => m.lastHour), [0, 9_000, 0]);
  assert.deepEqual(d.metrics.map((m) => m.over), [false, true, false]);
});

test("the report shows each metric's usage, projection and limit", () => {
  const d = decide(at(12, 12), usage({ rowsRead: { 11: 1_000 }, rowsWritten: { 11: 9_000 } }));
  const text = report(d);
  assert.match(text, /as of 2026-12-22T12:00:00Z \(last complete hour: 2026-12-22T11:00:00Z\): \*\*switch G1 off\*\*/);
  assert.match(text, /^\| D1 rows read \| 1,000 \| 1,000 \| 12 \| 13,000 \| 4,990,059 \| ok \|$/m);
  assert.match(text, /^\| D1 rows written \| 9,000 \| 9,000 \| 12 \| 117,000 \| 99,845 \| \*\*over\*\* \|$/m);
  assert.match(text, /^\| Worker requests \| 0 \| 0 \| 12 \| 0 \| 97,697 \| ok \|$/m);
  assert.match(report(decide(at(12, 12), usage())), /G1 stays on\./);
});

/** A refusal with its own message, not a TypeError from reading what is not there. */
const refused = (e) => e instanceof Error && !(e instanceof TypeError);

// What the API sends back, in the shape of the query.
const win = windowFor(at(14, 12));
const row = (h, sum) => ({ dimensions: { datetimeHour: iso(DAY0 + h * HOUR) }, sum });
const reply = (over = {}) => ({
  data: {
    viewer: {
      accounts: [
        {
          d1: [row(12, { rowsRead: 100, rowsWritten: 2 }), row(13, { rowsRead: 150, rowsWritten: 3 })],
          w: [row(12, { requests: 20 }), row(13, { requests: 30 })],
          ...over,
        },
      ],
    },
  },
});

test("parseReply sums the hours of a good reply", () => {
  const u = parseReply(reply(), win);
  assert.deepEqual([...u.rowsRead], [[DAY0 + 12 * HOUR, 100], [DAY0 + 13 * HOUR, 150]]);
  assert.deepEqual([...u.rowsWritten], [[DAY0 + 12 * HOUR, 2], [DAY0 + 13 * HOUR, 3]]);
  assert.deepEqual([...u.requests], [[DAY0 + 12 * HOUR, 20], [DAY0 + 13 * HOUR, 30]]);
  // No rows at all: no usage, not an error.
  const empty = parseReply(reply({ d1: [], w: [] }), win);
  assert.deepEqual(KEYS.map((k) => empty[k].size), [0, 0, 0]);
  // errors: [] and errors: null are no errors.
  assert.doesNotThrow(() => parseReply({ ...reply(), errors: [] }, win));
  assert.doesNotThrow(() => parseReply({ ...reply(), errors: null }, win));
});

test("parseReply adds up several rows of one hour", () => {
  const u = parseReply(reply({ d1: [row(13, { rowsRead: 1, rowsWritten: 2 }), row(13, { rowsRead: 10, rowsWritten: 20 })] }), win);
  assert.deepEqual([u.rowsRead.get(DAY0 + 13 * HOUR), u.rowsWritten.get(DAY0 + 13 * HOUR)], [11, 22]);
});

test("parseReply refuses a reply that reports errors, even with data", () => {
  for (const errors of [[{ message: "not authorized" }], [{}], [{ message: "a" }, { message: "b" }], { message: "x" }]) {
    assert.throws(() => parseReply({ ...reply(), errors }, win), /reported errors/);
  }
  assert.throws(() => parseReply({ ...reply(), errors: [{ message: "quota exceeded" }] }, win), /quota exceeded/);
  assert.throws(() => parseReply({ ...reply(), errors: "denied" }, win), /reported errors: "denied"/);
});

test("parseReply refuses a reply that is not the one the query asks for", () => {
  const bad = [
    null,
    "text",
    [],
    {},
    { data: null },
    { data: {} },
    { data: { viewer: null } },
    { data: { viewer: { accounts: null } } },
    { data: { viewer: { accounts: [] } } },
    { data: { viewer: { accounts: [reply().data.viewer.accounts[0], reply().data.viewer.accounts[0]] } } },
    reply({ d1: undefined }),
    reply({ d1: null }),
    reply({ d1: {} }),
    reply({ w: undefined }),
    reply({ w: "none" }),
    { data: { viewer: { accounts: "x" } } },
    { data: { viewer: { accounts: { length: 1 } } } },
  ];
  for (const r of bad) assert.throws(() => parseReply(r, win), refused, JSON.stringify(r)?.slice(0, 80));
});

test("parseReply refuses a row it cannot place in the hours asked for", () => {
  const withRow = (r) => reply({ d1: [r] });
  const ok = { rowsRead: 1, rowsWritten: 1 };
  // The hour in progress, the hour before the window, an hour not on the hour, no hour.
  assert.throws(() => parseReply(withRow(row(14, ok)), win), /outside the hours asked for/);
  assert.throws(() => parseReply(withRow(row(-1, ok)), win), /outside the hours asked for/);
  assert.throws(() => parseReply(withRow({ dimensions: { datetimeHour: "2026-12-22T13:30:00Z" }, sum: ok }), win), /not the start of an hour/);
  assert.throws(() => parseReply(withRow({ dimensions: { datetimeHour: "2026-12-22T13:00:01Z" }, sum: ok }), win), /not the start of an hour/);
  // An array of the right text would parse as that text: it is no timestamp either.
  for (const stamp of [undefined, null, 1_700_000_000_000, "yesterday", "", ["2026-12-22T13:00:00Z"]]) {
    assert.throws(() => parseReply(withRow({ dimensions: { datetimeHour: stamp }, sum: ok }), win), /not the start of an hour/, String(stamp));
  }
  assert.throws(() => parseReply(withRow({ sum: ok }), win), /not the start of an hour/);
  assert.throws(() => parseReply(reply({ w: [row(14, { requests: 1 })] }), win), /outside the hours asked for/);
  // At 00:xx the window is yesterday's last hour, and today's first is out of it.
  const early = windowFor(at(0, 12));
  assert.doesNotThrow(() => parseReply(reply({ d1: [row(-1, ok)], w: [] }), early));
  assert.throws(() => parseReply(reply({ d1: [row(0, ok)], w: [] }), early), /outside the hours asked for/);
});

test("parseReply refuses a count that is not a whole number of at least zero", () => {
  for (const bad of [-1, 1.5, "7", null, undefined, Number.NaN, 2 ** 53, true, [1]]) {
    assert.throws(() => parseReply(reply({ d1: [row(13, { rowsRead: bad, rowsWritten: 1 })] }), win), /not a count/, String(bad));
    assert.throws(() => parseReply(reply({ d1: [row(13, { rowsRead: 1, rowsWritten: bad })] }), win), /not a count/, String(bad));
    assert.throws(() => parseReply(reply({ w: [row(13, { requests: bad })] }), win), /not a count/, String(bad));
  }
  assert.throws(() => parseReply(reply({ d1: [{ dimensions: row(13, {}).dimensions }] }), win), /not a count/);
  assert.doesNotThrow(() => parseReply(reply({ d1: [row(13, { rowsRead: 0, rowsWritten: 0 })] }), win));
});

test("parseReply refuses a list that filled the row limit, which may have been cut short", () => {
  const rows = (n) => Array.from({ length: n }, () => row(13, { rowsRead: 1, rowsWritten: 1 }));
  assert.doesNotThrow(() => parseReply(reply({ d1: rows(99) }), win));
  assert.throws(() => parseReply(reply({ d1: rows(100) }), win), /cut short/);
  assert.throws(() => parseReply(reply({ w: Array.from({ length: 100 }, () => row(13, { requests: 1 })) }), win), /cut short/);
});

// The request.
const EXPECTED_QUERY = `query($a: string!) { viewer { accounts(filter: {accountTag: $a}) {
  d1: d1AnalyticsAdaptiveGroups(limit: 100, filter: {datetimeHour_geq: "2026-12-22T00:00:00Z", datetimeHour_lt: "2026-12-22T14:00:00Z"}) {
    dimensions { datetimeHour } sum { rowsRead rowsWritten } }
  w: workersInvocationsAdaptive(limit: 100, filter: {datetimeHour_geq: "2026-12-22T00:00:00Z", datetimeHour_lt: "2026-12-22T14:00:00Z"}) {
    dimensions { datetimeHour } sum { requests } }
} } }`;

test("the request asks for the complete hours of the day, by hour, over every database and script", () => {
  const r = buildRequest("acct", windowFor(at(14, 12)));
  assert.equal(r.query, EXPECTED_QUERY);
  assert.deepEqual(r.variables, { a: "acct" });
  // At 00:xx the day has no complete hour: the one before midnight is asked for.
  const early = buildRequest("acct", windowFor(at(0, 12))).query;
  assert.match(early, /datetimeHour_geq: "2026-12-21T23:00:00Z", datetimeHour_lt: "2026-12-22T00:00:00Z"/);
  // Never narrowed to one database or one script.
  assert.doesNotMatch(r.query, /databaseId|scriptName/);
});

/** A fetch that answers with `answer`, and keeps what it was asked. */
const fetchOf = (answer) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return typeof answer === "function" ? answer(url, init) : answer;
  };
  return { fetchImpl, calls };
};
const ok = (body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });

test("check posts the query with the bearer token and decides on the reply", async () => {
  const { fetchImpl, calls } = fetchOf(ok(reply()));
  const d = await check({ now: at(14, 12), token: "tok-123", account: "acct-456", fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_URL);
  assert.equal(API_URL, "https://api.cloudflare.com/client/v4/graphql");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer tok-123");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), buildRequest("acct-456", windowFor(at(14, 12))));
  assert.deepEqual(d.metrics.map((m) => [m.key, m.sinceMidnight, m.lastHour]), [["rowsRead", 250, 150], ["rowsWritten", 5, 3], ["requests", 50, 30]]);
  assert.equal(d.switchOff, false);
});

test("check fails, rather than decide, on an API error or a reply it cannot read", async () => {
  const run = (answer) => check({ now: at(14, 12), token: "tok-123", account: "acct-456", fetchImpl: fetchOf(answer).fetchImpl });
  await assert.rejects(run(new Response("denied", { status: 403 })), /HTTP 403 \(the token needs Account Analytics: Read/);
  await assert.rejects(run(new Response("<html>bad gateway</html>", { status: 502 })), /HTTP 502.*bad gateway/);
  await assert.rejects(run(ok("<html>not json</html>")), /not JSON/);
  await assert.rejects(run(ok({ errors: [{ message: "unknown field" }], data: null })), /unknown field/);
  await assert.rejects(run(ok({ data: { viewer: { accounts: [] } } })), /no\b|0 accounts/);
  await assert.rejects(run(() => Promise.reject(new TypeError("fetch failed"))), /could not be reached: fetch failed/);
});

test("main prints the report, and writes the decision and the report where the workflow reads them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "g1-guard-"));
  const env = { CLOUDFLARE_ANALYTICS_TOKEN: "tok-123", CLOUDFLARE_ACCOUNT_ID: "acct-456", GITHUB_OUTPUT: join(dir, "out"), G1_GUARD_REPORT: join(dir, "report.md") };
  writeFileSync(env.GITHUB_OUTPUT, "earlier=1\n");
  const lines = [];
  const code = await main({ env, now: at(14, 12), fetchImpl: fetchOf(ok(reply())).fetchImpl, log: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8"), "earlier=1\nswitch_off=false\n");
  assert.equal(readFileSync(env.G1_GUARD_REPORT, "utf8"), report(decide(at(14, 12), parseReply(reply(), windowFor(at(14, 12))))));
  assert.match(lines.join("\n"), /G1 stays on\./);
  assert.doesNotMatch(lines.join("\n"), /tok-123|acct-456/);

  // A breach: 10,000 rows written in the last hour, 10,000 + 10 x 10,000 projected.
  const hot = reply({ d1: [row(13, { rowsRead: 1, rowsWritten: 10_000 })] });
  const out2 = join(dir, "out2");
  const code2 = await main({ env: { ...env, GITHUB_OUTPUT: out2 }, now: at(14, 12), fetchImpl: fetchOf(ok(hot)).fetchImpl, log: () => {} });
  assert.equal(code2, 0);
  assert.equal(readFileSync(out2, "utf8"), "switch_off=true\n");
});

/** Run `main` at 14:12 against `body`, with an output file and a report file. */
async function mainAt(body, now = at(14, 12)) {
  const dir = mkdtempSync(join(tmpdir(), "g1-guard-"));
  const env = { CLOUDFLARE_ANALYTICS_TOKEN: "tok-123", CLOUDFLARE_ACCOUNT_ID: "acct-456", GITHUB_OUTPUT: join(dir, "out"), G1_GUARD_REPORT: join(dir, "report.md") };
  const lines = [];
  const code = await main({ env, now, fetchImpl: fetchOf(ok(body)).fetchImpl, log: (l) => lines.push(l) });
  const read = (f) => { try { return readFileSync(f, "utf8"); } catch { return null; } };
  return { code, lines, output: read(env.GITHUB_OUTPUT), report: read(env.G1_GUARD_REPORT) };
}
const annotations = (lines, kind) => lines.filter((l) => l.startsWith(`::${kind}::`));

test("main warns of a request count without a row for the last hour, and still decides", async () => {
  const r = await mainAt(reply({ w: [row(5, { requests: 1 })] }));
  assert.equal(r.code, 0);
  assert.equal(r.output, "switch_off=false\n");
  assert.equal(annotations(r.lines, "error").length, 0);
  const warnings = annotations(r.lines, "warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Worker requests.*2026-12-22T13:00:00Z/);
});

test("main alerts, and decides nothing, when the last complete hour has no D1 row and no quota is over", async () => {
  // The G2 cron writes to D1 every ten minutes: a complete hour without a row is stale analytics.
  for (const d1 of [[], [row(5, { rowsRead: 1, rowsWritten: 1 })], [row(12, { rowsRead: 1, rowsWritten: 1 })]]) {
    const r = await mainAt(reply({ d1 }));
    assert.equal(r.code, 1, JSON.stringify(d1));
    const errors = annotations(r.lines, "error");
    assert.equal(errors.length, 1, "one annotation");
    assert.match(errors[0], /^::error::The G1 guard cannot decide, so it switches nothing off: no analytics row for D1 rows read and D1 rows written in the last complete hour \(2026-12-22T13:00:00Z\)/);
    assert.equal(errors[0].split("\n").length, 1);
    assert.doesNotMatch(errors[0], /tok-123|acct-456/);
    assert.equal(r.output, null, "no switch_off is written, true or false");
    assert.equal(r.report, report(decide(at(14, 12), parseReply(reply({ d1 }), windowFor(at(14, 12))))), "the report is kept for the run summary");
    assert.equal(annotations(r.lines, "warning").length, 0);
  }
  // At 00:xx the hour asked for is yesterday's 23:00, and it has the same rule.
  const early = await mainAt({ data: { viewer: { accounts: [{ d1: [], w: [row(-1, { requests: 1 })] }] } } }, at(0, 12));
  assert.equal(early.code, 1);
  assert.match(annotations(early.lines, "error")[0], /2026-12-21T23:00:00Z/);
  // A request gap beside it is still only a warning: one error in all.
  const both = await mainAt(reply({ d1: [], w: [] }));
  assert.equal(both.code, 1);
  assert.equal(annotations(both.lines, "error").length, 1);
  assert.equal(annotations(both.lines, "warning").length, 1);
  assert.match(annotations(both.lines, "warning")[0], /Worker requests/);
});

test("main still switches G1 off for a breach found in a day whose last hour has no D1 row", async () => {
  // 99,845 rows written before 13:00 reach the limit with nothing projected from the missing hour.
  const r = await mainAt(reply({ d1: [row(5, { rowsRead: 0, rowsWritten: 99_845 })] }));
  assert.equal(r.code, 0);
  assert.equal(r.output, "switch_off=true\n");
  assert.equal(annotations(r.lines, "error").length, 0);
  assert.equal(annotations(r.lines, "warning").length, 2, "one for each D1 metric");
  assert.match(annotations(r.lines, "warning").join("\n"), /D1 rows read[^]*D1 rows written[^]*G1 goes off all the same/);
  // And when the quota is far off, the same gap gives no decision at all.
  assert.equal((await mainAt(reply({ d1: [row(5, { rowsRead: 0, rowsWritten: 99_844 })] }))).code, 1);
});

test("main exits 1 and decides nothing when the configuration or the analytics are wrong", async () => {
  const dir = mkdtempSync(join(tmpdir(), "g1-guard-"));
  const good = { CLOUDFLARE_ANALYTICS_TOKEN: "tok-123", CLOUDFLARE_ACCOUNT_ID: "acct-456", GITHUB_OUTPUT: join(dir, "out"), G1_GUARD_REPORT: join(dir, "report.md") };
  const attempt = async (env, answer = ok(reply())) => {
    const lines = [];
    const code = await main({ env, now: at(14, 12), fetchImpl: fetchOf(answer).fetchImpl, log: (l) => lines.push(l) });
    return { code, text: lines.join("\n") };
  };
  for (const name of ["CLOUDFLARE_ANALYTICS_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    for (const value of [undefined, ""]) {
      const r = await attempt({ ...good, [name]: value });
      assert.equal(r.code, 1, `${name} ${JSON.stringify(value)}`);
      assert.match(r.text, new RegExp(`^::error::.*${name} is not set`));
    }
  }
  const multiline = ok({ errors: [{ message: "unknown field\n  at line 3\r\nclose" }] });
  for (const answer of [new Response("denied", { status: 403 }), ok({ errors: [{ message: "x" }] }), ok("nope"), multiline, new Response("a\nb\nc", { status: 502 })]) {
    const r = await attempt(good, answer);
    assert.equal(r.code, 1);
    assert.match(r.text, /^::error::The G1 guard cannot decide, so it switches nothing off: /);
    assert.doesNotMatch(r.text, /tok-123|acct-456/);
    assert.equal(r.text.split("\n").length, 1, "one line, so that the annotation shows it whole");
  }
  // Nothing was written by any of these: the workflow must not find a decision.
  assert.throws(() => readFileSync(good.GITHUB_OUTPUT), { code: "ENOENT" });
  assert.throws(() => readFileSync(good.G1_GUARD_REPORT), { code: "ENOENT" });
});

test("rankReleases lists the release tags highest first, each once, as the deploy gate reads versions", () => {
  assert.deepEqual(rankReleases(["v1.9.9", "v1.10.0", "v0.7.1"]), ["v1.10.0", "v1.9.9", "v0.7.1"]);
  assert.deepEqual(rankReleases(["v1.2.3", "v1.2.10", "v1.2.9", "v1.2.10"]), ["v1.2.10", "v1.2.9", "v1.2.3"]);
  assert.deepEqual(rankReleases(["v9007199254740992.0.0", "v9007199254740993.0.0"]), ["v9007199254740993.0.0", "v9007199254740992.0.0"]);
  // Names outside the release grammar are not release tags.
  assert.deepEqual(rankReleases(["v0.7.1", "v99.0.0-rc1", "v01.2.3", "99.0.0", "main", "v1.2", "v1.2.3.4", "", " v50.0.0", null]), ["v0.7.1"]);
  assert.deepEqual(rankReleases(["main", "v1.2"]), []);
  assert.deepEqual(rankReleases([]), []);
});

// The release tags, as the deploy gate sees them through the GitHub API: faked as in ci-gate.test.mjs.
const REPO = "own/repo";
const gsha = (n) => n.toString(16).padStart(40, "0");
const TIP = gsha(0x4444);
const ROOT = gsha(0x5555);
const CI = { success: ["completed", "success"], failure: ["completed", "failure"], in_progress: ["in_progress", null] };

/**
 * The repository's tags as a Map of API path to reply (an Error: the call
 * fails). `tags` are in the order they were made, oldest first, each `{ name,
 * ci, cargo, annotated }`: `ci` is success (the default), failure,
 * in_progress or none, `cargo` the version in the tag's Cargo.toml, and a tag
 * that is not `annotated` (default true) is a lightweight one. The tag list
 * is returned in that order, not sorted.
 */
function releaseWorld(tags) {
  const routes = new Map();
  const set = (p, v) => routes.set(p, v);
  const commits = tags.map((_, i) => gsha(0x1000 + i));
  tags.forEach((t, i) => {
    const object = gsha(0x2000 + i);
    set(`repos/${REPO}/git/ref/tags/${t.name}`, {
      ref: `refs/tags/${t.name}`,
      object: t.annotated === false ? { type: "commit", sha: commits[i] } : { type: "tag", sha: object },
    });
    set(`repos/${REPO}/git/tags/${object}`, { tag: t.name, object: { type: "commit", sha: commits[i] } });
    const toml = `[workspace.package]\nversion = "${t.cargo ?? t.name.slice(1)}"\n`;
    set(`repos/${REPO}/contents/Cargo.toml?ref=${commits[i]}`, { type: "file", encoding: "base64", content: Buffer.from(toml).toString("base64") });
    const [status, conclusion] = CI[t.ci ?? "success"] ?? [];
    const runs = t.ci === "none" ? [] : [{ id: 100 + i, head_sha: commits[i], head_branch: t.name, event: "push", status, conclusion, run_number: 1, run_attempt: 1 }];
    set(`repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${commits[i]}&per_page=100&page=1`, { total_count: runs.length, workflow_runs: runs });
  });
  // main: TIP, then the tags' commits newest first, then a root.
  const chain = [TIP, ...[...commits].reverse(), ROOT];
  const list = chain.map((id, k) => ({ sha: id, parents: k + 1 < chain.length ? [{ sha: chain[k + 1] }] : [] }));
  list.forEach((c, k) => set(`repos/${REPO}/commits?sha=${c.sha}&per_page=100`, list.slice(k)));
  set(`repos/${REPO}/git/ref/heads/main`, { ref: "refs/heads/main", object: { type: "commit", sha: TIP } });
  set(`repos/${REPO}/tags?per_page=100&page=1`, tags.map((t) => ({ name: t.name })));
  return routes;
}

const releaseApi = (routes, calls = []) => async (p) => {
  calls.push(p);
  const v = routes.get(p);
  if (v === undefined) throw new Error(`unexpected path ${p}`);
  if (v instanceof Error) throw v;
  return v;
};
const names = (...v) => v.map((name) => ({ name }));
const asked = (calls, tag) => calls.includes(`repos/${REPO}/git/ref/tags/${tag}`);

test("a switch-off deploys the highest release tag when it passes the deploy gate, without a rollback", async () => {
  const calls = [];
  const r = await pickTag({ repo: REPO, api: releaseApi(releaseWorld(names("v0.7.0", "v0.7.1", "v0.7.2")), calls) });
  assert.deepEqual([r.tag, r.rollback, r.tried], ["v0.7.2", false, []]);
  assert.equal(asked(calls, "v0.7.1"), false, "no lower tag is looked at");
  // The tags are ranked by version, not by the order the API lists them.
  const shuffled = await pickTag({ repo: REPO, api: releaseApi(releaseWorld(names("v0.10.0", "v0.9.9", "v0.2.0"))) });
  assert.deepEqual([shuffled.tag, shuffled.rollback], ["v0.10.0", false]);
});

test("a switch-off deploys the first lower tag that passes, as a rollback, when the higher ones do not", async () => {
  // v0.7.3 has red CI, v0.7.2 is still in CI (the deploy that follows it has not happened): production runs v0.7.1.
  const world = releaseWorld([{ name: "v0.7.0" }, { name: "v0.7.1" }, { name: "v0.7.2", ci: "in_progress" }, { name: "v0.7.3", ci: "failure" }]);
  const calls = [];
  const r = await pickTag({ repo: REPO, api: releaseApi(world, calls) });
  assert.deepEqual([r.tag, r.rollback], ["v0.7.1", true]);
  assert.deepEqual(r.tried.map((t) => t.tag), ["v0.7.3", "v0.7.2"]);
  assert.match(r.tried[0].reason, /CI on [0-9a-f]{40} concluded failure/);
  assert.match(r.tried[1].reason, /still in_progress/);
  assert.equal(asked(calls, "v0.7.0"), false, "the walk stops at the first that passes");
});

test("every refusal of the gate sends the walk on to the next tag", async () => {
  const world = releaseWorld([
    { name: "v0.6.0" },
    { name: "v0.6.1", ci: "none" },
    { name: "v0.6.2", cargo: "0.6.9" },
    { name: "v0.6.3", annotated: false },
  ]);
  const r = await pickTag({ repo: REPO, api: releaseApi(world) });
  assert.deepEqual([r.tag, r.rollback], ["v0.6.0", true]);
  assert.deepEqual(r.tried.map((t) => t.tag), ["v0.6.3", "v0.6.2", "v0.6.1"]);
  assert.match(r.tried[0].reason, /not an annotated tag/);
  assert.match(r.tried[1].reason, /workspace version is 0\.6\.9/);
  assert.match(r.tried[2].reason, /no CI run/);
});

test("a tag that is not on main's history does not pass either", async () => {
  const world = releaseWorld([{ name: "v0.5.0" }, { name: "v0.5.1" }]);
  // main's tip is v0.5.0's commit: v0.5.1's commit is on no first-parent chain from it.
  const tip = gsha(0x1000);
  world.set(`repos/${REPO}/git/ref/heads/main`, { ref: "refs/heads/main", object: { type: "commit", sha: tip } });
  world.set(`repos/${REPO}/commits?sha=${tip}&per_page=100`, [{ sha: tip, parents: [{ sha: ROOT }] }, { sha: ROOT, parents: [] }]);
  const r = await pickTag({ repo: REPO, api: releaseApi(world) });
  assert.deepEqual([r.tag, r.rollback], ["v0.5.0", true]);
  assert.match(r.tried[0].reason, /not on main's first-parent history/);
});

test("the walk is bounded, and gives no tag when none of the highest passes", async () => {
  assert.equal(TAG_WALK_LIMIT, 10);
  const all = Array.from({ length: 12 }, (_, i) => ({ name: `v0.1.${i}`, ci: "failure" }));
  const calls = [];
  const r = await pickTag({ repo: REPO, api: releaseApi(releaseWorld(all), calls) });
  assert.equal(r.tag, null);
  assert.equal(r.rollback, false);
  assert.deepEqual(r.tried.map((t) => t.tag), Array.from({ length: 10 }, (_, i) => `v0.1.${11 - i}`));
  assert.equal(r.ranked, 12);
  assert.equal(asked(calls, "v0.1.1"), false, "the 11th tag is not asked about");
  assert.equal(asked(calls, "v0.1.2"), true, "the 10th is");
  // A passing tag beyond the bound is not reached; one inside it is.
  const deep = [{ name: "v0.1.0" }, ...Array.from({ length: 10 }, (_, i) => ({ name: `v0.1.${i + 1}`, ci: "failure" }))];
  assert.equal((await pickTag({ repo: REPO, api: releaseApi(releaseWorld(deep)) })).tag, null);
  const near = [{ name: "v0.1.0" }, ...Array.from({ length: 9 }, (_, i) => ({ name: `v0.1.${i + 1}`, ci: "failure" }))];
  assert.equal((await pickTag({ repo: REPO, api: releaseApi(releaseWorld(near)) })).tag, "v0.1.0");
  assert.equal((await pickTag({ repo: REPO, api: releaseApi(releaseWorld(all)), limit: 2 })).tried.length, 2);
  assert.equal((await pickTag({ repo: REPO, api: releaseApi(releaseWorld([])) })).ranked, 0);
});

test("a GitHub API failure stops the walk: it says nothing about the tag, so no lower tag is tried", async () => {
  const world = releaseWorld([{ name: "v0.7.0" }, { name: "v0.7.1" }]);
  const calls = [];
  world.set(`repos/${REPO}/git/ref/heads/main`, new Error("HTTP 502"));
  await assert.rejects(pickTag({ repo: REPO, api: releaseApi(world, calls) }), /could not be asked about v0\.7\.1: GitHub API unavailable: HTTP 502/);
  assert.equal(asked(calls, "v0.7.0"), false);
  // The tag list itself.
  const noList = releaseWorld([{ name: "v0.7.0" }]);
  noList.set(`repos/${REPO}/tags?per_page=100&page=1`, new Error("HTTP 500"));
  await assert.rejects(pickTag({ repo: REPO, api: releaseApi(noList) }), /HTTP 500/);
});

test("releaseTag writes the tag and whether it is a rollback where the workflow reads them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "g1-guard-tag-"));
  const attempt = async (tags, env = {}, api) => {
    const out = join(dir, `out-${Math.random()}`);
    writeFileSync(out, "earlier=1\n");
    const lines = [];
    const code = await releaseTag({ env: { GITHUB_REPOSITORY: REPO, GITHUB_OUTPUT: out, ...env }, api: api ?? releaseApi(releaseWorld(tags)), log: (l) => lines.push(l) });
    return { code, lines, out: readFileSync(out, "utf8") };
  };
  const top = await attempt([{ name: "v0.7.0" }, { name: "v0.7.1" }]);
  assert.deepEqual([top.code, top.out], [0, "earlier=1\ntag=v0.7.1\nrollback=false\n"]);
  assert.deepEqual(top.lines, ["Deploy v0.7.1."]);
  const lower = await attempt([{ name: "v0.7.0" }, { name: "v0.7.1", ci: "failure" }]);
  assert.deepEqual([lower.code, lower.out], [0, "earlier=1\ntag=v0.7.0\nrollback=true\n"]);
  assert.match(lower.lines[0], /^v0\.7\.1 does not pass the deploy gate: .*concluded failure/);
  assert.match(lower.lines[1], /^Deploy v0\.7\.0, as a rollback/);

  // No tag passes, the repository has none, the API fails, no repository: an error, and nothing written.
  const red = await attempt([{ name: "v0.7.0", ci: "failure" }, { name: "v0.7.1", ci: "failure" }]);
  const errors = (r) => r.lines.filter((l) => l.startsWith("::error::"));
  assert.deepEqual([red.code, red.out], [1, "earlier=1\n"]);
  assert.equal(errors(red).length, 1);
  assert.match(errors(red)[0], /^::error::The G1 guard cannot choose a release tag to deploy: no release tag passes the deploy gate \(all 2 tried\), so no deploy was started$/);
  const many = await attempt(Array.from({ length: 12 }, (_, i) => ({ name: `v0.1.${i}`, ci: "failure" })));
  assert.match(errors(many)[0], /the highest 10 of 12 tried/);
  const none = await attempt([]);
  assert.deepEqual([none.code, none.out], [1, "earlier=1\n"]);
  assert.match(errors(none)[0], /no release tag vMAJOR\.MINOR\.PATCH/);
  const down = await attempt([], {}, async () => { throw new Error("HTTP 502\nBad Gateway"); });
  assert.equal(down.code, 1);
  assert.equal(errors(down).length, 1);
  assert.match(errors(down)[0], /HTTP 502 Bad Gateway$/);
  const bare = await attempt([{ name: "v0.7.0" }], { GITHUB_REPOSITORY: "" });
  assert.deepEqual([bare.code, bare.out], [1, "earlier=1\n"]);
  assert.match(errors(bare)[0], /GITHUB_REPOSITORY is not set/);
});

// The command line, as the workflow runs it. A preload stands in for the API: it answers the
// query with a row for every hour the query asks for, so the request and the reader meet for real.
const STUB = `
globalThis.fetch = async (url, init) => {
  const q = JSON.parse(init.body).query;
  const [from, to] = [...q.matchAll(/datetimeHour_(?:geq|lt): "([^"]+)"/g)].slice(0, 2).map((m) => Date.parse(m[1]));
  const hours = [];
  for (let t = from; t < to; t += 3_600_000) hours.push(new Date(t).toISOString());
  const per = Number(process.env.G1_STUB_ROWS_WRITTEN);
  if (process.env.G1_STUB_MODE === "denied") return new Response("denied", { status: 403 });
  const noD1 = process.env.G1_STUB_MODE === "no-d1";
  return new Response(JSON.stringify({ data: { viewer: { accounts: [{
    d1: noD1 ? [] : hours.map((h) => ({ dimensions: { datetimeHour: h }, sum: { rowsRead: 10, rowsWritten: per } })),
    w: hours.map((h) => ({ dimensions: { datetimeHour: h }, sum: { requests: 5 } })),
  }] } } }));
};
`;

const cli = (env, args = []) => {
  const dir = mkdtempSync(join(tmpdir(), "g1-guard-cli-"));
  writeFileSync(join(dir, "stub.mjs"), STUB);
  const r = spawnSync(process.execPath, ["--import", join(dir, "stub.mjs"), new URL("./g1-guard.mjs", import.meta.url).pathname, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(dir, "out"), G1_GUARD_REPORT: join(dir, "report.md"), ...env },
  });
  const read = (f) => { try { return readFileSync(join(dir, f), "utf8"); } catch { return null; } };
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, output: read("out"), report: read("report.md") };
};

test("the command line decides for the time it runs at", () => {
  const keys = { CLOUDFLARE_ANALYTICS_TOKEN: "tok-123", CLOUDFLARE_ACCOUNT_ID: "acct-456" };
  // 1 row written an hour: far under the limit, at any hour of the day.
  const calm = cli({ ...keys, G1_STUB_ROWS_WRITTEN: "1" });
  assert.deepEqual([calm.status, calm.output], [0, "switch_off=false\n"]);
  assert.match(calm.stdout, /G1 stays on\./);
  assert.equal(`${calm.report}\n`, calm.stdout);
  // 100,000 rows an hour: over it at any hour (the last complete hour alone is, at 23:xx too).
  const hot = cli({ ...keys, G1_STUB_ROWS_WRITTEN: "100000" });
  assert.deepEqual([hot.status, hot.output], [0, "switch_off=true\n"]);
  assert.match(hot.stdout, /\*\*switch G1 off\*\*/);
  assert.doesNotMatch(calm.stdout + hot.stdout + calm.stderr + hot.stderr, /tok-123|acct-456/);
});

test("the command line fails, and decides nothing, without its configuration or on an API error", () => {
  const keys = { CLOUDFLARE_ANALYTICS_TOKEN: "tok-123", CLOUDFLARE_ACCOUNT_ID: "acct-456", G1_STUB_ROWS_WRITTEN: "1" };
  const bare = cli({ G1_STUB_ROWS_WRITTEN: "1" });
  assert.deepEqual([bare.status, bare.output, bare.report], [1, null, null]);
  assert.match(bare.stdout, /^::error::.*CLOUDFLARE_ANALYTICS_TOKEN is not set/);
  const denied = cli({ ...keys, G1_STUB_MODE: "denied" });
  assert.deepEqual([denied.status, denied.output, denied.report], [1, null, null]);
  assert.match(denied.stdout, /HTTP 403/);
  // No D1 row for the last complete hour and no breach: an alert (exit 1), the report kept, no decision.
  const stale = cli({ ...keys, G1_STUB_MODE: "no-d1" });
  assert.deepEqual([stale.status, stale.output], [1, null]);
  assert.match(stale.stdout, /::error::The G1 guard cannot decide, so it switches nothing off: no analytics row for D1 rows read and D1 rows written/);
  assert.match(stale.report, /G1 stays on\./);
});

// `release-tag` as the workflow runs it, with a fake `gh` first on PATH that answers from a table.
const releaseCli = (routes, args = ["release-tag"], env = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "g1-guard-gh-"));
  const table = join(dir, "routes.json");
  writeFileSync(table, JSON.stringify(Object.fromEntries([...routes].map(([k, v]) => [k, v instanceof Error ? { __fail: true } : v]))));
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const routes = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(table)}, "utf8"));
const p = process.argv[3];
if (process.argv[2] !== "api" || !(p in routes)) { console.error("unexpected call " + process.argv.slice(2).join(" ")); process.exit(1); }
if (routes[p] === null) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
if (routes[p].__fail) { console.error("gh: Bad Gateway (HTTP 502)"); process.exit(1); }
console.log(JSON.stringify(routes[p]));
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const out = join(dir, "out");
  const r = spawnSync(process.execPath, [new URL("./g1-guard.mjs", import.meta.url).pathname, ...args], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_OUTPUT: out, ...env },
  });
  let output = null;
  try { output = readFileSync(out, "utf8"); } catch { /* nothing written */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, output };
};

test("the command line names the release tag to deploy, through gh", () => {
  const hit = releaseCli(releaseWorld([{ name: "v0.7.0" }, { name: "v0.7.1" }]));
  assert.deepEqual([hit.status, hit.output], [0, "tag=v0.7.1\nrollback=false\n"]);
  const lower = releaseCli(releaseWorld([{ name: "v0.7.0" }, { name: "v0.7.1", ci: "failure" }]));
  assert.deepEqual([lower.status, lower.output], [0, "tag=v0.7.0\nrollback=true\n"]);
  const red = releaseCli(releaseWorld([{ name: "v0.7.0", ci: "failure" }]));
  assert.deepEqual([red.status, red.output], [1, null]);
  assert.match(red.stdout, /::error::The G1 guard cannot choose a release tag to deploy: no release tag passes/);
  const down = releaseWorld([{ name: "v0.7.0" }]);
  down.set(`repos/${REPO}/git/ref/heads/main`, new Error("HTTP 502"));
  const failed = releaseCli(down);
  assert.deepEqual([failed.status, failed.output], [1, null]);
  assert.match(failed.stdout, /GitHub API unavailable: .*HTTP 502/);
  assert.equal(releaseCli(releaseWorld([]), ["release-tag"], { GITHUB_REPOSITORY: "" }).status, 1);
});

test("the command line refuses an argument it does not know", () => {
  const world = releaseWorld([{ name: "v0.7.0" }]);
  for (const args of [["highest-release"], ["nonsense"], ["release-tag", "extra"]]) {
    const r = releaseCli(world, args);
    assert.deepEqual([r.status, r.output, r.stdout], [2, null, ""], args.join(" "));
    assert.match(r.stderr, /usage: g1-guard\.mjs \[release-tag\]/);
  }
});
