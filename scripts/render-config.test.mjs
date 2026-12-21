// Tests for render-config.mjs: `node --test scripts/*.test.mjs` (run in CI).
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalHost, instanceNames, mayBePublic, render, stripJsonc } from "./render-config.mjs";

const ID = "0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7";

test("comments go, strings that look like comments stay", () => {
  const text = '{\n  // a\n  "u": "http://x.example/", /* b */ "n": 1,\n}';
  assert.deepEqual(JSON.parse(stripJsonc(text)), { u: "http://x.example/", n: 1 });
  assert.deepEqual(JSON.parse(stripJsonc('{"q": "a\\"//b"}')), { q: 'a"//b' });
  assert.deepEqual(JSON.parse(stripJsonc('{"s": "a, ]", "l": [1, 2,],}')), { s: "a, ]", l: [1, 2] });
});

test("the shipped template renders with id, route and canonical URL", () => {
  const template = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const out = JSON.parse(
    render(template, { canonicalUrl: "http://gwc.example.net/", databaseId: ID }),
  );
  assert.equal(out.vars.CANONICAL_URL, "http://gwc.example.net/");
  assert.equal(out.d1_databases[0].database_id, ID);
  assert.deepEqual(out.routes, [{ pattern: "gwc.example.net", custom_domain: true }]);
  assert.equal(out.workers_dev, false);
  assert.equal(out.preview_urls, false);
  assert.equal(out.vars.TEST_DIAL, undefined);
  assert.deepEqual(out.triggers.crons, ["*/10 * * * *"]);
});

test("advertise defaults to off, accepts on, and refuses anything else", () => {
  const template = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const base = { canonicalUrl: "http://gwc.example.net/", databaseId: ID };
  assert.equal(JSON.parse(render(template, base)).vars.ADVERTISE, "off");
  assert.equal(JSON.parse(render(template, { ...base, advertise: "on" })).vars.ADVERTISE, "on");
  assert.throws(() => render(template, { ...base, advertise: "maybe" }), /advertise must be off or on/);
});

test("only a plain-HTTP canonical URL on port 80 is accepted", () => {
  assert.equal(canonicalHost("http://gwc.example.org/"), "gwc.example.org");
  assert.equal(canonicalHost("http://gwc.example.org/gwc/"), "gwc.example.org");
  assert.equal(canonicalHost("http://a-b.example.org/gwc.php"), "a-b.example.org");
  for (const bad of [
    "https://gwc.example.org/",
    "http://gwc.example.org:8080/",
    "http://gwc.example.org",
    "http://GWC.example.org/",
    "http://8.8.4.4/",
    "http://localhost/",
    "http://gwc.example.org/?x",
    "http://gwc..example.org/",
    "http://-gwc.example.org/",
    "http://gwc.org-/",
    `http://${"a".repeat(64)}.example.org/`,
    "http://a.b/",
    `http://gwc.example.org/${"a".repeat(240)}`,
    "http://gwc.example.org/a|b",
    "http://gwc.example.org/a@b",
    "http://gwc.example.org/a\\b",
    "http://gwc.example.org/\u00e8",
    "http://gwc.example.org/a\x7f",
    "http://gwc.example.org/gwc./",
    "http://gwc.example.org/gwc.php.",
    "http://gwc.example.org//",
    "http://gwc.local/",
    "http://cache.internal/gwc/",
    "http://router.home.arpa/",
  ]) {
    assert.throws(() => canonicalHost(bad), /CANONICAL_URL/, bad);
  }
  assert.throws(
    () => render("{}", { canonicalUrl: "http://gwc.example.org/", databaseId: "nope" }),
    /database id/,
  );
});

test("non-public names are refused as the Worker refuses them (shared vectors)", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../crates/gwc-core/testdata/hostnames.json", import.meta.url), "utf8"),
  );
  for (const host of vectors.non_public) {
    assert.equal(mayBePublic(host), false, host);
    assert.throws(() => canonicalHost(`http://${host}/`), /CANONICAL_URL/, host);
  }
  for (const host of vectors.public) {
    assert.equal(mayBePublic(host), true, host);
    assert.equal(canonicalHost(`http://${host}/`), host);
  }
});

test("G1 requires a distinct database and gets its own schedule", () => {
  const template = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const base = { canonicalUrl: "http://gwc.example.net/", databaseId: ID };
  assert.equal(JSON.parse(render(template, base)).d1_databases.length, 1);
  assert.throws(() => render(template, { ...base, g1DatabaseId: ID }), /distinct/);
  const g1DatabaseId = "1" + ID.slice(1);
  const config = JSON.parse(render(template, { ...base, g1DatabaseId }));
  assert.equal(config.vars.G1, "on");
  assert.deepEqual(config.triggers.crons, ["*/10 * * * *", "5,15,25,35,45,55 * * * *"]);
  // Compare the actual rendered triggers with the constants matched by scheduled().
  const rust = readFileSync(new URL("../crates/gwc-core/src/config.rs", import.meta.url), "utf8");
  const schedules = ["G2_CRON", "G1_CRON"].map((name) => {
    const declaration = rust.match(new RegExp(`pub const ${name}: &str = "([^"]+)";`));
    assert.ok(declaration, `missing Rust schedule ${name}`);
    return declaration[1];
  });
  assert.deepEqual(config.triggers.crons, schedules);
  assert.equal(config.d1_databases[1].binding, "G1_DB");
  assert.equal(config.d1_databases[1].database_id, g1DatabaseId);
});

