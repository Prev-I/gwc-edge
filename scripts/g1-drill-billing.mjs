// Cloudflare as the drill's second witness, once per run: the hourly totals of
// the instance's databases (rows read, rows written, queries) from the GraphQL
// Analytics API, reconciled with what the drill itself saw of every statement
// of those hours: the meta of each statement the deployed Worker reported
// (scripts/g1-meter-worker.mjs, through the tail) and of each statement the
// drill ran by `wrangler d1 execute`. The per-operation figures are the
// deployed D1's own meta (g1-drill-verdict.mjs); this module only proves that
// what D1 reports is what the account is billed. Also Cloudflare's own list of
// the Worker's schedules.
//
// The schema could not be called while this was written, so the query is built
// from the schema the API itself reports (introspection): the dataset
// `d1AnalyticsAdaptiveGroups` with the dimensions `datetimeHour` and
// `databaseId` and the sums `rowsRead`, `rowsWritten`, `readQueries` and
// `writeQueries`. Anything less is INCONCLUSIVE, never a pass.
//
// Auth: CLOUDFLARE_API_TOKEN, or the OAuth token `wrangler login` left in its
// config file. It is read here and never printed, logged or written.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { wrangler } from "./g1-drill-io.mjs";
import { HOUR, QUIET, RUN_SPAN, iso, isoMs, lastTick, nextTick, requiredTicks } from "./g1-drill-time.mjs";

const API = "https://api.cloudflare.com/client/v4";
export const DATASET = "d1AnalyticsAdaptiveGroups";
export const GROUP_LIMIT = 1000;
/** The tail keeps running this long after a boundary, so post-response statements of the last hour arrive. */
export const SETTLE = 20_000;
/** Billed and observed figures may differ by this share and still pass, with the delta shown (owner, 2026-12-21). */
export const TOLERANCE = 0.01;

export function wranglerConfigCandidates(env) {
  return [env.G1_DRILL_WRANGLER_CONFIG, join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), ".wrangler/config/default.toml"),
    join(homedir(), ".wrangler/config/default.toml"), join(homedir(), "Library/Preferences/.wrangler/config/default.toml")].filter(Boolean);
}

/** The API token. With no CLOUDFLARE_API_TOKEN, `wrangler whoami` (on the instance's render, like every call) first refreshes the OAuth token in the file. */
export function readToken(env, target, { run } = {}) {
  if (env.CLOUDFLARE_API_TOKEN) return env.CLOUDFLARE_API_TOKEN;
  wrangler(target, ["whoami"], { ...(run ? { run } : {}), stdio: "ignore" });
  for (const f of wranglerConfigCandidates(env)) {
    if (!existsSync(f)) continue;
    const m = /^oauth_token\s*=\s*"([^"]+)"/m.exec(readFileSync(f, "utf8"));
    if (m) return m[1];
  }
  throw new Error("no Cloudflare token: set CLOUDFLARE_API_TOKEN or run `wrangler login`");
}

/** Cloudflare's error objects as a category: their numeric codes only, never their text. */
const errorCodes = (errors) => {
  const codes = (Array.isArray(errors) ? errors : []).map((e) => e?.code).filter((c) => Number.isSafeInteger(c)).slice(0, 5);
  return codes.length ? `error code ${codes.join(", ")}` : "an error reply";
};

