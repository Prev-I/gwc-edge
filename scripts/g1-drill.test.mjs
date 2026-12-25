// Offline tests of the drill's guards, its output hygiene, its tail reader, its
// clock rules, its verdicts and reconciliation, its runner and its armed lifecycle. Nothing
// here contacts Cloudflare: wrangler, curl, getent and the tail are fakes that
// record every call (a dry run must make none, and a failed preflight no SQL).
// Every address in this file is a documentation address (192.0.2.0/24,
// 198.51.100.0/24, 203.0.113.0/24), every host is under example.org,
// example.net or example.com, and every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GuardError, acquireLock, assertFixtureNamesFree, assertOutputDir, assertPlainFile, assertRenderUnchanged, assertWritable, checkRemoteIds, describe, fixtureNames, lookup, mask, maskerFor, requireHostResolves, resolveInstance, revalidateWithoutG1, safeText } from "./g1-drill-guard.mjs";
import { G2_CRON, JsonStream, Tail, curl, d1Exec, meterOf, reduceMessage, reduceTailEvent, wrangler } from "./g1-drill-io.mjs";
import * as B from "./g1-drill-billing.mjs";
import * as V from "./g1-drill-verdict.mjs";
import * as T from "./g1-drill-time.mjs";
import * as F from "./g1-drill-fixtures.mjs";
import { METER_OPERATOR } from "./g1-drill-meter.mjs";
import { Run, billing, exitStatus, billingPassed, codeMismatch, deployedSha, fingerprint, meterHash, runEnd, stamp, usableOperator } from "./g1-drill.mjs";
import { CASES } from "./g1-drill-cases.mjs";
import { guardOffline, guardedPath } from "./g1-drill-offline.mjs";

const offline = guardOffline();

const repo = new URL("..", import.meta.url).pathname;
const id = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const G1 = "5,15,25,35,45,55 * * * *";

