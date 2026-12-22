// The drill's fixtures against an in-memory SQLite (node:sqlite) with the
// repository's migrations applied, and the statements the
// Worker really runs: they are emitted from store.rs by an ignored cargo test,
// never typed here. Needs cargo on the PATH (mise), like CI. No wrangler, no
// network: the whole drill suite is offline.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as F from "./g1-drill-fixtures.mjs";
import { provenance } from "./g1-drill-meter.mjs";
import * as V from "./g1-drill-verdict.mjs";
import { guardOffline } from "./g1-drill-offline.mjs";

guardOffline();

const repo = new URL("..", import.meta.url).pathname;
const op = { ip: "192.0.2.77", prefix: "192.0.2.", octet: 77 };
const zone = "example.org";
let stmts;
const db = new DatabaseSync(":memory:");

/** One or more statements, each run on its own: {rows: the last one's rows, all: every statement's rows}. */
const sql = (s) => {
  const all = (Array.isArray(s) ? s : [s]).map((q) => db.prepare(q).all().map((r) => ({ ...r })));
  return { rows: all.at(-1) ?? [], all };
};
const rows = (s) => sql(s).rows;
const n = (s) => rows(s)[0].n;
const load = (scenario) => sql(F.load(scenario));
const ips = (where) => rows(F.hubIps(where)).map((r) => r.ip);

