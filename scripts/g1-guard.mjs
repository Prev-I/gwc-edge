#!/usr/bin/env node
// The G1 guard (ADR-0028, "When to switch G1 off"): once an hour, project each
// of the account's three daily quotas through midnight UTC from Cloudflare's
// GraphQL Analytics API, and say whether G1 has to be switched off. It only
// decides. The workflow acts on the decision (.github/workflows/g1-guard.yml),
// and a reply it cannot trust is an error that switches nothing off.
//
//   node scripts/g1-guard.mjs               the hourly check
//   node scripts/g1-guard.mjs release-tag   the tag a switch-off deploys: the
//                                           highest release tag that passes the
//                                           deploy gate, as a rollback if it is
//                                           not the highest of all
//
// Env (the check): CLOUDFLARE_ANALYTICS_TOKEN  a token with Account Analytics: Read
//                  CLOUDFLARE_ACCOUNT_ID       the account whose quotas are read
//                  GITHUB_OUTPUT               where `switch_off=true|false` goes
//                  G1_GUARD_REPORT             where the Markdown report is written
// Env (release-tag): GITHUB_REPOSITORY         owner/repo
//                  GH_TOKEN                    read access to contents and actions
//                  GITHUB_OUTPUT               where `tag=` and `rollback=true|false` go
//
// Exit 0: a decision was made (see switch_off). Exit 1: no decision, and G1
// stays as it is: missing configuration, an API error, a reply that is not
// what the query asks for, or no row of D1 analytics for the last complete
// hour with no breach to act on (the cache's own cron writes to D1 every ten
// minutes, so the analytics are stale or the query is wrong: an alert, not a
// switch-off). Node core modules only, on the runner's own Node.
import { appendFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API_UNAVAILABLE, compareVersions, gate, ghApi, listTags, parseRelease } from "./ci-gate.mjs";

export const API_URL = "https://api.cloudflare.com/client/v4/graphql";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** More rows than a day has hours, so a reply that fills it was cut short. */
const ROW_LIMIT = 100;

/**
 * Each daily quota of the Free plan and the reserve ADR-0028 keeps below it:
 * the busiest hour of the G2-only baseline week. The same figures are in the
 * table of docs/operations.md, "Optional G1 monitoring", and a test fails when
 * the two differ. `dataset` is the GraphQL field the metric is read from.
 */
export const LIMITS = [
  { key: "rowsRead", label: "D1 rows read", quota: 5_000_000, reserve: 9_941, dataset: "d1" },
  { key: "rowsWritten", label: "D1 rows written", quota: 100_000, reserve: 155, dataset: "d1" },
  { key: "requests", label: "Worker requests", quota: 100_000, reserve: 2_303, dataset: "w" },
];

const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");

/**
 * Where `now` stands in the UTC day, in whole hours. The check works on the
 * hours that are complete: it never counts the partial hour `now` is in.
 *
 *   hourStart       the start of the hour `now` is in (14:00 for 14:20)
 *   hour            that hour's number, 0..23 (14)
 *   lastHour        the start of the last complete hour (13:00), which is
 *                   yesterday's 23:00 for an `hour` of 0
 *   hoursRemaining  the hours from the end of the last complete hour to
 *                   midnight, `24 - hour` (10 for 14:20: hours 14 to 23; 24 for
 *                   00:20; 1 for 23:20)
 *   from, to        the hours to read: [from, to), the complete hours of the
 *                   day so far, and the one before midnight when `hour` is 0
 */
export function windowFor(now) {
  const t = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isFinite(t)) throw new Error("the clock gave no valid time");
  const dayStart = Math.floor(t / DAY) * DAY;
  const hourStart = Math.floor(t / HOUR) * HOUR;
  const hour = (hourStart - dayStart) / HOUR;
  const lastHour = hourStart - HOUR;
  return { dayStart, hourStart, hour, lastHour, hoursRemaining: 24 - hour, from: Math.min(dayStart, lastHour), to: hourStart };
}