test("the G1 group limiter is bound with G1 and only then", () => {
  const template = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const base = { canonicalUrl: "http://gwc.example.net/", databaseId: ID };
  const names = (config) => config.ratelimits.map((r) => r.name);
  const without = JSON.parse(render(template, base));
  assert.deepEqual(names(without), ["GET_LIMITER", "UPDATE_LIMITER"]);
  const withG1 = JSON.parse(render(template, { ...base, g1DatabaseId: "1" + ID.slice(1) }));
  assert.deepEqual(names(withG1), ["GET_LIMITER", "UPDATE_LIMITER", "G1_GROUP_LIMITER"]);
  const group = withG1.ratelimits.find((r) => r.name === "G1_GROUP_LIMITER");
  assert.deepEqual(group, { name: "G1_GROUP_LIMITER", namespace_id: "4803", simple: { limit: 4, period: 60 } });
  // The address limiters are untouched by G1, and the namespace ids stay distinct.
  assert.deepEqual(withG1.ratelimits.slice(0, 2), without.ratelimits);
  assert.equal(new Set(withG1.ratelimits.map((r) => r.namespace_id)).size, 3);
});

// A test instance (ADR-0028's abuse drill): its own names, never production's.
const GOLDEN = (f) => readFileSync(new URL(`./testdata/${f}`, import.meta.url), "utf8");
const TEMPLATE = () => readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const G1_ID = "1a2b3c4d-4b5a-6978-8091-a2b3c4d5e6f8";
const PRODUCTION_URL = "http://gwc.example.net/";
const DRILL = {
  canonicalUrl: "http://drill.example.net/", databaseId: ID, instance: "drill", productionUrl: PRODUCTION_URL,
};

test("without an instance the render equals the golden files from origin/main", () => {
  const base = { canonicalUrl: "http://gwc.example.org/", databaseId: ID };
  assert.equal(render(TEMPLATE(), { ...base, advertise: "off" }), GOLDEN("render-plain.golden.json"));
  assert.equal(
    render(TEMPLATE(), { ...base, advertise: "on", g1DatabaseId: G1_ID }),
    GOLDEN("render-g1.golden.json"),
  );
});

test("an instance renames the Worker and the databases and moves the namespaces", () => {
  const out = JSON.parse(render(TEMPLATE(), { ...DRILL, g1DatabaseId: G1_ID }));
  assert.equal(out.name, "gwc-edge-drill");
  assert.deepEqual(out.d1_databases.map((d) => d.database_name), ["gwc-edge-drill", "gwc-edge-drill-g1"]);
  assert.deepEqual(out.ratelimits.map((r) => r.namespace_id), ["4901", "4902", "4903"]);
  assert.equal(out.vars.ADVERTISE, "off");
  assert.deepEqual(out.routes, [{ pattern: "drill.example.net", custom_domain: true }]);
  const plain = JSON.parse(render(TEMPLATE(), DRILL));
  assert.deepEqual(plain.ratelimits.map((r) => r.namespace_id), ["4901", "4902"]);
  assert.equal(plain.d1_databases.length, 1);
  assert.equal(plain.name, "gwc-edge-drill");
  assert.deepEqual(plain.d1_databases.map((d) => d.database_name), ["gwc-edge-drill"]);
});

test("an instance refuses a template with resources it does not rename; production still renders", () => {
  const extras = {
    kv_namespaces: [{ binding: "KV", id: "x" }],
    r2_buckets: [{ binding: "B", bucket_name: "b" }],
    queues: { producers: [] },
    durable_objects: { bindings: [] },
    services: [{ binding: "S", service: "other" }],
    env: { staging: {} },
  };
  for (const [key, value] of Object.entries(extras)) {
    const template = JSON.stringify({ ...JSON.parse(stripJsonc(TEMPLATE())), [key]: value });
    assert.throws(() => render(template, DRILL), new RegExp(key), key);
    assert.doesNotThrow(() => render(template, { ...DRILL, instance: undefined, productionUrl: undefined }), key);
  }
  const second = JSON.parse(stripJsonc(TEMPLATE()));
  second.d1_databases.push({ binding: "OTHER", database_name: "other" });
  assert.throws(() => render(JSON.stringify(second), DRILL), /more than one d1_databases/);
});

test("an instance never advertises", () => {
  assert.throws(() => render(TEMPLATE(), { ...DRILL, advertise: "on" }), /never advertises/);
  assert.equal(JSON.parse(render(TEMPLATE(), { ...DRILL, advertise: "off" })).vars.ADVERTISE, "off");
});

