import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const id = (n) => "00000000-0000-0000-0000-00000000000" + n;

// A scratch copy of the deploy scripts with a fake `wrangler` in front of the
// PATH. `listing` is the shell the fake runs for `d1 list` (a `created` file
// holds the names `d1 create` was given, so a listing can show them); every
// call is appended to `calls`, one line each, and the Worker and D1 names of
// the configuration its -c named go to `configs` ("-" without -c). `wrangler
// delete` leaves a `deleted` file and its stdin target in `stdin`;
// `deployments list` fails with wrangler's "does not exist" once `deleted`
// exists. `fake` replaces the shell of `delete` (del) or `deployments list` (depl).
function scratch(t, listing, fake = {}) {
  const del = fake.del ?? ": > deleted; readlink /proc/$$/fd/0 > stdin 2>/dev/null || true";
  const depl = fake.depl ?? `if [ -f deleted ]; then echo "This Worker does not exist on your account. [code: 10007]" >&2; exit 1; else echo '[]'; fi`;
  const dir = mkdtempSync(join(tmpdir(), "gwc-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ["wrangler.jsonc", "scripts/lib.sh", "scripts/deploy.sh", "scripts/teardown.sh", "scripts/seed.sh", "scripts/render-config.mjs"];
  for (const file of files) cpSync(new URL("../" + file, import.meta.url), join(dir, file));
  writeFileSync(join(dir, "wrangler"), `#!/bin/sh
echo "$@" >> calls
cfg=""; prev=""
for a in "$@"; do [ "$prev" = -c ] && cfg="$a"; prev="$a"; done
if [ -n "$cfg" ] && [ -f "$cfg" ]; then
  node --input-type=module -e 'import { stripJsonc } from "./scripts/render-config.mjs"; import { readFileSync } from "node:fs"; const c = JSON.parse(stripJsonc(readFileSync(process.argv[1], "utf8"))); console.log(c.name + "|" + c.d1_databases.map((d) => d.database_name).join(","));' "$cfg" >> configs
else
  echo "-" >> configs
fi
case "$1 $2" in
  "d1 create") echo "$3" >> created ;;
  "d1 list") ${listing} ;;
  "deployments list") ${depl} ;;
esac
case "$1" in
  delete) ${del} ;;
esac
`, { mode: 0o755 });
  const run = (script, args, env) =>
    spawnSync("bash", [script, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: dir + ":" + process.env.PATH, ...env },
    });
  return {
    dir,
    teardown: (...args) => run("scripts/teardown.sh", args, {}),
    teardownEnv: (env, ...args) => run("scripts/teardown.sh", args, env),
    seed: (env, ...args) => run("scripts/seed.sh", args, env),
    // g1Id: GWC_G1_DATABASE_ID, or none; extra: more environment; args: deploy.sh's.
    deploy: (g1Id, extra = {}, args = []) =>
      run("scripts/deploy.sh", args, {
        GWC_CANONICAL_URL: "http://gwc.example.org/",
        ...(g1Id ? { GWC_G1_DATABASE_ID: g1Id } : {}),
        GWC_SKIP_SMOKE: "1",
        ...extra,
      }),
    configs: () => (existsSync(join(dir, "configs")) ? readFileSync(join(dir, "configs"), "utf8").trim().split("\n").filter(Boolean) : []),
    calls: () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean) : []),
    file: (name) => join(dir, name),
  };
}

const both = `echo '[{"name":"gwc-edge","uuid":"${id(1)}"},{"name":"gwc-edge-g1","uuid":"${id(2)}"}]'`;

test("a wrong G1 id stops deployment before either migration", (t) => {
  const { deploy, calls } = scratch(t, both);
  const wrong = deploy(id(3));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /gwc-edge-g1/);
  assert.doesNotMatch(calls().join("\n"), /migrations|deploy/);
  const right = deploy(id(2));
  assert.equal(right.status, 0, right.stderr);
  assert.match(calls().join("\n"), /migrations apply G1_DB/);
});

test("a G1 id with no gwc-edge-g1 database stops deployment before anything else", (t) => {
  const { deploy, calls } = scratch(t, `echo '[{"name":"gwc-edge","uuid":"${id(1)}"}]'`);
  const result = deploy(id(2));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gwc-edge-g1/);
  // Only the listing ran: no database created, nothing migrated or deployed.
  assert.deepEqual(calls(), ["d1 list --json"]);
});