// A scratch repository: the template, lib.sh, render-config.mjs and an instance render.
function scratch(t, { instance = "drill", edit = (c) => c, production } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  for (const f of ["wrangler.jsonc", "scripts/lib.sh", "scripts/render-config.mjs"]) cpSync(join(repo, f), join(dir, f));
  const render = (inst, url, db, g1, out) => {
    const r = spawnSync(process.execPath, ["scripts/render-config.mjs", "wrangler.jsonc", out, "--canonical-url", url, "--database-id", id(db), "--g1-database-id", id(g1),
      "--instance", inst, "--production-url", "http://gwc.example.net/"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  render(instance, `http://${instance}.example.org/`, 10, 11, `wrangler.deploy-${instance}.json`);
  const path = join(dir, `wrangler.deploy-${instance}.json`);
  writeFileSync(path, JSON.stringify(edit(JSON.parse(readFileSync(path, "utf8"))), null, 2));
  if (production) writeFileSync(join(dir, "wrangler.deploy.json"), JSON.stringify(production));
  return dir;
}
const PROD = "http://gwc.example.net/";
const resolveIn = (dir, env, live = true) => resolveInstance({ env: { PATH: process.env.PATH, GWC_PRODUCTION_URL: PROD, ...env }, root: dir, live });
const refuses = (dir, env, re, live) => assert.throws(() => resolveIn(dir, env, live), (e) => e instanceof GuardError && re.test(e.message), re.toString());

// ----------------------------------------------------------------- guards

test("a valid instance resolves, and what may be printed holds no host or id", (t) => {
  const dir = scratch(t);
  const t1 = resolveIn(dir, { GWC_INSTANCE: "drill" });
  assert.equal(t1.worker, "gwc-edge-drill");
  assert.deepEqual(t1.wranglerArgs, ["-c", join(dir, "wrangler.deploy-drill.json"), "--env-file", "/dev/null"]);
  assert.equal(t1.zone, "example.org");
  assert.doesNotMatch(JSON.stringify(describe(t1)), /example|0000/);
});

test("a live run needs GWC_PRODUCTION_URL; a dry run does not", (t) => {
  const dir = scratch(t);
  const env = { PATH: process.env.PATH, GWC_INSTANCE: "drill" };
  assert.throws(() => resolveInstance({ env, root: dir }), (e) => e instanceof GuardError && /GWC_PRODUCTION_URL is required/.test(e.message));
  assert.equal(resolveInstance({ env, root: dir, live: false }).instance, "drill");
});

test("GWC_INSTANCE is required, not empty, and a valid name", (t) => {
  const dir = scratch(t);
  assert.throws(() => resolveInstance({ env: { PATH: process.env.PATH }, root: dir }), /GWC_INSTANCE is required/);
  refuses(dir, { GWC_INSTANCE: "" }, /set but empty/);
  refuses(dir, { GWC_INSTANCE: "g1" }, /reserved|names/);
  refuses(dir, { GWC_INSTANCE: "Bad Name" }, /instance name/);
});

test("WRANGLER_CI_OVERRIDE_NAME and CLOUDFLARE_ENV are refused, as for deploy.sh", (t) => {
  const dir = scratch(t);
  refuses(dir, { GWC_INSTANCE: "drill", WRANGLER_CI_OVERRIDE_NAME: "" }, /WRANGLER_CI_OVERRIDE_NAME/);
  refuses(dir, { GWC_INSTANCE: "drill", CLOUDFLARE_ENV: "x" }, /CLOUDFLARE_ENV/);
});

test("the render must be the instance's: names, two D1 entries, G1, advertising, host, route", (t) => {
  refuses(scratch(t, { instance: "drill" }), { GWC_INSTANCE: "other" }, /is missing/);
  refuses(scratch(t, { edit: (c) => ({ ...c, name: "gwc-edge" }) }), { GWC_INSTANCE: "drill" }, /another Worker/);
  refuses(scratch(t, { edit: (c) => ({ ...c, d1_databases: c.d1_databases.slice(0, 1) }) }), { GWC_INSTANCE: "drill" }, /exactly the DB and G1_DB/);
  refuses(scratch(t, { edit: (c) => ({ ...c, d1_databases: [...c.d1_databases, { ...c.d1_databases[1], binding: "EXTRA" }] }) }), { GWC_INSTANCE: "drill" }, /exactly the DB and G1_DB/);
  refuses(scratch(t, { edit: (c) => ({ ...c, d1_databases: [c.d1_databases[0], { ...c.d1_databases[0] }] }) }), { GWC_INSTANCE: "drill" }, /exactly the DB and G1_DB/);
  refuses(scratch(t, { edit: (c) => { c.d1_databases[1].database_name = "gwc-edge-g1"; return c; } }), { GWC_INSTANCE: "drill" }, /G1_DB binding is not/);
  refuses(scratch(t, { edit: (c) => { c.d1_databases[0].database_name = "gwc-edge"; return c; } }), { GWC_INSTANCE: "drill" }, /DB binding is not/);
  refuses(scratch(t, { edit: (c) => ({ ...c, vars: { ...c.vars, ADVERTISE: "on" } }) }), { GWC_INSTANCE: "drill" }, /never advertises/);
  refuses(scratch(t, { edit: (c) => ({ ...c, vars: { ...c.vars, G1: "off" } }) }), { GWC_INSTANCE: "drill" }, /G1 is not on/);
  refuses(scratch(t, { edit: (c) => ({ ...c, routes: [{ pattern: "gwc.example.net", custom_domain: true }] }) }), { GWC_INSTANCE: "drill" }, /route/);
  refuses(scratch(t, { edit: (c) => ({ ...c, vars: { ...c.vars, CANONICAL_URL: "http://Drill.Example.org/" } }) }), { GWC_INSTANCE: "drill" }, /CANONICAL_URL/);
});

test("production's names, host and ids are never accepted", (t) => {
  refuses(scratch(t), { GWC_INSTANCE: "drill", GWC_PRODUCTION_URL: "http://drill.example.net/" }, /first label/);
  refuses(scratch(t, { edit: (c) => ({ ...c, vars: { ...c.vars, CANONICAL_URL: "http://gwc.example.net/" }, routes: [{ pattern: "gwc.example.net", custom_domain: true }] }) }), { GWC_INSTANCE: "drill" }, /not be production's/);
  const prod = { name: "gwc-edge", d1_databases: [{ binding: "DB", database_id: id(11) }] };
  refuses(scratch(t, { production: prod }), { GWC_INSTANCE: "drill" }, /shares a Worker name or a database id/);
  refuses(scratch(t, { production: { name: "gwc-edge-drill", d1_databases: [] } }), { GWC_INSTANCE: "drill" }, /shares a Worker name/);
  refuses(scratch(t), { GWC_INSTANCE: "drill", GWC_CANONICAL_URL: "http://drill.other.example.org/" }, /differs/);
});

test("the render is hashed, and a changed or vanished render stops every wrangler call", (t) => {
  const dir = scratch(t);
  const tg = resolveIn(dir, { GWC_INSTANCE: "drill" });
  assertRenderUnchanged(tg);
  let called = 0;
  const run = () => { called++; return { status: 0, stdout: "[]", stderr: "" }; };
  wrangler(tg, ["d1", "list", "--json"], { run });
  assert.equal(called, 1);
  const path = join(dir, "wrangler.deploy-drill.json");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace("gwc-edge-drill-g1", "gwc-edge-other"));
  assert.throws(() => wrangler(tg, ["d1", "list"], { run }), /changed or vanished/);
  assert.throws(() => d1Exec(tg, { local: null }, ["SELECT 1"], { run }), /changed or vanished/);
  rmSync(path);
  assert.throws(() => assertRenderUnchanged(tg), /changed or vanished/);
  assert.equal(called, 1);
});

test("every wrangler call runs from the repository root, with the absolute render and an empty env file", (t) => {
  const dir = scratch(t);
  const tg = resolveIn(dir, { GWC_INSTANCE: "drill" });
  const seen = [];
  const run = (cmd, args, o) => { seen.push({ cmd, args, cwd: o.cwd }); return { status: 0, stdout: '[{"results":[],"success":true,"meta":{"rows_read":0,"rows_written":0}},{"results":[],"success":true,"meta":{"rows_read":0,"rows_written":0}}]', stderr: "" }; };
  d1Exec(tg, { local: null }, ["SELECT 1", "SELECT 2"], { run });
  wrangler(tg, ["d1", "list", "--json"], { run });
  wrangler(tg, ["whoami"], { run });
  for (const c of seen) {
    assert.equal(c.cmd, "wrangler");
    assert.equal(c.cwd, dir);
    const i = c.args.indexOf("-c");
    assert.equal(c.args[i + 1], join(dir, "wrangler.deploy-drill.json"));
    assert.equal(c.args[c.args.indexOf("--env-file") + 1], "/dev/null");
  }
  const d1 = seen[0].args;
  assert.ok(d1.includes("--remote") && !d1.includes("--local"));
  assert.equal(d1[d1.indexOf("--command") + 1], "SELECT 1;\nSELECT 2");
});

test("the account's databases must be the render's", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  checkRemoteIds(tg, [{ name: "gwc-edge-drill", uuid: id(10) }, { name: "gwc-edge-drill-g1", uuid: id(11) }]);
  assert.throws(() => checkRemoteIds(tg, [{ name: "gwc-edge-drill", uuid: id(10) }, { name: "gwc-edge-drill-g1", uuid: id(99) }]), GuardError);
  assert.throws(() => checkRemoteIds(tg, [{ name: "gwc-edge-drill", uuid: id(10) }]), GuardError);
  assert.throws(() => checkRemoteIds(tg, { error: "x" }), GuardError);
});

test("the deploy lock is the one deploy.sh uses, taken once and released", (t) => {
  const dir = scratch(t);
  const tg = resolveIn(dir, { GWC_INSTANCE: "drill" });
  const release = acquireLock(tg);
  assert.ok(existsSync(join(dir, "wrangler.deploy-drill.json.lock")));
  assert.throws(() => acquireLock(tg), GuardError);
  release();
  release();
  assert.ok(!existsSync(join(dir, "wrangler.deploy-drill.json.lock")));
  acquireLock(tg)();
});

test("output stays out of git work trees unless ignored, resolves symlinks and refuses symlinked files", (t) => {
  const base = mkdtempSync(join(tmpdir(), "g1-drill-out-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assertOutputDir(join(base, "plain", "report"));
  const work = join(base, "work");
  mkdirSync(join(work, "untracked"), { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: work }).status, 0);
  writeFileSync(join(work, ".gitignore"), "untracked/\n");
  assertOutputDir(join(work, "untracked", "run1"));
  assertWritable(join(work, "untracked", "run1", "billing-20261222T101010123Z-ab12.json"));
  assert.throws(() => assertWritable(join(work, "other.md")), /does not ignore/, "the actual file is checked, not only the sample names");
  assert.throws(() => assertOutputDir(join(work, "report")), GuardError);
  assert.throws(() => assertOutputDir(work), GuardError);
  assert.throws(() => assertOutputDir(join(work, "..report")), GuardError);
  // Ignoring the directory is not enough: every file the drill writes there must be ignored.
  writeFileSync(join(work, ".gitignore"), "untracked/\npartial/*.md\n");
  mkdirSync(join(work, "partial"));
  assert.throws(() => assertOutputDir(join(work, "partial")), /every file/);
  writeFileSync(join(work, ".gitignore"), "untracked/\n");
  symlinkSync(work, join(base, "link"));
  assert.throws(() => assertOutputDir(join(base, "link", "report")), GuardError);
  assertOutputDir(join(base, "link", "untracked", "run2"));
  const real = join(base, "real.txt");
  writeFileSync(real, "x");
  symlinkSync(real, join(base, "sym.txt"));
  assert.throws(() => assertPlainFile(join(base, "sym.txt")), GuardError);
  assertPlainFile(real);
  assertPlainFile(join(base, "absent.txt"));
});

test("masks cover addresses, ids, IPv6, host names and the instance's host and zone", (t) => {
  assert.equal(mask("from 203.0.113.9 and 203.0.113. and 198.18.4.1:6346"), "from <ip> and <ip>. and <ip>:6346");
  assert.equal(mask("peer 2001:db8::7 and 2001:db8:0:1:2:3:4:5 at https://x.example.org/p"), "peer <ip6> and <ip6> at https://<host>/p");
  assert.equal(mask("at 2026-12-22T10:10:00Z ratio 3:4"), "at 2026-12-22T10:10:00Z ratio 3:4");
  assert.equal(safeText("bad \u0000 text from 203.0.113.9\nvia drill.example.org".repeat(2), 40).length <= 40, true);
  assert.doesNotMatch(safeText("x 203.0.113.9 y.example.com \u001b[31m"), /203|example|\u001b/);
  assert.equal(mask(`db ${id(10)}`), "db <id>");
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  assert.equal(maskerFor(tg)("http://drill.example.org/ and nx1.example.org, 192.0.2.5"), "http://<host>/ and nx1.<host>, <ip>");
});

// ---------------------------------------------------------------- resolver

test("the resolver check: the host must resolve, the fixture names must not, and none may be production's or the instance's", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const answers = (table) => (_c, args) => {
    const v = table[args[1]];
    return v === "up" ? { status: 0, stdout: "127.0.0.1  STREAM x\n" } : v === "error" ? { status: 1, stdout: "" } : { status: 2, stdout: "" };
  };
  assert.equal(lookup("a.example.org", answers({ "a.example.org": "up" })), "resolves");
  assert.equal(lookup("b.example.org", answers({})), "absent");
  assert.equal(lookup("c.example.org", answers({ "c.example.org": "error" })), "unknown");
  assert.equal(lookup("d.example.org", () => ({ error: new Error("ENOENT") })), "unknown");
  requireHostResolves(tg, answers({ "drill.example.org": "up" }));
  assert.throws(() => requireHostResolves(tg, answers({})), /does not resolve.*no connection override/);
  const names = fixtureNames(tg, 25);
  assert.equal(names.length, 25);
  assert.equal(names[0], "nx1.drill.example.org");
  assertFixtureNamesFree(tg, names, answers({}));
  assert.throws(() => assertFixtureNamesFree(tg, names, answers({ "nx3.drill.example.org": "up" })), /resolves/);
  assert.throws(() => assertFixtureNamesFree(tg, names, answers({ "nx3.drill.example.org": "error" })), /could not tell/);
  assert.throws(() => assertFixtureNamesFree(tg, ["drill.example.org"], answers({})), /instance's or production's/);
  assert.throws(() => assertFixtureNamesFree({ ...tg, productionUrl: "http://nx1.drill.example.org/" }, ["nx1.drill.example.org"], answers({})), /instance's or production's/);
});

test("a switch-off render must be the same instance without G1", (t) => {
  const dir = scratch(t);
  const tg = resolveIn(dir, { GWC_INSTANCE: "drill" });
  const path = join(dir, "wrangler.deploy-drill.json");
  const original = JSON.parse(readFileSync(path, "utf8"));
  const without = { ...original, d1_databases: [original.d1_databases[0]], vars: { ...original.vars, G1: undefined } };
  writeFileSync(path, JSON.stringify(without));
  assert.notEqual(revalidateWithoutG1(tg).renderSha, tg.renderSha);
  writeFileSync(path, JSON.stringify({ ...without, name: "gwc-edge" }));
  assert.throws(() => revalidateWithoutG1(tg), /not the instance's render/);
  writeFileSync(path, JSON.stringify({ ...without, d1_databases: [{ ...without.d1_databases[0], database_id: id(99) }] }));
  assert.throws(() => revalidateWithoutG1(tg), /not the instance's render/);
  writeFileSync(path, JSON.stringify(original));
  assert.throws(() => revalidateWithoutG1(tg), /not the instance's render/);
});

// --------------------------------------------------------------- the tail

const NONCE = "deadbeef";
const PREFIX = `g${NONCE}`;
const v = (n) => `${PREFIX}${String(n).padStart(3, "0")}`;
/** Exactly what wrangler 4.152 prints for each tail event: JSON.stringify(data, null, 4). */
const pretty = (ev) => `${JSON.stringify(ev, null, 4)}\n`;
const request = (version, o = {}) => ({ kind: "update", net: "gnutella", client: "GWCD", version, scheme: "http", outcome: "ok", hosts_sent: 0, caches_sent: 0, d1_ms: 3, cf_colo: "XXX", update: "ip:full", ...o });
const reqEvent = (version, ts, o) => ({
  outcome: "ok", scriptName: "x", eventTimestamp: ts, event: { request: { url: "http://drill.example.org/?ip=203.0.113.9:6346", method: "GET", headers: { "cf-connecting-ip": "203.0.113.9", "user-agent": "GWCDrill" }, cf: { city: "Nowhere" } }, response: { status: 200 } },
  logs: [{ message: [JSON.stringify(request(version, o))], level: "log", timestamp: ts + 1 }], exceptions: [],
});
const cronEvent = (ts, line, cron = G1, extra = {}) => ({ outcome: "ok", scriptName: "x", eventTimestamp: ts, event: { cron, scheduledTime: ts }, logs: line ? [{ message: [JSON.stringify(line)], level: "log", timestamp: ts + 900 }] : [], exceptions: [], ...extra });
const ISSUED = (...ns) => new Set(ns.map(v));
const SUMMARY = { kind: "cron_g1", net: "gnutella", picked: 1, dead: 1, evicted: 12, subrequests: 9, verification_failed: false, ms: 900, advertise: "off" };

test("the tail reader consumes pretty-printed events across any chunk boundary, and says when it drops one", () => {
  const events = [reqEvent(v(1), 1000), cronEvent(5000, SUMMARY), reqEvent(v(2), 9000, { update: 'ip:"} {full' })];
  const stream = events.map(pretty).join("");
  for (const size of [1, 2, 3, 7, 64, 1000, stream.length]) {
    const got = [];
    const s = new JsonStream((text) => got.push(JSON.parse(text)));
    for (let i = 0; i < stream.length; i += size) s.push(stream.slice(i, i + size));
    assert.equal(got.length, 3, `chunks of ${size}`);
    assert.deepEqual(got, events);
    assert.equal(s.incomplete, false);
  }
  // Text between events and an event cut short.
  const got = [];
  const s = new JsonStream((text) => got.push(text));
  s.push(`Successfully created tail\n${pretty(reqEvent(v(3), 1))}`);
  s.push(pretty(reqEvent(v(4), 2)).slice(0, 40));
  assert.equal(got.length, 1);
  assert.equal(s.incomplete, true);
  // An event over the limit is dropped as it grows (never held whole), reported, and the next one still arrives.
  const problems = [];
  const delivered = [];
  const small = new JsonStream((text) => delivered.push(text), { maxBytes: 200, onProblem: (w) => problems.push(w) });
  const big = pretty({ pad: "x".repeat(5000) });
  for (let i = 0; i < big.length; i += 100) small.push(big.slice(i, i + 100));
  small.push(`{"ok":1}`);
  assert.equal(problems.length, 1);
  assert.deepEqual(delivered, [`{"ok":1}`]);
});

test("the tail filter keeps only this run's requests, labels and times, and drops addresses, client data and per-hub lines", () => {
  const ev = reqEvent(v(1), 1000);
  ev.logs.push({ message: [JSON.stringify({ kind: "cron_hub", ip: "198.18.1.1" })], timestamp: 1002 });
  const r = reduceTailEvent(ev, ISSUED(1));
  assert.equal(r.clientIp, "203.0.113.9");
  assert.equal(r.record.messages.length, 1);
  assert.deepEqual(r.record.messages[0], { kind: "update", net: "gnutella", outcome: "ok", update: "ip:full", hosts_sent: 0, caches_sent: 0, client: "GWCD", version: v(1) });
  assert.doesNotMatch(JSON.stringify(r.record), /203\.0\.113|198\.18|Nowhere|example|XXX|GWCDrill|cf_colo/);
  // Any other client's request line, other vendors, other nonces: dropped whole.
  assert.equal(reduceTailEvent(reqEvent("Shareaza 2.7", 1), ISSUED(1)), null);
  assert.equal(reduceTailEvent(reqEvent(`g00000000${"001"}`, 1), ISSUED(1)), null);
  assert.equal(reduceTailEvent(reqEvent(v(1), 1, { client: "RAZA" }), ISSUED(1)), null);
  assert.equal(reduceTailEvent(reqEvent(v(2), 1), ISSUED(1)), null, "a version this run did not issue is not correlated, even with its prefix");
  assert.equal(reduceMessage(request(v(1)), undefined), null);
  const c = reduceTailEvent(cronEvent(5000, { ...SUMMARY, error: "boom at 203.0.113.9", client: "x" }), ISSUED(1));
  assert.deepEqual([c.record.t, c.record.end, c.record.cron, c.record.scheduled, c.record.outcome, c.record.exceptions, c.record.messages[0].evicted], [5000, 5900, G1, 5000, "ok", false, 12]);
  assert.doesNotMatch(JSON.stringify(c.record), /boom|client/);
  assert.deepEqual(reduceTailEvent(cronEvent(5000, { kind: "cron_g1", event: "cron_failed", error: "boom at 203.0.113.9" }), ISSUED(1)).record.messages, [{ kind: "cron_g1", event: "cron_failed" }]);
  // Only the two known schedules are kept, and an invocation that threw says so.
  assert.equal(reduceTailEvent(cronEvent(5000, null, "1 2 3 4 5"), ISSUED(1)), null);
  assert.equal(reduceTailEvent(cronEvent(5000, SUMMARY, G1, { exceptions: [{ name: "Error" }] }), ISSUED(1)).record.exceptions, true);
  assert.equal(reduceTailEvent({ eventTimestamp: 1, logs: [] }, ISSUED(1)), null);
  // A field keeps the one type it is declared with: a string in a numeric field is dropped, whatever its length.
  const typed = reduceTailEvent(cronEvent(5000, { ...SUMMARY, evicted: "12", ms: "900", verification_failed: "false" }), ISSUED(1)).record.messages[0];
  assert.deepEqual([typed.evicted, typed.ms, typed.verification_failed, typed.picked], [undefined, undefined, undefined, 1]);
});

function fakeSpawn() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  const calls = [];
  const spawnImpl = (cmd, args, o) => { calls.push({ cmd, args, cwd: o.cwd, env: o.env }); return child; };
  return { child, calls, spawnImpl };
}
const feed = (f, events, size = 37) => {
  const stream = events.map(pretty).join("");
  for (let i = 0; i < stream.length; i += size) f.child.stdout.emit("data", Buffer.from(stream.slice(i, i + size)));
};

test("a cron run whose scheduledTime trails its tick by seconds counts for that tick (46 s seen live)", (t) => {
  const dir = scratch(t);
  const tg = resolveIn(dir, { GWC_INSTANCE: "drill" });
  const f = fakeSpawn();
  const tail = new Tail(tg, join(dir, "tail.ndjson"), { spawnImpl: f.spawnImpl, nonce: NONCE });
  tail.start();
  feed(f, [cronEvent(300_000 + 46_000, SUMMARY), cronEvent(900_000 + 299_000, SUMMARY)]);
  assert.deepEqual(tail.cronEvents().map((e) => [e.scheduled, e.tick, e.ok]), [[346_000, 300_000, true], [1_199_000, 900_000, true]]);
  feed(f, [cronEvent(1e300, SUMMARY)]);
  assert.equal(tail.cronEvents().length, 2, "a time outside the Date range is no time: the event is dropped, at once");
  assert.ok(tail.broken, "and the tail is no longer reliable");
});

test("after the G1 schedule leaves the list, a late run of an earlier tick and a stale trigger the redeployed Worker refuses are noted; any other run counts", () => {
  const gone = 600_000 + 238_000;
  const ev = (tick, why, extra = {}) => ({ tick, scheduled: tick + 46_000, why, line: null, statements: [], outcome: "ok", exceptions: false, ...extra });
  const before = ev(300_000, null);
  const stale = ev(900_000, "cron_misconfigured");
  const working = ev(900_000, null);
  const threw = ev(1_500_000, "cron_misconfigured", { exceptions: true });
  const failed = ev(1_500_000, "cron_failed");
  const unknown = ev(null, "no summary line");
  const metered = ev(1_500_000, "cron_misconfigured", { statements: [{ db: "G1_DB" }] });
  const r = V.switchOffRuns([before, stale, working, threw, failed, unknown, metered], gone);
  assert.deepEqual(r.inFlight, [before]);
  assert.deepEqual(r.stale, [stale]);
  assert.deepEqual(r.late, [working, threw, failed, unknown, metered]);
});

test("two runs in one ten-minute slot are one tick run twice, and a 46 s offset is near its scheduled time", () => {
  const ev = (scheduled, start) => ({ scheduled, tick: 300_000, start, end: start + 1000 });
  assert.ok(V.overlapProblems([ev(300_000, 301_000), ev(346_000, 348_000)]).includes("a tick ran twice"));
  assert.deepEqual(V.overlapProblems([ev(346_000, 348_000)]), []);
});

test("the tail correlates by nonce, vendor, network and kind, learns the operator, files only whitelisted fields, and tells runs from failures", async (t) => {
  const dir = scratch(t);
  const tg = resolveIn(dir, { GWC_INSTANCE: "drill" });
  const file = join(dir, "tail.ndjson");
  const f = fakeSpawn();
  const tail = new Tail(tg, file, { spawnImpl: f.spawnImpl, nonce: NONCE });
  tail.start();
  assert.equal(f.calls[0].cwd, dir);
  assert.ok(f.calls[0].args.includes(join(dir, "wrangler.deploy-drill.json")));
  assert.equal(tail.version(7), `${PREFIX}007`);
  assert.ok(tail.version(900).length <= 16);
  tail.version(901);
  feed(f, [reqEvent(v(900), 1000, { kind: "ping" }), reqEvent(v(901), 1500), reqEvent("Shareaza", 1600), reqEvent(v(901), 1700), cronEvent(300_000, SUMMARY), cronEvent(300_000, SUMMARY),
    cronEvent(900_000, { ...SUMMARY, verification_failed: true }), cronEvent(1_500_000, { kind: "cron_g1", event: "cron_failed" }), cronEvent(2_100_000, null),
    cronEvent(2_700_000, SUMMARY, G1, { outcome: "exception" }), cronEvent(3_300_000, SUMMARY, G1, { exceptions: [{ name: "Error" }] }), cronEvent(4_320_000, SUMMARY),
    cronEvent(600_000, { kind: "cron", ms: 1, verification_failed: false }, G2_CRON), cronEvent(1_200_000, null, G2_CRON), cronEvent(1_800_000, { kind: "cron", ms: 1, verification_failed: false }, G2_CRON, { outcome: "exception" }), cronEvent(2_400_000, { kind: "cron", ms: 1, verification_failed: true }, G2_CRON),
    cronEvent(700_000, SUMMARY, "1 2 3 4 5")]);
  assert.equal((await tail.request(v(900), ["ping", "hostfile"], 100)).line.t, 1000);
  assert.equal((await tail.request(v(900), ["update"], 100)).line, null, "another kind is not this request");
  assert.equal(tail.ips.get(v(900)), "203.0.113.9");
  assert.equal(tail.ips.get("Shareaza"), undefined);
  const twice = await tail.request(v(901), ["update"], 100);
  assert.equal(twice.count, 2, "two lines for one nonce are not one request");
  assert.equal((await tail.request(v(777), ["update"], 50)).line, null);
  const ev = tail.cronEvents();
  assert.deepEqual(ev.map((e) => [e.tick, e.ok, e.why]), [
    [300_000, true, null], [300_000, true, null], [900_000, false, "verification failed or unknown"], [1_500_000, false, "cron_failed"], [2_100_000, false, "no summary line"],
    [2_700_000, false, "invocation outcome exception"], [3_300_000, false, "the invocation threw or its exceptions are unknown"], [3_900_000, false, "the scheduled time is not near a G1 tick"]]);
  assert.deepEqual(Object.keys(ev[0]).sort(), ["badMeter", "end", "exceptions", "line", "marker", "ok", "outcome", "recv", "scheduled", "start", "statements", "tick", "why"]);
  assert.equal(tail.cronRuns().length, 2);
  assert.deepEqual(tail.g2Runs().map((r) => r.scheduled), [600_000], "a G2 run needs the exact schedule, a summary without a failed verification and a successful invocation");
  assert.equal(tail.hours[0].invocations, 16, "every invocation is counted by hour, ours or not");
  assert.equal(tail.hours[0].unmetered, 16, "none of these ran through the meter entry");
  const written = readFileSync(file, "utf8");
  assert.doesNotMatch(written, /203\.0\.113|example|Nowhere|Shareaza|1 2 3 4 5/);
  assert.equal(written.trim().split("\n").length, 15, "uncorrelated requests are never persisted");
  assert.equal(tail.broken, false);
  f.child.emit("exit", 1);
  assert.equal(tail.exited, true);
  assert.equal(tail.broken, true);
  assert.equal(await tail.until(() => false, 10_000), null);
  tail.stop();
  assert.throws(() => new Tail(tg, file, { spawnImpl: f.spawnImpl }).start(), /EEXIST/);
});

test("a tail that reconnects, overflows, sends malformed events, stops mid-event or fails in its own callback is broken, not quiet", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const make = () => {
    const f = fakeSpawn();
    const tail = new Tail(tg, null, { spawnImpl: f.spawnImpl, nonce: NONCE });
    tail.start();
    return { f, tail };
  };
  let m = make();
  m.f.child.stderr.emit("data", Buffer.from("Successfully created tail\n"));
  assert.equal(m.tail.broken, false);
  m.f.child.stderr.emit("data", Buffer.from("tail disconnected, reconnecting\n"));
  assert.equal(m.tail.broken, true);
  assert.match(m.tail.problems[0], /disconnect/, "the first offending category is kept, never the text");
  // The envelope wrangler 4.152 forwards for a tail notice: the type is nested in `event` (cli.js, isTailInfo).
  const notice = (type) => ({ outcome: "unknown", eventTimestamp: 5, event: { type, message: "The tail is dropping events" }, logs: [], exceptions: [] });
  m = make();
  feed(m.f, [notice("overload")]);
  assert.match(m.tail.problems.join(), /overload/, "stream-control events are in the JSON stream, not only on stderr");
  assert.equal(m.tail.broken, true);
  assert.match(m.tail.failedAt.why, /overload/);
  m = make();
  feed(m.f, [notice("overload-stop")]);
  assert.match(m.tail.problems.join(), /overload-stop/);
  m = make();
  feed(m.f, [{ outcome: "ok", logs: [], event: { request: {} } }]);
  assert.match(m.tail.problems.join(), /no usable timestamp/);
  m = make();
  m.f.child.stdout.emit("data", "{ not json at all }");
  assert.match(m.tail.problems.join(), /not valid JSON/);
  m = make();
  m.f.child.stdout.emit("data", `{"eventTimestamp": 1, "logs": [`);
  m.f.child.emit("exit", 0);
  assert.match(m.tail.problems.join(), /inside an event/);
  m = make();
  m.tail.fd = 987654;
  feed(m.f, [cronEvent(300_000, SUMMARY)]);
  assert.ok(m.tail.failure, "a failed write is a failure of the tail, not an exception in a callback");
  assert.equal(m.tail.broken, true);
});

test("the tail's reliability failure is one irreversible fact with its time; an exit the drill asked for is not one; stopAndDrain waits for the exit", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const make = () => {
    const f = fakeSpawn();
    const tail = new Tail(tg, null, { spawnImpl: f.spawnImpl, nonce: NONCE });
    tail.start();
    return { f, tail };
  };
  let m = make();
  assert.equal(m.tail.failedAt, null);
  m.f.child.emit("exit", 1);
  assert.deepEqual(m.tail.failedAt, { at: 1_000_000, why: "the tail exited unexpectedly" });
  t.mock.timers.setTime(2_000_000);
  m.tail.problem("a later problem");
  assert.equal(m.tail.failedAt.at, 1_000_000, "the first failure's time stays");
  m = make();
  m.f.child.stdout.emit("data", "{ not json at all }");
  assert.equal(m.tail.failedAt.why, "a complete event was not valid JSON");
  // Asked for, the exit is not a failure; stopAndDrain waits for the output to end (close), not for the exit.
  m = make();
  const drained = m.tail.stopAndDrain(10_000);
  assert.equal(m.f.child.killed, true);
  m.f.child.emit("exit", 0);
  let done = false;
  drained.then(() => { done = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false, "an exit alone is not the end of the output");
  m.f.child.emit("close", 0, null);
  await drained;
  assert.equal(m.tail.closed, true);
  assert.equal(m.tail.broken, false);
  assert.equal(m.tail.failedAt, null);
  // Requested is not drained: between the stop and the close the shutdown's own lines and exit are ignored, every failure of the content and every stderr line about lost events still counts.
  const notice = { outcome: "unknown", eventTimestamp: 5, event: { type: "overload", message: "dropping" }, logs: [], exceptions: [] };
  const during = async (what) => {
    const x = make();
    const d = x.tail.stopAndDrain(10_000);
    what(x);
    x.f.child.emit("exit", null, "SIGTERM");
    x.f.child.emit("close", null, "SIGTERM");
    await d;
    return x.tail;
  };
  // The lines the stop itself produces, and lines that say nothing about lost events, are fine after the request.
  for (const line of ["", "SIGTERM", "Received SIGTERM", "Shutting down...", "Tail closed", "Disconnected", "Connection closing", "some unrelated notice", "an error that is not about the stream"]) {
    const noise = await during((x) => x.f.child.stderr.emit("data", Buffer.from(`${line}\n`)));
    assert.deepEqual([noise.broken, noise.closed], [false, true], `shutdown stderr: ${JSON.stringify(line)}`);
  }
  // A line that says events were lost is a failure through closure, also when it contains a recognised word, when it arrives in pieces and when it never ends in a newline.
  for (const parts of [["tail disconnected, reconnecting\n"], ["recon", "necting to the tail\n"], ["events dropp", "ed\n"], ["connection lost"], ["sampling began\n"], ["Overloaded: skipped events\n"]]) {
    const tl = await during((x) => { for (const p of parts) x.f.child.stderr.emit("data", Buffer.from(p)); });
    assert.equal(tl.broken, true, JSON.stringify(parts));
    assert.match(tl.failedAt.why, /during the shutdown/, JSON.stringify(parts));
  }
  // Before the request every trouble pattern fails, split across chunks too.
  for (const parts of [["a warn", "ing\n"], ["reconnecting\n"]]) {
    m = make();
    for (const p of parts) m.f.child.stderr.emit("data", Buffer.from(p));
    assert.equal(m.tail.broken, true, JSON.stringify(parts));
    assert.match(m.tail.failedAt.why, /error stream/);
  }
  // A stream error is a failure, not a close.
  for (const which of ["stdout", "stderr"]) {
    m = make();
    m.f.child[which].emit("error", new Error("boom"));
    assert.equal(m.tail.broken, true, which);
    assert.equal(m.tail.closed, false);
  }
  // Text that arrived before the stop keeps the pre-stop rules, whatever ends its line after it; the same warning is never accepted before the stop and rejected after it.
  const split = async (before, after) => {
    const x = make();
    for (const p of before) x.f.child.stderr.emit("data", Buffer.from(p));
    const d = x.tail.stopAndDrain(10_000);
    for (const p of after) x.f.child.stderr.emit("data", Buffer.from(p));
    x.f.child.emit("exit", null, "SIGTERM");
    x.f.child.emit("close", null, "SIGTERM");
    await d;
    return x.tail;
  };
  for (const [before, after] of [[["tail disconnected"], ["\n"]], [["tail disconnected"], []], [["tail disc"], ["onnected\n"]], [["ERROR: websocket closed unexpectedly"], []], [["connection lost\n"], []], [["connection lost"], []], [["websocket"], [" error\r"]], [["a warning\r"], ["\n"]]]) {
    const tl = await split(before, after);
    assert.equal(tl.broken, true, JSON.stringify([before, after]));
    assert.match(tl.failedAt.why, /error stream/, JSON.stringify([before, after]));
    assert.doesNotMatch(tl.failedAt.why, /during the shutdown/, "the pre-stop rules judged it");
  }
  for (const line of ["connection lost", "tail disconnected, reconnecting", "events dropped", "sampling began", "overloaded"]) {
    const early = await split([`${line}\n`], []);
    const late = await split([], [`${line}\n`]);
    assert.equal(early.broken, true, `${line}: failing after the stop must fail before it`);
    assert.equal(late.broken, true, line);
  }
  // A line that began before the stop is judged whole by the pre-stop rules (conservative); one that began after it is the shutdown's own.
  assert.equal((await split(["Tail "], ["closed\n"])).broken, true);
  assert.equal((await split([], ["Tail closed\r\nSIGTERM\r"])).broken, false);
  // Carriage returns end lines; an endless fragment is judged and dropped at the cap.
  m = make();
  m.f.child.stderr.emit("data", Buffer.from("fine\rreconnecting\r"));
  assert.equal(m.tail.broken, true);
  m = make();
  m.f.child.stderr.emit("data", Buffer.from("x".repeat(70_000)));
  m.f.child.stderr.emit("data", Buffer.from("ok\n"));
  assert.equal(m.tail.broken, false, "a long fragment without trouble is dropped, not kept");
  m = make();
  m.f.child.stderr.emit("data", Buffer.from(`${"x".repeat(70_000)}error`));
  assert.equal(m.tail.broken, true);
  // The tail runs at a level that keeps wrangler's warnings, whatever the environment says; its JSON events do not depend on it.
  const inherited = process.env.WRANGLER_LOG;
  process.env.WRANGLER_LOG = "none";
  try {
    m = make();
    assert.equal(m.f.calls[0].env.WRANGLER_LOG, "warn");
  } finally {
    if (inherited === undefined) delete process.env.WRANGLER_LOG;
    else process.env.WRANGLER_LOG = inherited;
  }
  for (const [what, act, why] of [
    ["an overload notice", (x) => feed(x.f, [notice]), /overload/],
    ["invalid JSON", (x) => x.f.child.stdout.emit("data", "{ not json at all }"), /not valid JSON/],
    ["no timestamp", (x) => feed(x.f, [{ outcome: "ok", logs: [], event: { request: {} } }]), /no usable timestamp/],
    ["a reader exception", (x) => { x.tail.fd = 987654; feed(x.f, [cronEvent(300_000, SUMMARY)]); }, /reader failed/],
    ["a child error", (x) => x.f.child.emit("error", new Error("boom")), /reported an error/],
  ]) {
    const tl = await during(act);
    assert.equal(tl.broken, true, what);
    assert.match(tl.failedAt.why, why, what);
  }
  // A child error is not a close: the drain still waits for the output.
  m = make();
  const waiting = m.tail.stopAndDrain(300);
  m.f.child.emit("error", new Error("boom"));
  await waiting;
  assert.equal(m.tail.closed, false);
  assert.match(m.tail.failedAt.why, /reported an error/);
  // An event left half-read when the output ended is a failure; so is an output that never ends.
  m = make();
  m.f.child.stdout.emit("data", `{"eventTimestamp": 1, "logs": [`);
  const partial = m.tail.stopAndDrain(10_000);
  m.f.child.emit("exit", 0);
  m.f.child.emit("close", 0, null);
  await partial;
  assert.equal(m.tail.failedAt.why, "the stream ended inside an event");
  m = make();
  await m.tail.stopAndDrain(300);
  assert.match(m.tail.failedAt.why, /did not end within the drain time/);
});

test("the evidence file stays open until the output has closed, so events drained after the stop are in it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "g1-tail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const f = fakeSpawn();
  const file = join(dir, "tail.ndjson");
  const tail = new Tail(tg, file, { spawnImpl: f.spawnImpl, nonce: NONCE });
  tail.start();
  tail.version(1);
  const drained = tail.stopAndDrain(10_000);
  feed(f, [reqEvent(v(1), 1_000_000)]);
  assert.notEqual(tail.fd, null, "open while the output may still deliver");
  f.child.emit("exit", 0);
  f.child.emit("close", 0, null);
  await drained;
  assert.equal(tail.fd, null);
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1, "the late event is in the file");
});

// ----------------------------------------------------------------- curl

test("curl ignores its config and proxies, is IPv4 only, has no connection override, and parses the reply", () => {
  let seen;
  const fake = (_cmd, args) => { seen = args; return { status: 0, stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\ni|update|OK\n" }; };
  const r = curl("http://x.example.org/?a=1", { run: fake });
  assert.deepEqual([r.status, r.body], [200, "i|update|OK\n"]);
  assert.equal(seen[0], "-q");
  assert.ok(seen.includes("-4") && seen[seen.indexOf("--noproxy") + 1] === "*");
  assert.ok(!seen.includes("--connect-to") && !seen.includes("--resolve"));
  const bad = (_c, _a) => ({ status: 1, stdout: "", stderr: "Could not resolve host: drill.example.org at 203.0.113.9" });
  assert.throws(() => curl("http://x/", { run: bad }), (e) => !/203\.0\.113|example/.test(e.message));
});

test("a failed d1 call masks addresses, and a timed-out one is an error", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const bad = () => ({ status: 1, stdout: '{"error":{"text":"no row for 203.0.113.9 on drill.example.org"}}', stderr: "" });
  assert.throws(() => d1Exec(tg, { local: null }, ["SELECT 1"], { run: bad }), (e) => !/203\.0\.113|example/.test(e.message));
  let opts;
  const slow = (_c, _a, o) => { opts = o; return { error: Object.assign(new Error("spawnSync wrangler ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null }; };
  assert.throws(() => d1Exec(tg, { local: null }, ["SELECT 1"], { run: slow }), /ETIMEDOUT/);
  assert.ok(opts.timeout > 0, "every wrangler call runs under a timeout");
});

// ------------------------------------------------------------------ meter

const meterLine = (o) => ({ message: [JSON.stringify({ meter: 1, ...o })], level: "log", timestamp: 1 });
/** A tail event as the meter entry produces it: its marker line, then one line per statement. */
const metered = (ev, statements, marker = "fetch") => ({ ...ev, logs: [meterLine({ inv: marker }), ...ev.logs, ...statements.map(([db, sql, r, w]) => meterLine({ db, sql, r, w }))] });
const LOOKUP = "SELECT port, status FROM hubs WHERE ip = ?1";
const PREFLIGHT = "SELECT CASE WHEN h.n IS NULL THEN 2 ELSE 1 END AS room FROM (SELECT 1) LEFT JOIN counts h ON h.k = 'hubs_live'";
const SAMPLE = "INSERT INTO request_log (hour, kind, client, version, scheme, n) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (hour, kind, client, version, scheme) DO UPDATE SET n = n + excluded.n";
const H10 = Date.UTC(2026, 11, 22, 10);

test("the meter lines of a tail event: marker, statements by binding, malformed lines counted, nothing else kept", () => {
  const ev = metered(reqEvent(v(1), H10 + 5000), [["G1_DB", LOOKUP, 1, 0], ["G1_DB", PREFLIGHT, 2, 0], ["DB", "SELECT 1", 1, 0]]);
  ev.logs.push(meterLine({ db: "G1_DB", sql: "x", r: "3", w: 0 }), meterLine({ db: "OTHER", sql: "x", r: 1, w: 0 }), meterLine({ db: "G1_DB", sql: "x", r: -1, w: 0 }),
    meterLine({ db: "G1_DB", sql: "y", bad: "meta" }), meterLine({ db: "G1_DB", sql: "z", bad: "rejected" }), meterLine({ db: "G1_DB", sql: "w", r: 1.5, w: 0 }));
  const m = meterOf(ev);
  assert.equal(m.marker, "fetch");
  assert.equal(m.statements.length, 3);
  assert.equal(m.bad, 6, "malformed lines and the entry's own failed-meter lines both count");
  const rec = reduceTailEvent(ev, ISSUED(1)).record;
  assert.equal(rec.marker, "fetch");
  assert.deepEqual(rec.statements.map((s) => [s.db, s.n, s.r, s.w]).sort(), [["DB", 1, 1, 0], ["G1_DB", 1, 1, 0], ["G1_DB", 1, 2, 0]], "aggregated by shape, no bind values anywhere");
  assert.doesNotMatch(JSON.stringify(rec), /203\.0\.113|example|Nowhere/);
});

test("the tail counts every invocation by hour: statements and rows per binding, unmetered ones, malformed lines", () => {
  const tg = resolveIn(scratch(t0()), { GWC_INSTANCE: "drill" });
  const f = fakeSpawn();
  const tail = new Tail(tg, null, { spawnImpl: f.spawnImpl, nonce: NONCE });
  tail.start();
  tail.version(1);
  tail.version(2);
  const other = (ts, st, marker) => metered({ outcome: "ok", eventTimestamp: ts, event: { request: { url: "http://x/", headers: { "cf-connecting-ip": "203.0.113.50" } } }, logs: [], exceptions: [] }, st, marker);
  feed(f, [
    metered(reqEvent(v(1), H10 + 1000), [["G1_DB", LOOKUP, 1, 0], ["G1_DB", SAMPLE, 0, 1]]),
    other(H10 + 2000, [["G1_DB", PREFLIGHT, 2, 0], ["DB", "SELECT 2", 3, 0]]),
    metered(cronEvent(H10 + 300_000, SUMMARY), [["G1_DB", "DELETE FROM hubs", 100, 12]], "scheduled"),
    reqEvent(v(2), H10 + 3_600_000 + 5),
    other(H10 + 7000, [["G1_DB", "x", 1, 0]], "scheduled"),
  ]);
  const h = tail.hours[H10];
  assert.deepEqual([h.invocations, h.unmetered, h.bad], [4, 1, 0], "a request run with a scheduled marker is unmetered: the entry did not run it");
  assert.deepEqual(h.G1_DB, { n: 5, r: 104, w: 13 });
  assert.deepEqual(h.DB, { n: 1, r: 3, w: 0 });
  assert.deepEqual([tail.hours[H10 + 3_600_000].invocations, tail.hours[H10 + 3_600_000].unmetered], [1, 1], "the next hour has its own count");
  assert.doesNotMatch(JSON.stringify(tail.hours), /203\.0\.113/);
});
function t0() { return { after() {} }; }

// ---------------------------------------------------------------- verdict

const local = (statements, reads, writes) => ({ reads, writes, statements });
const stm = (sql, n, r, w) => ({ db: "G1_DB", sql: V.shape(sql), n, r, w });
const LOCAL_REFUSAL = local([stm(LOOKUP, 1, 1, 0), stm(PREFLIGHT, 1, 2, 0)].sort((a, b) => (a.sql < b.sql ? -1 : 1)), 3, 0);
const deployed = (list) => V.aggregate(list.map(([sql, r, w]) => ({ db: "G1_DB", sql, r, w })));

test("a request's verdict: statement by statement the local ones is a PASS, the post-response counter is left out, and every other outcome is named", () => {
  const op = { expectWrites: "none", allow: { reads: 16, writes: 0 } };
  const ok = V.assessRequest(op, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 0], [SAMPLE, 0, 1]]), LOCAL_REFUSAL);
  assert.equal(ok.status, "PASS");
  assert.deepEqual(ok.deployed, { reads: 3, writes: 0 });
  assert.equal(V.isPostResponse(SAMPLE), true);
  assert.equal(V.isPostResponse(LOOKUP), false);
  const d = V.assessRequest(op, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 4, 0]]), LOCAL_REFUSAL);
  assert.equal(d.status, "DIFFERS", "other rows, within the allowance");
  assert.deepEqual(d.diffs.map((x) => [x.deployed, x.local]), [[{ r: 4, w: 0 }, { r: 2, w: 0 }]], "the statement that differs is named");
  assert.equal(V.assessRequest({ ...op, allow: { reads: 3, writes: 0 } }, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 4, 0]]), LOCAL_REFUSAL).status, "EXCEEDS", "recorded: the gate recomputes");
  assert.equal(V.assessRequest(op, deployed([[LOOKUP, 1, 0]]), LOCAL_REFUSAL).status, "INCONCLUSIVE", "another statement list");
  assert.match(V.assessRequest(op, deployed([[LOOKUP, 1, 0]]), LOCAL_REFUSAL).why, /not the local ones/);
  assert.equal(V.assessRequest(op, [], LOCAL_REFUSAL).status, "INCONCLUSIVE");
  assert.equal(V.assessRequest(op, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 0]]), null).status, "INCONCLUSIVE");
  assert.equal(V.assessRequest(op, deployed([[LOOKUP, 1.5, 0], [PREFLIGHT, 2, 0]]), LOCAL_REFUSAL).status, "INCONCLUSIVE", "a non-integer meta");
  assert.equal(V.assessRequest(op, [{ db: "DB", sql: V.shape(LOOKUP), n: 1, r: 1, w: 0 }], LOCAL_REFUSAL).status, "INCONCLUSIVE", "only the G1 database counts");
  const stray = [...deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 0]]), { db: "DB", sql: "select 1", n: 1, r: 1, w: 0 }];
  assert.match(V.assessRequest(op, stray, LOCAL_REFUSAL).why, /other database/, "a statement on the other binding is unexplained");
  // The same statements with the same total but the rows moved between them are not the same operation.
  const two = local([stm(LOOKUP, 1, 3, 0), stm(PREFLIGHT, 1, 0, 0)].sort((a, b) => (a.sql < b.sql ? -1 : 1)), 3, 0);
  assert.equal(V.assessRequest(op, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 0]]), two).status, "DIFFERS");
  // Multiplicity: the same statement twice is another operation.
  assert.match(V.assessRequest(op, deployed([[LOOKUP, 1, 0], [LOOKUP, 1, 0], [PREFLIGHT, 2, 0]]), LOCAL_REFUSAL).why, /not the local ones/);
  // Writes agree with what the case observed: a refusal writes nothing, an admission something.
  const wr = local([stm(LOOKUP, 1, 1, 0), stm(PREFLIGHT, 1, 2, 1)].sort((a, b) => (a.sql < b.sql ? -1 : 1)), 3, 1);
  assert.equal(V.assessRequest(op, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 1]]), wr).status, "FAIL");
  assert.equal(V.assessRequest({ expectWrites: "some", allow: null }, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 1]]), wr).status, "PASS");
  assert.equal(V.assessRequest({ expectWrites: "some", allow: null }, deployed([[LOOKUP, 1, 0], [PREFLIGHT, 2, 0]]), LOCAL_REFUSAL).status, "FAIL", "an admission that wrote nothing");
});

