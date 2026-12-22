#!/usr/bin/env node
// The local figures of the abuse drill: the rows read and written by each step
// of each case, measured on a local D1 with the drill's own fixtures
// (g1-drill-fixtures.mjs), through the very entry the test instance runs
// (scripts/g1-meter-worker.mjs, which logs D1's own meta for each statement)
// for the requests, and through a one-statement Worker for the cron's eviction
// statement. The drill reads scripts/g1-drill-figures.json and prints each
// deployed figure beside these, and takes from them the statements each request
// makes (the deployed list must equal it).
//
//   node scripts/g1-drill-meter.mjs            print the figures
//   node scripts/g1-drill-meter.mjs --write    and rewrite scripts/g1-drill-figures.json
//
// Run it again when a statement changes: a test fails while the committed
// figures were measured against another eviction statement. It needs wrangler
// and worker-build (mise), takes about fifteen minutes (an address may update
// once a minute) and contacts nothing outside this machine.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "./g1-drill-fixtures.mjs";
import { aggregate, isPostResponse, shape } from "./g1-drill-verdict.mjs";
import { emitStatements } from "./g1-drill.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const FIGURES_FILE = join(root, "scripts/g1-drill-figures.json");
const PORT_REAL = Number(process.env.G1_METER_PORT ?? 18890);
const PORT_SQL = PORT_REAL + 1;
const G1_ID = "00000000-0000-0000-0000-000000000011";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (t) => createHash("sha256").update(t).digest("hex");

/**
 * The operator of the local metering. The Worker refuses documentation ranges
 * (ip:not_public), so it must be a routable literal. It is only ever the value
 * of a CF-Connecting-IP header and of ip= in requests to 127.0.0.1 on this
 * machine: nothing is sent to it. The privacy test names this one allowance.
 */
export const METER_OPERATOR = { ip: "93.184.216.77", prefix: "93.184.216.", octet: 77 };
export const METER_ZONE = "example.org";

const rustItem = (src, name) => {
  const m = new RegExp(`^(?:pub )?(?:async )?(fn|const) ${name}\\b`, "m").exec(src);
  if (!m) throw new Error(`store.rs has no ${name}: the figures' provenance names it (scripts/g1-drill-meter.mjs)`);
  const end = src.indexOf(m[1] === "const" ? ";\n" : "\n}\n", m.index);
  if (end < 0) throw new Error(`could not find the end of ${name} in store.rs`);
  return src.slice(m.index, end + 2);
};
/** The admission path of store.rs, as text: the request statements are inline there. */
const ADMISSION_ITEMS = ["ACTIVE", "HUB_ACTIVE", "PENDING", "NO_COUNTER", "g1_host_room", "g1_cache_room", "has_room", "admit_g1", "queue_g1", "insert_g1_cache", "insert_hub", "refresh_hub",
  "reregister_hub", "requeue_hub", "read_hub", "read_counter", "read_caches_for_host", "count_statement", "reconcile_counts"];

/**
 * What the committed figures depend on, fingerprinted: the statements emitted
 * from store.rs and gwc_core::update, the admission path's source text, the
 * schema, the fixtures as rendered, and the metering code itself. The fixtures
 * test fails when any differs from what the figures recorded.
 */
export function provenance(statements, repo = root) {
  const text = (f) => readFileSync(join(repo, f), "utf8");
  const store = text("crates/gwc-worker/src/store.rs");
  const scenarios = {
    global: F.globalRefusal({ zone: METER_ZONE }), caps: F.prefixCaps({ op: METER_OPERATOR, zone: METER_ZONE }), full: F.slash24Full({ op: METER_OPERATOR }),
    conc: F.concentrated({ op: METER_OPERATOR }), evict: F.eviction(), recycle: F.recycle(), nocounter: F.noCounter(), empty: { hubs: [], caches: [] },
  };
  return {
    evict: sha(statements.evict),
    queue_hubs: sha(statements.queue_hubs),
    update_statements: sha(JSON.stringify([statements.count_inserted_hub, statements.count_inserted_cache, statements.uncount_requeued_candidate, statements.reconcile, statements.reconcile_g1])),
    admission_source: sha(ADMISSION_ITEMS.map((n) => rustItem(store, n)).join("\n")),
    update_rs: sha(text("crates/gwc-core/src/update.rs")),
    migrations: sha(text("migrations/SHA256SUMS")),
    fixtures: sha(JSON.stringify(Object.values(scenarios).map(F.load))),
    meter: sha(text("scripts/g1-drill-meter.mjs")),
    entry: sha(`${text("scripts/g1-meter-worker.mjs")}\0${text("scripts/g1-meter-wrap.mjs")}`),
  };
}