test("a failing database listing stops deployment before anything else", (t) => {
  const { deploy, calls } = scratch(t, "exit 1");
  const result = deploy(id(2));
  assert.notEqual(result.status, 0);
  assert.deepEqual(calls(), ["d1 list --json"]);
});

// Production's own command lists, which a test instance must not change.
test("production's G2-only deploy runs exactly these wrangler commands", (t) => {
  const { deploy, calls, file } = scratch(t, `echo '[{"name":"gwc-edge","uuid":"${id(1)}"}]'`);
  const result = deploy("");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "d1 list --json",
    "d1 migrations apply DB --remote -c wrangler.deploy.json",
    "deploy -c wrangler.deploy.json",
  ]);
  assert.ok(existsSync(file("wrangler.deploy.json")));
});

test("production's deploy with G1 runs exactly these wrangler commands", (t) => {
  const { deploy, calls } = scratch(t, both);
  const result = deploy(id(2));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "d1 list --json",
    "d1 list --json",
    "d1 migrations apply DB --remote -c wrangler.deploy.json",
    "d1 migrations apply G1_DB --remote -c wrangler.deploy.json",
    "deploy -c wrangler.deploy.json",
  ]);
});

test("production's first deploy creates its database, with no -c or other flag", (t) => {
  const { deploy, calls } = scratch(t, `if [ -f created ]; then echo '[{"name":"gwc-edge","uuid":"${id(1)}"}]'; else echo '[]'; fi`);
  const result = deploy("");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "d1 list --json",
    "d1 create gwc-edge",
    "d1 list --json",
    "d1 migrations apply DB --remote -c wrangler.deploy.json",
    "deploy -c wrangler.deploy.json",
  ]);
});

test("production's first deploy with G1 creates only the main database", (t) => {
  const { deploy, calls } = scratch(t, `if [ -f created ]; then echo '[{"name":"gwc-edge","uuid":"${id(1)}"},{"name":"gwc-edge-g1","uuid":"${id(2)}"}]'; else echo '[{"name":"gwc-edge-g1","uuid":"${id(2)}"}]'; fi`);
  const result = deploy(id(2));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "d1 list --json",
    "d1 list --json",
    "d1 create gwc-edge",
    "d1 list --json",
    "d1 migrations apply DB --remote -c wrangler.deploy.json",
    "d1 migrations apply G1_DB --remote -c wrangler.deploy.json",
    "deploy -c wrangler.deploy.json",
  ]);
});

// Test instance: names, never production's.
const drillEnv = {
  GWC_INSTANCE: "drill",
  GWC_CANONICAL_URL: "http://drill.example.org/",
  GWC_PRODUCTION_URL: "http://gwc.example.org/",
};
const drill = `echo '[{"name":"gwc-edge","uuid":"${id(1)}"},{"name":"gwc-edge-g1","uuid":"${id(2)}"},{"name":"gwc-edge-drill","uuid":"${id(4)}"},{"name":"gwc-edge-drill-g1","uuid":"${id(5)}"}]'`;
const CFG = "wrangler.deploy-drill.json";
const E = "--env-file /dev/null";

test("an instance redeploy with G1 runs exactly these commands, each on the instance's file", (t) => {
  const { dir, deploy, calls, configs, file } = scratch(t, drill);
  const result = deploy(id(5), drillEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    `d1 list --json -c ${CFG} ${E}`,
    `d1 list --json -c ${CFG} ${E}`,
    `d1 migrations apply DB --remote -c ${CFG} ${E}`,
    `d1 migrations apply G1_DB --remote -c ${CFG} ${E}`,
    `deploy -c ${CFG} ${E}`,
  ]);
  const cfg = JSON.parse(readFileSync(join(dir, CFG), "utf8"));
  assert.equal(cfg.name, "gwc-edge-drill");
  assert.equal(cfg.d1_databases[0].database_name, "gwc-edge-drill");
  assert.equal(cfg.d1_databases[0].database_id, id(4));
  assert.equal(cfg.d1_databases[1].database_name, "gwc-edge-drill-g1");
  assert.equal(cfg.d1_databases[1].database_id, id(5));
  assert.equal(cfg.vars.ADVERTISE, "off");
  assert.ok(!existsSync(file("wrangler.deploy.json")), "production's file is not touched");
  assert.deepEqual(configs(), calls().map(() => "gwc-edge-drill|gwc-edge-drill,gwc-edge-drill-g1"));
});