const EV = "DELETE FROM hubs WHERE ip IN (SELECT 1)";
const RECON = ["UPDATE counts SET n=t.c FROM (SELECT 1) AS t WHERE counts.k='hubs_live'", "UPDATE counts SET n=t.c FROM (SELECT 2) AS t WHERE counts.k='hubs_unverified'", "UPDATE counts SET n=t.c FROM (SELECT 3) AS t WHERE counts.k='caches'"];

test("a cron run's verdict: exactly one eviction statement, its writes consistent with the rows evicted, against the allowance and the local figure", () => {
  const agg = (r, w, times = 1) => V.aggregate([...Array.from({ length: times }, () => ({ db: "G1_DB", sql: EV, r: r / times, w: w / times })), { db: "G1_DB", sql: "SELECT 2", r: 9, w: 0 }]);
  const op = { allow: { reads: 1300, writes: 100 } };
  const loc = { reads: 1300, writes: 100 };
  assert.equal(V.assessCron(op, agg(1300, 100), loc, EV, 100).status, "PASS");
  assert.equal(V.assessCron(op, agg(1200, 100), loc, EV, 100).status, "DIFFERS");
  assert.equal(V.assessCron(op, agg(1301, 100), loc, EV, 100).status, "EXCEEDS");
  assert.equal(V.assessCron(op, V.aggregate([{ db: "G1_DB", sql: "SELECT 2", r: 9, w: 0 }]), { reads: 1, writes: 1 }, EV, 1).status, "INCONCLUSIVE");
  assert.equal(V.assessCron(op, agg(1, 1), null, EV, 1).status, "INCONCLUSIVE");
  assert.equal(V.assessCron(op, agg(1.5, 1), { reads: 1, writes: 1 }, EV, 1).status, "INCONCLUSIVE");
  assert.match(V.assessCron(op, agg(1300, 100, 2), loc, EV, 100).why, /2 times/, "two executions with the expected combined figures are not one");
  // Twelve rows evicted that cost no write is not a PASS, and not a mere DIFFERS.
  assert.equal(V.assessCron({ allow: null }, agg(0, 0), { reads: 942, writes: 12 }, EV, 12).status, "FAIL");
  assert.equal(V.assessCron({ allow: null }, agg(942, 11), { reads: 942, writes: 12 }, EV, 12).status, "FAIL", "fewer writes than rows evicted");
  assert.equal(V.assessCron({ allow: null }, agg(942, 12), { reads: 942, writes: 12 }, EV, 12).status, "PASS");
  assert.match(V.assessCron(op, agg(1300, 100), loc, EV, undefined).why, /no evicted count/);
});

test("a recount run's verdict: the three reconcile statements must each have run once and are recorded with their rows, beside the local ones", () => {
  const st = (i, n, r, w) => ({ db: "G1_DB", sql: V.shape(RECON[i]), n, r, w });
  const run = (list) => V.aggregate([{ db: "G1_DB", sql: "SELECT 9", r: 1, w: 0 }, ...list.map(([i, r, w]) => ({ db: "G1_DB", sql: RECON[i], r, w }))]);
  const loc = { reads: 6, writes: 1, statements: [st(0, 1, 2, 1), st(1, 1, 2, 0), st(2, 1, 2, 0)].sort((a, b) => (a.sql < b.sql ? -1 : 1)) };
  const ok = V.assessRecount(run([[0, 2, 1], [1, 2, 0], [2, 2, 0]]), loc, RECON);
  assert.deepEqual([ok.status, ok.deployed, ok.statements.length], ["PASS", { reads: 6, writes: 1 }, 3]);
  assert.equal(V.assessRecount(run([[0, 3, 1], [1, 2, 0], [2, 2, 0]]), loc, RECON).status, "DIFFERS");
  const noLocal = V.assessRecount(run([[0, 2, 1], [1, 2, 0], [2, 2, 0]]), null, RECON);
  assert.equal(noLocal.status, "INCONCLUSIVE", "no local figure: nothing to compare with");
  assert.match(noLocal.why, /no local figure for the recount/);
  assert.match(V.assessRecount(run([[0, 2, 1], [1, 2, 0]]), loc, RECON).why, /1 of the 3 reconcile statements are missing/);
  assert.match(V.assessRecount(run([[0, 2, 1], [0, 2, 1], [1, 2, 0], [2, 2, 0]]), loc, RECON).why, /exactly once/);
  assert.equal(V.assessRecount(V.aggregate([]), loc, RECON).status, "INCONCLUSIVE", "a successful summary with no statement at all");
  // Statements that are not the local ones (here a local figure of other statements) are not comparable: INCONCLUSIVE, never recorded.
  const other = { reads: 6, writes: 1, statements: [st(0, 2, 2, 1), st(1, 1, 2, 0), st(2, 1, 2, 0)].sort((a, b) => (a.sql < b.sql ? -1 : 1)) };
  const differ = V.assessRecount(run([[0, 2, 1], [1, 2, 0], [2, 2, 0]]), other, RECON);
  assert.equal(differ.status, "INCONCLUSIVE");
  assert.match(differ.why, /not the local ones/);
  // The case observed the hubs_live repair: its reconcile statement must report written rows; the other two may report none.
  assert.equal(V.assessRecount(run([[0, 2, 1], [1, 2, 0], [2, 2, 0]]), loc, RECON, "hubs_live").status, "PASS");
  const zero = V.assessRecount(run([[0, 2, 0], [1, 2, 0], [2, 2, 0]]), { ...loc, statements: [st(0, 1, 2, 0), st(1, 1, 2, 0), st(2, 1, 2, 0)].sort((a, b) => (a.sql < b.sql ? -1 : 1)) }, RECON, "hubs_live");
  assert.equal(zero.status, "FAIL", "the local figure agrees with the zero, the observed repair does not");
  assert.match(zero.why, /repair/);
  assert.equal(V.assessRecount(run([[0, 2, 0], [1, 2, 0], [2, 2, 0]]), null, RECON, "hubs_live").status, "FAIL", "no local figure: still contradicted");
  assert.equal(V.assessRecount(run([[0, 2, 1], [1, 2, 0], [2, 2, 0]]), loc, RECON, "nothing").status, "INCONCLUSIVE", "a counter no statement names");
});

test("cron events: usable timestamps, scheduled times near the start, no tick twice, no run starting before the previous one ended", () => {
  const e = (scheduled, start, end) => ({ scheduled, start, end });
  assert.deepEqual(V.overlapProblems([e(300_000, 301_000, 302_000), e(900_000, 901_000, 905_000)]), []);
  assert.match(V.overlapProblems([e(300_000, 301_000, 400_000), e(900_000, 350_000, 360_000)]).join(), /before the previous one ended/);
  assert.match(V.overlapProblems([e(300_000, 301_000, 302_000), e(300_000, 303_000, 304_000)]).join(), /ran twice/);
  assert.match(V.overlapProblems([e(300_000, 301_000, 300_500)]).join(), /ends before it starts/);
  assert.match(V.overlapProblems([e(300_000, NaN, 1)]).join(), /no usable timestamp/);
  assert.match(V.overlapProblems([e(300_000, 900_000, 901_000)]).join(), /not near its scheduled/);
});

// ------------------------------------------------------------------ time

test("clock rules: ticks, hour boundaries and the quiet around them", () => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  assert.equal(T.nextTick(at(10, 0)), at(10, 5));
  assert.equal(T.nextTick(at(10, 5)), at(10, 15));
  assert.equal(T.nextTick(at(10, 56)), at(11, 5));
  assert.equal(T.lastTick(at(10, 5)), at(10, 5));
  assert.equal(T.lastTick(at(10, 4)), at(9, 55));
  assert.equal(T.nextHour(at(10, 0)), at(11, 0));
  assert.equal(T.nextHour(at(10, 59, 59)), at(11, 0));
  // A call of 20 s keeps clear of 2 minutes either side of a boundary.
  assert.equal(T.QUIET, 120_000);
  assert.equal(T.clearOfBoundary(at(10, 30)), at(10, 30));
  assert.equal(T.clearOfBoundary(at(10, 57, 40)), at(10, 57, 40), "ends exactly at the quiet's start");
  assert.equal(T.clearOfBoundary(at(10, 57, 41)), at(11, 2), "ends inside the quiet before 11:00");
  assert.equal(T.clearOfBoundary(at(11, 0, 30)), at(11, 2), "starts inside the quiet after 11:00");
  assert.equal(T.clearOfBoundary(at(11, 2, 1)), at(11, 2, 1));
  assert.equal(T.clearOfBoundary(at(10, 59, 30), 5 * 60_000), at(11, 2), "a long call waits too");
});

// --------------------------------------------------------------- billing

function fakeGql(dataset, { dims, sums, filter, avgs }) {
  const ref = (name) => ({ kind: "OBJECT", name, ofType: null });
  const types = {
    Q: { fields: [{ name: "viewer", args: [], type: ref("V") }] },
    V: { fields: [{ name: "accounts", args: [], type: { kind: "LIST", name: null, ofType: ref("A") } }] },
    A: { fields: [{ name: dataset, args: [{ name: "filter", type: ref("F") }], type: { kind: "LIST", name: null, ofType: ref("G") } }] },
    G: { fields: [{ name: "dimensions", type: ref("D") }, { name: "sum", type: ref("S") }, ...(avgs ? [{ name: "avg", type: ref("AV") }] : [])] },
    D: { fields: dims.map((n) => ({ name: n, type: ref("String") })) },
    S: { fields: sums.map((n) => ({ name: n, type: ref("Int") })) },
    AV: { fields: (avgs ?? []).map((n) => ({ name: n, type: ref("Float") })) },
    F: { fields: [], inputFields: filter.map((n) => ({ name: n, type: ref("String") })) },
  };
  return async (q) => {
    if (q.includes("__schema")) return { data: { __schema: { queryType: { name: "Q" } } } };
    const name = /__type\(name: "([^"]+)"/.exec(q)[1];
    return { data: { __type: { inputFields: [], ...types[name] } } };
  };
}
const GOOD = { dims: ["datetimeHour", "databaseId"], sums: ["rowsRead", "rowsWritten", "readQueries", "writeQueries"], filter: ["datetimeHour_geq", "datetimeHour_lt", "databaseId_in"], avgs: ["sampleInterval"] };

test("the hourly query needs the hour and database dimensions, the rows and query counts, and asks for the sample interval when offered", async () => {
  const found = await B.discover(fakeGql(B.DATASET, GOOD), B.DATASET);
  assert.equal(B.schemaProblem(found), null);
  const q = B.buildQuery(found, { from: "2026-12-22T10:00:00Z", to: "2026-12-22T12:00:00Z", databaseIds: [id(10), id(11)] });
  assert.match(q.text, /d1AnalyticsAdaptiveGroups\(limit: 1000, filter: \{datetimeHour_geq: "2026-12-22T10:00:00Z", datetimeHour_lt: "2026-12-22T12:00:00Z", databaseId_in: \["00000000-0000-0000-0000-000000000010","00000000-0000-0000-0000-000000000011"\]\}\)/);
  assert.match(q.text, /dimensions \{ datetimeHour databaseId \} sum \{ rowsRead rowsWritten readQueries writeQueries \} avg \{ sampleInterval \}/);
  const plain = await B.discover(fakeGql(B.DATASET, { ...GOOD, avgs: undefined }), B.DATASET);
  assert.doesNotMatch(B.buildQuery(plain, { from: "2026-12-22T10:00:00Z", to: "2026-12-22T12:00:00Z", databaseIds: [id(11)] }).text, /avg/);
  const leq = await B.discover(fakeGql(B.DATASET, { ...GOOD, filter: ["datetimeHour_geq", "datetimeHour_leq", "databaseId_in"] }), B.DATASET);
  assert.match(B.buildQuery(leq, { from: "2026-12-22T10:00:00Z", to: "2026-12-22T12:00:00Z", databaseIds: [id(11)] }).text, /datetimeHour_leq: "2026-12-22T11:00:00Z"/);
  assert.match(B.schemaProblem(null), /no d1AnalyticsAdaptiveGroups/);
  for (const [drop, re] of [["datetimeHour", /no datetimeHour dimension/], ["databaseId", /no databaseId dimension/]]) assert.match(B.schemaProblem({ ...found, dims: found.dims.filter((d) => d !== drop) }), re);
  assert.match(B.schemaProblem({ ...found, sums: ["rowsRead", "rowsWritten", "readQueries"] }), /no sum.writeQueries/);
  assert.match(B.schemaProblem({ ...found, filter: ["databaseId_in"] }), /by hour/);
  assert.match(B.schemaProblem({ ...found, filter: ["datetimeHour_geq", "datetimeHour_lt"] }), /by database/);
  assert.throws(() => B.buildQuery(found, { from: "x", to: "y", databaseIds: [id(11)] }), /window/);
  assert.throws(() => B.buildQuery(found, { from: "2026-12-22T10:00:00Z", to: "2026-12-22T11:00:00Z", databaseIds: ['"} evil'] }), /database id/);
  assert.throws(() => B.buildQuery(found, { from: "2026-12-22T10:30:00Z", to: "2026-12-22T11:00:00Z", databaseIds: [id(11)] }), /window/);
});

test("a schema that cannot be read is an error, never an empty list: errors, a null type and a missing list fail discovery at every step", async () => {
  const good = fakeGql(B.DATASET, GOOD);
  // `over(name, reply)`: the reply for one introspection step (a type name, or "__schema"); everything else is the good schema.
  const over = (name, reply) => async (q) => (q.includes("__schema") ? name === "__schema" : new RegExp(`__type\\(name: "${name}"`).test(q)) ? reply : good(q);
  const errors = { errors: [{ code: 1001, message: "secret detail the report must not carry" }], data: { __type: null } };
  const nulled = { data: { __type: null } };
  for (const [what, name, reply] of [
    ["the avg type returns errors with a null type", "AV", errors],
    ["the avg type is null", "AV", nulled],
    ["the avg type has no field list", "AV", { data: { __type: { fields: null, inputFields: null } } }],
    ["the sum type fails", "S", errors],
    ["the dimensions type is null", "D", nulled],
    ["the group type fails", "G", errors],
    ["the filter type has no input fields", "F", { data: { __type: { fields: null, inputFields: null } } }],
    ["the filter type fails", "F", errors],
    ["the account type fails", "A", errors],
    ["the viewer type is null", "V", nulled],
    ["the root type fails", "Q", errors],
    ["the schema query fails", "__schema", { errors: [{ code: 7 }] }],
    ["the schema query holds no data", "__schema", { data: null }],
  ]) {
    await assert.rejects(B.discover(over(name, reply), B.DATASET), (e) => /introspection|names no type/.test(e.message) && !/secret detail/.test(e.message), what);
  }
  // A group without an avg field is a fact of a successful reply: the exception stays available.
  const found = await B.discover(fakeGql(B.DATASET, { ...GOOD, avgs: undefined }), B.DATASET);
  assert.deepEqual(found.avgs, []);
  assert.equal(B.schemaProblem(found), null);
});

