// The guards of scripts/g1-drill.mjs: what makes a run an instance run, and
// keeps addresses, hosts and ids out of every text the drill writes. Nothing
// here contacts Cloudflare.
//
// resolveInstance() refuses, before the first wrangler call, to go on unless
// the target is a test instance made by `GWC_INSTANCE=<name> scripts/deploy.sh`:
//   - GWC_INSTANCE is set, not empty and a valid instance name (the rule lives in
//     render-config.mjs; its `names` command is run, as teardown.sh does);
//   - no WRANGLER_CI_OVERRIDE_NAME or CLOUDFLARE_ENV (lib.sh's refuse_name_override);
//   - none of the instance's three names is one of production's;
//   - the render the deploy left (wrangler.deploy-<instance>.json) names exactly
//     those Workers and databases (two D1 entries, no other), has the G1
//     database, never advertises, and serves a host that render-config.mjs
//     accepts, starts with the instance name and is not production's;
//   - production's own render, when this checkout or the main one has it, shares
//     no id or name with it.
// The drill never writes to a database before the run is armed (g1-drill.mjs):
// lock held, the account's database ids checked, the deployed code checked and
// the tail proven.
// Every wrangler call then names that render by its absolute path and runs from
// the repository root; the render is hashed here and checked before each call,
// and the deploy lock keeps deploy.sh and teardown.sh from changing it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalHost, checkInstanceHost, stripJsonc } from "./render-config.mjs";

const NAMES = ["worker", "database", "g1Database"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const G1_CRON = "5,15,25,35,45,55 * * * *";
export const EMPTY_ENV_FILE = "/dev/null";

export class GuardError extends Error {}

const refuse = (why) => {
  throw new GuardError(why);
};

const TLDS = "com|net|org|io|dev|app|info|me|eu|it|uk|de|xyz|cloud|co|edu|gov|cc|tv|ai";

/**
 * Replace every address (IPv4, three-number /24 prefixes, IPv6), every UUID and
 * every host name with a common top-level domain in a text.
 */
export function mask(text) {
  return String(text)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){2,3}\b/g, "<ip>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi, (m) => (/[0-9a-f]/i.test(m) || m.includes("::") ? "<ip6>" : m))
    .replace(new RegExp(`\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLDS})\\b`, "gi"), "<host>");
}