test("an instance redeploy without G1 runs exactly these commands, each on the Worker and database of its name", (t) => {
  const { deploy, calls, configs } = scratch(t, drill);
  const result = deploy("", drillEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(configs(), calls().map(() => "gwc-edge-drill|gwc-edge-drill"));
  assert.deepEqual(calls(), [
    `d1 list --json -c ${CFG} ${E}`,
    `d1 migrations apply DB --remote -c ${CFG} ${E}`,
    `deploy -c ${CFG} ${E}`,
  ]);
});

test("an instance's first deploy creates its database without touching the config", (t) => {
  const listing = `if [ -f created ]; then echo '[{"name":"gwc-edge-drill","uuid":"${id(4)}"},{"name":"gwc-edge-drill-g1","uuid":"${id(5)}"}]'; else echo '[{"name":"gwc-edge-drill-g1","uuid":"${id(5)}"}]'; fi`;
  const { deploy, calls } = scratch(t, listing);
  const result = deploy(id(5), drillEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    `d1 list --json -c ${CFG} ${E}`,
    `d1 list --json -c ${CFG} ${E}`,
    `d1 create gwc-edge-drill -c ${CFG} --update-config=false ${E}`,
    `d1 list --json -c ${CFG} ${E}`,
    `d1 migrations apply DB --remote -c ${CFG} ${E}`,
    `d1 migrations apply G1_DB --remote -c ${CFG} ${E}`,
    `deploy -c ${CFG} ${E}`,
  ]);
});