test("an instance's host must start with its name", () => {
  for (const url of ["http://other.example.net/", "http://drillx.example.net/", "http://a.drill.example.net/"]) {
    assert.throws(() => render(TEMPLATE(), { ...DRILL, canonicalUrl: url }), /must start with drill\./);
  }
});

test("instance names follow the rule and avoid the project's own suffixes", () => {
  const base = { worker: "gwc-edge", database: "gwc-edge" };
  assert.deepEqual(instanceNames(base, undefined), {
    worker: "gwc-edge", database: "gwc-edge", g1Database: "gwc-edge-g1", namespaceOffset: 0, hostPrefix: null,
  });
  for (const bad of ["g1", "a", "1drill", "Drill", "dr-ill", "a".repeat(17), "dri.ll"]) {
    assert.throws(() => instanceNames(base, bad), /instance name/, bad);
  }
  assert.equal(instanceNames(base, "a".repeat(16)).worker, "gwc-edge-" + "a".repeat(16));
});

test("an instance host is never production's host or first label, and production's URL is required", () => {
  const prod = (url) => ({ ...DRILL, productionUrl: url });
  // Same host, and a production host whose first label is the instance name.
  assert.throws(() => render(TEMPLATE(), { ...DRILL, canonicalUrl: PRODUCTION_URL, instance: "gwc" }), /production's/);
  assert.throws(() => render(TEMPLATE(), prod("http://drill.example.net/")), /production's/);
  assert.throws(() => render(TEMPLATE(), prod("http://drill.example.org/")), /first label/);
  assert.throws(() => render(TEMPLATE(), { ...DRILL, productionUrl: undefined }), /production URL/);
  assert.throws(() => render(TEMPLATE(), prod("")), /production URL/);
  assert.throws(() => render(TEMPLATE(), prod("http://Gwc.Example.net/")), /CANONICAL_URL/);
  assert.throws(() => render(TEMPLATE(), prod("https://gwc.example.net/")), /CANONICAL_URL/);
});

test("an empty instance is refused, not taken for production", () => {
  assert.throws(() => render(TEMPLATE(), { ...DRILL, instance: "" }), /instance name/);
  assert.throws(() => instanceNames({ worker: "w", database: "d" }, ""), /instance name/);
});

test("a namespace id that is not an integer is refused", () => {
  const t = TEMPLATE().replace(/"namespace_id": "4801"/, '"namespace_id": "48x1"');
  assert.notEqual(t, TEMPLATE());
  assert.throws(() => render(t, DRILL), /namespace_id/);
});

// The command line: strict.
const RENDER = fileURLToPath(new URL("./render-config.mjs", import.meta.url));
const TEMPLATE_PATH = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
function cli(t, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "gwc-render-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "out.json");
  const r = spawnSync("node", [RENDER, TEMPLATE_PATH, out, ...args], { encoding: "utf8" });
  return { ...r, wrote: existsSync(out) };
}
const BASE_ARGS = ["--canonical-url", "http://drill.example.net/", "--database-id", ID];
const INST_ARGS = [...BASE_ARGS, "--instance", "drill", "--production-url", PRODUCTION_URL];

test("the command line accepts a well-formed instance render", (t) => {
  const r = cli(t, ...INST_ARGS);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.wrote);
});

test("the command line refuses malformed options and writes nothing", (t) => {
  const bad = [
    [...BASE_ARGS, "--instnace", "drill"],
    [...BASE_ARGS, "--instance=", "--production-url", PRODUCTION_URL],
    [...INST_ARGS, "--instance", "other"],
    [...INST_ARGS, "--production-url", PRODUCTION_URL],
    [...BASE_ARGS, "--instance"],
    [...BASE_ARGS, "--instance", "--production-url", PRODUCTION_URL],
    [...BASE_ARGS, "--g1-database-id="],
    [...BASE_ARGS, "stray"],
    ["--database-id", ID],
  ];
  for (const args of bad) {
    const r = cli(t, ...args);
    assert.notEqual(r.status, 0, JSON.stringify(args));
    assert.equal(r.wrote, false, JSON.stringify(args));
  }
});

test("--instance=name works like --instance name, validation included", (t) => {
  const ok = cli(t, ...BASE_ARGS, "--instance=drill", "--production-url", PRODUCTION_URL);
  assert.equal(ok.status, 0, ok.stderr);
  const bad = cli(t, ...BASE_ARGS, "--instance=g1", "--production-url", PRODUCTION_URL);
  assert.notEqual(bad.status, 0);
});

test("names: production's without an instance, an own property only", () => {
  const names = (...a) => spawnSync("node", [RENDER, "names", TEMPLATE_PATH, ...a], { encoding: "utf8" });
  assert.equal(names("worker").stdout, "gwc-edge\n");
  assert.equal(names("worker", "drill").stdout, "gwc-edge-drill\n");
  assert.notEqual(names("worker", "").status, 0);
  for (const field of ["constructor", "toString", "__proto__", "nope"]) {
    assert.notEqual(names(field).status, 0, field);
  }
});