/** A child's or an API's text as a diagnostic: masked, printable ASCII only, cut short. Never relayed raw. */
export function safeText(text, max = 300) {
  return mask(String(text ?? "")).replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** `mask`, and the instance's host and zone too. Longest name first, so the zone does not eat the host. */
export function maskerFor(target) {
  return (text) => {
    let t = String(text);
    for (const name of [target.host, target.zone].filter(Boolean).sort((a, b) => b.length - a.length)) t = t.split(name).join("<host>");
    return mask(t);
  };
}

function sh(run, root, command, args, env) {
  const r = run(command, args, { cwd: root, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  if (r.error) refuse(`could not run ${command}: ${r.error.message}`);
  return r;
}

/** One name from render-config.mjs; `instance` undefined means production's. */
function derive(run, root, env, field, instance) {
  const args = [resolve(root, "scripts/render-config.mjs"), "names", "wrangler.jsonc", field];
  if (instance !== undefined) args.push(instance);
  const r = sh(run, root, process.execPath, args, env);
  if (r.status !== 0) refuse(`render-config.mjs names ${field}: ${(r.stderr || "").trim()}`);
  const name = r.stdout.trim();
  if (!name) refuse(`render-config.mjs names ${field} printed nothing`);
  return name;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** The main checkout's root when `root` is a linked worktree, else null. */
function mainCheckout(run, root) {
  const r = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
  if (r.status !== 0) return null;
  const common = r.stdout.trim();
  return basename(common) === ".git" && dirname(common) !== resolve(root) ? dirname(common) : null;
}

/**
 * Check the target and return what the drill needs to reach it. The result
 * holds database ids: it is never printed or written (see `describe`).
 * `live` is false for a dry run, which may omit GWC_PRODUCTION_URL.
 *
 * @param {{env: NodeJS.ProcessEnv, root: string, live?: boolean, run?: typeof spawnSync}} p
 */
export function resolveInstance({ env, root, live = true, run = spawnSync }) {
  root = resolve(root);
  if (env.GWC_INSTANCE === undefined) {
    refuse("GWC_INSTANCE is required: the drill runs on a test instance only (docs/operations.md, \"Test deployment\")");
  }
  const instance = env.GWC_INSTANCE;
  if (instance === "") refuse("GWC_INSTANCE is set but empty");
  if (live && !env.GWC_PRODUCTION_URL) refuse("GWC_PRODUCTION_URL is required for a live run: the instance's host is checked against production's");

  // Same refusal as deploy.sh and teardown.sh, from the same function.
  const guard = sh(run, root, "bash", ["-c", ". scripts/lib.sh; refuse_name_override g1-drill"], env);
  if (guard.status !== 0) refuse((guard.stderr || "").trim() || "refuse_name_override failed");

  // A name that is not a valid instance name fails here, before any path is built.
  const mine = Object.fromEntries(NAMES.map((f) => [f, derive(run, root, env, f, instance)]));
  const production = Object.fromEntries(NAMES.map((f) => [f, derive(run, root, env, f, undefined)]));
  for (const p of Object.values(production)) {
    for (const m of Object.values(mine)) {
      if (m === p) refuse(`a resolved name equals production's (${p}): refusing`);
    }
  }

  const cfg = `wrangler.deploy-${instance}.json`;
  const path = join(root, cfg);
  if (!existsSync(path)) refuse(`${cfg} is missing: deploy the instance first (GWC_INSTANCE=${instance} scripts/deploy.sh)`);
  const bytes = readFileSync(path);
  let render;
  try {
    render = JSON.parse(stripJsonc(bytes.toString("utf8")));
  } catch (e) {
    refuse(`${cfg} cannot be read: ${e.message}`);
  }
  const dbs = render.d1_databases;
  if (!Array.isArray(dbs) || dbs.length !== 2 || new Set(dbs.map((d) => d.binding)).size !== 2) {
    refuse(`${cfg}: expected exactly the DB and G1_DB bindings, once each`);
  }
  const db = dbs.find((d) => d.binding === "DB");
  const g1 = dbs.find((d) => d.binding === "G1_DB");
  if (render.name !== mine.worker) refuse(`${cfg} names another Worker than ${mine.worker}`);
  if (!db) refuse(`${cfg}: there is no DB binding`);
  if (!g1) refuse(`${cfg} has no G1_DB binding: the instance was deployed without GWC_G1_DATABASE_ID (a drill needs G1)`);
  if (db.database_name !== mine.database) refuse(`${cfg}: the DB binding is not ${mine.database}`);
  if (g1.database_name !== mine.g1Database) refuse(`${cfg}: the G1_DB binding is not ${mine.g1Database}`);
  if (!UUID.test(db.database_id ?? "") || !UUID.test(g1.database_id ?? "") || db.database_id === g1.database_id) {
    refuse(`${cfg}: the database ids are not two distinct uuids`);
  }
  if (render.vars?.G1 !== "on") refuse(`${cfg}: G1 is not on`);
  if (render.vars?.ADVERTISE !== "off") refuse(`${cfg}: a test instance never advertises`);
  if (!render.triggers?.crons?.includes(G1_CRON)) refuse(`${cfg} has no G1 schedule`);
  const canonicalUrl = render.vars?.CANONICAL_URL;
  let host;
  try {
    host = canonicalHost(canonicalUrl ?? "");
    checkInstanceHost(host, `${instance}.`, env.GWC_PRODUCTION_URL ?? `http://prod-placeholder.example.net/`);
  } catch (e) {
    refuse(`${cfg}: ${e.message}`);
  }
  if (render.routes?.length !== 1 || render.routes[0].pattern !== host) refuse(`${cfg}: the route is not the instance host`);
  if (env.GWC_CANONICAL_URL !== undefined && env.GWC_CANONICAL_URL !== canonicalUrl) {
    refuse("GWC_CANONICAL_URL differs from the instance render's");
  }
  // Production's own render, in this checkout and in the main one: nothing may be shared.
  for (const dir of [root, mainCheckout(run, root)].filter(Boolean)) {
    const prodPath = join(dir, "wrangler.deploy.json");
    if (!existsSync(prodPath)) continue;
    let prod;
    try {
      prod = JSON.parse(stripJsonc(readFileSync(prodPath, "utf8")));
    } catch {
      refuse("wrangler.deploy.json (production's render) cannot be read: refusing");
    }
    const prodIds = (prod.d1_databases ?? []).map((d) => d.database_id);
    if (prod.name === render.name || [db.database_id, g1.database_id].some((id) => prodIds.includes(id))) {
      refuse("the instance render shares a Worker name or a database id with production's render: refusing");
    }
  }

  const renderSha = sha256(bytes);
  return {
    instance,
    ...mine,
    root,
    cfg,
    cfgPath: path,
    renderSha,
    // Every wrangler call of the drill passes these (lib.sh: INSTANCE_ENV_FILE) and runs from `root`.
    wranglerArgs: ["-c", path, "--env-file", EMPTY_ENV_FILE],
    canonicalUrl,
    host,
    zone: host.slice(instance.length + 1),
    databaseId: db.database_id,
    g1DatabaseId: g1.database_id,
    productionUrl: env.GWC_PRODUCTION_URL ?? null,
  };
}

/** The render must still be the bytes that were validated. Called before every wrangler call. */
export function assertRenderUnchanged(t) {
  let now = null;
  try {
    now = sha256(readFileSync(t.cfgPath));
  } catch {
    /* gone */
  }
  if (now !== t.renderSha) refuse(`${t.cfg} changed or vanished during the drill: refusing to go on`);
}

/**
 * After the switch-off deploy the render has no G1 binding. The target for the
 * fresh tail is the same instance read again: the same Worker, the DB binding
 * alone with the same name and id, G1 off, no advertising, the same host and
 * route. Anything else is refused. The result carries the new render's hash.
 */
export function revalidateWithoutG1(t) {
  let bytes;
  let render;
  try {
    bytes = readFileSync(t.cfgPath);
    render = JSON.parse(stripJsonc(bytes.toString("utf8")));
  } catch {
    refuse(`${t.cfg} cannot be read after the redeploy`);
  }
  const dbs = render.d1_databases;
  if (render.name !== t.worker || !Array.isArray(dbs) || dbs.length !== 1 || dbs[0].binding !== "DB" || dbs[0].database_id !== t.databaseId || dbs[0].database_name !== t.database) {
    refuse(`${t.cfg} after the redeploy is not the instance's render without G1`);
  }
  if (render.vars?.G1 === "on" || render.vars?.ADVERTISE !== "off" || render.vars?.CANONICAL_URL !== t.canonicalUrl) refuse(`${t.cfg} after the redeploy has G1 on, advertises, or serves another host`);
  if (render.routes?.length !== 1 || render.routes[0].pattern !== t.host) refuse(`${t.cfg} after the redeploy: the route is not the instance host`);
  return { ...t, renderSha: sha256(bytes) };
}

/** What may be printed about a target: names of the instance, no host, no id. */
export function describe(t) {
  return { instance: t.instance, worker: t.worker, database: t.database, g1Database: t.g1Database };
}

/**
 * Whether `wrangler d1 list --json`'s answer shows the two databases the
 * render holds under the names the instance resolved to, and no other id.
 */
export function checkRemoteIds(t, listing) {
  if (!Array.isArray(listing)) refuse("wrangler d1 list gave no list");
  const byName = new Map(listing.map((d) => [d.name, d.uuid]));
  if (byName.get(t.database) !== t.databaseId) refuse(`the account's ${t.database} is not the render's database`);
  if (byName.get(t.g1Database) !== t.g1DatabaseId) refuse(`the account's ${t.g1Database} is not the render's G1 database`);
}

// ------------------------------------------------------------ lock

/**
 * The deploy lock of this instance (deploy.sh and teardown.sh take the same
 * directory), held for the whole run so the render cannot change underneath.
 * Returns the release function, which is idempotent.
 */
export function acquireLock(t) {
  const lock = `${t.cfgPath}.lock`;
  try {
    mkdirSync(lock);
  } catch {
    refuse(`another deploy, teardown or drill of ${t.instance} in this checkout is running, or died and left ${basename(lock)} behind: remove it by hand once none is (the lock is local to this checkout)`);
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    try {
      rmdirSync(lock);
    } catch {
      /* already gone */
    }
  };
}

// ---------------------------------------------------------------- resolver

/**
 * Whether the local resolver knows `host`: 'resolves', 'absent' or 'unknown'
 * (the lookup itself failed). getent asks the same resolver curl uses.
 */
export function lookup(host, run = spawnSync, family = "ahostsv4") {
  const r = run("getent", [family, host], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 });
  if (r.error) return "unknown";
  if (r.status === 0 && /\d+\.\d+\.\d+\.\d+|[0-9a-f]*:[0-9a-f:]+/i.test(r.stdout ?? "")) return "resolves";
  return r.status === 2 ? "absent" : "unknown";
}

/** The instance host must resolve locally before the first HTTP request: there is no way around the resolver. */
export function requireHostResolves(target, run = spawnSync) {
  const state = lookup(target.host, run);
  if (state !== "resolves") {
    refuse(`the instance host does not resolve through the local resolver (${state}): wait for its DNS to appear and run the drill again; there is no connection override`);
  }
}

/**
 * The fixtures' cache URLs are names under the instance host. None may resolve
 * (no explicit record, no wildcard), none may be production's or the
 * instance's own host, so a ping of one fails at DNS.
 */
export function fixtureNames(target, count) {
  return Array.from({ length: count }, (_, i) => `nx${i + 1}.${target.host}`);
}
export function assertFixtureNamesFree(target, names, run = spawnSync) {
  const production = target.productionUrl ? canonicalHost(target.productionUrl) : null;
  for (const n of names) {
    if (n === target.host || (production !== null && n === production)) refuse("a fixture name equals the instance's or production's host");
    // Both families: a name with only an AAAA record is a real host too.
    const state = lookup(n, run, "ahosts");
    if (state === "resolves") refuse(`a fixture cache name resolves (${n.split(".")[0]}.<host>): a ping of it could reach a real host; refusing`);
    if (state === "unknown") refuse("the local resolver could not tell whether the fixture cache names resolve: refusing");
  }
}

// ---------------------------------------------------------- output path

function git(args, cwd, run = spawnSync) {
  return run("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
}

/** The real path of `path`, resolving symlinks in the part that exists. */
function realish(path) {
  const rest = [];
  let p = resolve(path);
  while (!existsSync(p)) {
    rest.unshift(basename(p));
    p = dirname(p);
  }
  return join(realpathSync(p), ...rest);
}

/** Every file name the drill writes into the report directory (a pattern each, for check-ignore). */
export const ARTIFACTS = ["observations.json", "report.md", "tail-00000000T000000000Z-0000.ndjson", "billing-00000000T000000000Z-0000.json", "billing-00000000T000000000Z-0000.md", "tail-switch-00000000T000000000Z-0000.ndjson", "switch-off-00000000T000000000Z-0000.md"];

/**
 * The output directory (reports, tail records, observations). Resolved to its
 * real path; refused inside any git work tree unless git says the directory
 * and each artifact the drill writes there are ignored (the workspace's
 * untracked/ is). Returns the real path.
 */
export function assertOutputDir(path, run = spawnSync) {
  const real = realish(path);
  let dir = real;
  while (!existsSync(dir)) dir = dirname(dir);
  const top = git(["rev-parse", "--show-toplevel"], dir, run);
  if (top.status === 0) {
    for (const probe of [real, ...ARTIFACTS.map((f) => join(real, f))]) {
      if (git(["check-ignore", "-q", probe], dir, run).status !== 0) {
        refuse(`${path} is inside a git work tree and git does not ignore it and every file the drill writes there; give a path outside it, or inside the workspace's untracked/`);
      }
    }
  }
  return real;
}

/** A file the drill writes is never a symlink (and not a directory). */
export function assertPlainFile(file) {
  if (!existsSync(file)) {
    try {
      if (lstatSync(file).isSymbolicLink()) refuse(`${file} is a dangling symlink`);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e; // absent is fine; anything else (permissions, a loop) is not
    }
    return;
  }
  const s = lstatSync(file);
  if (s.isSymbolicLink() || !s.isFile()) refuse(`${file} is a symlink or not a regular file`);
}

/**
 * Before a file is written: a plain file or absent (as assertPlainFile), and,
 * inside a git work tree, ignored by git. assertOutputDir checks sample names
 * once; this checks the actual path each time.
 */
export function assertWritable(file, run = spawnSync) {
  assertPlainFile(file);
  let dir = dirname(file);
  while (!existsSync(dir)) dir = dirname(dir);
  if (git(["rev-parse", "--show-toplevel"], dir, run).status === 0 && git(["check-ignore", "-q", file], dir, run).status !== 0) {
    refuse(`${file} is inside a git work tree and git does not ignore it`);
  }
}