test("hourly rows are normalised, and a cut-off or malformed result is an error", () => {
  const g = (o = {}) => ({ dimensions: { datetimeHour: "2026-12-22T10:00:00Z", databaseId: id(11) }, sum: { rowsRead: 302, rowsWritten: 18, readQueries: 80, writeQueries: 19 }, avg: { sampleInterval: 1 }, ...o });
  const rows = B.normalise({ data: { viewer: { accounts: [{ g: [g()] }] } } });
  assert.deepEqual(rows, [{ hour: Date.UTC(2026, 11, 22, 10), databaseId: id(11), reads: 302, writes: 18, queries: 99, sampleInterval: 1 }]);
  assert.ok(Number.isNaN(B.normalise({ data: { viewer: { accounts: [{ g: [g({ sum: { rowsRead: 1, rowsWritten: 1 } })] }] } } })[0].queries));
  assert.throws(() => B.normalise({ data: { viewer: { accounts: [{ g: Array.from({ length: B.GROUP_LIMIT }, () => g()) }] } } }), /group limit/);
  assert.throws(() => B.normalise({ data: {} }), /no groups/);
  assert.throws(() => B.normalise({ errors: [{ message: "denied for 203.0.113.9" }] }), (e) => !/203\.0/.test(e.message));
});

const HR = 3_600_000;
const T10 = Date.UTC(2026, 11, 22, 10);

const idsOf = { DB: id(10), G1_DB: id(11) };
const row = (hour, db, reads, writes, queries, o = {}) => ({ hour, databaseId: idsOf[db], reads, writes, queries, sampleInterval: 1, ...o });
const QT = T.QUIET;
const WIN = { from: T10, to: T10 + 2 * HR };
/** What a clean run persists: two whole hours, a measured update and the drill's own calls in them, the tail's counts per hour. */
const tickRange = T.requiredTicks(T10 - 3_600_000, T10 + 2 * HR + B.SETTLE + 1000);
const cronsOf = (range, lateAt = null) => { const out = []; for (let k = range.from; k <= range.to; k += 600_000) out.push({ scheduled: k, start: k, end: k + 1000, outcome: "ok", exceptions: false, ok: true, recv: k + 3000 + (k === lateAt ? T.RUN_SPAN : 0) }); return out; };
const obsOf = (o = {}) => ({
  ticks: tickRange, crons: cronsOf(tickRange),
  hours: {
    [T10]: { DB: { n: 10, r: 20, w: 2 }, G1_DB: { n: 94, r: 302, w: 18 }, unmetered: 0, bad: 0, invocations: 40 },
    [T10 + HR]: { DB: { n: 8, r: 10, w: 1 }, G1_DB: { n: 50, r: 100, w: 10 }, unmetered: 0, bad: 0, invocations: 30 },
  },
  cli: [{ t: T10 + 600_000, end: T10 + 610_000, n: 5, r: 30, w: 4, bad: false }, { t: T10 + HR + 600_000, end: T10 + HR + 610_000, n: 1, r: 4, w: 0, bad: false }],
  ops: [{ kind: "request", t: T10 + 700_000 }, { kind: "cron", t: T10 + 800_000 }],
  activity: [[T10 - 600_000, T10 - 500_000], [T10 + 600_000, T10 + 610_000], [T10 + 700_000, T10 + 705_000], [T10 + HR + 600_000, T10 + HR + 610_000]],
  tailProblems: [], reliability: null, tailReady: T10 - 3_600_000, holdDone: true, interrupted: false, tailStopped: T10 + 2 * HR + B.SETTLE + 1000, tailClosed: true, ...o,
});
const billedOk = () => [row(T10, "G1_DB", 332, 22, 99), row(T10, "DB", 20, 2, 10), row(T10 + HR, "G1_DB", 104, 10, 51), row(T10 + HR, "DB", 10, 1, 8)];

test("the window's coverage: every operation inside, QUIET from both boundaries, nothing near them, an update and a d1 execute in it", () => {
  const cov = (o = {}) => B.coverageProblems({ window: WIN, ops: obsOf().ops, cli: obsOf().cli, activity: obsOf().activity, ...o });
  assert.deepEqual(cov(), []);
  assert.deepEqual(cov({ window: { from: T10, to: null } }), ["the run has no complete reconciliation window"]);
  assert.deepEqual(cov({ window: null }), ["the run has no complete reconciliation window"]);
  // The reproduced finding: cases that ran before the window's first boundary, a window over idle hours.
  const early = [{ kind: "request", t: T10 - 30 * 60_000 }];
  assert.match(cov({ ops: early, cli: [{ t: T10 - 30 * 60_000 }], activity: [[T10 - 30 * 60_000, T10 - 20 * 60_000]] }).join(), /no measured update fell inside/);
  assert.match(cov({ ops: early, cli: [{ t: T10 - 30 * 60_000 }], activity: [[T10 - 30 * 60_000, T10 - 20 * 60_000]] }).join(), /no d1 execute/);
  assert.match(cov({ ops: [...obsOf().ops, { kind: "request", t: T10 - 30 * 60_000 }] }).join(), /outside the window/);
  assert.match(cov({ activity: [...obsOf().activity, [T10 - 60_000, T10 - 50_000]] }).join(), /opening boundary/);
  assert.match(cov({ activity: [...obsOf().activity, [T10 + 30_000, T10 + 40_000]] }).join(), /opening boundary/);
  assert.match(cov({ activity: [...obsOf().activity, [T10 + 2 * HR - QT + 1000, T10 + 2 * HR - QT + 2000]] }).join(), /closing boundary/);
  assert.match(cov({ activity: [...obsOf().activity, [T10 + 2 * HR + 5 * 60_000, T10 + 2 * HR + 6 * 60_000]] }).join(), /closing boundary, or after/);
  assert.match(cov({ cli: [...obsOf().cli, { t: T10 + 2 * HR + 10 * 60_000 }] }).join(), /d1 execute of the drill lies outside/);
  assert.deepEqual(cov({ cli: [...obsOf().cli, { t: T10 - 20 * 60_000 }] }), [], "the start scrub, long before the opening, is allowed");
});

test("the reconciliation: each hour on its own, exact statement counts, rows up to 1% with the delta, and anything missing or contradictory is INCONCLUSIVE", () => {
  const rec = (o = {}) => B.reconcile({ obs: obsOf(), window: WIN, rows: billedOk(), again: billedOk(), ids: idsOf, ...o });
  const exact = rec();
  assert.deepEqual([exact.status, exact.gate, exact.dbs.G1_DB.delta], ["PASS", "EXACT", { queries: 0, reads: 0, writes: 0 }]);
  assert.deepEqual(exact.dbs.G1_DB.observed, { queries: 150, reads: 436, writes: 32 }, "the tail's and the drill's own d1 calls, summed per hour then over the window");
  assert.equal(exact.dbs.DB.status, "EXACT", "the instance's other database is shown too");
  assert.deepEqual(exact.hours.filter((h) => h.binding === "G1_DB").map((h) => [h.hour, h.observed.queries, h.billed.queries, h.status]), [[T10, 99, 99, "EXACT"], [T10 + HR, 51, 51, "EXACT"]], "observed and billed are persisted per hour");
  const near = billedOk();
  near[0] = row(T10, "G1_DB", 334, 22, 99);
  const w = rec({ rows: near, again: near });
  assert.deepEqual([w.status, w.gate, w.dbs.G1_DB.delta.reads], ["PASS", "WITHIN", 2]);
  const far = billedOk();
  far[0] = row(T10, "G1_DB", 340, 22, 99);
  assert.deepEqual([rec({ rows: far, again: far }).status, rec({ rows: far, again: far }).gate], ["OPEN", "OPEN"]);
  const writes = billedOk();
  writes[0] = row(T10, "G1_DB", 332, 23, 99);
  assert.equal(rec({ rows: writes, again: writes }).status, "OPEN", "22 written observed, 23 billed: 4.5%");
  // Differences never cancel across hours: +3 reads in one hour, -3 in the other, each above 1% of that hour's figure.
  const cancel = billedOk();
  cancel[0] = row(T10, "G1_DB", 332 + 10, 22, 99);
  cancel[2] = row(T10 + HR, "G1_DB", 104 - 10, 10, 51);
  assert.equal(rec({ rows: cancel, again: cancel }).status, "OPEN", "the totals agree, the hours do not");
  assert.equal(B.compare({ queries: 99, reads: 332, writes: 22 }, { queries: 99, reads: 332, writes: 22 }).status, "EXACT");
  // The statement count has no tolerance: 100 observed, 99 billed is a missing statement.
  const one = billedOk();
  one[0] = row(T10, "G1_DB", 332, 22, 98);
  const missing = rec({ rows: one, again: one });
  assert.equal(missing.status, "INCONCLUSIVE");
  assert.match(missing.why, /statement count must match exactly/);
  assert.equal(B.compare({ queries: 100, reads: 0, writes: 0 }, { queries: 99, reads: 0, writes: 0 }).status, "MISSING");
  const g2off = billedOk();
  g2off[1] = row(T10, "DB", 50, 2, 10);
  assert.equal(rec({ rows: g2off, again: g2off }).status, "PASS", "only the G1 database is the gate");
  // The instance's other database failing is shown, and does not decide.
  const g2missing = billedOk().filter((r) => !(r.databaseId === idsOf.DB && r.hour === T10));
  const g2 = rec({ rows: g2missing, again: g2missing });
  assert.deepEqual([g2.status, g2.dbs.DB.status], ["PASS", "UNUSABLE"]);
  const g2dup = [...billedOk(), row(T10, "DB", 20, 2, 10)];
  assert.deepEqual([rec({ rows: g2dup, again: g2dup }).status, rec({ rows: g2dup, again: g2dup }).dbs.DB.status], ["PASS", "UNUSABLE"]);
  // INCONCLUSIVE, each with its reason.
  const why = (o, re) => { const r = rec(o); assert.equal(r.status, "INCONCLUSIVE", JSON.stringify(r)); assert.match(r.why, re); };
  why({ window: null }, /no complete reconciliation window/);
  why({ obs: obsOf({ tailProblems: ["overload"] }) }, /tail was not reliable/);
  why({ obs: obsOf({ reliability: { at: T10 + HR, why: "the tail exited unexpectedly" } }) }, /tail failed.*exited unexpectedly/);
  why({ obs: obsOf({ reliability: { at: T10 + 2 * HR + 60_000, why: "the stream ended inside an event" } }) }, /tail failed.*inside an event/);
  // The observation itself must be proven finished, not only planned.
  why({ obs: obsOf({ holdDone: false }) }, /closing hold did not run to its end/);
  why({ obs: obsOf({ interrupted: true }) }, /interrupted/);
  why({ obs: obsOf({ tailReady: null }) }, /never proven ready/);
  why({ obs: obsOf({ tailStopped: null }) }, /not held until the window's close/);
  why({ obs: obsOf({ tailStopped: T10 + 2 * HR + B.SETTLE - 1 }) }, /not held until the window's close/);
  why({ obs: obsOf({ tailClosed: false }) }, /not drained/);
  // A covered hour the tail never saw, with a zero billed group, is not evidence.
  const quiet = obsOf();
  delete quiet.hours[T10 + HR];
  const zeroes = [row(T10, "G1_DB", 332, 22, 99), row(T10 + HR, "G1_DB", 0, 0, 0)];
  why({ obs: quiet, rows: zeroes, again: zeroes }, /observed no invocation in this covered hour/);
  // An hour with invocations and G2 statements only is not G1 evidence, even beside an exact, stable, zero-valued G1 group; the drill's own d1 calls in an hour count as G1 statements.
  const g2only = obsOf({ cli: [obsOf().cli[0]] });
  g2only.hours[T10 + HR] = { DB: { n: 9, r: 9, w: 0 }, G1_DB: { n: 0, r: 0, w: 0 }, unmetered: 0, bad: 0, invocations: 1 };
  const g2rows = [billedOk()[0], billedOk()[1], row(T10 + HR, "G1_DB", 0, 0, 0), row(T10 + HR, "DB", 9, 0, 9)];
  why({ obs: g2only, rows: g2rows, again: g2rows }, /no statement on the gate database was observed in this covered hour/);
  const withCli = obsOf({ cli: obsOf().cli });
  withCli.hours[T10 + HR].G1_DB = { n: 0, r: 0, w: 0 };
  const cliRows = [billedOk()[0], billedOk()[1], row(T10 + HR, "G1_DB", 4, 0, 1), billedOk()[3]];
  assert.equal(rec({ obs: withCli, rows: cliRows, again: cliRows }).status, "PASS", "the drill's own d1 call in the hour is a G1 statement");
  // Query counts are validated before they are added.
  const qs = (rq, wq) => { const r = B.normalise({ data: { viewer: { accounts: [{ g: [{ dimensions: { datetimeHour: "2026-12-22T10:00:00Z", databaseId: idsOf.G1_DB }, sum: { rowsRead: 1, rowsWritten: 1, readQueries: rq, writeQueries: wq } }] }] } } }); return r[0].queries; };
  assert.equal(qs(4, 6), 10);
  for (const [a, b] of [[-1, 11], [9.5, 0.5], [false, 10], [10, undefined], [null, 10]]) assert.ok(Number.isNaN(qs(a, b)), `${a} ${b}`);
  // The other database's instability or malformed meter lines never decide the gate.
  const g2shift = billedOk().map((r) => (r.databaseId === idsOf.DB ? { ...r, reads: r.reads + 1 } : r));
  const g2s = rec({ rows: billedOk(), again: g2shift });
  assert.deepEqual([g2s.status, g2s.g2Stable, g2s.dbs.DB.status], ["PASS", false, "UNSTABLE"], "the other database is marked unstable, and the gate is not");
  const g2bad = obsOf();
  g2bad.hours[T10].badG2 = 3;
  const g2b = rec({ obs: g2bad });
  assert.deepEqual([g2b.status, g2b.badG2, g2b.dbs.DB.status], ["PASS", 3, "UNUSABLE"], "a rejected statement on the other database is reported apart, and marks it unusable");
  // A group whose sum is null is normalised for its own binding, and throws for none.
  const nul = B.normalise({ data: { viewer: { accounts: [{ g: [{ dimensions: { datetimeHour: "2026-12-22T10:00:00Z", databaseId: idsOf.DB }, sum: null }] }] } } });
  assert.equal(Number.isNaN(nul[0].queries) && nul[0].reads === undefined, true);
  const g2null = [...billedOk().filter((r) => r.databaseId !== idsOf.DB), { ...nul[0], hour: T10 }, { ...nul[0], hour: T10 + HR }];
  const g2n = rec({ rows: g2null, again: g2null });
  assert.deepEqual([g2n.status, g2n.dbs.DB.status], ["PASS", "UNUSABLE"]);
  why({ obs: obsOf({ hours: { [T10]: { DB: { n: 0, r: 0, w: 0 }, G1_DB: { n: 0, r: 0, w: 0 }, unmetered: 2, bad: 0, invocations: 5 }, [T10 + HR]: obsOf().hours[T10 + HR] } }) }, /no meter marker/);
  why({ obs: obsOf({ hours: { ...obsOf().hours, [T10]: { ...obsOf().hours[T10], bad: 1 } } }) }, /no usable meta/);
  why({ obs: obsOf({ cli: [...obsOf().cli, { t: T10 + 5 * 60_000, end: T10 + 6 * 60_000, n: 0, r: 0, w: 0, bad: true }] }) }, /no usable meta/);
  why({ again: null }, /two readings/);
  why({ again: billedOk().map((r) => ({ ...r, reads: r.reads + 1 })) }, /not equal/);
  const nan = billedOk();
  nan[0] = row(T10, "G1_DB", 332, 22, NaN);
  why({ rows: nan, again: nan }, /not non-negative integers/);
  const fractional = billedOk();
  fractional[0] = row(T10, "G1_DB", 332.5, 22, 99);
  why({ rows: fractional, again: fractional }, /not non-negative integers/);
  const negative = billedOk();
  negative[0] = row(T10, "G1_DB", -1, 22, 99);
  why({ rows: negative, again: negative }, /not non-negative integers/);
  const sampled = billedOk();
  sampled[0] = row(T10, "G1_DB", 332, 22, 99, { sampleInterval: 2 });
  why({ rows: sampled, again: sampled }, /sampled/);
  // Both readings are validated: sampling in the second one alone, and a requested sample interval that is absent.
  why({ again: sampled }, /sampled/);
  const noSample = billedOk().map((r) => ({ ...r, sampleInterval: null }));
  why({ rows: noSample, again: noSample }, /no sample interval/);
  assert.equal(rec({ rows: noSample, again: noSample, sampling: false }).status, "PASS", "when the analytics offers no sample interval, it cannot be asked for");
  // Schema availability and the validation of the readings are reported apart.
  assert.deepEqual([rec().sampling, rec().samplingChecked], [true, true]);
  assert.deepEqual([rec({ rows: sampled, again: sampled }).sampling, rec({ rows: sampled, again: sampled }).samplingChecked], [true, false]);
  assert.deepEqual([rec({ rows: noSample, again: noSample, sampling: false }).sampling, rec({ rows: noSample, again: noSample, sampling: false }).samplingChecked], [false, false]);
  const stray = [...billedOk(), row(T10 + 2 * HR, "G1_DB", 1, 0, 1)];
  why({ rows: stray, again: stray }, /outside the window/);
  const none = [];
  why({ rows: none, again: none }, /0 analytics group\(s\) for the gate database/);
  const dup = [...billedOk(), row(T10, "G1_DB", 50, 5, 40)];
  why({ rows: dup, again: dup }, /2 analytics group\(s\)/);
  assert.match(rec({ obs: obsOf({ ops: [] }) }).why, /no measured update fell inside/);
});

test("the deployed Worker's D1 bindings must be exactly the instance's two databases", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const good = [{ name: "DB", id: id(10) }, { name: "G1_DB", id: id(11) }];
  assert.equal(B.bindingsProblem(tg, good), null);
  assert.equal(B.bindingsProblem(tg, [...good].reverse()), null);
  assert.match(B.bindingsProblem(tg, [good[0]]), /not exactly/);
  assert.match(B.bindingsProblem(tg, [good[0], { name: "G1_DB", id: id(99) }]), /not exactly/);
  assert.match(B.bindingsProblem(tg, [...good, { name: "EXTRA", id: id(12) }]), /not exactly/);
  assert.match(B.bindingsProblem(tg, [good[0], { name: "G1_DB", id: id(10) }]), /not exactly/);
});

test("the Worker's bindings are read from Cloudflare's settings, only the d1 ones, and an unexpected shape is an error", async () => {
  const reply = (body) => async (url, o) => { assert.equal(o.method, "GET"); assert.match(url, /\/workers\/scripts\/w\/settings$/); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; };
  const got = await B.d1Bindings("t", "a", "w", { fetchImpl: reply({ success: true, result: { bindings: [{ type: "d1", name: "DB", id: id(10) }, { type: "ratelimit", name: "L" }, { type: "d1", name: "G1_DB", id: id(11) }] } }) });
  assert.deepEqual(got, [{ name: "DB", id: id(10) }, { name: "G1_DB", id: id(11) }]);
  await assert.rejects(B.d1Bindings("t", "a", "w", { fetchImpl: reply({ success: true, result: {} }) }), /unexpected shape/);
  await assert.rejects(B.d1Bindings("t", "a", "w", { fetchImpl: reply({ success: false, result: { bindings: [] } }) }), /unexpected shape/);
});

test("Cloudflare's schedules reply must have its shape; token and account come from the environment", async () => {
  const ok = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { schedules: [{ cron: G1 }, { cron: "*/10 * * * *" }] } }) });
  assert.deepEqual(await B.schedules("t", "a", "w", { fetchImpl: ok }), [G1, "*/10 * * * *"]);
  for (const body of [{ success: true, result: {} }, { success: true }, { success: false, result: { schedules: [] } }, { success: true, result: { schedules: [{}] } }]) {
    await assert.rejects(B.schedules("t", "a", "w", { fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) }), /unexpected shape/);
  }
  assert.equal(B.readToken({ CLOUDFLARE_API_TOKEN: "tok" }, null), "tok");
  assert.equal(await B.accountId("t", { CLOUDFLARE_ACCOUNT_ID: "acc" }), "acc");
});

// ---------------------------------------------------------------- the runner

const OP = usableOperator("203.0.113.77", { allowDocumentation: true });

/** The D1 executor of the offline runner: it answers nothing (a call fails), and records the statements it was given. */
const noD1 = () => Object.assign((_target, _mode, stmts) => { noD1.calls.push([].concat(stmts)); throw new Error("d1 execute failed (no database in the offline tests)"); }, {});
noD1.calls = [];

function fakeRun(t, { op = OP, d1 = noD1() } = {}) {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const run = new Run({ target: tg, opts: {}, d1, dry: false, statements: {}, figures: { "k/a": { reads: 5, writes: 1, statements: [{ db: "G1_DB", sql: "select 1", n: 1, r: 5, w: 1 }] } }, outDir: null });
  run.op = op;
  run.opKnown = true;
  run.cur = { name: "c", evidence: [], checks: [] };
  run.tailReady = Infinity; // a tail attached after every tick: their runs cannot be observed, only waited out
  run.retryDelay = () => 0;
  const log = console.log;
  console.log = () => {};
  const err = console.error;
  console.error = () => {};
  t.after(() => { console.log = log; console.error = err; });
  return run;
}

/** Advance mocked time (setTimeout and Date) until the promise settles. */
async function drive(t, promise, step = 500) {
  let done = false;
  let value;
  let error;
  promise.then((x) => { done = true; value = x; }, (e) => { done = true; error = e; });
  while (!done) {
    t.mock.timers.tick(step);
    await new Promise((r) => setImmediate(r));
  }
  if (error) throw error;
  return value;
}
const liveTail = (extra = {}) => ({ broken: false, exited: false, failure: null, failedAt: null, problems: [], records: [], hours: {}, cronEvents: () => [], stopAndDrain: async () => {}, stop() {}, version: (n) => `${PREFIX}${String(n).padStart(3, "0")}`, ...extra });