async function main() {
  const ZONE = METER_ZONE;
  const write = process.argv.includes("--write");
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-meter-"));
  const children = [];
  const stop = () => {
    for (const c of children) c.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  };
  process.on("SIGINT", () => { stop(); process.exit(130); });
  try {
    const statements = emitStatements(dir, process.env);
    const state = join(dir, "state");

    // The instance render, with the build run from the repository.
    const cfg = join(dir, "wrangler.deploy-meter.json");
    const r = spawnSync(process.execPath, ["scripts/render-config.mjs", "wrangler.jsonc", cfg, "--canonical-url", `http://meter.${ZONE}/`, "--database-id", "00000000-0000-0000-0000-000000000010",
      "--g1-database-id", G1_ID, "--instance", "meter", "--production-url", "http://gwc.example.net/"], { cwd: root, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    const render = JSON.parse(readFileSync(cfg, "utf8"));
    render.build = { ...render.build, cwd: root };
    render.main = join(root, "crates/gwc-worker/build/index.js");
    writeFileSync(cfg, JSON.stringify(render));
    cpSync(join(root, "migrations"), join(dir, "migrations"), { recursive: true });

    // The one-statement Worker, on the same database file.
    mkdirSync(join(dir, "msql"));
    writeFileSync(join(dir, "msql/entry.mjs"), `export default { async fetch(request, env) {
      const r = await env.G1_DB.prepare(await request.text()).all();
      return Response.json({ rows_read: r.meta.rows_read, rows_written: r.meta.rows_written, rows: r.results });
    } };\n`);
    writeFileSync(join(dir, "msql/wrangler.jsonc"), JSON.stringify({ name: "msql", main: "entry.mjs", compatibility_date: "2026-10-20",
      d1_databases: [{ binding: "G1_DB", database_name: "m", database_id: G1_ID, migrations_dir: join(dir, "migrations") }] }));
    for (const b of ["DB", "G1_DB"]) {
      const m = spawnSync("wrangler", ["d1", "migrations", "apply", b, "--local", "--persist-to", state, "-c", cfg, "--env-file", "/dev/null"], { cwd: root, encoding: "utf8" });
      if (m.status !== 0) throw new Error(`migrations: ${m.stdout}${m.stderr}`);
    }

    const logs = { real: "" };
    const dev = (args, key) => {
      const c = spawn("wrangler", ["dev", ...args, "--ip", "127.0.0.1", "--persist-to", state, "--env-file", "/dev/null"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      children.push(c);
      if (key) for (const s of [c.stdout, c.stderr]) s.on("data", (d) => (logs[key] += d));
      return c;
    };
    dev(["-c", join(dir, "msql/wrangler.jsonc"), "--port", String(PORT_SQL)]);
    dev(["scripts/g1-meter-worker.mjs", "-c", cfg, "--port", String(PORT_REAL), "--var", `CANONICAL_URL:http://meter.${ZONE}/`], "real");
    const up = async (port) => {
      for (let i = 0; i < 600; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).status > 0) return; } catch { /* not yet */ }
        await sleep(1000);
      }
      throw new Error(`nothing on port ${port}`);
    };
    await up(PORT_SQL);
    await up(PORT_REAL);

    const sql = async (stmt) => (await fetch(`http://127.0.0.1:${PORT_SQL}/`, { method: "POST", body: stmt })).json().then((j) => { if (j.error) throw new Error(j.error); return j; });
    const run = async (stmts) => { for (const s of [].concat(stmts)) await sql(s); };

    const figures = {};
    const op = METER_OPERATOR;
    let last = 0;
    let n = 0;
    /**
     * One update from the operator's address, through the meter entry. Its label
     * is checked in the Worker's own log; the statements are the meter lines the
     * entry logged between the request and two seconds after the reply (the
     * post-response writes included, then left out as the drill leaves them out).
     */
    const update = async (key, want, { url, noHost = false } = {}) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const wait = last + 62_000 - Date.now();
        if (wait > 0) await sleep(wait);
        last = Date.now();
        const from = logs.real.length;
        const version = `m${String(++n).padStart(3, "0")}`;
        const q = `client=GWCD&version=${version}&net=gnutella${noHost ? "" : `&ip=${op.ip}:6346`}${url ? `&url=${encodeURIComponent(url)}` : ""}`;
        const res = await fetch(`http://127.0.0.1:${PORT_REAL}/?${q}`, { headers: { "CF-Connecting-IP": op.ip } });
        await res.text();
        let line = null;
        for (let i = 0; i < 50 && !line; i++) {
          const m = new RegExp(`\\{[^\\n]*"version":"${version}"[^\\n]*\\}`).exec(logs.real.slice(from));
          if (m) line = JSON.parse(m[0]);
          else await sleep(100);
        }
        await sleep(2000);
        if (line?.update === want) {
          const metered = [...logs.real.slice(from).matchAll(/\{"meter":1[^\n]*\}/g)].map((m) => JSON.parse(m[0])).filter((m) => typeof m.sql === "string");
          if (metered.some((m) => m.db !== "G1_DB")) throw new Error(`${key}: a statement of the other database`);
          const own = aggregate(metered.map((m) => ({ db: m.db, sql: m.sql, r: m.r, w: m.w }))).filter((s) => !isPostResponse(s.sql));
          if (own.length === 0 || own.some((s) => !Number.isInteger(s.r) || !Number.isInteger(s.w))) throw new Error(`${key}: the meter entry reported no usable statement`);
          figures[key] = { reads: own.reduce((t, s) => t + s.r, 0), writes: own.reduce((t, s) => t + s.w, 0), statements: own };
          console.log(`${key.padEnd(34)} ${figures[key].reads} read, ${figures[key].writes} written  (${want}; ${own.length} distinct statements)`);
          return;
        }
        console.log(`  ${key}: label ${line?.update ?? "(none)"}, expected ${want}: retrying`);
      }
      throw new Error(`${key}: never got ${want}`);
    };
    const count = (x) => Number.isSafeInteger(x) && x >= 0;
    /** One statement through the one-statement Worker: its rows are D1's own meta, validated, as a statement of the figures' per-statement list. */
    const one = async (sqlText) => {
      const j = await sql(F.MARK + sqlText);
      if (!count(j.rows_read) || !count(j.rows_written)) throw new Error(`a local statement reported no usable meta (${j.rows_read}, ${j.rows_written})`);
      return { db: "G1_DB", sql: shape(sqlText), n: 1, r: j.rows_read, w: j.rows_written };
    };
    const evict = async (key) => {
      const st = await one(statements.evict);
      figures[key] = { reads: st.r, writes: st.w, statements: [st] };
      console.log(`${key.padEnd(34)} ${st.r} read, ${st.w} written  (the eviction statement alone)`);
    };
    /** The G1 cron's recount: its three reconcile statements, in the order of the batch. */
    const recount = async (key) => {
      const sts = [];
      for (const q of statements.reconcile_g1) sts.push(await one(q));
      sts.sort((a, b) => (a.sql < b.sql ? -1 : a.sql > b.sql ? 1 : 0));
      figures[key] = { reads: sts.reduce((t, x) => t + x.r, 0), writes: sts.reduce((t, x) => t + x.w, 0), statements: sts };
      console.log(`${key.padEnd(34)} ${figures[key].reads} read, ${figures[key].writes} written  (the three reconcile statements)`);
    };

    await run(F.load(F.globalRefusal({ zone: ZONE })));
    await update("global-refusal/combined", "ip:full url:full", { url: `http://nx25.${ZONE}/` });

    await run(F.load(F.prefixCaps({ op, zone: ZONE })));
    await update("prefix-caps/combined", "ip:full url:full", { url: `http://nx4.${ZONE}/` });
    await update("prefix-caps/url", "url:full", { url: `http://nx5.${ZONE}/`, noHost: true });
    await update("prefix-caps/host", "ip:full");

    await run(F.load({ hubs: [], caches: [] }));
    await update("admission/empty", "ip:inserted url:inserted", { url: `http://nx1.${ZONE}/` });
    await run(F.load(F.slash24Full({ op })));
    await update("admission/slash24-full", "ip:full");

    const conc = F.concentrated({ op });
    await run(F.load(conc));
    await update("concentrated/before", "ip:full");
    await evict("concentrated/run1");
    await update("concentrated/after1", "ip:full");
    await evict("concentrated/run2");
    await update("concentrated/after2", "ip:full");

    await run(F.load(F.eviction()));
    await evict("eviction/run");

    await run(F.load(F.recycle()));
    await run(`UPDATE hubs SET status='dead', failures=1, last_checked=${F.NOW} WHERE ip='${F.RECYCLE_FAILING}'`);
    await evict("recycle/run");

    await run(F.load(F.noCounter()).concat(`${F.MARK}DELETE FROM counts WHERE k='hubs_live'`));
    await update("no-counter/missing", "ip:no_counter");
    await run(`${F.MARK}INSERT INTO counts (k, n) VALUES ('hubs_live', 64)`);
    await update("no-counter/cap", "ip:full");
    await recount("no-counter/recount");
    await run(F.syncCounters());
    await update("no-counter/repaired", "ip:inserted");

    const out = {
      _about: "Rows read and written on a local D1 by each step of the abuse drill's cases, with the drill's own fixtures; scripts/g1-drill-meter.mjs writes it. The cron figures are the eviction statement's, and for the recount the three reconcile statements together.",
      provenance: provenance(statements),
      figures,
    };
    if (write) {
      writeFileSync(FIGURES_FILE, `${JSON.stringify(out, null, 2)}\n`);
      console.log(`wrote ${FIGURES_FILE}`);
    } else console.log(JSON.stringify(out, null, 2));
  } finally {
    stop();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then(() => process.exit(0), (e) => { console.error(`g1-drill-meter: ${e.stack ?? e.message}`); process.exit(1); });
}
