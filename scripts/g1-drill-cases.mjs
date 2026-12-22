// The cases of ADR-0028's gate 2, one function each, written against the
// primitives of the runner (`ctx`): exec / execAll / rows (SQL on the
// instance's G1 database), update (one measured update from the operator's
// address, which also checks the label and records the deployed statements),
// state (read-backs after it), syncToCron, fit, beginSensitive, endSensitive, waitCron, check. In a dry run the
// primitives print what they would do and return empty results, so a case may
// only compute with its results inside ctx.check or ctx.expect.
//
// A refusal or admission is asserted three ways: the exact label of the
// Worker's own request line for that update (outcome ok, correlated by a per-run
// nonce), the rows read back by SQL (the operator's host row, the exact cache
// URL, the counters) after every measured attempt, and the statements with the
// rows the deployed D1 itself reported for it (the meter entry), beside the
// local figure and the ADR's allowance. Without all of them the case does not pass.
import * as F from "./g1-drill-fixtures.mjs";
import { cronProblems } from "./g1-drill-verdict.mjs";

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// ADR-0028's allowances ("Rows read", "Rows written"), one per operation.
const GLOBAL_REFUSAL = { reads: 16, writes: 0 }; // "Allow 16 reads for a typical combined refusal"
const HOST_AT_CAP = { reads: 13, writes: 0 }; // a host refused in a /24 at its cap: 13
const URL_ONLY = { reads: 7, writes: 0 }; // a URL that gets further: 7 in all
const COMBINED_AT_CAPS = { reads: 20, writes: 0 }; // the host at its cap (13) plus the URL (7): "so 20"
const HOST = { reads: 32, writes: 4 }; // a host admission: 32 reads; 4 writes (delete, insert, two counters)
const BOTH = { reads: 72, writes: 13 }; // host + one URL: 32 + 40 reads, 4 + 9 writes
// The cron's eviction statement, measured by the ADR on its own fixtures (reads, rows deleted).
const RUN_ONE = { reads: 1300, writes: 100 }; // the first run on 128 dead rows in one /24
const RUN_TWO = { reads: 380, writes: 20 };
const FULL_OCCUPANCY = { reads: 942, writes: 12 };

const CONC_COUNTERS = "caches=0 hubs_live=2 hubs_unverified=0";

