// Tests for render-config.mjs: `node --test scripts/*.test.mjs` (run in CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalHost, mayBePublic, render, stripJsonc } from "./render-config.mjs";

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