before((t) => {
  t.diagnostic(`SQLite ${new DatabaseSync(":memory:").prepare("select sqlite_version() as v").get().v} (node:sqlite)`);
  for (const f of readdirSync(join(repo, "migrations")).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join(repo, "migrations", f), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-fx-"));
  try {
    const out = join(dir, "sql.json");
    const c = spawnSync("cargo", ["test", "--offline", "-q", "-p", "gwc-worker", "--lib", "emit_g1_statements_for_the_drill", "--", "--ignored"],
      { cwd: repo, encoding: "utf8", env: { ...process.env, G1_DRILL_SQL_OUT: out } });
    assert.equal(c.status, 0, c.stdout + c.stderr);
    stmts = JSON.parse(readFileSync(out, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const YEAR = 365 * 86400;
/** The cron's queue statement at a clock `ahead` seconds from now. */
const picksAt = (ahead) => rows(F.queueAsSql(stmts.queue_hubs, `${F.NOW} + ${ahead}`)).map((r) => r.ip);
const listedAt = (ahead) => rows(F.liveHubsAsSql(stmts.live_hubs, stmts.list_window, `${F.NOW} + ${ahead}`)).map((r) => r.ip);
const evict = () => sql(F.MARK + stmts.evict);
const counters = () => rows(F.counts())[0].c;

test("every scenario loads with counters equal to its table", () => {
  for (const [name, s] of Object.entries(everyScenario())) {
    load(s);
    assert.equal(counters(), s.counters, name);
  }
});

const everyScenario = () => ({
  global: F.globalRefusal({ zone }), caps: F.prefixCaps({ op, zone }), full: F.slash24Full({ op }),
  conc: F.concentrated({ op }), evict: F.eviction(), recycle: F.recycle(), nocounter: F.noCounter(),
});

test("the cron never picks a row of the operator's /24, and picks only fillers", () => {
  for (const s of [F.prefixCaps({ op, zone }), F.slash24Full({ op }), F.concentrated({ op }), F.eviction(), F.noCounter()]) {
    load(s);
    const [picks, unverified] = sql([F.queueAsSql(stmts.queue_hubs), `SELECT count(*) AS n FROM caches WHERE status <> 'verified'`]).all;
    assert.deepEqual(picks, [], "nothing at all is due right after loading");
    assert.equal(unverified[0].n, 0);
  }
  load(F.globalRefusal({ zone }));
  const picks = picksAt(0);
  assert.equal(picks.length, 12);
  assert.ok(picks.every((ip) => ip.startsWith("198.18.")));
  load(F.recycle());
  assert.deepEqual(picksAt(0), [F.RECYCLE_FAILING]);
  load(F.prefixCaps({ op, zone }));
  assert.deepEqual(rows(F.MARK + stmts.queue_caches.replaceAll("?1", `(${F.NOW})`)), []);
});

test("an abandoned run leaves nothing the cron dials or a hostfile lists, now or years ahead", () => {
  // The operator's /24: the neighbours are never due (their last_checked is the year 2100 (a finite guarantee: it holds until then)), the history never is (dead, last_seen <= last_checked).
  for (const s of [F.prefixCaps({ op, zone }), F.slash24Full({ op }), F.concentrated({ op })]) {
    load(s);
    // One call per scenario: every clock's answer in one batch.
    const clocks = [0, 86400, 30 * 86400, YEAR, 5 * YEAR, 9 * YEAR, 70 * YEAR];
    const asks = [
      ...clocks.map((a) => `SELECT ip FROM (${F.queueAsSql(stmts.queue_hubs, `${F.NOW} + ${a}`)})`),
      ...clocks.map((a) => `SELECT url FROM (${stmts.queue_caches.replaceAll("?1", `(${F.NOW} + ${a})`)})`),
      // Real snapshot statement: the neighbours' last_seen is outside the window now and only ages.
      ...[0, 3600, 86400, YEAR].map((a) => F.liveHubsAsSql(stmts.live_hubs, stmts.list_window, `${F.NOW} + ${a}`)),
    ];
    const answers = sql(asks).all;
    assert.equal(answers.length, asks.length);
    answers.forEach((rows_, i) => assert.deepEqual(rows_, [], `clock ${i}`));
    // They still count for admission.
    assert.ok(n(F.hubCount(`${F.inPrefix(op.prefix)} AND ${F.activeOnly}`)) >= 2);
  }
  // Every other scenario's neighbours of the operator: none exist, and the fillers are never public.
  for (const [name, s] of Object.entries(everyScenario())) {
    assert.ok(s.hubs.filter((h) => h.ip.startsWith(op.prefix)).every((h) => h.status === "dead" || (h.status === "verified" && h.checked === F.FAR_ABS && h.seen < -2 * 3600)), name);
  }
  // The listed-hosts statement does list a fresh verified row, so the check above is not vacuous.
  sql(`INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures) VALUES ('198.18.9.9',6346,'verified','update',1,${F.NOW}-60,${F.NOW},0)`);
  assert.deepEqual(listedAt(0), ["198.18.9.9"]);
});

test("a filler is never a public address the Worker could dial outside 198.18.0.0/15", () => {
  for (const s of [F.globalRefusal({ zone }), F.eviction(), F.recycle(), F.noCounter()]) {
    assert.ok(s.hubs.every((h) => /^198\.1[89]\./.test(h.ip)));
  }
  for (const c of F.globalRefusal({ zone }).caches) assert.match(c.url, /^http:\/\/nx\d+\.example\.org\/$/);
});

test("scrubbing leaves nothing and says so", () => {
  load(F.globalRefusal({ zone }));
  sql(`${F.MARK}INSERT INTO dead_caches (url, died) VALUES ('http://nx1.${zone}/', ${F.NOW})`);
  assert.notDeepEqual(rows(F.emptiness())[0], { hubs: 0, caches: 0, dead: 0, counted: 0 });
  const r = sql(F.reset().concat(F.syncCounters(), F.emptiness()));
  assert.deepEqual(r.rows[0], { hubs: 0, caches: 0, dead: 0, counted: 0 });
  sql(F.reset().concat(F.syncCounters()));
  assert.deepEqual(rows(F.emptiness())[0], { hubs: 0, caches: 0, dead: 0, counted: 0 });
});

test("eviction at full occupancy removes exactly the rows the rules name", () => {
  const s = F.eviction();
  load(s);
  evict();
  const left = new Set(ips(F.historyOnly));
  const gone = s.history.map((r) => r.ip).filter((ip) => !left.has(ip)).sort();
  assert.equal(gone.length, 12);
  assert.deepEqual(gone, F.expectedEvictions(s.history));
  assert.equal(n(F.hubCount(F.activeOnly)), 64);
});

test("a /24 of 128 history rows takes two runs to reach the 8 best", () => {
  const s = F.concentrated({ op });
  load(s);
  const before = rows(F.hubIps(F.inPrefix(op.prefix))).length;
  assert.equal(before, 130);
  evict();
  const first = ips(`${F.inPrefix(op.prefix)} AND ${F.historyOnly}`);
  assert.equal(first.length, 28);
  const best = F.topOf(s.history, 8);
  assert.ok(best.every((ip) => first.includes(ip)));
  evict();
  assert.deepEqual(ips(`${F.inPrefix(op.prefix)} AND ${F.historyOnly}`), best);
  assert.equal(n(F.hubCount(`${F.inPrefix(op.prefix)} AND ${F.activeOnly}`)), 2);
});

test("a failed new host in a /24 of 8 history rows is the row evicted", () => {
  load(F.recycle());
  sql(`UPDATE hubs SET status='dead', failures=1, last_checked=${F.NOW} WHERE ip='${F.RECYCLE_FAILING}'`);
  evict();
  const left = ips(F.inPrefix(F.RECYCLE_PREFIX));
  assert.ok(!left.includes(F.RECYCLE_FAILING));
  assert.equal(left.length, 9);
  assert.equal(n(F.hubCount(`${F.inPrefix(F.RECYCLE_PREFIX)} AND ${F.historyOnly}`)), 8);
});

test("operator cleanup removes the operator's /24 and the drill's URLs, and re-syncs", () => {
  load(F.prefixCaps({ op, zone }));
  sql(F.cleanOperator(op, zone));
  assert.equal(counters(), "caches=0 hubs_live=0 hubs_unverified=0");
});

test("EXPLAIN QUERY PLAN of the eviction runs", () => {
  load(F.eviction());
  const plan = rows(`EXPLAIN QUERY PLAN ${stmts.evict}`).map((r) => r.detail).join("\n");
  assert.match(plan, F.EXPLAIN_RE, plan);
});

test("the committed local figures cover every step the cases measure and were taken against today's statements", () => {
  const figs = JSON.parse(readFileSync(join(repo, "scripts/g1-drill-figures.json"), "utf8"));
  const keys = [...readFileSync(join(repo, "scripts/g1-drill-cases.mjs"), "utf8").matchAll(/key: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 15, keys.join(" "));
  for (const k of keys) {
    assert.ok(Number.isInteger(figs.figures[k]?.reads) && Number.isInteger(figs.figures[k]?.writes), `no local figure for ${k}: run scripts/g1-drill-meter.mjs --write`);
  }
  for (const k of keys.filter((k) => !/\/run\d?$/.test(k))) assert.ok(Array.isArray(figs.figures[k]?.statements) && figs.figures[k].statements.length > 0, `no recorded statements for ${k}`);
  assert.deepEqual(figs.provenance, provenance(stmts, repo), "a statement, the admission source, the schema, the fixtures or the metering changed since the figures were measured: run scripts/g1-drill-meter.mjs --write");
});

test("no admission's local figure holds an insert, update or delete statement that wrote no row (the verdict checks the deployed one against what was observed)", () => {
  const figs = JSON.parse(readFileSync(join(repo, "scripts/g1-drill-figures.json"), "utf8")).figures;
  const keys = [...readFileSync(join(repo, "scripts/g1-drill-cases.mjs"), "utf8").matchAll(/admits: true, key: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 2, keys.join(" "));
  for (const k of keys) {
    const muts = figs[k].statements.filter((x) => /^(insert|update|delete)\b/i.test(x.sql));
    assert.ok(muts.length > 0, `${k}: an admission with no mutation statement`);
    assert.ok(figs[k].writes > 0 && muts.every((x) => x.w > 0), `${k}: a mutation statement of an admission wrote 0 rows`);
  }
});

test("the emitted statements hold every one the verdicts read, and the committed recount figure is judged against them", () => {
  const named = V.nameStatements(stmts);
  assert.deepEqual(Object.keys(named).sort(), [...V.JUDGED_STATEMENTS].sort());
  assert.equal(new Set(named.reconcile_g1.map(V.shape)).size, V.RECONCILE_SHAPES);
  const figs = JSON.parse(readFileSync(join(repo, "scripts/g1-drill-figures.json"), "utf8")).figures;
  const fig = figs["no-counter/recount"];
  assert.deepEqual([fig.reads, fig.writes], [15, 1]);
  const v = V.assessRecount(fig.statements, fig, named.reconcile_g1, "hubs_live");
  assert.equal(v.status, "PASS", JSON.stringify(v));
  assert.deepEqual([v.deployed.reads, v.deployed.writes], [15, 1]);
  assert.equal(V.assessRecount([], fig, named.reconcile_g1).status, "INCONCLUSIVE");
});