test("a refusal case passes only when every label, row and counter was observed (stand-in for the instance)", async (t) => {
  const makeWorld = (labels, over = {}) => {
    const run = fakeRun(t);
    const truth = { host: 0, url: 0, caches: 24, counters: "caches=24 hubs_live=64 hubs_unverified=12", ...over };
    run.fit = async () => {};
    run.exec = async () => {};
    run.beginSensitive = () => {};
    run.endSensitive = () => {};
    run.state = async (msg, want) => run.check(want.nx === 25 && want.url === 0, msg);
    let calls = 0;
    // The one call between the update and the deletion: the read-backs, then the four statements of the reset.
    run.execAll = async (_l, list) => { calls++; assert.equal(list.length, 4 + 3 + 4, "reads and deletion in one call"); return [[{ n: truth.host }], [{ n: truth.url }], [{ c: truth.counters }], [], [{ n: 64 }], [{ n: 12 }], [{ n: truth.caches }], [], [], [], []]; };
    run.calls = () => calls;
    let i = 0;
    run.update = async (_l, { expect }) => { const l = labels[i++]; run.check(l === expect, `label ${l}`); return { label: l, line: l === null ? null : { outcome: "ok", update: l } }; };
    return run;
  };
  const global = CASES.find((c) => c.name === "global-refusal");
  const good = makeWorld(["ip:full url:full"]);
  await global.run(good);
  assert.ok(good.cur.checks.length >= 6 && good.cur.checks.every(Boolean), JSON.stringify(good.cur.checks));
  const unseen = makeWorld([null]);
  await global.run(unseen);
  assert.ok(unseen.cur.checks.includes(false), "an unobserved label must fail the case");
  const wrong = makeWorld(["ip:inserted url:inserted"]);
  await global.run(wrong);
  assert.ok(wrong.cur.checks.includes(false));
  assert.equal(good.calls(), 1, "a sensitive case makes one call between its update and the deletion");
  const added = makeWorld(["ip:full url:full"], { caches: 25 });
  await global.run(added);
  assert.ok(added.cur.checks.includes(false), "a cache that was added fails the case");
});

test("every case is written against the runner's primitives and prints its expectations in a dry run", async (t) => {
  const run = new Run({ target: resolveIn(scratch(t), { GWC_INSTANCE: "drill", GWC_PRODUCTION_URL: PROD }, false), opts: {}, dry: true, statements: { evict: "x", reconcile_g1: ["a", "b", "c"], queue_hubs: "y" }, figures: {}, outDir: null });
  const log = console.log;
  console.log = () => {};
  t.after(() => { console.log = log; });
  for (const c of CASES.filter((x) => !x.special)) {
    run.cur = { name: c.name, evidence: [], checks: [] };
    await c.run(run);
  }
  assert.ok(run.report.some((l) => /EXPECT update label ip:inserted url:inserted/.test(l)));
  assert.ok(run.report.some((l) => /EXPECT .*4 active hosts, 1 of them pending/.test(l)));
});

test("the run is armed late: no SQL before arming, none after disarming", (t) => {
  const run = fakeRun(t);
  assert.throws(() => run.sql(["DELETE FROM hubs"]), /not armed/);
  assert.equal(run.safeScrub("never armed"), true, "a scrub of a run that never armed does nothing");
  run.arm();
  run.disarm();
  assert.throws(() => run.sql(["SELECT 1"]), /not armed/);
  run.sql = () => assert.fail("a disarmed scrub must not run SQL");
  assert.equal(run.safeScrub("after the final scrub"), true);
  run.finalCleanup("no-op");
});

test("attempt files: named to the millisecond with a random suffix, reserved before the work, never another file's", (t) => {
  assert.match(stamp(), /^\d{8}T\d{9}Z-[0-9a-f]{8}$/);
  assert.equal(new Set(Array.from({ length: 200 }, stamp)).size, 200, "two attempts in one millisecond still get two names");
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-att-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = fakeRun(t);
  run.outDir = dir;
  run.reserve("a.json");
  assert.equal(readFileSync(join(dir, "a.json"), "utf8"), "", "the name is claimed before anything runs");
  assert.throws(() => run.reserve("a.json"), /EEXIST/, "a second attempt cannot take it");
  run.write("a.json", "done");
  assert.equal(readFileSync(join(dir, "a.json"), "utf8"), "done", "the reserved file is the one that is filled");
  run.write("b.json", "new");
  assert.throws(() => run.write("b.json", "again"), /EEXIST/, "a file the run did not reserve is never overwritten");
});

test("billing: the latest attempt decides, for these very observations and this target; a finished run's evidence that is incomplete is INCONCLUSIVE", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-bill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = fakeRun(t);
  run.outDir = dir;
  run.fingerprint = "f".repeat(64);
  run.opts = { "billing-lag": "0", "stable-wait": "1" };
  assert.equal(billingPassed(run), false, "no observations, no attempt");
  const done = { ...obsOf(), version: 7, complete: true, window: WIN };
  const put = (o) => writeFileSync(join(dir, "observations.json"), JSON.stringify(observationsOf(o)));
  put(done);
  const digestNow = () => createHash("sha256").update(readFileSync(join(dir, "observations.json"))).digest("hex");
  const digest = digestNow();
  const attempt = (name, o) => writeFileSync(join(dir, `billing-${name}.json`), typeof o === "string" ? o : JSON.stringify({ fingerprint: run.fingerprint, observations: digest, status: "PASS", ...o }));
  assert.equal(billingPassed(run), false, "no attempt");
  attempt("20261222T100000000Z-aaaa", {});
  assert.equal(billingPassed(run), true);
  // A PASS recorded against observations of an older format, an incomplete run or an invalid one authorises nothing, though its digest matches.
  for (const [what, o] of [["an older format", { version: 5 }], ["an incomplete run", { complete: false }], ["a tail that was not drained", { tailClosed: false }], ["a failed tail", { reliability: { at: 1, why: "x" } }], ["an hour with no statement on the gate database (recorded under older rules)", { hours: { ...done.hours, [T10 + HR]: { DB: { n: 8, r: 10, w: 1 }, unmetered: 0, bad: 0, invocations: 30 } }, cli: done.cli.slice(0, 1) }], ["a window without coverage", { ops: [] }]]) {
    put({ ...done, ...o });
    const d = digestNow();
    attempt("20261222T100500000Z-aaab", { observations: d });
    assert.equal(billingPassed(run), false, what);
  }
  put(done);
  rmSync(join(dir, "billing-20261222T100500000Z-aaab.json"));
  attempt("20261222T110000000Z-bbbb", { status: "INCONCLUSIVE" });
  assert.equal(billingPassed(run), false, "an earlier PASS never stands in for a later attempt that was not");
  attempt("20261222T120000000Z-cccc", {});
  assert.equal(billingPassed(run), true);
  attempt("20261222T130000000Z-dddd", { observations: "0".repeat(64) });
  assert.equal(billingPassed(run), false, "a PASS about other observations");
  attempt("20261222T140000000Z-eeee", { fingerprint: "1".repeat(64) });
  assert.equal(billingPassed(run), false, "a PASS for another target");
  attempt("20261222T150000000Z-ffff", "");
  assert.equal(billingPassed(run), false, "an attempt that was reserved and never finished");
  attempt("20261222T160000000Z-gggg", {});
  assert.equal(billingPassed(run), true);
  put({ ...done, complete: false, cases: [{ name: "x" }] });
  assert.equal(billingPassed(run), false, "the observations changed after the attempt");
  // An incomplete run is INCONCLUSIVE and says so, whatever Cloudflare would answer.
  const r = await billing(run);
  assert.equal(r, "INCONCLUSIVE");
  const fresh = readdirSync(dir).filter((f) => f.startsWith("billing-") && /^billing-\d{8}T\d{9}Z-[0-9a-f]{8}\.json$/.test(f) && !f.includes("2026122T"));
  assert.ok(fresh.length >= 1, readdirSync(dir).join());
});

test("billing: a schema that cannot be read is INCONCLUSIVE with a masked diagnostic, and never grants the missing-sampleInterval exception", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-bill2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T10 + 3 * HR });
  const run = fakeRun(t);
  run.outDir = dir;
  run.fingerprint = "f".repeat(64);
  run.opts = { "billing-lag": "0", "stable-wait": "1" };
  writeFileSync(join(dir, "observations.json"), JSON.stringify({ ...obsOf(), version: 7, complete: true, window: WIN, cases: [] }));
  const good = fakeGql(B.DATASET, GOOD);
  const asked = [];
  const broken = async (q) => (/__type\(name: "AV"/.test(q) ? { errors: [{ code: 1001, message: "secret detail" }], data: { __type: null } } : good(q));
  t.mock.method(globalThis, "fetch", async (_url, init) => { const { query } = JSON.parse(init.body); asked.push(query); return { ok: true, status: 200, text: async () => JSON.stringify(await broken(query)) }; });
  const env = { token: process.env.CLOUDFLARE_API_TOKEN, account: process.env.CLOUDFLARE_ACCOUNT_ID };
  process.env.CLOUDFLARE_API_TOKEN = "test-token";
  process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
  t.after(() => { for (const [k, v] of [["CLOUDFLARE_API_TOKEN", env.token], ["CLOUDFLARE_ACCOUNT_ID", env.account]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const status = await drive(t, billing(run));
  assert.equal(status, "INCONCLUSIVE");
  assert.ok(run.report.some((l) => /INCONCLUSIVE: the analytics schema cannot give hourly figures: the schema could not be read \(introspection of type AV failed: error code 1001\)/.test(l)), run.report.join("\n"));
  assert.ok(!run.report.join("\n").includes("secret detail"));
  assert.ok(!asked.some((q) => /sum \{/.test(q) && /d1AnalyticsAdaptiveGroups\(limit/.test(q)), "no hourly reading was made");
});

test("a failed end scrub stops the run before the window, billing and switch-off: it is fatal, the run is disarmed, and the observations say it is incomplete", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 7) });
  const run = fakeRun(t);
  run.arm();
  run.tail = liveTail({ cronEvents: () => [{ tick: at(10, 5), line: { ms: 5, verification_failed: false } }] });
  run.tailReady = at(10, 0);
  run.window = { from: at(10, 0), to: null };
  run.sql = () => { throw new Error("down"); };
  let closed = false;
  run.closeWindow = async () => { closed = true; };
  await assert.rejects(drive(t, runEnd(run)), /end scrub failed: no billing, no switch-off/);
  assert.equal(run.scrubFailed, true);
  assert.equal(run.fatal, true);
  assert.equal(run.armed, false);
  assert.equal(closed, false, "the window is not closed over a database that was not cleaned");
  const obs = run.observations();
  assert.deepEqual([obs.complete, obs.cleanup], [false, { final: false, scrubFailed: true }]);
});

test("the scrub reports what it left, retries three times, falls back to a narrow delete, never throws, and names teardown.sh and the next tick", (t) => {
  const run = fakeRun(t);
  run.arm();
  const empty = { hubs: 0, caches: 0, dead: 0, counted: 0 };
  let answer = [empty];
  const calls = [];
  run.sql = (s) => { calls.push([].concat(s)); return { rows: answer }; };
  assert.equal(run.safeScrub("test"), true);
  assert.equal(calls.length, 1);
  // Two failures, then success: retried.
  calls.length = 0;
  let n = 0;
  run.sql = (s) => { calls.push([].concat(s)); if (++n < 3) throw new Error("wrangler failed"); return { rows: [empty] }; };
  assert.equal(run.safeScrub("flaky"), true);
  assert.equal(calls.length, 3);
  assert.equal(run.scrubFailed, false);
  // Always failing: three tries, then the narrow delete alone, then loud and fatal.
  calls.length = 0;
  let said = "";
  console.error = (m) => { said += m; };
  run.sql = (s) => { calls.push([].concat(s)); throw new Error("down"); };
  assert.equal(run.safeScrub("down"), false);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].length, 1);
  assert.match(calls[3][0], /^\/\* g1-drill \*\/ DELETE FROM hubs WHERE \(ip >= '203\.0\.113\.' AND ip < '203\.0\.113\/'\) OR \(status = 'unverified' AND last_checked IS NULL\)$/);
  assert.equal(run.scrubFailed, true);
  assert.equal(run.fatal, true);
  assert.match(said, /scripts\/teardown\.sh drill/);
  assert.match(said, /next G1 cron tick is at \d{4}-\d\d-\d\dT/);
  // Rows left behind count as a failure too.
  const run2 = fakeRun(t);
  run2.arm();
  run2.sql = () => ({ rows: [{ ...empty, hubs: 3 }] });
  assert.equal(run2.safeScrub("rows"), false);
  // Without a known operator the narrow delete is the unchecked pending rows only.
  assert.doesNotMatch(F.narrowDelete(null), /ip >=/);
});

test("a case that throws is still scrubbed, and a tail that broke makes the run fatal", async (t) => {
  const run = fakeRun(t);
  run.arm();
  run.tail = liveTail();
  const calls = [];
  run.sql = (s) => { calls.push([].concat(s).join(";")); return { rows: [{ hubs: 0, caches: 0, dead: 0, counted: 0 }] }; };
  run.ready = async () => {};
  const status = await run.runCase({ name: "boom", summary: "throws", run: async () => { throw new Error("case blew up"); } });
  assert.equal(status, "ERROR");
  assert.ok(calls.some((c) => /DELETE FROM hubs/.test(c)), "the scrub ran in finally");
  run.tail = liveTail({ problems: ["wrangler tail reported trouble on its error stream"] });
  assert.throws(() => run.assertTail(), /unreliable/);
  run.tail = liveTail({ failure: new Error("EBADF") });
  assert.throws(() => run.assertTail(), /reader failed/);
  const s2 = await run.runCase({ name: "fatal", summary: "x", run: async () => run.assertTail() });
  assert.equal(s2, "ERROR");
  assert.equal(run.fatal, true);
});

test("update(): paced 61 s apart, clear of boundaries, records the operation; an unexpected label is cleaned up at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 22, 10, 6, 30) });
  const run = fakeRun(t);
  run.arm();
  const sent = [];
  const sqls = [];
  run.curl = () => { sent.push(Date.now()); return { status: 200, body: "I|update|OK\n" }; };
  run.sql = (s) => { sqls.push([Date.now(), [].concat(s).join(";")]); return { rows: [], all: [] }; };
  let label = "ip:full";
  const line = () => ({ outcome: "ok", update: label, kind: "update", invocation: "ok", threw: false, t: Date.now() });
  run.tail = liveTail({ request: async () => ({ line: line(), count: 1 }) });
  const good = await drive(t, run.update("refusal", { expect: "ip:full", key: "k/a", allow: { reads: 16, writes: 0 } }));
  assert.equal(good.label, "ip:full");
  assert.deepEqual(run.cur.checks, [true, true, true, true]);
  assert.equal(sqls.length, 0, "a refusal runs no SQL by itself");
  assert.deepEqual(run.ops.map((o) => [o.kind, o.expectWrites, o.allow, o.adr]), [["request", "none", { reads: 16, writes: 0 }, { reads: 16, writes: 0 }]]);
  assert.match(run.ops[0].version, /^dry|^g/);
  label = "ip:inserted";
  await drive(t, run.update("surprise", { expect: "ip:full", key: "k/a", allow: "local" }));
  assert.ok(sent[1] - sent[0] >= 61_000);
  assert.deepEqual(run.ops[1].allow, { reads: 5, writes: 1 }, "'local' makes the local figure the gate");
  assert.equal(sqls.length, 1);
  assert.match(sqls[0][1], /DELETE FROM hubs WHERE ip >= '203\.0\.113\.'/);
  assert.equal(run.cur.checks.at(-1), false, "and the case still fails");
  run.sql = () => assert.fail("an admitting update cleans up through the case's own call");
  await drive(t, run.update("admit", { expect: "ip:full", admits: true }));
  assert.equal(run.ops.at(-1).expectWrites, "some");
});

test("update(): an update that carries an address goes out only with room before the next tick; one without an address does not wait; a sensitive one with no room ends the case", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  const world = () => {
    t.mock.timers.setTime(at(10, 13, 45));
    const run = fakeRun(t);
    run.arm();
    run.tailReady = at(10, 0);
    const sent = [];
    run.curl = () => { sent.push(Date.now()); return { status: 200, body: "I|update|OK\n" }; };
    run.sql = () => ({ rows: [], all: [] });
    const line = { outcome: "ok", update: "ip:full", kind: "update", invocation: "ok", threw: false };
    run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0), (x) => x === at(10, 10) && false), request: async () => ({ line, count: 1 }), until: async () => { t.mock.timers.setTime(at(10, 17)); return true; } });
    return { run, sent };
  };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 13, 45) });
  let w = world();
  await drive(t, w.run.update("with an address", { expect: "ip:full" }));
  assert.ok(w.sent[0] >= at(10, 17), `10:13:45 + 120 s (TAIL_ROOM) is past the 10:15 tick: sent at ${new Date(w.sent[0]).toISOString()}`);
  w = world();
  await drive(t, w.run.update("url only", { noHost: true, url: "http://nx1.example.org/", expect: "ip:full" }));
  assert.ok(w.sent[0] < at(10, 14), "no address, no wait");
  w = world();
  await assert.rejects(drive(t, w.run.update("sensitive", { expect: "ip:full", sensitive: true })), /no room for sensitive before the next cron tick/);
  assert.deepEqual(w.sent, [], "nothing was sent");
  // While a tick's summary is missing nothing is sent and no SQL runs: there is no timeout path, the run ends instead.
  w = world();
  w.run.tail.request = async () => ({ line: { outcome: "ok", update: "ip:inserted", kind: "update", invocation: "ok", threw: false }, count: 1 });
  const execs = [];
  w.run.sql = (x) => { execs.push(Date.now()); return { rows: [], all: [] }; };
  t.mock.timers.setTime(at(10, 15, 10));
  w.run.tail.cronEvents = ticksFrom(at(10, 0), (x) => x === at(10, 15));
  await assert.rejects(drive(t, w.run.update("surprise", { expect: "ip:full", noHost: true })), /no summary was seen for the cron run/, "a missing summary stops the run, it does not release SQL");
  assert.deepEqual(execs, []);
});

test("update(): a failed invocation, two lines for one nonce, a missing line and a limited reply are never a clean pass", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 22, 10, 6, 30) });
  const run = fakeRun(t);
  run.arm();
  run.curl = () => ({ status: 200, body: "I|update|OK\n" });
  run.sql = () => ({ rows: [], all: [] });
  const ok = { outcome: "ok", update: "ip:full", kind: "update", invocation: "ok", threw: false };
  run.tail = liveTail({ request: async () => ({ line: { ...ok, invocation: "exception", threw: true }, count: 2 }) });
  await drive(t, run.update("odd", { expect: "ip:full" }));
  assert.deepEqual(run.cur.checks.slice(0, 3), [true, false, false]);
  run.cur.checks.length = 0;
  run.tail = liveTail({ request: async () => ({ line: null, count: 0 }) });
  await drive(t, run.update("silent", { expect: "ip:full" }));
  assert.ok(run.cur.checks.includes(false));
  run.tail = liveTail({ request: async () => ({ line: { ...ok, kind: "limited", outcome: "rate_limited" }, count: 1 }) });
  await assert.rejects(drive(t, run.update("limited", { expect: "ip:full" })), /pacing bug/);
});

/** The summaries of every tick from `from` to now, except the ones `hide` names: what a healthy tail has delivered. */
const ticksFrom = (from, hide = () => false) => () => { const out = []; for (let x = from; x <= Date.now(); x += 300_000) if (!hide(x)) out.push({ tick: x, recv: x + 1000, line: { ms: 5, verification_failed: false } }); return out; };

test("ready(): a call waits out the hour boundary's quiet, the seconds before a tick, and a cron run until its summary is seen; no summary within five minutes ends the run", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 57, 50) });
  const run = fakeRun(t);
  run.tailReady = at(10, 0);
  run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0)) });
  await drive(t, run.ready());
  assert.ok(Date.now() >= at(11, 2), `10:57:50 + 20 s runs into the quiet before 11:00: waited until ${new Date(Date.now()).toISOString()}`);
  // A tick whose run has not been seen holds SQL back until its summary arrives.
  t.mock.timers.setTime(at(11, 5, 30));
  let seen = false;
  run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0), (x) => !seen && x === at(11, 5)) });
  const done = run.ready();
  let finished = false;
  done.then(() => { finished = true; });
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(1000); await new Promise((r) => setImmediate(r)); }
  assert.equal(finished, false, "the run's summary is not in yet");
  seen = true;
  await drive(t, done);
  // Seconds before a tick: a call of 20 s must end 15 s before it, so wait for the tick, then for its run.
  t.mock.timers.setTime(at(11, 14, 30));
  seen = false;
  run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0), (x) => !seen && x === at(11, 15)) });
  const d2 = run.ready();
  let f2 = false;
  d2.then(() => { f2 = true; });
  for (let i = 0; i < 30; i++) { t.mock.timers.tick(1000); await new Promise((r) => setImmediate(r)); }
  assert.equal(f2, false);
  seen = true;
  await drive(t, d2);
  assert.ok(Date.now() >= at(11, 15));
  // There is no timeout path to ordinary SQL: a summary that never comes ends the run.
  t.mock.timers.setTime(at(11, 25, 30));
  run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0), (x) => x === at(11, 25)) });
  await assert.rejects(drive(t, run.ready()), (e) => /no summary was seen for the cron run of the tick at 2026-12-22T11:25:00Z within 5 minutes/.test(e.message) && e.constructor.name === "FatalRun");
  // A run of a tick that came before the tail was attached cannot be observed: it is waited out, not waited for.
  t.mock.timers.setTime(at(11, 36));
  run.tailReady = at(11, 35, 30);
  run.tail = liveTail({ cronEvents: () => [] });
  const before = Date.now();
  await drive(t, run.ready());
  assert.ok(Date.now() >= at(11, 35) + 5 * 60_000 && Date.now() > before, `waited until ${new Date(Date.now()).toISOString()}`);
});

test("scrubScheduled(): a normal scrub waits for room, an emergency one and a scrub inside an open sensitive interval never do", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 57, 50) });
  const run = fakeRun(t);
  run.arm();
  run.tailReady = at(10, 0);
  run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0)) });
  const ran = [];
  run.sql = (s) => { ran.push(Date.now()); return { rows: [{ hubs: 0, caches: 0, dead: 0, counted: 0 }] }; };
  assert.equal(await drive(t, run.scrubScheduled("after a case")), true);
  assert.ok(ran[0] >= at(11, 2), "scheduled like any other call: not inside the quiet before the boundary");
  t.mock.timers.setTime(at(11, 57, 50));
  run.tail = liveTail({ cronEvents: ticksFrom(at(10, 0)) });
  run.cur = { name: "c", evidence: [], checks: [], sensitiveFrom: at(11, 50), sensitiveTo: null };
  assert.equal(await run.scrubScheduled("sensitive"), true);
  assert.equal(ran[1], at(11, 57, 50), "its rows must go before the tick, whatever the boundary");
  // With the deletion verified the interval is closed and the scrub is scheduled again; with a broken tail it goes ahead at once.
  run.cur = null;
  t.mock.timers.setTime(at(13, 30));
  run.tail = liveTail({ failure: new Error("EBADF") });
  // The emergency cleanup goes ahead at once, and the condition that made scheduling impossible still ends the run afterwards.
  await assert.rejects(run.scrubScheduled("broken tail"), /reader failed/);
  assert.equal(ran[2], at(13, 30), "the emergency path");
  assert.equal(run.scrubOk, true);
  assert.equal(run.fatal, true);
});