/**
 * The GraphQL request for the window: D1 rows read and written over all the
 * account's databases, and Worker requests over all its scripts, grouped by
 * hour. The times are written into the query, as in the query that was run on
 * this account; only the account is a variable.
 */
export function buildRequest(account, win) {
  const filter = `{datetimeHour_geq: "${iso(win.from)}", datetimeHour_lt: "${iso(win.to)}"}`;
  const query = `query($a: string!) { viewer { accounts(filter: {accountTag: $a}) {
  d1: d1AnalyticsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: ${filter}) {
    dimensions { datetimeHour } sum { rowsRead rowsWritten } }
  w: workersInvocationsAdaptive(limit: ${ROW_LIMIT}, filter: ${filter}) {
    dimensions { datetimeHour } sum { requests } }
} } }`;
  return { query, variables: { a: account } };
}

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

/**
 * The hourly usage in a GraphQL reply, as `{ rowsRead, rowsWritten, requests }`
 * of Map(hour start in ms -> count). Throws on anything the query does not
 * explain: errors in the reply, a missing or doubled account, a dataset that
 * is not a list, a reply that filled its row limit, a row outside the window,
 * or a count that is not a whole number. An hour with no row is an hour with
 * no usage. Rows of one hour add up.
 */
export function parseReply(reply, win) {
  if (reply === null || typeof reply !== "object") throw new Error("the reply is not a JSON object");
  if (reply.errors !== undefined && reply.errors !== null) {
    const list = Array.isArray(reply.errors) ? reply.errors : [reply.errors];
    if (list.length > 0) {
      throw new Error(`the API reported errors: ${list.map((e) => e?.message ?? JSON.stringify(e)).join("; ")}`);
    }
  }
  const accounts = reply.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    throw new Error(`the reply holds ${Array.isArray(accounts) ? accounts.length : "no"} accounts, not one`);
  }
  const usage = {};
  for (const m of LIMITS) usage[m.key] = new Map();
  for (const dataset of ["d1", "w"]) {
    const rows = accounts[0][dataset];
    if (!Array.isArray(rows)) throw new Error(`the reply has no list "${dataset}"`);
    if (rows.length >= ROW_LIMIT) throw new Error(`"${dataset}" has ${rows.length} rows, the most the query asks for: the reply may be cut short`);
    for (const row of rows) {
      const stamp = row?.dimensions?.datetimeHour;
      const at = typeof stamp === "string" ? Date.parse(stamp) : NaN;
      if (!Number.isFinite(at) || at % HOUR !== 0) throw new Error(`"${dataset}" has a row whose hour is ${JSON.stringify(stamp)}, not the start of an hour`);
      if (at < win.from || at >= win.to) throw new Error(`"${dataset}" has a row for ${iso(at)}, outside the hours asked for`);
      for (const m of LIMITS.filter((l) => l.dataset === dataset)) {
        const n = row.sum?.[m.key];
        if (!isCount(n)) throw new Error(`"${dataset}" has ${JSON.stringify(n)} for ${m.key} at ${iso(at)}, not a count`);
        usage[m.key].set(at, (usage[m.key].get(at) ?? 0) + n);
      }
    }
  }
  return usage;
}

/**
 * ADR-0028's rule, for the hour `now` is in. For each quota:
 *
 *   projection = usage since 00:00 UTC + last hour's usage x hours remaining
 *
 * where "usage since 00:00 UTC" is the complete hours of the day (none at
 * 00:xx), "last hour" is the last complete hour (yesterday's 23:00 at 00:xx)
 * and the hours remaining are counted from its end (see `windowFor`). The
 * partial hour in progress is not read: each run decides as of its own hour
 * boundary, and the reserve is what the hour in between can cost. G1 has to go
 * off when any projection reaches its quota minus its reserve.
 *
 * `usage` is `{ rowsRead, rowsWritten, requests }` of Map(hour start in ms ->
 * count), as `parseReply` returns it. Hours outside the window are ignored.
 */
