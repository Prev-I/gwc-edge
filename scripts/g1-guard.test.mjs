// Tests for g1-guard.mjs, with the API mocked: `node --test scripts/*.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL, LIMITS, buildRequest, check, decide, highestRelease, main, parseReply, report, windowFor } from "./g1-guard.mjs";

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

test("main warns of a last hour without a row, and still decides", async () => {
  const lines = [];
  const code = await main({
    env: { CLOUDFLARE_ANALYTICS_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" },
    now: at(14, 12),
    fetchImpl: fetchOf(ok(reply({ d1: [row(5, { rowsRead: 1, rowsWritten: 1 })], w: [row(13, { requests: 1 })] }))).fetchImpl,
    log: (l) => lines.push(l),
  });
  assert.equal(code, 0);
  const warnings = lines.filter((l) => l.startsWith("::warning::"));
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /D1 rows read.*2026-12-22T13:00:00Z/);
  assert.match(warnings[1], /D1 rows written/);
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

test("highestRelease reads versions as the deploy gate does", () => {
  assert.equal(highestRelease(["v1.9.9", "v1.10.0", "v0.7.1"]), "v1.10.0");
  assert.equal(highestRelease(["v0.7.1", "v0.7.0", "v0.6.9"]), "v0.7.1");
  assert.equal(highestRelease(["v1.2.3", "v1.2.10", "v1.2.9"]), "v1.2.10");
  assert.equal(highestRelease(["v9007199254740993.0.0", "v9007199254740992.0.0"]), "v9007199254740993.0.0");
  // Names outside the release grammar never win.
  assert.equal(highestRelease(["v0.7.1", "v99.0.0-rc1", "v01.2.3", "99.0.0", "main", "v1.2", "v1.2.3.4", "", " v50.0.0"]), "v0.7.1");
  assert.equal(highestRelease(["main", "v1.2"]), null);
  assert.equal(highestRelease([]), null);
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
  return new Response(JSON.stringify({ data: { viewer: { accounts: [{
    d1: hours.map((h) => ({ dimensions: { datetimeHour: h }, sum: { rowsRead: 10, rowsWritten: per } })),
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
});

test("the command line names the highest release tag on stdin", () => {
  const run = (input, args = ["highest-release"]) =>
    spawnSync(process.execPath, [new URL("./g1-guard.mjs", import.meta.url).pathname, ...args], { input, encoding: "utf8" });
  const hit = run("v0.7.0\nv0.10.0\nv0.9.9\nmain\n");
  assert.deepEqual([hit.status, hit.stdout], [0, "v0.10.0\n"]);
  const none = run("main\nv1.2\n");
  assert.equal(none.status, 1);
  assert.equal(none.stdout, "");
  assert.equal(run("", ["highest-release"]).status, 1);
  assert.equal(run("v1.0.0\n", ["nonsense"]).status, 2);
});