export const CASES = [
  {
    name: "global-refusal",
    summary: "both pools full (64 listed hosts, 12 pending, 24 caches): a combined update gets ip:full and url:full",
    async run(ctx) {
      await ctx.fit(1, "the 12 pending fillers would be dialled by a cron run");
      ctx.beginSensitive();
      const s = F.globalRefusal({ zone: ctx.zone });
      await ctx.exec("load the full pools", F.load(s));
      await ctx.state("loaded", { host: 0, url: 0, nx: 25, counters: s.counters });
      await ctx.update("combined update, both pools full", { url: `http://nx25.${ctx.zone}/`, expect: "ip:full url:full", key: "global-refusal/combined", allow: GLOBAL_REFUSAL, sensitive: true });
      // One call between the update and the deletion (the budget TAIL_ROOM covers one): read everything back, then delete the fillers a cron run would dial.
      const r = await ctx.execAll("read back after the refusal, then delete everything (one call)", [
        ...F.probe(ctx.op, ctx.zone, 25), F.hubCount(F.activeOnly), F.hubCount(`${F.activeOnly} AND ${F.pendingOnly}`), F.cacheCount(), ...F.reset(),
      ]);
      ctx.check(r[0][0]?.n === 0, "after the refusal: 0 row(s) for the operator's address");
      ctx.check(r[1][0]?.n === 0, "after the refusal: 0 row(s) for the exact cache URL");
      ctx.check(r[2][0]?.c === s.counters, `after the refusal: counters ${s.counters}`);
      ctx.check(r[4][0]?.n === 64, "64 active hosts");
      ctx.check(r[5][0]?.n === 12, "12 of them pending");
      ctx.check(r[6][0]?.n === 24, "24 caches, none added");
      ctx.endSensitive();
    },
  },
  {
    name: "prefix-caps",
    summary: "a /24 at 2 hosts refuses the operator; 3 URLs per prefix refuse a 4th, separately and together",
    async run(ctx) {
      const s = F.prefixCaps({ op: ctx.op, zone: ctx.zone });
      await ctx.exec("load the operator's /24 at its caps", F.load(s));
      await ctx.update("host and URL together", { url: `http://nx4.${ctx.zone}/`, expect: "ip:full url:full", key: "prefix-caps/combined", allow: COMBINED_AT_CAPS });
      await ctx.state("after the combined refusal", { host: 0, url: 0, nx: 4, counters: s.counters });
      await ctx.update("4th URL alone", { url: `http://nx5.${ctx.zone}/`, noHost: true, expect: "url:full", key: "prefix-caps/url", allow: URL_ONLY });
      await ctx.state("after the URL refusal", { host: 0, url: 0, nx: 5, counters: s.counters });
      await ctx.update("host alone", { expect: "ip:full", key: "prefix-caps/host", allow: HOST_AT_CAP });
      await ctx.state("after the host refusal", { host: 0, url: null, nx: null, counters: s.counters });
      await ctx.expectHubs("the /24 still holds its 2 hosts", F.hubCount(F.inPrefix(ctx.op.prefix)), 2);
      await ctx.expectCaches("3 caches, none added", F.cacheCount(F.drillCaches(ctx.zone)), 3);
    },
  },
  {
    name: "admission",
    summary: "an empty pool admits the operator (ip:inserted), then the /24-full refusal",
    async run(ctx) {
      // Only the admission is sensitive: the host and URL it inserts are deleted in the same call as their read-back. The /24-full refusal that follows reads rows no run dials.
      await ctx.fit(1, "the inserted host and URL are dialled by a cron run until they are deleted");
      ctx.beginSensitive();
      await ctx.exec("empty pools", F.load({ hubs: [], caches: [] }));
      await ctx.update("admission into empty pools", { url: `http://nx1.${ctx.zone}/`, expect: "ip:inserted url:inserted", admits: true, key: "admission/empty", allow: BOTH, sensitive: true });
      // One call: read the rows back, delete the operator's rows before any cron run can dial them, read again.
      const r = await ctx.execAll("read back, delete the operator's rows and read again (one call)", [...F.probe(ctx.op, ctx.zone, 1), ...F.cleanOperator(ctx.op, ctx.zone), ...F.probe(ctx.op, ctx.zone, 1)]);
      ctx.check(r[0][0]?.n === 1 && r[3][0]?.status === "unverified", "the operator's row exists, unverified (the address is the one the Worker saw)");
      ctx.check(r[1][0]?.n === 1, "the exact cache URL is stored");
      ctx.check(r[2][0]?.c === "caches=1 hubs_live=1 hubs_unverified=1", "counters caches=1 hubs_live=1 hubs_unverified=1");
      ctx.check(r[9][0]?.n === 0 && r[10][0]?.n === 0 && r[11][0]?.c === "caches=0 hubs_live=0 hubs_unverified=0", "after the delete: no row for the operator, no URL, counters 0");
      ctx.endSensitive();
      await ctx.exec("the /24 at 2 hosts", F.load(F.slash24Full({ op: ctx.op })));
      await ctx.update("/24 full", { expect: "ip:full", key: "admission/slash24-full", allow: HOST_AT_CAP });
      await ctx.state("after the /24-full refusal", { host: 0, url: null, nx: null, counters: "caches=0 hubs_live=2 hubs_unverified=0" });
      await ctx.expectHubs("the /24 holds its 2 hosts", F.hubCount(F.inPrefix(ctx.op.prefix)), 2);
    },
  },
  {
    name: "lost-race",
    summary: "a lost race at the guard (not producible from one address; points to the local test)",
    async run(ctx) {
      ctx.skip(
        "cannot be produced on a deployed instance from one source address. The race needs two admissions between one request's preflight and its guarded write, a few milliseconds apart. " +
          "The update limiter lets one address through once a minute and the group limiter four a minute per /24, and an update needs CF-Connecting-IP equal to ip=, so a second concurrent request from the operator is answered limited before it reaches D1. " +
          "A write from the drill's own SQL cannot be timed into that window either, and the Worker carries no test hook (AGENTS.md). " +
          "The guard is covered locally by scripts/integration.sh (G1 phase: 'lost host race at the guard', X-Test-Stale-Room in scripts/g1-test-worker.mjs), which measured 8 reads (33 in an overfilled /24). " +
          "The soak counts ip:race on the real network.",
      );
      ctx.note(`update lines labelled race seen by the tail during this drill: ${ctx.labelsSeen((l) => /:race\b/.test(l))}`);
    },
  },
  {
    name: "concentrated",
    summary: "128 history rows in the operator's /24 before and after the cron's per-/24 trim (two runs)",
    async run(ctx) {
      await ctx.syncToCron();
      const s = F.concentrated({ op: ctx.op });
      await ctx.exec("load the concentrated /24", F.load(s));
      await ctx.neverDialed();
      const best = F.topOf(s.history, 8);
      await ctx.update("refusal before any cron run", { expect: "ip:full", key: "concentrated/before", allow: "local" });
      await ctx.state("after the refusal before any run", { host: 0, url: null, nx: null, counters: CONC_COUNTERS });
      const run1 = await ctx.waitCron("cron run 1", { key: "concentrated/run1", statement: "evict", allow: RUN_ONE });
      const after1 = (await ctx.rows("history left", F.hubIps(`${F.inPrefix(ctx.op.prefix)} AND ${F.historyOnly}`))).map((r) => r.ip);
      ctx.check(after1.length === 28 && best.every((ip) => after1.includes(ip)), `first run leaves 28 history rows (100 is the batch limit) and keeps the 8 best: ${after1.length} left`);
      ctx.check(run1?.line?.evicted === 100, `cron_g1 evicted ${run1?.line?.evicted} (expected 100)`);
      await ctx.update("refusal after run 1", { expect: "ip:full", key: "concentrated/after1", allow: "local" });
      await ctx.state("after the refusal after run 1", { host: 0, url: null, nx: null, counters: CONC_COUNTERS });
      const run2 = await ctx.waitCron("cron run 2", { key: "concentrated/run2", statement: "evict", allow: RUN_TWO });
      const after2 = (await ctx.rows("history left", F.hubIps(`${F.inPrefix(ctx.op.prefix)} AND ${F.historyOnly}`))).map((r) => r.ip);
      ctx.check(sameSet(after2, best) && after2.length === 8, `second run leaves exactly the 8 best: ${after2.length} left`);
      ctx.check(run2?.line?.evicted === 20, `cron_g1 evicted ${run2?.line?.evicted} (expected 20)`);
      await ctx.update("refusal after run 2", { expect: "ip:full", key: "concentrated/after2", allow: HOST_AT_CAP });
      await ctx.state("after the refusal after run 2", { host: 0, url: null, nx: null, counters: CONC_COUNTERS });
    },
  },
  {
    name: "eviction",
    summary: "eviction at full occupancy (64 active, 140 history): which rows go, and EXPLAIN QUERY PLAN on the deployed D1",
    async run(ctx) {
      await ctx.syncToCron();
      const s = F.eviction();
      await ctx.exec("load full occupancy, 12 history rows over the cap", F.load(s));
      const run = await ctx.waitCron("cron run", { key: "eviction/run", statement: "evict", allow: FULL_OCCUPANCY });
      const left = new Set((await ctx.rows("history left", F.hubIps(F.historyOnly))).map((r) => r.ip));
      const gone = s.history.map((r) => r.ip).filter((ip) => !left.has(ip)).sort();
      ctx.check(sameSet(gone, F.expectedEvictions(s.history)), `evicted the 12 rows with the fewest failures, oldest check first among equals (${gone.length} gone)`);
      ctx.check(run?.line?.evicted === 12, `cron_g1 evicted ${run?.line?.evicted} (expected 12)`);
      await ctx.expectHubs("64 active hosts untouched", F.hubCount(F.activeOnly), 64);
      const plan = await ctx.explain(ctx.statements.evict);
      ctx.note(`EXPLAIN QUERY PLAN (deployed D1):\n${plan}`);
      ctx.check(plan !== null && F.EXPLAIN_RE.test(plan), "the plan range-searches the primary key for each crowded /24 (the local plan does)");
    },
  },
  {
    name: "recycle",
    summary: "8 history rows with 3 failures in one /24, then one failing address: its row goes in the same run",
    async run(ctx) {
      await ctx.syncToCron();
      const s = F.recycle();
      await ctx.exec("load the /24 (198.18.200.0): 8 history rows, 1 active host, 1 new host the cron will fail", F.load(s));
      const run = await ctx.waitCron("cron run", { key: "recycle/run", statement: "evict", allow: "local" });
      ctx.check(run?.line?.picked === 1 && run?.line?.dead === 1, `the run dialled the one new host and it failed (picked ${run?.line?.picked}, dead ${run?.line?.dead})`);
      ctx.check(run?.line?.evicted === 1, `exactly its row was evicted in the same run (evicted ${run?.line?.evicted})`);
      const left = (await ctx.rows("the /24", F.hubIps(F.inPrefix(F.RECYCLE_PREFIX)))).map((r) => r.ip);
      const want = [...s.history.map((r) => r.ip), F.RECYCLE_ACTIVE].sort();
      ctx.check(sameSet(left, want), `the failing address has no row; the 8 history rows and the active host remain (${left.length} rows)`);
      await ctx.expectHubs("one active slot in the /24 (at most 2 allowed)", F.hubCount(`${F.inPrefix(F.RECYCLE_PREFIX)} AND ${F.activeOnly}`), 1);
    },
  },
  {
    name: "no-counter",
    summary: "counts.hubs_live missing: ip:no_counter; restored at its cap: ip:full; the next G1 run recounts it",
    async run(ctx) {
      await ctx.syncToCron();
      await ctx.exec("3 active fillers, then delete counts.hubs_live", F.load(F.noCounter()).concat(`${F.MARK}DELETE FROM counts WHERE k='hubs_live'`));
      await ctx.update("registration with the row missing", { expect: "ip:no_counter", key: "no-counter/missing", allow: "local" });
      await ctx.state("the counter row is still missing, nothing written", { host: 0, url: null, nx: null, counters: "caches=0 hubs_unverified=0" });
      await ctx.exec("insert the row at its cap", `${F.MARK}INSERT INTO counts (k, n) VALUES ('hubs_live', 64)`);
      await ctx.update("registration with the row at its cap", { expect: "ip:full", key: "no-counter/cap", allow: "local" });
      await ctx.state("after the refusal at the cap", { host: 0, url: null, nx: null, counters: "caches=0 hubs_live=64 hubs_unverified=0" });
      await ctx.waitCron("cron run (recount)", { key: "no-counter/recount", statement: "recount", repairs: "hubs_live" });
      await ctx.state("the run recounted hubs_live down to 3", { host: 0, url: null, nx: null, counters: "caches=0 hubs_live=3 hubs_unverified=0" });
      ctx.beginSensitive();
      await ctx.update("registration after the repair", { expect: "ip:inserted", admits: true, key: "no-counter/repaired", allow: HOST, sensitive: true });
      const r = await ctx.execAll("read back, delete the operator's row and read again (one call)", [...F.probe(ctx.op, ctx.zone, null), ...F.cleanOperator(ctx.op, ctx.zone), ...F.probe(ctx.op, ctx.zone, null)]);
      ctx.check(r[0][0]?.n === 1 && r[3][0]?.status === "unverified", "the operator's row exists, unverified");
      ctx.check(r[2][0]?.c === "caches=0 hubs_live=4 hubs_unverified=1", "4 active hosts, 1 of them pending (counters caches=0 hubs_live=4 hubs_unverified=1)");
      ctx.check(r[9][0]?.n === 0 && r[11][0]?.c === "caches=0 hubs_live=3 hubs_unverified=0", "after the delete: no row for the operator, counters back to 3 and 0");
      ctx.endSensitive();
    },
  },
  {
    name: "cron-overlap",
    summary: "two consecutive cron_g1 runs: their start and end timestamps show no overlap",
    async run(ctx) {
      const pair = await ctx.cronConsecutive();
      const events = [...ctx.cronEvents()].sort((x, y) => x.start - y.start);
      const problems = cronProblems(events);
      ctx.check(events.length > 0 && problems.length === 0, `every cron_g1 event of the drill is a successful summary with a usable start and end, a duration below five minutes, and no run overlaps another or ran twice (${problems.join("; ") || "no problem"}; judged again on the settled set when the run ends)`);
      ctx.check(pair !== null, "two consecutive scheduled ticks (10 minutes apart) were both observed as successful runs");
      ctx.table(["scheduled (UTC)", "start (UTC)", "end (UTC)", "ms", "outcome", "threw", "gap to next (s)"],
        events.map((r, i) => [ctx.iso(r.scheduled), ctx.iso(r.start), ctx.iso(r.end), r.line?.ms ?? "-", r.outcome ?? "-", r.exceptions ?? "-", events[i + 1] ? Math.round((events[i + 1].start - r.end) / 1000) : "-"]));
    },
  },
  { name: "billing", summary: "the deployed statements' rows reconciled once with Cloudflare's hourly totals (GraphQL) over whole UTC hours", special: "billing" },
  { name: "switch-off", summary: "optional, last: redeploy without GWC_G1_DATABASE_ID and time until the G1 schedule is gone (leaves the instance without G1)", special: "switch-off", optIn: true },
];