test("an instance dry run renders to its own file with placeholder ids for both databases", (t) => {
  const { dir, deploy, calls, file } = scratch(t, drill);
  const result = deploy(id(5), drillEnv, ["--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [`deploy --dry-run -c ${CFG} ${E} --outdir target/wrangler-dist`]);
  const cfg = JSON.parse(readFileSync(join(dir, CFG), "utf8"));
  assert.deepEqual(cfg.d1_databases.map((d) => d.database_id), [
    "00000000-0000-0000-0000-000000000000",
    "00000000-0000-0000-0000-000000000001",
  ]);
  assert.ok(!existsSync(file("wrangler.deploy.json")));
});

test("a production dry run with G1 leaves no real id in the render", (t) => {
  const { dir, deploy } = scratch(t, both);
  const result = deploy(id(2), {}, ["--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  const cfg = readFileSync(join(dir, "wrangler.deploy.json"), "utf8");
  assert.doesNotMatch(cfg, new RegExp(id(2)));
});

test("GWC_METER=1 deploys the meter entry of an instance, and nothing else changes: not the commands, not the render", (t) => {
  const plain = scratch(t, drill);
  assert.equal(plain.deploy(id(5), drillEnv).status, 0);
  const metered = scratch(t, drill);
  const result = metered.deploy(id(5), { ...drillEnv, GWC_METER: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(metered.calls(), plain.calls().map((c) => (c.startsWith("deploy ") ? c.replace("deploy ", "deploy scripts/g1-meter-worker.mjs ") : c)));
  assert.equal(readFileSync(join(metered.dir, CFG), "utf8"), readFileSync(join(plain.dir, CFG), "utf8"), "the render is untouched");
  const dry = scratch(t, drill);
  assert.equal(dry.deploy(id(5), { ...drillEnv, GWC_METER: "1" }, ["--dry-run"]).status, 0);
  assert.deepEqual(dry.calls(), [`deploy scripts/g1-meter-worker.mjs --dry-run -c ${CFG} ${E} --outdir target/wrangler-dist`]);
});

for (const [what, env, message] of [
  ["without GWC_INSTANCE", { GWC_INSTANCE: undefined, GWC_PRODUCTION_URL: undefined, GWC_CANONICAL_URL: "http://gwc.example.org/", GWC_METER: "1" }, /GWC_METER is set without GWC_INSTANCE/],
  ["set to 0", { GWC_METER: "0" }, /GWC_METER must be 1/],
  ["empty", { GWC_METER: "" }, /GWC_METER must be 1/],
  ["a path", { GWC_METER: "scripts/other.mjs" }, /GWC_METER must be 1/],
]) {
  for (const mode of ["deploy", "dry run"]) {
    test(`GWC_METER ${what} is refused in a ${mode} before any wrangler call`, (t) => {
      const { deploy, calls } = scratch(t, drill);
      const merged = { ...drillEnv, ...env };
      for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
      const result = deploy(id(5), merged, mode === "dry run" ? ["--dry-run"] : []);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, message);
      assert.deepEqual(calls(), []);
    });
  }
}

// Refusals: every one stops before the first wrangler call.
const refusals = [
  ["an empty GWC_INSTANCE", { GWC_INSTANCE: "" }, /GWC_INSTANCE is set but empty/],
  ["a missing GWC_PRODUCTION_URL", { GWC_PRODUCTION_URL: undefined }, /GWC_PRODUCTION_URL/],
  ["an empty GWC_PRODUCTION_URL", { GWC_PRODUCTION_URL: "" }, /GWC_PRODUCTION_URL/],
  ["a malformed GWC_PRODUCTION_URL", { GWC_PRODUCTION_URL: "https://gwc.example.org/" }, /CANONICAL_URL/],
  ["production's own host", { GWC_INSTANCE: "gwc", GWC_CANONICAL_URL: "http://gwc.example.org/" }, /production's/],
  ["a host sharing production's first label", { GWC_PRODUCTION_URL: "http://drill.example.net/" }, /first label/],
  ["advertising", { GWC_ADVERTISE: "on" }, /never advertises/],
  ["a host that does not start with the instance", { GWC_CANONICAL_URL: "http://other.example.org/" }, /must start with drill\./],
  ["a bad instance name", { GWC_INSTANCE: "Drill" }, /instance name/],
  ["WRANGLER_CI_OVERRIDE_NAME", { WRANGLER_CI_OVERRIDE_NAME: "gwc-edge" }, /WRANGLER_CI_OVERRIDE_NAME/],
  ["an empty WRANGLER_CI_OVERRIDE_NAME", { WRANGLER_CI_OVERRIDE_NAME: "" }, /WRANGLER_CI_OVERRIDE_NAME/],
  ["CLOUDFLARE_ENV", { CLOUDFLARE_ENV: "staging" }, /CLOUDFLARE_ENV/],
  ["an empty CLOUDFLARE_ENV", { CLOUDFLARE_ENV: "" }, /CLOUDFLARE_ENV/],
  ["the override variable in another case", { wrangler_ci_override_name: "gwc-edge" }, /wrangler_ci_override_name/],
];
for (const [what, env, message] of refusals) {
  for (const mode of ["deploy", "dry run"]) {
    test(`an instance ${mode} refuses ${what} before any wrangler call`, (t) => {
      const { deploy, calls } = scratch(t, drill);
      const merged = { ...drillEnv, ...env };
      for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
      const result = deploy(id(5), merged, mode === "dry run" ? ["--dry-run"] : []);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, message);
      assert.deepEqual(calls(), []);
    });
  }
}

test("an instance deploy refuses a .env file that mentions either variable, in any case", (t) => {
  for (const [name, text] of [
    [".env", "WRANGLER_CI_OVERRIDE_NAME=gwc-edge\n"],
    [".env.local", "wrangler_ci_override_name=gwc-edge\n"],
    [".dev.vars", "WRANGLER_CI_OVERRIDE_NAME=gwc-edge\n"],
    [".env", "cloudflare_env=staging\n"],
  ]) {
    const { deploy, calls, file } = scratch(t, drill);
    writeFileSync(file(name), text);
    const result = deploy(id(5), drillEnv);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /WRANGLER_CI_OVERRIDE_NAME or CLOUDFLARE_ENV/);
    assert.deepEqual(calls(), [], name);
  }
});

test("an unreadable .env file is a refusal, not a pass", (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads any file");
  const { deploy, calls, file } = scratch(t, drill);
  writeFileSync(file(".env"), "A=1\n", { mode: 0o000 });
  const result = deploy(id(5), drillEnv);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not read \.env/);
  assert.deepEqual(calls(), []);
});

test("a render error stops an instance's first deploy before it creates a database", (t) => {
  const { deploy, calls } = scratch(t, `echo '[]'`);
  const result = deploy("", { ...drillEnv, GWC_ADVERTISE: "on" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(calls(), []);
});

test("an instance deploy refuses production's G1 id", (t) => {
  const { deploy, calls } = scratch(t, drill);
  const wrong = deploy(id(2), drillEnv);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /gwc-edge-drill-g1/);
  assert.deepEqual(calls(), [`d1 list --json -c ${CFG} ${E}`]);
});

test("GWC_PRODUCTION_URL without GWC_INSTANCE is refused, deploy and dry run, before any wrangler call", (t) => {
  for (const args of [[], ["--dry-run"]]) {
    for (const url of ["http://gwc.example.org/", ""]) {
      const { deploy, calls } = scratch(t, drill);
      const result = deploy(id(2), { GWC_PRODUCTION_URL: url }, args);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /GWC_PRODUCTION_URL is set without GWC_INSTANCE/);
      assert.deepEqual(calls(), []);
    }
  }
});

// Teardown: every wrangler call names the template and an empty env file.
const T = "-c wrangler.jsonc --env-file /dev/null";
const worker = `deployments list --name gwc-edge-drill --json ${T}`;

test("teardown deletes the instance's Worker and databases once the Worker is gone, and nothing else", (t) => {
  const { teardown, calls, configs, file } = scratch(t, drill);
  writeFileSync(file("wrangler.deploy-drill.json"), "{}\n");
  const result = teardown("drill");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    worker,
    `delete gwc-edge-drill ${T}`,
    worker,
    `d1 list --json ${T}`,
    `d1 delete gwc-edge-drill -y ${T}`,
    `d1 list --json ${T}`,
    `d1 delete gwc-edge-drill-g1 -y ${T}`,
  ]);
  // Each call resolved the template (Worker gwc-edge, database gwc-edge), never an instance render.
  assert.deepEqual(configs(), calls().map(() => "gwc-edge|gwc-edge"));
  assert.ok(!existsSync(file("wrangler.deploy-drill.json")), "the instance render is removed");
  if (existsSync("/proc/self/fd/0")) {
    assert.equal(readFileSync(file("stdin"), "utf8").trim(), "/dev/null", "delete reads no terminal");
  }
});

test("teardown goes on to the databases when the Worker is already gone", (t) => {
  const { teardown, calls, file } = scratch(t, `echo '[]'`);
  writeFileSync(file("deleted"), "");
  const result = teardown("drill");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [worker, `d1 list --json ${T}`, `d1 list --json ${T}`]);
});