test("fit(): a seconds count, not a minute grid: starts at once when the updates fit before the next tick, otherwise waits for the tick's run", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 13, 30) });
  const run = fakeRun(t);
  let waited = 0;
  run.tail = liveTail({ cronEvents: () => [{ tick: at(10, 15) }], until: async () => { waited++; t.mock.timers.setTime(at(10, 17)); return true; } });
  await drive(t, run.fit(1, "room"));
  assert.equal(waited, 1, "10:13:30 leaves 90 s: a 61 s gap and 120 s of checks do not fit before 10:15");
  waited = 0;
  t.mock.timers.setTime(at(10, 16));
  await drive(t, run.fit(1, "room"));
  assert.equal(waited, 0);
  // Two updates need two gaps; the pacing from the last send counts too.
  t.mock.timers.setTime(at(10, 21));
  run.lastSend = at(10, 20, 50);
  run.tail = liveTail({ cronEvents: () => [{ tick: at(10, 25) }], until: async () => { waited++; t.mock.timers.setTime(at(10, 27)); return true; } });
  await drive(t, run.fit(2, "room"));
  assert.equal(waited, 1, "51 s of pacing + 122 s + 120 s from 10:21 ends after 10:25");
  // A case that would run into the quiet before an hour boundary starts after it instead.
  t.mock.timers.setTime(at(10, 56, 30));
  run.lastSend = 0;
  run.tail = liveTail({ cronEvents: () => [{ tick: at(10, 45) }, { tick: at(10, 55) }, { tick: at(11, 5) }], until: async () => { t.mock.timers.setTime(Math.max(Date.now(), at(10, 57))); return true; } });
  await drive(t, run.fit(1, "room"));
  assert.ok(Date.now() >= at(11, 0), `${new Date(Date.now()).toISOString()}`);
});

test("admission is one sensitive update: it fits, and the second update of the case is not scheduled by it", async (t) => {
  const run = fakeRun(t);
  const fits = [];
  run.fit = async (n) => { fits.push(n); };
  run.exec = async () => {};
  run.beginSensitive = () => {};
  run.endSensitive = () => {};
  run.update = async () => ({ label: null, line: null });
  run.execAll = async () => Array.from({ length: 12 }, () => [{}]);
  run.state = async () => {};
  run.expectHubs = async () => {};
  await CASES.find((c) => c.name === "admission").run(run);
  assert.deepEqual(fits, [1], "fit(2) could never be satisfied between two cron ticks with a 61 s gap: the /24-full refusal reads no row a run dials");
});

test("finalizeOps(): judged once from what the tail saw; a missing marker, a wrong label, a refusal that wrote, a failed invocation, a repeated nonce and a cron run without its statements are never passes; an INCONCLUSIVE operation makes its case INCONCLUSIVE", (t) => {
  const run = fakeRun(t);
  const sh = (sql, n, r, w) => ({ db: "G1_DB", sql: V.shape(sql), n, r, w });
  const PRE = V.aggregate([{ db: "G1_DB", sql: LOOKUP, r: 1, w: 0 }, { db: "G1_DB", sql: PREFLIGHT, r: 2, w: 0 }]);
  run.figures = { "a/one": LOCAL_REFUSAL, "a/two": LOCAL_REFUSAL, "a/three": LOCAL_REFUSAL, "a/four": LOCAL_REFUSAL, "a/five": LOCAL_REFUSAL, "c/run": { reads: 1300, writes: 100 }, "c/rec": null };
  const line = (version, o = {}, msg = {}) => ({ t: 1, end: 2, cron: null, scheduled: null, outcome: "ok", exceptions: false, marker: "fetch", messages: [{ kind: "update", outcome: "ok", update: "ip:full", version, ...msg }], statements: PRE, ...o });
  run.named = { evict: EV, reconcile_g1: RECON };
  run.cases = [{ name: "c", status: "PASS", sensitiveFrom: null }, { name: "d", status: "PASS", sensitiveFrom: null }];
  const req = (label, key, version, c = "c", o = {}) => ({ case: c, label, kind: "request", key, allow: null, expect: "ip:full", expectWrites: "none", version, ...o });
  run.ops = [
    req("ok", "a/one", "v1", "c", { allow: { reads: 16, writes: 0 }, adr: { reads: 16, writes: 0 } }),
    req("twice", "a/two", "v2", "d"),
    req("failed", "a/three", "v3", "d"),
    req("unmetered", "a/four", "v4", "d"),
    req("wrong label", "a/five", "v5", "d", { expect: "ip:inserted" }),
    { case: "c", label: "run", kind: "cron", key: "c/run", statement: "evict", allow: { reads: 1300, writes: 100 }, scheduled: 600_000 },
    { case: "c", label: "recount", kind: "cron", key: "c/rec", statement: "recount", allow: null, scheduled: 1_200_000 },
    { case: "c", label: "no statements", kind: "cron", key: "c/rec", statement: "evict", allow: null, scheduled: 1_800_000 },
  ];
  const cronEv = (scheduled, statements, o = {}) => ({ scheduled, tick: scheduled, ok: true, start: scheduled, end: scheduled + 5, marker: "scheduled", statements, line: { evicted: 100 }, ...o });
  run.tail = liveTail({
    records: [line("v1"), line("v2"), line("v2"), line("v3", { outcome: "exception", exceptions: true }), line("v4", { marker: null }), line("v5")],
    cronEvents: () => [cronEv(600_000, [sh(EV, 1, 1300, 100)]), cronEv(1_200_000, RECON.map((q, i) => sh(q, 1, 2, i === 0 ? 1 : 0))), cronEv(1_800_000, [])],
  });
  run.finalizeOps();
  assert.deepEqual(run.ops.map((o) => o.verdict.status), ["PASS", "INCONCLUSIVE", "INCONCLUSIVE", "INCONCLUSIVE", "INCONCLUSIVE", "PASS", "INCONCLUSIVE", "INCONCLUSIVE"]);
  assert.match(run.ops[1].verdict.why, /2 request lines/);
  assert.match(run.ops[2].verdict.why, /failed/);
  assert.match(run.ops[3].verdict.why, /no fetch marker/);
  assert.match(run.ops[4].verdict.why, /labelled ip:inserted/);
  assert.equal(run.opsOk(), false);
  assert.deepEqual(run.cases.map((c) => c.status), ["INCONCLUSIVE", "INCONCLUSIVE"], "an operation that cannot be judged leaves no PASS case behind");
  // Once: a second call neither judges nor prints again.
  const lines = run.report.length;
  run.ops[0].verdict = { status: "CHANGED" };
  run.finalizeOps();
  assert.equal(run.ops[0].verdict.status, "CHANGED");
  assert.equal(run.report.length, lines);
  // A refusal whose deployed statements wrote makes its case a FAIL, and an INCONCLUSIVE operation does not hide it.
  const wrote = V.aggregate([{ db: "G1_DB", sql: LOOKUP, r: 1, w: 0 }, { db: "G1_DB", sql: PREFLIGHT, r: 2, w: 1 }]);
  const run2 = fakeRun(t);
  run2.cases = [{ name: "c", status: "PASS", sensitiveFrom: null }];
  run2.ops = [req("wrote", "a/one", "w"), req("unseen", "a/one", "nope")];
  run2.figures = { "a/one": local(wrote, 3, 1) };
  run2.tail = liveTail({ records: [line("w", { statements: wrote })] });
  run2.finalizeOps();
  assert.deepEqual(run2.ops.map((o) => o.verdict.status), ["FAIL", "INCONCLUSIVE"]);
  assert.equal(run2.cases[0].status, "FAIL");
  // The cron events are checked again on the final settled set, and so is the sensitive interval.
  const run3 = fakeRun(t);
  run3.cases = [{ name: "cron-overlap", status: "PASS", sensitiveFrom: null }, { name: "s", status: "PASS", sensitiveFrom: 1000, sensitiveTo: 2000, end: 900_000 }];
  run3.tail = liveTail({ cronEvents: () => [{ scheduled: 300_000, start: 301_000, end: 302_000 }, { scheduled: 600_000, start: 301_500, end: 310_000 }] });
  run3.finalizeOps();
  assert.equal(run3.cases[0].status, "FAIL", "late events that overlap fail the overlap case");
  assert.equal(run3.cases[1].status, "PASS", "the sensitive interval ended at its verified deletion, before these runs");
  run3.finalized = false;
  run3.cases[1].sensitiveTo = null;
  run3.finalizeOps();
  assert.equal(run3.cases[1].status, "FAIL", "without that deletion the same runs overlap the case");
});

test("the operations' per-statement report shows the deployed rows beside the local statement's", (t) => {
  const run = fakeRun(t);
  const PRE = V.aggregate([{ db: "G1_DB", sql: LOOKUP, r: 1, w: 0 }, { db: "G1_DB", sql: PREFLIGHT, r: 4, w: 0 }]);
  run.figures = { "a/one": LOCAL_REFUSAL };
  run.cases = [{ name: "c", status: "PASS", sensitiveFrom: null }];
  run.ops = [{ case: "c", label: "x", kind: "request", key: "a/one", allow: null, expect: "ip:full", expectWrites: "none", version: "v1" }];
  run.tail = liveTail({ records: [{ t: 1, end: 2, cron: null, outcome: "ok", exceptions: false, marker: "fetch", messages: [{ kind: "update", outcome: "ok", update: "ip:full", version: "v1" }], statements: PRE }] });
  run.finalizeOps();
  const text = run.report.join("\n");
  assert.equal(run.ops[0].verdict.status, "DIFFERS");
  assert.match(text, /G1_DB\s+1 x 4r\/0w\s+select case[^\n]*\(local 1 x 2r\/0w\)/);
});

test("the window opens at a quiet boundary before the first case and closes at the first quiet boundary after the last operation, the tail held through it", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 20) });
  const run = fakeRun(t);
  run.tail = liveTail();
  run.activity = [[at(10, 5), at(10, 19)]];
  await drive(t, run.openWindow(), 5000);
  assert.deepEqual(run.window, { from: at(11, 0), to: null });
  assert.ok(Date.now() >= at(11, 2), "the first case starts QUIET after the boundary");
  // The last operation ends at 11:50: the window closes at 12:00 only if that is QUIET away, otherwise at 13:00.
  run.activity.push([at(11, 30), at(11, 50)]);
  t.mock.timers.setTime(at(11, 50));
  await drive(t, run.closeWindow(), 5000);
  assert.deepEqual(run.window, { from: at(11, 0), to: at(12, 0) });
  assert.ok(Date.now() >= at(12, 0, 20), "held until the tail has delivered SETTLE past the boundary");
  assert.deepEqual(run.activity.length, 2, "the hold ran nothing of the drill's");
  const late = fakeRun(t);
  late.tail = liveTail();
  late.window = { from: at(11, 0), to: null };
  late.activity = [[at(11, 30), at(11, 59)]];
  t.mock.timers.setTime(at(11, 59));
  await drive(t, late.closeWindow(), 5000);
  assert.equal(late.window.to, at(13, 0), "an operation that ended within QUIET of 12:00 pushes the close to the next boundary");
  // A tail that fails during the hold ends it, and the failure is what the run keeps.
  const broken = fakeRun(t);
  broken.window = { from: at(11, 0), to: null };
  broken.activity = [[at(11, 30), at(11, 40)]];
  let n = 0;
  const tl = liveTail();
  Object.defineProperty(tl, "broken", { get: () => ++n > 3 });
  tl.failedAt = { at: at(11, 45), why: "the tail exited unexpectedly" };
  broken.tail = tl;
  t.mock.timers.setTime(at(11, 40));
  await drive(t, broken.closeWindow(), 5000);
  assert.ok(Date.now() < at(12, 0), "a broken tail is never held for");
  assert.equal(broken.window.to, at(12, 0));
  assert.equal(broken.observations().complete, false);
  assert.deepEqual(broken.observations().reliability, tl.failedAt);
});

test("d1 calls return D1's own meta per statement: a missing or non-integer figure is flagged, never counted as zero; the results must be one per statement, all successful", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const stmt = (r, w, o = {}) => ({ results: [], success: true, meta: { rows_read: r, rows_written: w }, ...o });
  const exec = (out, list = ["a", "b"]) => d1Exec(tg, { local: null }, list, { run: () => ({ status: 0, stdout: JSON.stringify(out), stderr: "" }) });
  assert.deepEqual(exec([stmt(3, 0), stmt(1, 2)]), { rows: [], all: [[], []], statements: 2, rowsRead: 4, rowsWritten: 2, bad: false });
  assert.equal(exec([stmt(3, 0), { results: [], success: true, meta: {} }]).bad, true);
  assert.equal(exec([stmt(3.5, 0), stmt(0, 0)]).bad, true);
  assert.equal(exec([stmt(-1, 0), stmt(0, 0)]).bad, true);
  assert.throws(() => exec([]), /0 result\(s\) for 2 statement\(s\)/, "two statements submitted, none returned");
  assert.throws(() => exec([stmt(1, 0)]), /1 result\(s\) for 2/, "two submitted, one returned");
  assert.throws(() => exec([stmt(1, 0), stmt(1, 0), stmt(1, 0)]), /3 result\(s\) for 2/);
  assert.throws(() => exec([stmt(1, 0), stmt(1, 0, { success: false })]), /did not succeed/, "a statement that reports failure, with valid meta");
  assert.throws(() => exec([stmt(1, 0), { results: [], meta: { rows_read: 1, rows_written: 0 } }]), /did not succeed/, "no success flag");
  assert.equal(exec([stmt(1, 0)], "x").statements, 1, "one statement given as a string");
});

test("Run.sql keeps each call's time, statements and meta for the reconciliation, even when it fails", (t) => {
  const run = fakeRun(t);
  run.arm();
  // The runner's own d1 call goes through the injected executor, which fails: only the bookkeeping on a throw is under test.
  assert.throws(() => run.sql(["SELECT 1"]), /d1 call of the drill failed/);
  assert.equal(run.cli.length, 1);
  assert.deepEqual([run.cli[0].bad, run.cli[0].n], [true, 0]);
  assert.ok(run.cli[0].end >= run.cli[0].t);
  assert.equal(run.activity.length, 1);
});

test("the offline guard: a real wrangler call is recorded by the shim on PATH and exits 99; no other test path has made one", (t) => {
  assert.equal(offline.calls(), 0, "no test before this one reached wrangler");
  assert.ok(process.env.PATH.startsWith(offline.dir), "the shim is first on PATH");
  const r = spawnSync("wrangler", ["--version"], { encoding: "utf8" });
  assert.equal(r.status, 99);
  assert.equal(offline.calls(), 1, "the shim recorded the call");
  assert.equal(spawnSync("curl", ["--version"], { encoding: "utf8" }).status, 99, "curl is shimmed too");
  assert.equal(offline.calls(), 2);
  // The record's path comes from the environment; a process that lost the variable is recorded in the same file.
  assert.match(readFileSync(join(offline.dir, "wrangler"), "utf8"), /\$\{G1_NO_NETWORK_LOG:-/);
  offline.reset();
  assert.equal(spawnSync("/bin/sh", [join(offline.dir, "wrangler")], { env: {}, encoding: "utf8" }).status, 99);
  assert.equal(offline.calls(), 1, "recorded without the variable");
  offline.reset();
});

test("the target fingerprint covers the instance, both databases, the deployed commit and the meter entry", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const f = fingerprint(tg, "0123abc");
  assert.match(f, /^[0-9a-f]{64}$/);
  assert.notEqual(f, fingerprint(tg, "0123abd"));
  assert.notEqual(f, fingerprint({ ...tg, g1DatabaseId: id(99) }, "0123abc"));
  assert.notEqual(f, fingerprint({ ...tg, databaseId: id(99) }, "0123abc"));
  assert.notEqual(f, fingerprint({ ...tg, instance: "other" }, "0123abc"));
  assert.notEqual(f, fingerprint(tg, "0123abc", "another meter entry"));
  assert.doesNotMatch(f, /0000/);
});

test("the deployed code must match the working tree, and the commit must be well formed", (t) => {
  const tg = resolveIn(scratch(t), { GWC_INSTANCE: "drill" });
  const stats = (sha) => () => ({ body: JSON.stringify({ git_sha: sha }) });
  const git = (statuses, extra = "") => (cmd, args) => {
    if (args[0] === "cat-file") return { status: statuses.known };
    if (args[0] === "diff") { git.diffArgs = args; return { status: statuses.diff }; }
    return { status: 0, stdout: extra };
  };
  const ok = { known: 0, diff: 0 };
  assert.equal(codeMismatch(tg, {}, { run: git(ok), fetchStats: stats("0123abc") }), null);
  assert.deepEqual(git.diffArgs, ["diff", "--quiet", "0123abc", "--", "crates", "migrations", "Cargo.toml", "Cargo.lock"]);
  assert.match(codeMismatch(tg, {}, { run: git(ok), fetchStats: stats("unknown") }), /unknown or malformed/);
  assert.match(codeMismatch(tg, {}, { run: git(ok), fetchStats: stats("abc;rm") }), /unknown or malformed/);
  assert.match(codeMismatch(tg, {}, { run: git(ok), fetchStats: () => { throw new Error("x"); } }), /unknown or malformed/);
  assert.match(codeMismatch(tg, {}, { run: git({ known: 0, diff: 1 }), fetchStats: stats("0123abc") }), /differs/);
  assert.match(codeMismatch(tg, {}, { run: git({ known: 1, diff: 0 }), fetchStats: stats("0123abc") }), /differs/);
  assert.match(codeMismatch(tg, {}, { run: git(ok, "crates/new.rs\n"), fetchStats: stats("0123abc") }), /differs/);
  assert.equal(codeMismatch(tg, { "allow-code-mismatch": true }, { run: git({ known: 1, diff: 1 }), fetchStats: stats("unknown") }), null);
  let asked;
  assert.equal(deployedSha(tg, { fetchStats: (u) => { asked = u; return { body: '{"git_sha":"0123abc"}' }; } }), "0123abc");
  assert.equal(asked, "http://drill.example.org/stats");
  assert.equal(deployedSha({ ...tg, canonicalUrl: "http://drill.example.org/nested/path/" }, { fetchStats: (u) => { asked = u; return { body: "{}" }; } }), null);
  assert.equal(asked, "http://drill.example.org/stats", "/stats is served at the root whatever the canonical path");
});

test("operator addresses: public IPv4 only, never a filler or a documentation range (except in tests)", () => {
  assert.deepEqual(usableOperator("203.0.113.34", { allowDocumentation: true }), { ip: "203.0.113.34", prefix: "203.0.113.", octet: 34 });
  for (const bad of ["10.0.0.1", "172.16.0.1", "192.168.0.1", "100.64.0.1", "169.254.0.1", "224.0.0.1", "240.0.0.1", "198.18.3.3", "198.19.0.1", "192.0.2.5", "203.0.113.2", "198.51.100.9", "127.0.0.1", "::1", "300.1.1.1", "203.0.113.0", "203.0.113.255", null, "x"]) {
    assert.equal(usableOperator(bad), null, String(bad));
  }
  // The meter's operator is a routable literal (the Worker refuses documentation ranges); the privacy test names that one allowance.
  assert.ok(usableOperator(METER_OPERATOR.ip));
  assert.equal(usableOperator("198.18.3.3", { allowDocumentation: true }), null);
});

// ------------------------------------------------------------- the CLI

/**
 * The drill as a child process in a scratch copy of the repository, with fake
 * wrangler, curl, getent and cargo on the PATH that record every call. The
 * armed lifecycle is tested here: whatever fails in the preflight, no `d1
 * execute` may have been called.
 */