export function decide(now, usage) {
  const win = windowFor(now);
  const metrics = LIMITS.map(({ key, label, quota, reserve, dataset }) => {
    const hours = usage[key];
    let sinceMidnight = 0;
    for (const [at, n] of hours) if (at >= win.dayStart && at < win.hourStart) sinceMidnight += n;
    const lastHourUsage = hours.get(win.lastHour) ?? 0;
    const projection = sinceMidnight + lastHourUsage * win.hoursRemaining;
    const limit = quota - reserve;
    return {
      key,
      label,
      dataset,
      sinceMidnight,
      lastHour: lastHourUsage,
      lastHourSeen: hours.has(win.lastHour),
      hoursRemaining: win.hoursRemaining,
      projection,
      limit,
      over: projection >= limit,
    };
  });
  return { asOf: iso(win.hourStart), lastHourStart: iso(win.lastHour), switchOff: metrics.some((m) => m.over), metrics };
}

const fmt = (n) => n.toLocaleString("en-US");

/** The Markdown report of a decision: the run summary and the issue body. */
export function report(d) {
  const rows = d.metrics.map(
    (m) => `| ${m.label} | ${fmt(m.sinceMidnight)} | ${fmt(m.lastHour)} | ${m.hoursRemaining} | ${fmt(m.projection)} | ${fmt(m.limit)} | ${m.over ? "**over**" : "ok"} |`,
  );
  return [
    `G1 guard, as of ${d.asOf} (last complete hour: ${d.lastHourStart}): ${d.switchOff ? "**switch G1 off**" : "G1 stays on"}.`,
    "",
    "| Metric | Since 00:00 UTC | Last hour | Hours left | Projection | Limit (quota - reserve) | |",
    "|---|---:|---:|---:|---:|---:|---|",
    ...rows,
    "",
  ].join("\n");
}

const oneLine = (s) => String(s).replace(/\s*[\r\n]+\s*/g, " ").trim();