test("teardown skips a database that does not exist", (t) => {
  const { teardown, calls } = scratch(t, `echo '[{"name":"gwc-edge-drill","uuid":"${id(4)}"}]'`);
  const result = teardown("drill");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    worker,
    `delete gwc-edge-drill ${T}`,
    worker,
    `d1 list --json ${T}`,
    `d1 delete gwc-edge-drill -y ${T}`,
    `d1 list --json ${T}`,
  ]);
  const none = scratch(t, `echo '[]'`);
  assert.equal(none.teardown("drill").status, 0);
  assert.doesNotMatch(none.calls().join("\n"), /d1 delete/);
});

test("a delete that exits 0 without deleting the Worker stops before any database is deleted", (t) => {
  const { teardown, calls, file } = scratch(t, drill, { del: "true" });
  writeFileSync(file("wrangler.deploy-drill.json"), "{}\n");
  const result = teardown("drill");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not shown to be gone/);
  assert.deepEqual(calls(), [worker, `delete gwc-edge-drill ${T}`, worker]);
  assert.ok(existsSync(file("wrangler.deploy-drill.json")), "the render stays when nothing was deleted");
});

test("a Worker check that cannot tell stops teardown, before and after the delete", (t) => {
  const before = scratch(t, drill, { depl: "echo 'not logged in' >&2; exit 1" });
  const r1 = before.teardown("drill");
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /cannot tell/);
  assert.deepEqual(before.calls(), [worker]);
  const after = scratch(t, drill, { depl: "if [ -f deleted ]; then echo 'network error' >&2; exit 1; else echo '[]'; fi" });
  const r2 = after.teardown("drill");
  assert.equal(r2.status, 1);
  assert.deepEqual(after.calls(), [worker, `delete gwc-edge-drill ${T}`, worker]);
});