function cliWorld(t, { env = {}, up = ["drill.example.org"], d1 = "ok", bindings = "ok", tail = "exit", args = [] } = {}) {
  const base = scratch(t);
  for (const f of readdirSync(join(repo, "scripts"))) if (/^(g1-drill.*\.(mjs|json)|g1-meter-(worker|wrap)\.mjs)$/.test(f) && !f.endsWith(".test.mjs")) cpSync(join(repo, "scripts", f), join(base, "scripts", f));
  const bin = mkdtempSync(join(tmpdir(), "g1-drill-bin-"));
  const reports = mkdtempSync(join(tmpdir(), "g1-drill-rep-"));
  t.after(() => { rmSync(bin, { recursive: true, force: true }); rmSync(reports, { recursive: true, force: true }); });
  const calls = join(bin, "calls");
  const tool = (name, body) => writeFileSync(join(bin, name), `#!${process.execPath}\nconst fs = require("fs");\nconst a = process.argv.slice(2);\nconst log = (s) => fs.appendFileSync(${JSON.stringify(calls)}, s + "\\n");\n${body}\n`, { mode: 0o755 });
  // Cloudflare's API is never reached: the child loads this stub first, which answers the one read-only call the preflight makes and refuses everything else.
  const stub = join(bin, "fetch-stub.mjs");
  writeFileSync(stub, `import { appendFileSync } from "node:fs";
    globalThis.fetch = async (url) => {
      appendFileSync(${JSON.stringify(calls)}, "fetch " + String(url).replace("https://api.cloudflare.com/client/v4", "") + "\\n");
      if (/\\/workers\\/scripts\\/gwc-edge-drill\\/settings$/.test(String(url))) {
        const good = [{ type: "d1", name: "DB", id: ${JSON.stringify(id(10))} }, { type: "d1", name: "G1_DB", id: ${JSON.stringify(id(11))} }];
        const wrong = [good[0], { type: "d1", name: "G1_DB", id: ${JSON.stringify(id(99))} }];
        return new Response(JSON.stringify({ success: true, result: { bindings: process.env.FAKE_BINDINGS === "wrong" ? wrong : good } }), { status: 200 });
      }
      return new Response("{}", { status: 500 });
    };\n`);
  tool("wrangler", `
    const i = a.indexOf("-c");
    log("wrangler " + (i >= 0 ? a.slice(0, i) : a).join(" ").slice(0, 60));
    const sub = a.slice(0, 2).join(" ");
    if (sub === "d1 list") { if (process.env.FAKE_D1 === "fail") process.exit(1); process.stdout.write(process.env.FAKE_D1 === "wrong" ? JSON.stringify([{ name: "gwc-edge-drill", uuid: ${JSON.stringify(id(10))} }, { name: "gwc-edge-drill-g1", uuid: ${JSON.stringify(id(99))} }]) : JSON.stringify([{ name: "gwc-edge-drill", uuid: ${JSON.stringify(id(10))} }, { name: "gwc-edge-drill-g1", uuid: ${JSON.stringify(id(11))} }])); process.exit(0); }
    if (sub === "tail") {
      if (process.env.FAKE_TAIL !== "break") process.exit(1);
      // A tail that answers the proof's request with a correlated, metered line, and then fails.
      const seen = new Set();
      setInterval(() => {
        let list = [];
        try { list = fs.readFileSync(${JSON.stringify(join(bin, "versions"))}, "utf8").split("\\n").filter(Boolean); } catch {}
        for (const v of list) {
          if (seen.has(v)) continue;
          seen.add(v);
          const ts = Date.now();
          const line = { kind: "ping", net: "gnutella", client: "GWCD", version: v, outcome: "ok" };
          console.log(JSON.stringify({ outcome: "ok", eventTimestamp: ts, event: { request: { url: "x", headers: { "cf-connecting-ip": "93.184.216.34" } } }, logs: [{ message: [JSON.stringify({ meter: 1, inv: "fetch" })], timestamp: ts }, { message: [JSON.stringify(line)], timestamp: ts }], exceptions: [] }, null, 4));
          setTimeout(() => process.exit(1), 300);
        }
      }, 50);
      return;
    }
    process.stderr.write("unexpected wrangler call"); process.exit(1);`);
  tool("curl", `
    const url = a[a.length - 1];
    log("curl " + url.replace(/\\?.*/, ""));
    const v = /version=([^&]+)/.exec(url);
    if (v) fs.appendFileSync(${JSON.stringify(join(bin, "versions"))}, v[1] + "\\n");
    process.stdout.write("HTTP/1.1 200 OK\\r\\n\\r\\n" + (url.includes("/stats") ? JSON.stringify({ git_sha: process.env.FAKE_SHA || "0123abc" }) : "i|pong|x\\n"));`);
  tool("getent", `
    log("getent " + a[1]);
    if ((process.env.FAKE_UP || "").split(",").includes(a[1])) { process.stdout.write("127.0.0.1  STREAM " + a[1] + "\\n"); process.exit(0); }
    process.exit(2);`);
  tool("cargo", `
    log("cargo");
    fs.writeFileSync(process.env.G1_DRILL_SQL_OUT, JSON.stringify({ purge: "p", evict: "e", reconcile_g1: ["r1", "r2", "r3"], queue_hubs: "q", queue_caches: "qc", verdict: "v", live_hubs: "l", list_window: 7200 }));`);
  const run = (extra = []) => {
    const r = spawnSync(process.execPath, ["scripts/g1-drill.mjs", "--report-dir", join(reports, "r"), ...args, ...extra], {
      cwd: base, encoding: "utf8", env: { G1_NO_NETWORK_LOG: process.env.G1_NO_NETWORK_LOG, PATH: guardedPath(bin, `${dirname(process.execPath)}:/usr/bin:/bin`), GWC_INSTANCE: "drill", GWC_PRODUCTION_URL: PROD, FAKE_UP: up.join(","), FAKE_D1: d1, FAKE_BINDINGS: bindings, FAKE_TAIL: tail,
        CLOUDFLARE_API_TOKEN: "test-token", CLOUDFLARE_ACCOUNT_ID: "acct", NODE_OPTIONS: `--import ${stub}`, ...env },
    });
    return { ...r, calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [], base, reports };
  };
  return { run, base, reports };
}
const noWrites = (r) => assert.ok(!r.calls.some((c) => /d1 execute/.test(c)), `no SQL: ${r.calls.join(" | ")}`);
const lockPath = (base) => join(base, "wrangler.deploy-drill.json.lock");

test("armed lifecycle: a busy lock stops the run before any wrangler call, and the other run's lock survives", (t) => {
  const w = cliWorld(t);
  mkdirSync(lockPath(w.base));
  const r = w.run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /another deploy, teardown or drill/);
  assert.deepEqual(r.calls, []);
  assert.ok(existsSync(lockPath(w.base)), "a lock this run did not take is never removed");
});

test("armed lifecycle: a database id that is not the render's stops the run with no SQL, and the lock is released", (t) => {
  const w = cliWorld(t, { d1: "wrong" });
  const r = w.run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /not the render's G1 database/);
  noWrites(r);
  assert.ok(!existsSync(lockPath(w.base)));
});

test("armed lifecycle: a failing d1 list stops the run with no SQL", (t) => {
  const r = cliWorld(t, { d1: "fail" }).run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /d1 list failed/);
  noWrites(r);
});

test("armed lifecycle: a host the local resolver does not know stops the run before the first HTTP request", (t) => {
  const r = cliWorld(t, { up: [] }).run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /does not resolve.*no connection override/);
  assert.ok(!r.calls.some((c) => c.startsWith("curl")), "not one request was sent");
  noWrites(r);
  assert.equal(cliWorld(t).run(["--connect-to", "x:80:127.0.0.1:80", "global-refusal"]).status, 2, "the override is gone");
});

test("armed lifecycle: a fixture cache name that resolves stops the run before anything is seeded or requested", (t) => {
  const r = cliWorld(t, { up: ["drill.example.org", "nx3.drill.example.org"] }).run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /fixture cache name resolves/);
  assert.ok(!r.calls.some((c) => c.startsWith("curl") || c === "cargo"));
  noWrites(r);
});

test("armed lifecycle: a deployed commit that is not this working tree stops the run with no SQL", (t) => {
  const r = cliWorld(t).run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /differs from this working tree|unknown to git/);
  assert.ok(r.calls.includes("curl http://drill.example.org/stats"));
  noWrites(r);
});

test("armed lifecycle: a tail that cannot be proven stops the run with no SQL", (t) => {
  const w = cliWorld(t, { args: ["--allow-code-mismatch"] });
  const r = w.run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /tail never showed|nothing could be observed/);
  assert.ok(r.calls.some((c) => c.startsWith("wrangler tail")), "the tail was tried");
  noWrites(r);
  assert.ok(!existsSync(lockPath(w.base)));
});

test("armed lifecycle: a deployed Worker whose D1 bindings are not the render's stops the run before the first HTTP request, with no SQL", (t) => {
  const w = cliWorld(t, { bindings: "wrong", args: ["--allow-code-mismatch"] });
  const r = w.run(["global-refusal"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /D1 bindings are not exactly the instance's DB and G1_DB/);
  assert.ok(r.calls.some((c) => c === "fetch /accounts/acct/workers/scripts/gwc-edge-drill/settings"), "the settings were read, once, read-only");
  assert.ok(!r.calls.some((c) => c.startsWith("curl")), "not one request was sent");
  assert.ok(!r.calls.some((c) => /^fetch/.test(c) && !/settings$/.test(c)), "nothing else of Cloudflare's was asked");
  noWrites(r);
  assert.ok(!existsSync(lockPath(w.base)));
  const ok = cliWorld(t, { args: ["--allow-code-mismatch"] }).run(["global-refusal"]);
  assert.ok(ok.calls.some((c) => c.startsWith("curl")), "with the right bindings the run goes on to its first request");
});

test("armed lifecycle: a tail that shows the proof's request and then fails never arms: no SQL", (t) => {
  const w = cliWorld(t, { tail: "break", args: ["--allow-code-mismatch"] });
  const r = w.run(["global-refusal"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /tail never showed|nothing could be observed/);
  assert.ok(r.calls.some((c) => c.startsWith("wrangler tail")));
  assert.ok(r.calls.some((c) => c.startsWith("curl") && !c.endsWith("/stats")), "the proof request was sent");
  assert.doesNotMatch(r.stdout, /preflight passed|arming/);
  noWrites(r);
  assert.ok(!existsSync(lockPath(w.base)));
});

const observationsOf = (o = {}) => ({ version: 5, fingerprint: "0".repeat(64), window: null, hours: {}, cli: [], activity: [], ops: [], cases: [], cleanup: { final: true, scrubFailed: false }, complete: false, reliability: null, ...o });

test("armed lifecycle: billing or switch-off on a report directory of another target is refused, and switch-off needs a billing PASS", (t) => {
  const w = cliWorld(t, { args: ["--allow-code-mismatch"] });
  const dir = join(w.reports, "r");
  mkdirSync(dir);
  writeFileSync(join(dir, "observations.json"), JSON.stringify(observationsOf()));
  const other = w.run(["billing"]);
  assert.equal(other.status, 2, other.stderr);
  assert.match(other.stderr, /belongs to another target/);
  noWrites(other);
  const tg = resolveIn(w.base, { GWC_INSTANCE: "drill" });
  writeFileSync(join(dir, "observations.json"), JSON.stringify(observationsOf({ fingerprint: fingerprint(tg, "0123abc", meterHash()) })));
  const sw = w.run(["switch-off"]);
  assert.equal(sw.status, 1, sw.stdout + sw.stderr);
  assert.match(sw.stdout, /latest billing attempt is not a PASS.*--force-switch-off/);
  assert.ok(!sw.calls.some((c) => /d1 execute|deploy/.test(c)));
  const files = readdirSync(dir).filter((f) => f.startsWith("switch-off-"));
  assert.ok(files.length === 1 && /^switch-off-\d{8}T\d{9}Z-[0-9a-f]{8}\.md$/.test(files[0]), `each attempt has a file of its own: ${files}`);
  const again = w.run(["switch-off"]);
  assert.equal(again.status, 1, "a refused attempt does not poison the next: its file name is new");
  assert.equal(readdirSync(dir).filter((f) => f.startsWith("switch-off-")).length, 2, "two attempts, two distinct files");
  // billing alone, on observations of a run that did not complete: INCONCLUSIVE, without a word to Cloudflare's analytics.
  const bill = w.run(["billing"]);
  assert.equal(bill.status, 1, bill.stdout + bill.stderr);
  assert.match(bill.stdout, /INCONCLUSIVE: the run did not complete/);
  assert.ok(!bill.calls.some((c) => /graphql/.test(c)));
  const b = readdirSync(dir).filter((f) => /^billing-.*\.json$/.test(f));
  assert.equal(b.length, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, b[0]), "utf8")).status, "INCONCLUSIVE");
});

test("--list needs no instance; an unknown case, a missing report dir or a refused option is refused", () => {
  const run = (args, env = {}) => spawnSync(process.execPath, ["scripts/g1-drill.mjs", ...args], { cwd: repo, encoding: "utf8", env: { G1_NO_NETWORK_LOG: process.env.G1_NO_NETWORK_LOG, PATH: process.env.PATH, ...env } });
  const l = run(["--list"]);
  assert.equal(l.status, 0);
  for (const c of CASES) assert.match(l.stdout, new RegExp(c.name));
  assert.equal(run(["nonsense"]).status, 2);
  assert.equal(run(["eviction"], { GWC_INSTANCE: "drill" }).status, 2);
  assert.match(run(["--dry-run"]).stderr, /GWC_INSTANCE is required/);
  assert.equal(run(["--no-tail", "--dry-run"]).status, 2);
  assert.equal(run(["--billing-lag", "x", "--dry-run"], { GWC_INSTANCE: "drill" }).status, 2);
  assert.equal(run(["--stable-wait", "0", "--dry-run"], { GWC_INSTANCE: "drill" }).status, 2, "two readings must be some time apart");
  assert.equal(run(["--stable-wait", "0.5", "--dry-run"], { GWC_INSTANCE: "drill" }).status, 2);
  assert.equal(run(["--connect-to", "x", "--dry-run"]).status, 2);
  assert.match(l.stdout, /billing[\s\S]*switch-off/);
});

test("a dry run prints every case in list order, calls no tool, writes no file and prints no address, host or id", (t) => {
  const d = scratch(t, { instance: "g1dry" });
  const root = join(d, "work");
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const f of readdirSync(join(repo, "scripts"))) if (/^(g1-drill.*\.mjs|render-config\.mjs|lib\.sh)$/.test(f) && !f.endsWith(".test.mjs")) cpSync(join(repo, "scripts", f), join(root, "scripts", f));
  cpSync(join(repo, "wrangler.jsonc"), join(root, "wrangler.jsonc"));
  cpSync(join(d, "wrangler.deploy-g1dry.json"), join(root, "wrangler.deploy-g1dry.json"));
  const tools = bin(t, ["wrangler", "curl", "cargo", "getent"]);
  const reports = mkdtempSync(join(tmpdir(), "g1-drill-rep-"));
  t.after(() => rmSync(reports, { recursive: true, force: true }));
  const out = spawnSync(process.execPath, ["scripts/g1-drill.mjs", "--dry-run", "--report-dir", join(reports, "never"), "switch-off", "billing", ...CASES.filter((c) => !c.special).map((c) => c.name).reverse()], {
    cwd: root, encoding: "utf8", env: { G1_NO_NETWORK_LOG: process.env.G1_NO_NETWORK_LOG, PATH: guardedPath(tools, `${dirname(process.execPath)}:/usr/bin:/bin`), GWC_INSTANCE: "g1dry" },
  });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  const order = [...out.stdout.matchAll(/^=== ([a-z0-9-]+):/gm)].map((m) => m[1]);
  assert.deepEqual(order, CASES.map((c) => c.name));
  assert.ok(!existsSync(join(tools, "calls")), "the dry run called a tool");
  assert.deepEqual(readdirSync(reports), [], "the dry run wrote into the report directory's parent");
  assert.doesNotMatch(out.stdout, /\b(?!198\.1[89]\.)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  assert.doesNotMatch(out.stdout, /0000000|example\.org/);
  assert.match(out.stdout, /ip:full url:full/);
});

const bin = (t, tools) => {
  const dir = mkdtempSync(join(tmpdir(), "g1-drill-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of tools) writeFileSync(join(dir, tool), `#!/bin/sh\necho ${tool} >> "${dir}/calls"\nexit 1\n`, { mode: 0o755 });
  return dir;
};

/** The parts of a shared document the drill wrote: found by what they are about, so unrelated later edits are not scanned. */
const DRILL_WORDS = /g1-drill|g1-meter|abuse drill|GWC_METER/;
const drillParts = {
  // operations.md: the runbook's own section, by heading, up to the next heading of its level or above.
  "docs/operations.md": (text) => {
    const lines = text.split("\n");
    const i = lines.findIndex((l) => l === "### Running the abuse drill");
    if (i < 0) {
      // The runbook lands in a later commit than this test; once the document names the drill's script or the meter flag, its heading must be found, or nothing would be scanned.
      assert.doesNotMatch(text, /g1-drill\.mjs|GWC_METER/, "docs/operations.md names the drill but has no '### Running the abuse drill' heading: the privacy scan would read nothing");
      return [];
    }
    let j = lines.findIndex((l, k) => k > i && /^#{1,3} /.test(l));
    if (j < 0) j = lines.length;
    return [lines.slice(i, j).join("\n")];
  },
  // The ADR: the paragraphs that speak of the drill.
  // A numbered gate that shares a block with the item before it is split off first, so the neighbouring G2 baseline item is not scanned as the drill's.
  "docs/adr/0028-classic-gnutella.md": (text) => text.split(/\n\s*\n/).flatMap((p) => p.split(/\n(?=\d+\. )/)).filter((p) => DRILL_WORDS.test(p)),
  // AGENTS.md: each list item or file-map entry (a line and its indented continuation) that speaks of the drill.
  "AGENTS.md": (text) => {
    const blocks = [];
    for (const line of text.split("\n")) {
      if (/^\s/.test(line) && blocks.length) blocks[blocks.length - 1] += `\n${line}`;
      else blocks.push(line);
    }
    return blocks.filter((b) => DRILL_WORDS.test(b));
  },
};

test("no drill file holds a public address, a real host name or a database id; the one routable literal is the meter's", () => {
  // The files the drill added are scanned whole. The shared documents are scanned in the drill's own parts only (drillParts), so later unrelated edits (a client version, a public host) cannot fail this test. No git history is needed: it holds in a shallow CI checkout and on main.
  const whole = ["crates/gwc-worker/src/store.rs", "scripts/deploy.sh", "scripts/deploy.test.mjs",
    "scripts/g1-drill-billing.mjs", "scripts/g1-drill-cases.mjs", "scripts/g1-drill-figures.json", "scripts/g1-drill-fixtures.mjs", "scripts/g1-drill-fixtures.test.mjs", "scripts/g1-drill-guard.mjs",
    "scripts/g1-drill-io.mjs", "scripts/g1-drill-meter.mjs", "scripts/g1-drill-offline.mjs", "scripts/g1-drill-time.mjs", "scripts/g1-drill-verdict.mjs", "scripts/g1-drill.mjs", "scripts/g1-drill.test.mjs",
    "scripts/g1-meter-wrap.mjs", "scripts/g1-meter-wrap.test.mjs", "scripts/g1-meter-worker.mjs"];
  // A new drill or meter file must be listed, and so scanned.
  const present = readdirSync(join(repo, "scripts")).filter((f) => /^g1-(drill|meter)/.test(f)).map((f) => `scripts/${f}`);
  assert.deepEqual(present.filter((f) => !whole.includes(f)), [], "a drill or meter file is missing from the scanned list");
  const texts = whole.map((f) => [f, readFileSync(join(repo, f), "utf8")]);
  for (const [f, part] of Object.entries(drillParts)) {
    const document = readFileSync(join(repo, f), "utf8");
    const found = part(document);
    // A document that speaks of the drill must yield text: an extraction that selects nothing scans nothing.
    if (/g1-drill|g1-meter|GWC_METER/.test(document)) assert.ok(found.length > 0 && found.every((x) => x.trim() !== ""), `${f}: the extraction of the drill's parts is empty`);
    texts.push([`${f} (drill parts)`, found.join("\n")]);
  }
  const allowedIp = /^(10\.|172\.16\.|192\.168\.|100\.64\.|169\.254\.|224\.|240\.|300\.|198\.1[89]\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|0\.0\.0\.0|127\.)/;
  // The local metering needs an operator the Worker accepts, which excludes documentation ranges. It is only a header value on this machine.
  const allowances = { "scripts/g1-drill-meter.mjs": /^93\.184\.216\./, "scripts/g1-drill.test.mjs": /^93\.184\.216\./ };
  const hostname = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|app|info|me|eu|it|uk|de|xyz|cloud|co)\b/g;
  const allowedHost = /(?:^|\.)example\.(?:org|net|com)$|^api\.cloudflare\.com$/;
  for (const [f, text] of texts) {
    for (const m of text.matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g)) assert.ok(allowedIp.test(m[0]) || allowances[f]?.test(m[0]), `${f}: ${m[0]}`);
    for (const m of text.matchAll(hostname)) assert.ok(allowedHost.test(m[0]), `${f}: ${m[0]}`);
    for (const m of text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) assert.match(m[0], /^0{8}-0{4}-0{4}-0{4}-0{10}\d\d$/, `${f}: ${m[0]}`);
  }
  assert.ok(Object.keys(allowances).every((f) => texts.some(([g, t]) => g === f && /93\.184\.216\./.test(t))), "the named allowance is still needed");
});

test("the ADR extraction selects the drill's gate and not the G2 baseline item beside it", () => {
  const found = drillParts["docs/adr/0028-classic-gnutella.md"](readFileSync(join(repo, "docs/adr/0028-classic-gnutella.md"), "utf8"));
  assert.ok(found.some((p) => /^2\. \*\*The abuse drill/.test(p)), "the gate item is selected");
  assert.ok(!found.some((p) => /A G2-only baseline/.test(p)), "the baseline item is not");
});

// ------------------------------------------------- round 6: evidence, lifecycle

test("the runner takes in the statements the verdicts read, and a recount can only be judged against exactly three distinct expected shapes", (t) => {
  const run = fakeRun(t);
  assert.throws(() => run.useStatements({ evict: EV }), /no list of reconcile statements/);
  assert.throws(() => run.useStatements({ reconcile_g1: RECON }), /no eviction statement/);
  run.useStatements({ evict: EV, reconcile_g1: RECON, purge: "p" });
  assert.deepEqual(Object.keys(run.named).sort(), [...V.JUDGED_STATEMENTS].sort(), "named is built from the one list the verdicts read");
  // Every key judge() reads from `named` is in that list: spy on it while judging both kinds of cron operation.
  const read = new Set();
  run.named = new Proxy(run.named, { get: (o, k) => { read.add(k); return o[k]; } });
  const sh = (sql, n, r, w) => ({ db: "G1_DB", sql: V.shape(sql), n, r, w });
  run.ops = [{ case: "c", label: "run", kind: "cron", key: null, statement: "evict", allow: null, scheduled: 600_000 }, { case: "c", label: "recount", kind: "cron", key: null, statement: "recount", allow: null, scheduled: 1_200_000 }];
  run.cases = [{ name: "c", status: "PASS", sensitiveFrom: null }];
  const ev = (scheduled, statements) => ({ scheduled, tick: scheduled, ok: true, start: scheduled, end: scheduled + 5, marker: "scheduled", statements, line: { evicted: 1 }, badMeter: 0 });
  run.tail = liveTail({ cronEvents: () => [ev(600_000, [sh(EV, 1, 10, 1)]), ev(1_200_000, RECON.map((q) => sh(q, 1, 2, 0)))] });
  run.finalizeOps();
  assert.deepEqual([...read].sort(), [...V.JUDGED_STATEMENTS].sort());
  assert.deepEqual(run.ops.map((o) => o.verdict.status), ["INCONCLUSIVE", "INCONCLUSIVE"], "no local figure for the eviction or the recount");
  assert.match(run.ops[1].verdict.why, /no local figure for the recount/, "the recount got past the shape check only because the runner supplied its three statements");
  // The recount verdict itself: absent, empty or duplicated expectations are INCONCLUSIVE, however the run went.
  const seen = RECON.map((q) => sh(q, 1, 2, 0));
  for (const bad of [[], undefined, null, RECON.slice(0, 2), [RECON[0], RECON[0], RECON[1]], [...RECON, "UPDATE counts SET n=4"]]) {
    const v = V.assessRecount(seen, null, bad);
    assert.equal(v.status, "INCONCLUSIVE", JSON.stringify(bad));
    assert.match(v.why, /exactly 3 distinct shapes/);
  }
  assert.equal(V.assessRecount([], null, RECON).status, "INCONCLUSIVE", "a run with none of the statements is not recorded");
  assert.equal(V.assessRecount(seen, null, RECON).status, "INCONCLUSIVE");
  assert.equal(V.assessRecount([...seen, { db: "DB", sql: "select 1", n: 1, r: 0, w: 0 }], null, RECON).status, "INCONCLUSIVE", "a statement of the other binding nothing local explains");
});

test("operation evidence: an admission whose insert reports no written row, the other binding in a cron run and a malformed meter line are never passes", (t) => {
  const sh = (db, sql, n, r, w) => ({ db, sql: V.shape(sql), n, r, w });
  const INS = "INSERT INTO hubs (ip) VALUES (?1)";
  const CNT = "UPDATE counts SET n=n+1 WHERE k='hubs_live' AND changes()=1";
  const SEL = "SELECT 1";
  const loc = (list) => ({ reads: list.reduce((n, s) => n + s.r, 0), writes: list.reduce((n, s) => n + s.w, 0), statements: [...list].sort((a, b) => (a.sql < b.sql ? -1 : 1)) });
  const good = [sh("G1_DB", INS, 1, 6, 1), sh("G1_DB", CNT, 1, 4, 2), sh("G1_DB", SEL, 1, 3, 0)];
  const op = { expectWrites: "some", allow: null };
  assert.equal(V.assessRequest(op, good, loc(good)).status, "PASS");
  // The reproduced finding: 3 writes moved from one insert to another statement, the total unchanged.
  const moved = [sh("G1_DB", INS, 1, 6, 0), sh("G1_DB", CNT, 1, 4, 3), sh("G1_DB", SEL, 1, 3, 0)];
  const v = V.assessRequest(op, moved, loc(good));
  assert.equal(v.status, "FAIL");
  assert.match(v.why, /reports no written row/);
  assert.equal(V.assessRequest({ ...op, expectWrites: "none" }, [sh("G1_DB", SEL, 1, 3, 0)], loc([sh("G1_DB", SEL, 1, 3, 0)])).status, "PASS");
  // A cron run with a statement of the other binding is INCONCLUSIVE unless the local figure holds it.
  const cron = [sh("G1_DB", EV, 1, 10, 1)];
  assert.equal(V.assessCron({ allow: null }, cron, loc(cron), EV, 1).status, "PASS");
  const other = [...cron, sh("DB", "SELECT 2", 1, 1, 0)];
  assert.equal(V.assessCron({ allow: null }, other, loc(cron), EV, 1).status, "INCONCLUSIVE");
  assert.equal(V.assessCron({ allow: null }, other, { ...loc(cron), statements: loc(other).statements }, EV, 1).status, "PASS");
  // A malformed or rejected meter line inside the invocation: INCONCLUSIVE through judge().
  const run = fakeRun(t);
  run.figures = { "k/a": loc(cron) };
  run.useStatements({ evict: EV, reconcile_g1: RECON });
  run.cases = [{ name: "c", status: "PASS", sensitiveFrom: null }];
  run.ops = [{ case: "c", label: "run", kind: "cron", key: "k/a", statement: "evict", allow: null, scheduled: 600_000 }];
  const ev = (badMeter) => ({ scheduled: 600_000, tick: 600_000, ok: true, start: 600_000, end: 600_005, marker: "scheduled", statements: cron, line: { evicted: 1 }, badMeter });
  run.tail = liveTail({ cronEvents: () => [ev(0)] });
  assert.equal(run.judge(run.ops[0]).status, "PASS");
  run.tail = liveTail({ cronEvents: () => [ev(1)] });
  assert.match(run.judge(run.ops[0]).why, /malformed or rejected meter line/);
  const bad = reduceTailEvent({ eventTimestamp: 5, outcome: "ok", exceptions: [], event: { cron: G1, scheduledTime: 300_000 }, logs: [{ message: [JSON.stringify({ meter: 1, db: "G1_DB", sql: "x", bad: 1 })] }, { message: [JSON.stringify({ kind: "cron_g1", ms: 3 })] }] }, new Set());
  assert.equal(bad.record.badMeter, 1, "the reduced record carries the count");
});

test("the cron-overlap assessment is one function for the case and the final set: failed, negative, endless and overlapping runs are all problems", () => {
  const e = (scheduled, start, end, ms, o = {}) => ({ scheduled, start, end, ok: true, why: null, line: { ms }, ...o });
  assert.deepEqual(V.cronProblems([e(300_000, 301_000, 302_000, 1000), e(900_000, 901_000, 905_000, 4000)]), []);
  assert.match(V.cronProblems([e(300_000, 301_000, 302_000, 1000), e(900_000, 901_000, 905_000, 4000, { ok: false, why: "no summary line" })]).join(), /not a successful summary \(no summary line\)/);
  assert.match(V.cronProblems([e(300_000, 301_000, 302_000, -5)]).join(), /not finite, non-negative/, "Math.max in the end time used to hide it");
  assert.match(V.cronProblems([e(300_000, 301_000, 302_000, 5 * 60_000)]).join(), /below five minutes/);
  assert.match(V.cronProblems([e(300_000, 301_000, 302_000, NaN)]).join(), /not finite/);
  assert.match(V.cronProblems([e(300_000, 301_000, 400_000, 1000), e(900_000, 350_000, 360_000, 1000)]).join(), /before the previous one ended/);
});

test("cronClear: an invocation without its summary clears nothing, and the run ends after five minutes", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(11, 5, 30) });
  const run = fakeRun(t);
  run.tailReady = at(10, 0);
  run.tail = liveTail({ cronEvents: () => [{ tick: at(11, 5), line: null, ok: false, why: "no summary line" }] });
  await assert.rejects(drive(t, run.ready()), (x) => x.constructor.name === "FatalRun" && /no summary was seen/.test(x.message));
  assert.equal(run.cronSummarised(at(11, 5)), false);
  run.tail = liveTail({ cronEvents: () => [{ tick: at(11, 5), line: { ms: 4, verification_failed: false }, ok: true }] });
  assert.equal(run.cronSummarised(at(11, 5)), true);
});