export async function api(token, path, body, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Cloudflare API ${path}: HTTP ${res.status}, not JSON`);
  }
  if (!res.ok && !json.data) throw new Error(`Cloudflare API ${path}: HTTP ${res.status}, ${errorCodes(json.errors)}`);
  return json;
}

export async function accountId(token, env, opts) {
  if (env.CLOUDFLARE_ACCOUNT_ID) return env.CLOUDFLARE_ACCOUNT_ID;
  const r = await api(token, "/accounts", undefined, opts);
  if (!Array.isArray(r.result) || r.result.length !== 1) throw new Error("the token sees no account or several: set CLOUDFLARE_ACCOUNT_ID");
  return r.result[0].id;
}

/**
 * The Worker's D1 bindings as Cloudflare holds them: [{name, id}] (read-only
 * call). The settings say which database each binding names; they do not name
 * the entry the Worker runs, so that is only proven by the meter marker in the
 * tail.
 */
export async function d1Bindings(token, account, worker, opts) {
  const r = await api(token, `/accounts/${account}/workers/scripts/${worker}/settings`, undefined, opts);
  const list = r.result?.bindings;
  if (r.success === false || !Array.isArray(list)) throw new Error("Cloudflare's settings reply has an unexpected shape");
  return list.filter((b) => b?.type === "d1").map((b) => ({ name: b.name, id: b.id ?? b.database_id }));
}

/** Why the deployed Worker's D1 bindings are not exactly the two databases the render resolved, or null. */
export function bindingsProblem(target, bindings) {
  const want = [["DB", target.databaseId], ["G1_DB", target.g1DatabaseId]];
  if (bindings.length !== want.length || !want.every(([name, id]) => bindings.filter((b) => b.name === name && b.id === id).length === 1)) {
    return "the deployed Worker's D1 bindings are not exactly the instance's DB and G1_DB databases";
  }
  return null;
}

/** The cron expressions Cloudflare holds for the Worker. A reply of another shape is an error, never an empty list. */
export async function schedules(token, account, worker, opts) {
  const r = await api(token, `/accounts/${account}/workers/scripts/${worker}/schedules`, undefined, opts);
  const list = r.result?.schedules;
  if (r.success === false || !Array.isArray(list) || list.some((s) => typeof s?.cron !== "string")) {
    throw new Error("Cloudflare's schedules reply has an unexpected shape");
  }
  return list.map((s) => s.cron);
}

// ----------------------------------------------------------- introspection

const REF = "kind name ofType { kind name ofType { kind name ofType { kind name } } }";
const base = (t) => (t?.ofType ? base(t.ofType) : t?.name);

/**
 * One introspection reply, checked: GraphQL errors, a missing or null result
 * and a list that is not a list are failures (thrown, with codes only), never
 * an empty answer. An empty list is only what a successful reply says.
 */
const reply = (r, what) => {
  if (r?.errors?.length) throw new Error(`introspection of ${what} failed: ${errorCodes(r.errors)}`);
  return r?.data;
};

/** The entries (`fields` of an object type, `inputFields` of an input type) of the named type, or a thrown failure. */
async function typeInfo(gql, name, list = "fields") {
  if (typeof name !== "string" || name === "") throw new Error(`introspection failed: the schema names no type for the ${list} that were asked for`);
  const t = reply(await gql(`{ __type(name: ${JSON.stringify(name)}) { fields { name args { name type { ${REF} } } type { ${REF} } } inputFields { name type { ${REF} } } } }`), `type ${name}`)?.__type;
  const entries = t?.[list];
  if (!Array.isArray(entries) || entries.some((f) => typeof f?.name !== "string")) throw new Error(`introspection of type ${name} returned no usable ${list}`);
  return entries;
}

/** What the API offers for a D1 dataset on an account: its dimension, sum and filter fields. Throws when the schema could not be read. */
export async function discover(gql, dataset) {
  const root = reply(await gql("{ __schema { queryType { name } } }"), "the schema")?.__schema?.queryType?.name;
  const viewer = base((await typeInfo(gql, root)).find((f) => f.name === "viewer")?.type);
  const accounts = base((await typeInfo(gql, viewer)).find((f) => f.name === "accounts")?.type);
  const field = (await typeInfo(gql, accounts)).find((f) => f.name === dataset);
  if (!field) return null;
  const group = await typeInfo(gql, base(field.type));
  // A sub-group the dataset does not have is absent (a fact of a successful reply); one it has and that cannot be read is a failure.
  const sub = async (n) => {
    const f = group.find((x) => x.name === n);
    return f ? (await typeInfo(gql, base(f.type))).map((x) => x.name) : [];
  };
  const filterField = field.args?.find((a) => a.name === "filter");
  return {
    dataset,
    dims: await sub("dimensions"),
    sums: await sub("sum"),
    avgs: await sub("avg"),
    hasCount: group.some((f) => f.name === "count"),
    filter: filterField ? (await typeInfo(gql, base(filterField.type), "inputFields")).map((f) => f.name) : [],
  };
}

/** Why the schema cannot give hourly figures for the databases, or null. */
export function schemaProblem(found) {
  if (!found) return `the account has no ${DATASET} dataset`;
  for (const d of ["datetimeHour", "databaseId"]) if (!found.dims.includes(d)) return `${DATASET} has no ${d} dimension (has ${found.dims.join(", ")})`;
  for (const s of ["rowsRead", "rowsWritten", "readQueries", "writeQueries"]) if (!found.sums.includes(s)) return `${DATASET} has no sum.${s} (has ${found.sums.join(", ")})`;
  if (!found.filter.includes("datetimeHour_geq") || !(found.filter.includes("datetimeHour_lt") || found.filter.includes("datetimeHour_leq"))) return `${DATASET} cannot be filtered by hour`;
  if (!found.filter.includes("databaseId_in")) return `${DATASET} cannot be filtered by database`;
  return null;
}

/** The query for the whole hours [from, to) (ISO hour starts, UTC) of the given databases. */
export function buildQuery(found, { from, to, databaseIds }) {
  const problem = schemaProblem(found);
  if (problem) throw new Error(problem);
  if (!databaseIds.every((d) => /^[0-9a-f-]{36}$/.test(d))) throw new Error("not a database id");
  const re = /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/;
  if (!re.test(from) || !re.test(to)) throw new Error("window must be ISO hour starts, UTC");
  const upper = found.filter.includes("datetimeHour_lt") ? `datetimeHour_lt: ${JSON.stringify(to)}` : `datetimeHour_leq: ${JSON.stringify(iso(Date.parse(to) - HOUR))}`;
  const filter = [`datetimeHour_geq: ${JSON.stringify(from)}`, upper, `databaseId_in: ${JSON.stringify(databaseIds)}`];
  return {
    text: `query($a: string!) { viewer { accounts(filter: {accountTag: $a}) { g: ${DATASET}(limit: ${GROUP_LIMIT}, filter: {${filter.join(", ")}}) { dimensions { datetimeHour databaseId } sum { rowsRead rowsWritten readQueries writeQueries }${found.avgs?.includes("sampleInterval") ? " avg { sampleInterval }" : ""} } } } }`,
  };
}

/** Normalised rows: {hour (ms), databaseId, reads, writes, queries, sampleInterval}. */
export function normalise(json) {
  if (json.errors?.length) throw new Error(`GraphQL: ${errorCodes(json.errors)}`);
  const groups = json.data?.viewer?.accounts?.[0]?.g;
  if (!Array.isArray(groups)) throw new Error("GraphQL: the reply holds no groups");
  if (groups.length >= GROUP_LIMIT) throw new Error(`GraphQL: the result reached the ${GROUP_LIMIT} group limit and may be incomplete`);
  // A group with a missing part is kept, unusable for its binding (valid() rejects it): one binding's malformed group never throws for the other.
  return groups.map((r) => {
    const sum = r?.sum ?? {};
    return {
      hour: Date.parse(r?.dimensions?.datetimeHour),
      databaseId: r?.dimensions?.databaseId ?? null,
      reads: sum.rowsRead,
      writes: sum.rowsWritten,
      // Each component is checked before they are added: a negative or fractional one must not cancel another.
      queries: count(sum.readQueries) && count(sum.writeQueries) ? sum.readQueries + sum.writeQueries : NaN,
      sampleInterval: r?.avg?.sampleInterval ?? null,
    };
  });
}

/** The hourly rows of the window for the given databases. `gql(query, variables)` is the authorised POST. */
export async function fetchHours(gql, found, databaseIds, from, to) {
  return normalise(await gql(buildQuery(found, { from: iso(from), to: iso(to), databaseIds }).text));
}

// ------------------------------------------------------ the window and its coverage

/**
 * The window's evidence rules, from what the run persisted. The window is
 * [from, to): whole UTC hours, opened before the first case and closed after
 * the last operation. Every drill call and request after the opening must lie
 * inside it, QUIET away from both boundaries; what happened before the opening
 * (the start scrub) must have ended QUIET before it. At least one measured
 * update and one `d1 execute` must fall inside, so a window over idle hours
 * cannot pass. Returns the reasons it does not hold.
 */
export function coverageProblems({ window, ops, cli, activity }) {
  const out = [];
  if (!window || !Number.isFinite(window.from) || !Number.isFinite(window.to) || window.to <= window.from) return ["the run has no complete reconciliation window"];
  for (const [s, e] of activity ?? []) {
    if (e <= window.from - QUIET) continue; // before the opening, clear of it
    if (s < window.from + QUIET) out.push("something of the drill's ran across or near the opening boundary");
    else if (e > window.to - QUIET) out.push("something of the drill's ran across or near the closing boundary, or after it");
  }
  const inside = (t) => Number.isFinite(t) && t >= window.from + QUIET && t <= window.to - QUIET;
  if (!(ops ?? []).some((o) => o.kind === "request" && inside(o.t))) out.push("no measured update fell inside the window");
  if (!(cli ?? []).some((c) => inside(c.t))) out.push("no d1 execute of the drill fell inside the window");
  if ((ops ?? []).some((o) => !inside(o.t))) out.push("a measured operation lies outside the window");
  if ((cli ?? []).some((c) => c.t >= window.from - QUIET && !inside(c.t))) out.push("a d1 execute of the drill lies outside the window");
  return [...new Set(out)];
}

// ----------------------------------------------------------- reconciliation

/**
 * The G1 summaries' deadlines, from what the run persisted: the required tick
 * range (the tail's readiness to the last tick due before its stop, covering
 * the window) and, for every tick in it, the receipt time of its first valid
 * summary, which must be no later than RUN_SPAN after the tick.
 */
function deadlineProblems(obs, w) {
  const want = requiredTicks(obs.tailReady, obs.tailStopped);
  const t = obs.ticks;
  if (!Number.isFinite(t?.from) || !Number.isFinite(t?.to)) return ["the observations record no required tick range"];
  if (!want || t.from !== want.from || t.to !== want.to) return ["the recorded tick range is not the one the tail's readiness and stop require"];
  if (t.from > nextTick(w.from - 1) || t.to < lastTick(w.to - 1)) return ["the required ticks do not cover the window"];
  const out = [];
  for (let tick = t.from; tick <= t.to; tick += 10 * 60_000) {
    const got = (obs.crons ?? []).filter((c) => (c.tick ?? (c.scheduled == null ? null : lastTick(c.scheduled))) === tick && Number.isFinite(c.recv)).map((c) => c.recv);
    const deadline = tick + RUN_SPAN;
    if (got.length === 0) out.push(`no summary was received for the cron run of the tick at ${iso(tick)}`);
    else if (Math.min(...got) > deadline) out.push(`the summary of the tick at ${iso(tick)} was received ${Math.min(...got) - deadline} ms after its deadline (${isoMs(Math.min(...got))})`);
    if (out.length) break; // one is enough: the evidence is not usable
  }
  return out;
}

/**
 * The one validator of a run's observations, read by the reconciliation and by
 * the switch-off authorisation alike, so a billing PASS recorded under older
 * rules authorises nothing under these: the window's coverage, the observation
 * itself (the tail proven, the closing hold run to its end, the stop drained
 * after the window's close and SETTLE, no failure) and, for every covered hour,
 * the tail's invocations and a statement on the gate database. Returns the reasons.
 */
export function observationProblems(obs) {
  const w = obs?.window;
  const out = coverageProblems({ window: w, ops: obs?.ops, cli: obs?.cli, activity: obs?.activity });
  if (!w || !Number.isFinite(w.to) || w.to <= w.from) return out;
  if (!Number.isFinite(obs.tailReady)) out.push("the tail was never proven ready");
  if (obs.holdDone !== true) out.push("the closing hold did not run to its end");
  if (obs.interrupted === true) out.push("the run was interrupted");
  if (!Number.isFinite(obs.tailStopped) || obs.tailStopped < w.to + SETTLE) out.push("the tail was not held until the window's close and its settle time");
  if (obs.tailClosed !== true) out.push("the tail's output was not drained");
  out.push(...deadlineProblems(obs, w));
  if (obs.reliability) out.push(`the tail failed (${obs.reliability.why})`);
  if (obs.tailProblems?.length) out.push(`the tail was not reliable (${obs.tailProblems.join("; ")})`);
  for (let h = w.from; h < w.to; h += HOUR) {
    if (!(obs.hours?.[h]?.invocations > 0)) { out.push(`${iso(h)}: the tail observed no invocation in this covered hour`); continue; }
    // Invocations include the G2 schedule's: the gate database needs its own observed statements in every covered hour, the drill's own d1 calls included.
    const g1n = (obs.hours[h].G1_DB?.n ?? 0) + (obs.cli ?? []).filter((c) => c.t >= h && c.t < h + HOUR).reduce((n, c) => n + (Number.isSafeInteger(c.n) ? c.n : 0), 0);
    if (!(g1n > 0)) out.push(`${iso(h)}: no statement on the gate database was observed in this covered hour (invocations of the other binding do not count)`);
  }
  return [...new Set(out)];
}

const within = (observed, billed) => Math.abs(billed - observed) <= TOLERANCE * observed;
const count = (x) => Number.isSafeInteger(x) && x >= 0;
const valid = (r) => count(r.reads) && count(r.writes) && count(r.queries) && Number.isFinite(r.hour);

/**
 * One database for one hour: observed figures (statements, rows read, rows
 * written, from the tail's and the drill's own meta) against what Cloudflare
 * billed. `observed`/`billed`: {queries, reads, writes}. The statement count
 * must be equal: a difference means a statement was not seen (or one was seen
 * twice), so the evidence is incomplete: MISSING. Rows: EXACT, WITHIN (at most
 * 1% of the observed figure, the delta shown) or OPEN (beyond: the gate stays
 * open until explained).
 */
export function compare(observed, billed) {
  const delta = { queries: billed.queries - observed.queries, reads: billed.reads - observed.reads, writes: billed.writes - observed.writes };
  const status = delta.queries !== 0 ? "MISSING" : Object.values(delta).every((d) => d === 0) ? "EXACT" : ["reads", "writes"].every((k) => within(observed[k], billed[k])) ? "WITHIN" : "OPEN";
  return { observed, billed, delta, status };
}

/**
 * The reconciliation of a window, each hour on its own (differences never
 * cancel across hours). `obs`: {hours: {<hourMs>: {DB: {n, r, w}, G1_DB, unmetered, bad, invocations}} from the tail,
 * cli: [{t, n, r, w, bad}] the drill's own d1 calls on G1_DB, ops, activity, reliability: {at, why}|null, tailProblems}.
 * `rows`/`again`: the two readings of the hourly groups, normalised, which must be equal; `sampling`: whether the
 * analytics offers sampleInterval (then every group of both readings must carry 1).
 * The G1 database is the gate; the instance's other database is shown, and its failures do not decide.
 */
export function reconcile({ obs, window, rows, again, ids, sampling = true }) {
  const out = { status: "INCONCLUSIVE", why: null, window, sampling, dbs: {}, hours: [] };
  const stop = (why) => ({ ...out, why });
  const unobserved = observationProblems({ ...obs, window });
  if (unobserved.length) return stop(unobserved.join("; "));
  const hours = [];
  for (let h = window.from; h < window.to; h += HOUR) hours.push(h);
  let unmetered = 0;
  let bad = 0;
  let badG2 = 0;
  for (const h of hours) {
    unmetered += obs.hours[h].unmetered ?? 0;
    bad += obs.hours[h].bad ?? 0;
    badG2 += obs.hours[h].badG2 ?? 0;
  }
  out.badG2 = badG2;
  bad += (obs.cli ?? []).filter((c) => c.bad && c.t >= window.from && c.t < window.to).length;
  if (unmetered) return stop(`${unmetered} invocation(s) in the window carry no meter marker (another entry ran them)`);
  if (bad) return stop(`${bad} statement(s) in the window carry no usable meta`);
  if (!Array.isArray(rows) || !Array.isArray(again)) return stop("two readings some minutes apart are needed");
  const wanted = new Set(hours);
  const g1 = (list) => list.filter((r) => r.databaseId === ids.G1_DB);
  out.samplingChecked = false;
  for (const [name, list] of [["first", rows], ["second", again]]) {
    if (g1(list).some((r) => !valid(r))) return stop(`the ${name} reading holds billed figures that are not non-negative integers`);
    if (sampling && g1(list).some((r) => r.sampleInterval !== 1)) return stop(`the ${name} reading is sampled, or carries no sample interval, for the gate database`);
    if (list.some((r) => ![ids.DB, ids.G1_DB].includes(r.databaseId) || (r.databaseId === ids.G1_DB && !wanted.has(r.hour)))) return stop("billed rows outside the window or of another database");
  }
  out.samplingChecked = sampling;
  // Stability is judged for the gate database alone; the other one is reported apart and never decides.
  const norm = (list, id) => JSON.stringify(list.filter((r) => r.databaseId === id).map((r) => [`${r.hour}/${r.databaseId}`, r.reads, r.writes, r.queries, r.sampleInterval]).sort());
  if (norm(rows, ids.G1_DB) !== norm(again, ids.G1_DB)) return stop("two readings some minutes apart are not equal: the analytics is still settling");
  out.g2Stable = norm(rows, ids.DB) === norm(again, ids.DB);
  for (const [binding, id] of Object.entries(ids)) {
    const gate = binding === "G1_DB";
    const total = { observed: { queries: 0, reads: 0, writes: 0 }, billed: { queries: 0, reads: 0, writes: 0 } };
    let info = null;
    const perHour = [];
    for (const h of hours) {
      const o = obs.hours[h]?.[binding];
      const observed = { queries: o?.n ?? 0, reads: o?.r ?? 0, writes: o?.w ?? 0 };
      if (gate) for (const c of obs.cli ?? []) if (c.t >= h && c.t < h + HOUR) { observed.queries += c.n; observed.reads += c.r; observed.writes += c.w; }
      const groups = rows.filter((r) => r.databaseId === id && r.hour === h);
      let billed = { queries: 0, reads: 0, writes: 0 };
      let hourStatus;
      if (groups.length !== 1 || !valid(groups[0]) || (sampling && groups[0].sampleInterval !== 1)) {
        hourStatus = groups.length === 0 ? "NO-GROUP" : groups.length > 1 ? "DUPLICATE" : "INVALID";
        if (gate) return stop(`${iso(h)}: ${groups.length} analytics group(s) for the gate database${groups.length === 1 ? " (not usable)" : ""}: exactly one is needed for every covered hour`);
        info = `${iso(h)}: ${hourStatus}`;
      } else {
        billed = { queries: groups[0].queries, reads: groups[0].reads, writes: groups[0].writes };
        hourStatus = compare(observed, billed).status;
      }
      for (const k of ["queries", "reads", "writes"]) { total.observed[k] += observed[k]; total.billed[k] += billed[k]; }
      const delta = { queries: billed.queries - observed.queries, reads: billed.reads - observed.reads, writes: billed.writes - observed.writes };
      perHour.push({ hour: h, binding, observed, billed, delta, status: hourStatus });
    }
    out.hours.push(...perHour);
    const unusable = perHour.filter((x) => !["EXACT", "WITHIN", "OPEN"].includes(x.status));
    out.dbs[binding] = {
      observed: total.observed, billed: total.billed, delta: { queries: total.billed.queries - total.observed.queries, reads: total.billed.reads - total.observed.reads, writes: total.billed.writes - total.observed.writes },
      status: info ? "UNUSABLE" : !gate && badG2 > 0 ? "UNUSABLE" : !gate && !out.g2Stable ? "UNSTABLE" : unusable.length ? "MISSING" : perHour.some((x) => x.status === "OPEN") ? "OPEN" : perHour.some((x) => x.status === "WITHIN") ? "WITHIN" : "EXACT", ...(info ? { why: info } : !gate && badG2 > 0 ? { why: `${badG2} malformed meter statement(s) on this database` } : !gate && !out.g2Stable ? { why: "its two readings differ" } : {}),
    };
    if (gate && unusable.length) return stop(`${unusable.map((x) => `${iso(x.hour)}: observed ${x.observed.queries} statements, billed ${x.billed.queries}`).join("; ")}: the statement count must match exactly, so a statement was not seen (or seen twice)`);
  }
  const gate = out.dbs.G1_DB;
  out.status = gate.status === "OPEN" ? "OPEN" : "PASS";
  out.gate = gate.status;
  return out;
}