test("a failing listing makes teardown fail without deleting a database", (t) => {
  const { teardown, calls } = scratch(t, "exit 1");
  const result = teardown("drill");
  assert.notEqual(result.status, 0);
  assert.deepEqual(calls(), [worker, `delete gwc-edge-drill ${T}`, worker, `d1 list --json ${T}`]);
});

test("teardown refuses no name, a bad name, a reserved name and extra arguments", (t) => {
  const { teardown, calls } = scratch(t, drill);
  for (const args of [[], [""], ["Drill"], ["g1"], ["x"], ["drill", "extra"], ["gwc-edge"]]) {
    const result = teardown(...args);
    assert.notEqual(result.status, 0, JSON.stringify(args));
  }
  assert.deepEqual(calls(), []);
});

test("teardown refuses the override variables and a .env that sets them", (t) => {
  const { teardownEnv, calls, file } = scratch(t, drill);
  assert.notEqual(teardownEnv({ WRANGLER_CI_OVERRIDE_NAME: "gwc-edge" }, "drill").status, 0);
  assert.notEqual(teardownEnv({ CLOUDFLARE_ENV: "" }, "drill").status, 0);
  writeFileSync(file(".env"), "WRANGLER_CI_OVERRIDE_NAME=gwc-edge\n");
  assert.notEqual(teardownEnv({}, "drill").status, 0);
  assert.deepEqual(calls(), []);
});

test("seed apply refuses GWC_INSTANCE, set or empty, before any wrangler call", (t) => {
  const { seed, calls, file } = scratch(t, drill);
  writeFileSync(file("seed.sql"), "select 1;\n");
  for (const value of ["drill", ""]) {
    const result = seed({ GWC_INSTANCE: value }, "apply", file("seed.sql"));
    assert.equal(result.status, 2, value);
    assert.match(result.stderr, /GWC_INSTANCE/);
  }
  assert.deepEqual(calls(), []);
  // Without it, apply reaches wrangler.
  seed({}, "apply", file("seed.sql"));
  assert.ok(calls().length > 0);
});

// One run at a time per target.
test("a second deploy of the same target exits before any wrangler call and leaves the first one's lock", (t) => {
  for (const [lock, env, g1] of [
    ["wrangler.deploy-drill.json.lock", drillEnv, id(5)],
    ["wrangler.deploy.json.lock", {}, ""],
  ]) {
    for (const args of [[], ["--dry-run"]]) {
      const { deploy, calls, file } = scratch(t, drill);
      mkdirSync(file(lock));
      const result = deploy(g1, env, args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /another deploy of this target is running/);
      assert.deepEqual(calls(), []);
      assert.ok(existsSync(file(lock)), "the running deploy's lock is not removed");
    }
  }
});

test("teardown takes the instance's deploy lock: it waits for no one and removes only its own", (t) => {
  const busy = scratch(t, drill);
  mkdirSync(busy.file("wrangler.deploy-drill.json.lock"));
  const refused = busy.teardown("drill");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /deploy or teardown of drill is running/);
  assert.deepEqual(busy.calls(), []);
  assert.ok(existsSync(busy.file("wrangler.deploy-drill.json.lock")));
  const free = scratch(t, drill);
  assert.equal(free.teardown("drill").status, 0);
  assert.ok(!existsSync(free.file("wrangler.deploy-drill.json.lock")));
});

test("an invalid instance name is refused as a name, before any lock or wrangler call", (t) => {
  for (const name of ["a/b", "../x"]) {
    const { deploy, calls, file } = scratch(t, drill);
    const result = deploy(id(5), { ...drillEnv, GWC_INSTANCE: name });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /instance name/);
    assert.doesNotMatch(result.stderr, /another deploy/);
    assert.deepEqual(calls(), []);
    assert.ok(!existsSync(file(`wrangler.deploy-${name}.json.lock`)));
  }
});