test("one deadline and one completed-summary predicate for a tick: afterTick and waitCron end the run when its summary is missing, whatever a later tick shows", async (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 3) });
  const SUM = { ms: 900, verification_failed: false };
  let events = [];
  // The real tail's until, on the mocked clock.
  const until = async (fn, ms) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > deadline) return null;
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  const make = () => {
    const run = fakeRun(t);
    run.tailReady = at(10, 0);
    run.tail = liveTail({ cronEvents: () => events, until });
    return run;
  };
  const fatal = (x) => x.constructor.name === "FatalRun" && /no summary was seen for the cron run of the tick at 2026-12-22T10:05:00Z/.test(x.message);
  // Nothing at all for the tick: afterTick no longer returns normally.
  await assert.rejects(drive(t, make().afterTick(at(10, 5))), fatal);
  assert.ok(Date.now() >= at(10, 10), "at the deadline, five minutes after the tick");
  // The same for waitCron, which used to give up ten minutes after the tick (when the next tick's run is current) and return null.
  t.mock.timers.setTime(at(10, 3));
  let run = make();
  await assert.rejects(drive(t, run.waitCron("cron run", { key: "k" })), fatal);
  // A reduced event (no duration, no verification result) is not a completed summary, and neither is a failure line.
  for (const line of [{ kind: "cron_g1" }, { ms: 5 }, { verification_failed: false }, { ms: -1, verification_failed: false }, null]) {
    t.mock.timers.setTime(at(10, 3));
    events = [{ tick: at(10, 5), line, ok: false, why: "reduced" }];
    await assert.rejects(drive(t, make().afterTick(at(10, 5))), fatal, JSON.stringify(line));
  }
  // A later tick's summary does not rescue the missing one.
  t.mock.timers.setTime(at(10, 3));
  events = [{ tick: at(10, 15), recv: at(10, 15), line: SUM, ok: true }];
  await assert.rejects(drive(t, make().afterTick(at(10, 5))), fatal);
  // The completed summary is seen at once, and the cron_g1 run is found.
  t.mock.timers.setTime(at(10, 3));
  events = [{ tick: at(10, 5), recv: at(10, 5, 3), line: SUM, ok: true, start: at(10, 5), end: at(10, 6), statements: [] }];
  run = make();
  await drive(t, run.afterTick(at(10, 5)));
  assert.equal(run.cronSummarised(at(10, 5)), true);
});

test("every required tick is judged on when its summary was received, across every wait: a late summary is fatal, and a later tick never makes up for a missing one", async (t) => {
  const at = (h, m, s = 0, ms = 0) => Date.UTC(2026, 11, 22, h, m, s, ms);
  const SUM = { ms: 900, verification_failed: false };
  const ev = (tick, recv) => ({ tick, scheduled: tick, recv, line: SUM, ok: true, start: tick, end: tick + 1000, statements: [] });
  // A tail whose events appear at their receipt time, with the real until on the mocked clock.
  const until = async (fn, ms) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > deadline) return null;
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  const make = (list, now) => {
    t.mock.timers.setTime(now);
    const run = fakeRun(t);
    run.tailReady = at(10, 0);
    const seen = () => list.filter((e) => e.recv <= Date.now());
    run.tail = liveTail({ cronEvents: seen, cronRuns: seen, until });
    return run;
  };
  const sql = [];
  const late = /the summary of the cron run of the tick at 2026-12-22T10:05:00Z was received 500 ms after its deadline \(2026-12-22T10:10:00.500Z, the deadline 2026-12-22T10:10:00.000Z\)/;
  const missing = /no summary was seen for the cron run of the tick at 2026-12-22T10:05:00Z within 5 minutes/;
  const fatal = (re) => (x) => x.constructor.name === "FatalRun" && re.test(x.message);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 3) });
  // A summary received 0.5 s after its deadline releases nothing, on all three paths.
  const lateList = [ev(at(10, 5), at(10, 10, 0, 500))];
  let run = make(lateList, at(10, 10, 1));
  run.sql = (x) => { sql.push(x); return { rows: [], all: [] }; };
  await assert.rejects(drive(t, run.ready()), fatal(late));
  await assert.rejects(drive(t, make(lateList, at(10, 10, 1)).afterTick(at(10, 5))), fatal(late));
  await assert.rejects(drive(t, make(lateList, at(10, 10, 1)).waitCron("cron", { key: "k" })), fatal(late));
  assert.deepEqual(sql, [], "no ordinary SQL ran");
  // In time (received 0.5 s before the deadline) it is fine.
  await drive(t, make([ev(at(10, 5), at(10, 9, 59, 500))], at(10, 10, 1)).ready());
  // A missing 10:05 with a valid 10:15: waitCron at 10:04:56 (it targets 10:15), syncToCron at 10:05:15 and the cron-overlap case all end the run at the deadline.
  const gap = [ev(at(10, 15), at(10, 15, 1)), ev(at(10, 25), at(10, 25, 1))];
  await assert.rejects(drive(t, make(gap, at(10, 4, 56)).waitCron("cron", { key: "k" })), fatal(missing));
  assert.ok(Date.now() < at(10, 15), "it ended at the deadline, not when the later tick came");
  await assert.rejects(drive(t, make(gap, at(10, 5, 15)).syncToCron()), fatal(missing));
  assert.ok(Date.now() < at(10, 15));
  const overlap = CASES.find((c) => c.name === "cron-overlap");
  run = make(gap, at(10, 3));
  run.cur = { name: "cron-overlap", evidence: [], checks: [] };
  await assert.rejects(drive(t, overlap.run(run)), fatal(missing));
  assert.ok(Date.now() < at(10, 15));
  // The same during the holds: holdUntil and so the window's opening end the run.
  await assert.rejects(drive(t, make([], at(10, 10, 1)).holdUntil(at(10, 40))), fatal(missing));
  // After disarming, ticks no longer stop the run (nothing ordinary is left to release) ...
  run = make([], at(10, 30));
  run.arm();
  t.mock.timers.setTime(at(10, 4));
  run.disarm();
  t.mock.timers.setTime(at(10, 30));
  run.assertCronDeadlines();
  // ... but the closing hold records a missed tick as a reliability failure, which makes the evidence incomplete.
  const failed = [];
  run = make([], at(10, 31));
  run.window = { from: at(10, 0), to: at(11, 0) };
  run.activity = [];
  run.tail.fail = (why) => { failed.push(why); run.tail.broken = true; run.tail.failedAt = { at: Date.now(), why }; };
  await drive(t, run.closeWindow());
  assert.equal(failed.length, 1);
  assert.match(failed[0], /no summary was seen for the cron run of the tick at 2026-12-22T10:05:00Z/);
  assert.equal(run.holdDone, false);
});

test("a tail that failed in any way stops ordinary SQL, whatever set the failure (a child or stream error leaves only failedAt)", async (t) => {
  const run = fakeRun(t);
  run.tail = liveTail({ broken: true, failedAt: { at: 1, why: "the tail process reported an error" } });
  const ran = [];
  run.sql = (x) => { ran.push(x); return { rows: [], all: [] }; };
  assert.throws(() => run.assertTail(), (e) => e.constructor.name === "FatalRun" && /the tail failed \(the tail process reported an error\)/.test(e.message));
  await assert.rejects(run.exec("x", ["SELECT 1"]), /the tail failed/);
  assert.deepEqual(ran, []);
});

test("a scrub that could not be scheduled still runs, then the fatal condition ends the run; a failed ordinary d1 call is fatal after it is recorded", async (t) => {
  const run = fakeRun(t);
  run.arm();
  assert.throws(() => run.sql(["SELECT 1"]), (e) => e.constructor.name === "FatalRun" && /d1 call of the drill failed/.test(e.message));
  assert.equal(run.cli.length, 1, "the failed call is kept");
  assert.equal(run.cli[0].bad, true);
  // runCase turns the re-raised condition into an ERROR case and a fatal run, after its cleanup ran.
  const Fatal = (() => { try { run.sql(["SELECT 1"]); } catch (e) { return e.constructor; } })();
  const run2 = fakeRun(t);
  let scrubbed = 0;
  run2.scrubScheduled = async () => { scrubbed++; throw new Fatal("the tail ended: nothing more can be observed"); };
  const status = await run2.runCase({ name: "x", summary: "s", run: async () => {} });
  assert.deepEqual([status, run2.fatal, scrubbed], ["ERROR", true, 1]);
});

test("an incomplete live measurement exits nonzero even when billing was left out; a complete one, a dry run and billing alone keep their status", (t) => {
  assert.equal(exitStatus(0, { dry: false, measures: true, complete: false }), 1);
  assert.equal(exitStatus(0, { dry: false, measures: true, complete: true }), 0);
  assert.equal(exitStatus(0, { dry: true, measures: true, complete: false }), 0);
  assert.equal(exitStatus(0, { dry: false, measures: false, complete: false }), 0, "billing or switch-off alone measure nothing");
  assert.equal(exitStatus(2, { dry: false, measures: true, complete: false }), 2, "a refusal keeps its status");
  // finishRun keeps what it judged, for the exit status: an interrupted tail leaves every case PASS and the run incomplete.
  const run = fakeRun(t);
  run.tail = liveTail({ stoppedAt: 1, closed: true, hours: {}, cronEvents: () => [] });
  run.interrupted = true;
  run.finishRun();
  assert.equal(run.final.complete, false);
});

test("observations are complete only when the closing hold ran to its end, the tail was proven, stopped after the window and SETTLE and drained, and nothing interrupted", (t) => {
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  const SUM = { ms: 900, verification_failed: false };
  const range = T.requiredTicks(at(9, 0), at(12, 0, 21));
  const events = (skip = null, lateAt = null) => { const out = []; for (let k = range.from; k <= range.to; k += 600_000) if (k !== skip) out.push({ tick: k, scheduled: k, start: k, end: k + 1000, outcome: "ok", exceptions: false, ok: true, line: SUM, recv: k + 3000 + (k === lateAt ? T.RUN_SPAN : 0) }); return out; };
  const make = (o = {}, tail = {}) => {
    const run = fakeRun(t);
    run.tailReady = at(9, 0);
    run.window = { from: at(10, 0), to: at(12, 0) };
    run.cleanupOk = true;
    run.holdDone = true;
    run.tail = liveTail({ stoppedAt: at(12, 0, 21), closed: true, cronEvents: events, ...tail });
    return Object.assign(run, o);
  };
  assert.equal(make().observations().complete, true);
  assert.equal(make({ holdDone: false }).observations().complete, false, "the planned close is not the finished hold");
  assert.equal(make({ interrupted: true }).observations().complete, false, "a signal marks the run incomplete before anything is persisted");
  assert.equal(make({ tailReady: null }).observations().complete, false);
  assert.equal(make({}, { stoppedAt: null }).observations().complete, false);
  assert.equal(make({}, { stoppedAt: at(11, 58, 30) }).observations().complete, false, "a tail stopped before the window's close");
  assert.equal(make({}, { stoppedAt: at(12, 0, 19) }).observations().complete, false, "stopped before SETTLE");
  assert.equal(make({}, { closed: false }).observations().complete, false, "an output that was not drained");
  assert.equal(make({}, { failedAt: { at: at(12, 5), why: "the stream ended inside an event" } }).observations().complete, false);
  const o = make().observations();
  assert.deepEqual([o.version, o.holdDone, o.interrupted, o.tailClosed], [7, true, false, true]);
  assert.deepEqual(o.ticks, range, "the required tick range is persisted");
  assert.ok(o.crons.length > 0 && o.crons.every((c) => Number.isFinite(c.recv)), "and each tick's receipt time");
  // The drained evidence is judged again to the stop: a missing or late summary makes it incomplete, with the reason, whatever the hold saw.
  const missing = make({}, { cronEvents: () => events(range.from + 600_000) }).observations();
  assert.equal(missing.complete, false);
  assert.match(missing.reliability.why, /no summary was seen for the cron run of the tick at 2026-12-22T09:15:00Z/);
  const lateOne = make({}, { cronEvents: () => events(null, range.to) }).observations();
  assert.equal(lateOne.complete, false);
  assert.match(lateOne.reliability.why, /received 0 ms|received \d+ ms after its deadline/);
});

test("observations persist the required tick range and each tick's receipt time, and validate the deadlines: billing and authorisation read the same", () => {
  const range = obsOf().ticks;
  const probs = (o) => B.observationProblems({ ...obsOf(), window: WIN, ...o });
  assert.deepEqual(probs({}), []);
  assert.match(probs({ ticks: undefined }).join(), /no required tick range/);
  assert.match(probs({ ticks: { from: range.from + 600_000, to: range.to } }).join(), /not the one the tail's readiness and stop require/);
  assert.match(probs({ crons: obsOf().crons.filter((c) => c.scheduled !== range.from + 1_200_000) }).join(), /no summary was received for the cron run of the tick at 2026-12-22T09:25:00Z/);
  assert.match(probs({ crons: obsOf().crons.map((c) => (c.scheduled === range.to ? { ...c, recv: null } : c)) }).join(), /no summary was received/);
  const late = probs({ crons: cronsOf(range, range.from) });
  assert.match(late.join(), /tick at 2026-12-22T09:05:00Z was received 3000 ms after its deadline \(2026-12-22T10:10:03.000Z\)|received \d+ ms after its deadline/);
  assert.match(B.reconcile({ obs: obsOf({ crons: cronsOf(range, range.from) }), window: WIN, rows: billedOk(), again: billedOk(), ids: idsOf }).why, /after its deadline/, "the reconciliation refuses it");
  assert.equal(T.isoMs(Date.UTC(2026, 11, 22, 10, 10, 0, 500)), "2026-12-22T10:10:00.500Z");
});

test("a wait option is bounded to Node's timer range, and waitCron ends the case when the next tick is under 5 s away with the fixture loaded", async (t) => {
  const run = (args) => spawnSync(process.execPath, ["scripts/g1-drill.mjs", ...args], { cwd: repo, encoding: "utf8", env: { G1_NO_NETWORK_LOG: process.env.G1_NO_NETWORK_LOG, PATH: process.env.PATH, GWC_INSTANCE: "drill" } });
  for (const args of [["--stable-wait", "40000"], ["--billing-lag", "40000"], ["--stable-wait", "Infinity"], ["--billing-lag", "-1"]]) assert.equal(run([...args, "--dry-run"]).status, 2, args.join(" "));
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 22, h, m, s);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 4, 57) });
  const r = fakeRun(t);
  r.tail = liveTail();
  r.cur = { name: "c", evidence: [], checks: [], sensitiveFrom: at(10, 3), sensitiveTo: null };
  await assert.rejects(r.waitCron("cron"), /may have been consumed by that run/);
});

test("closeWindow: a timer that jumps over the last poll cannot turn a missing or late summary into complete evidence", async (t) => {
  const at = (h, m, s = 0, ms = 0) => Date.UTC(2026, 11, 22, h, m, s, ms);
  const SUM = { ms: 900, verification_failed: false };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(10, 50) });
  const make = (events, onSleep) => {
    const run = fakeRun(t);
    run.tailReady = at(10, 0);
    run.window = { from: at(10, 0), to: at(11, 0) };
    run.activity = [[at(10, 20), at(10, 30)]];
    const seen = () => events.filter((e) => e.recv <= Date.now());
    run.tail = liveTail({ cronEvents: seen });
    run.tail.fail = (why) => { run.tail.failedAt ??= { at: Date.now(), why }; run.tail.broken = true; };
    run.jump = onSleep;
    return run;
  };
  const ev = (tick, recv) => ({ tick, scheduled: tick, recv, line: SUM, ok: true, start: tick, end: tick + 1000, statements: [] });
  // Every tick but 10:55 is in time; the clock jumps from 10:50 straight to 11:00:30, past the loop's end.
  const base = [5, 15, 25, 35, 45].map((m) => ev(at(10, m), at(10, m, 3)));
  for (const [what, extra, re] of [["missing", [], /no summary was seen for the cron run of the tick at 2026-12-22T10:55:00Z/], ["late", [ev(at(10, 55), at(11, 0, 30))], /was received 30000 ms after its deadline/]]) {
    t.mock.timers.setTime(at(10, 50));
    const run = make([...base, ...extra]);
    const p = run.closeWindow();
    let done = false;
    p.then(() => { done = true; });
    await new Promise((r) => setImmediate(r));
    t.mock.timers.setTime(at(11, 0, 30)); // the timer that never fired in time
    t.mock.timers.tick(2000);
    while (!done) { t.mock.timers.tick(500); await new Promise((r) => setImmediate(r)); }
    assert.equal(run.holdDone, false, what);
    assert.match(run.tail.failedAt.why, re, what);
  }
});