/** Ask the API, and return its reply as parsed JSON. Never prints the token. */
async function post(fetchImpl, token, body) {
  let res;
  try {
    res = await fetchImpl(API_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new Error(`the API could not be reached: ${e.message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? " (the token needs Account Analytics: Read on this account)" : "";
    throw new Error(`the API answered HTTP ${res.status}${hint}: ${oneLine(text).slice(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`the API's reply is not JSON: ${oneLine(text).slice(0, 100)}`);
  }
}

/** Read the analytics for `now` and decide. Throws when there is nothing to decide on. */
export async function check({ now, token, account, fetchImpl }) {
  const win = windowFor(now);
  const usage = parseReply(await post(fetchImpl, token, buildRequest(account, win)), win);
  return decide(now, usage);
}

/**
 * The release tags among `names`, highest first, each once. The order is the
 * deploy gate's own: exact numeric comparison of the three components.
 */
export function rankReleases(names) {
  const releases = [...new Set(names)].map((name) => ({ name, v: parseRelease(name) })).filter((r) => r.v);
  releases.sort((a, b) => compareVersions(b.v, a.v));
  return releases.map((r) => r.name);
}

/** The most release tags a switch-off tries, highest first, before it gives up. */
export const TAG_WALK_LIMIT = 10;

/**
 * The tag a switch-off deploys: production runs the highest release tag that
 * passes the deploy gate (a tag whose CI is red or still running is never
 * deployed), so that is the one to deploy again, with G1 off. Walk the release
 * tags from the highest down, `limit` at most, and ask the deploy gate (`gate`,
 * as a run of `deploy` started by hand on main, with a rollback allowed, which
 * is what lets a lower tag through). The first that passes is the answer, and
 * `rollback` says it is not the highest of all, so that the run asks for one.
 * `tag` is null when none of them passes, with each reason in `tried`.
 *
 * A refusal that says only that the GitHub API failed throws instead, so a
 * glitch on the highest tag cannot send the walk down to an older release.
 */
export async function pickTag({ repo, api, limit = TAG_WALK_LIMIT }) {
  const ranked = rankReleases(await listTags(repo, api));
  const tried = [];
  for (const tag of ranked.slice(0, limit)) {
    const r = await gate({ event: "workflow_dispatch", ref: "refs/heads/main", repo, tag, rollback: true, api });
    if (r.deploy) return { tag, rollback: tag !== ranked[0], tried, ranked: ranked.length };
    if (r.reason.startsWith(API_UNAVAILABLE)) throw new Error(`the deploy gate could not be asked about ${tag}: ${r.reason}`);
    tried.push({ tag, reason: r.reason });
  }
  return { tag: null, rollback: false, tried, ranked: ranked.length };
}

/** `release-tag`: write the tag to deploy and whether it is a rollback. Returns the exit code. */
export async function releaseTag({ env, api = ghApi, log = console.log }) {
  try {
    if (!env.GITHUB_REPOSITORY) throw new Error("GITHUB_REPOSITORY is not set");
    const r = await pickTag({ repo: env.GITHUB_REPOSITORY, api });
    for (const t of r.tried) log(`${t.tag} does not pass the deploy gate: ${oneLine(t.reason)}`);
    if (r.tag === null) {
      if (r.ranked === 0) throw new Error("the repository has no release tag vMAJOR.MINOR.PATCH, so there is nothing to deploy");
      const tried = r.ranked > r.tried.length ? `the highest ${r.tried.length} of ${r.ranked}` : `all ${r.ranked}`;
      throw new Error(`no release tag passes the deploy gate (${tried} tried), so no deploy was started`);
    }
    log(`Deploy ${r.tag}${r.rollback ? ", as a rollback: a higher release tag does not pass the deploy gate" : ""}.`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `tag=${r.tag}\nrollback=${r.rollback}\n`);
    return 0;
  } catch (e) {
    log(`::error::The G1 guard cannot choose a release tag to deploy: ${oneLine(e.message)}`);
    return 1;
  }
}

/** The hourly check. Returns the exit code; `log` gets the lines the run shows. */
export async function main({ env, now = new Date(), fetchImpl = fetch, log = console.log }) {
  try {
    for (const name of ["CLOUDFLARE_ANALYTICS_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
      if (!env[name]) throw new Error(`${name} is not set`);
    }
    const d = await check({ now, token: env.CLOUDFLARE_ANALYTICS_TOKEN, account: env.CLOUDFLARE_ACCOUNT_ID, fetchImpl });
    const text = report(d);
    log(text);
    if (env.G1_GUARD_REPORT) writeFileSync(env.G1_GUARD_REPORT, text);
    const unseen = d.metrics.filter((m) => !m.lastHourSeen);
    // A request count of an hour with no row may be a quiet hour: a warning.
    for (const m of unseen.filter((x) => x.dataset !== "d1")) {
      log(`::warning::No analytics row for ${m.label} in the last complete hour (${d.lastHourStart}): counted as no usage.`);
    }
    // The cache's G2 cron writes to D1 every ten minutes, so a complete hour
    // with no D1 row is stale or broken analytics, and "no usage" would hide a
    // breach. A breach already found still switches G1 off; without one, this
    // is an alert and decides nothing.
    const d1Gap = unseen.filter((m) => m.dataset === "d1");
    if (d1Gap.length > 0 && !d.switchOff) {
      const names = d1Gap.map((m) => m.label).join(" and ");
      throw new Error(
        `no analytics row for ${names} in the last complete hour (${d.lastHourStart}), but the cache's own cron writes to D1 every ten minutes: the analytics are stale or the query is wrong`,
      );
    }
    for (const m of d1Gap) {
      log(`::warning::No analytics row for ${m.label} in the last complete hour (${d.lastHourStart}): counted as no usage. G1 goes off all the same.`);
    }
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `switch_off=${d.switchOff}\n`);
    return 0;
  } catch (e) {
    log(`::error::The G1 guard cannot decide, so it switches nothing off: ${oneLine(e.message)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  if (process.argv[2] === "release-tag" && process.argv.length === 3) {
    process.exitCode = await releaseTag({ env: process.env });
  } else if (process.argv.length > 2) {
    console.error("usage: g1-guard.mjs [release-tag]");
    process.exit(2);
  } else {
    process.exitCode = await main({ env: process.env });
  }
}