test("different targets do not wait for each other, and a run removes its own lock on success and on failure", (t) => {
  const { deploy, file } = scratch(t, drill);
  mkdirSync(file("wrangler.deploy.json.lock"));
  assert.equal(deploy(id(5), drillEnv).status, 0);
  assert.ok(!existsSync(file("wrangler.deploy-drill.json.lock")));
  const failing = scratch(t, drill);
  assert.notEqual(failing.deploy(id(5), { ...drillEnv, GWC_ADVERTISE: "on" }).status, 0);
  assert.ok(!existsSync(failing.file("wrangler.deploy-drill.json.lock")));
  const prod = scratch(t, both);
  assert.equal(prod.deploy(id(2)).status, 0);
  assert.ok(!existsSync(prod.file("wrangler.deploy.json.lock")));
});

test("a failed production preflight leaves an earlier render as it was", (t) => {
  for (const listing of ["exit 1", both]) {
    const { deploy, file } = scratch(t, listing);
    writeFileSync(file("wrangler.deploy.json"), "KEEP\n");
    assert.notEqual(deploy(id(3)).status, 0);
    assert.equal(readFileSync(file("wrangler.deploy.json"), "utf8"), "KEEP\n");
  }
  const bad = scratch(t, both);
  writeFileSync(bad.file("wrangler.deploy.json"), "KEEP\n");
  assert.notEqual(bad.deploy(id(2), { GWC_ADVERTISE: "maybe" }).status, 0);
  assert.equal(readFileSync(bad.file("wrangler.deploy.json"), "utf8"), "KEEP\n");
});

// The template is put back after production's `d1 create` only.
const editing = (names) => `if [ -f created ]; then echo '// edited' >> wrangler.jsonc; echo '[${names}]'; else echo '[]'; fi`;
test("production's d1 create restores a template wrangler edited; an instance's create leaves it alone", (t) => {
  const prod = scratch(t, editing(`{"name":"gwc-edge","uuid":"${id(1)}"}`));
  const before = readFileSync(prod.file("wrangler.jsonc"), "utf8");
  assert.equal(prod.deploy("").status, 0);
  assert.equal(readFileSync(prod.file("wrangler.jsonc"), "utf8"), before);
  const inst = scratch(t, editing(`{"name":"gwc-edge-drill","uuid":"${id(4)}"}`));
  assert.equal(inst.deploy("", drillEnv).status, 0);
  assert.match(readFileSync(inst.file("wrangler.jsonc"), "utf8"), /\/\/ edited/);
});

test("an instance's first G2-only deploy creates and names only the instance's database", (t) => {
  const listing = `if [ -f created ]; then echo '[{"name":"gwc-edge-drill","uuid":"${id(4)}"}]'; else echo '[]'; fi`;
  const { deploy, calls, configs } = scratch(t, listing);
  assert.equal(deploy("", drillEnv).status, 0);
  assert.deepEqual(calls(), [
    `d1 list --json -c ${CFG} ${E}`,
    `d1 create gwc-edge-drill -c ${CFG} --update-config=false ${E}`,
    `d1 list --json -c ${CFG} ${E}`,
    `d1 migrations apply DB --remote -c ${CFG} ${E}`,
    `deploy -c ${CFG} ${E}`,
  ]);
  assert.deepEqual(configs(), calls().map(() => "gwc-edge-drill|gwc-edge-drill"));
});

test("production's calls name no instance and pass no env file", (t) => {
  const { deploy, calls } = scratch(t, both);
  assert.equal(deploy(id(2)).status, 0);
  assert.doesNotMatch(calls().join("\n"), /env-file|drill/);
});

// A terminal asks once; `script` gives teardown one (skipped where it is missing).
test("teardown on a terminal deletes nothing unless the instance name is typed", (t) => {
  if (spawnSync("script", ["--version"]).error) return t.skip("no script(1)");
  const viaTerminal = (answer) => {
    const s = scratch(t, drill);
    const r = spawnSync("script", ["-qec", "bash scripts/teardown.sh drill", "/dev/null"], {
      cwd: s.dir,
      encoding: "utf8",
      input: answer,
      env: { PATH: s.dir + ":" + process.env.PATH },
    });
    return { r, calls: s.calls() };
  };
  const wrong = viaTerminal("gwc-edge-drill\n");
  assert.notEqual(wrong.r.status, 0);
  assert.deepEqual(wrong.calls, []);
  const right = viaTerminal("drill\n");
  assert.equal(right.r.status, 0, right.r.stdout);
  assert.ok(right.calls.some((c) => c.startsWith("d1 delete gwc-edge-drill ")));
});
