// Tests for the g1-guard trigger Worker, with GitHub mocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { RETRY_AFTER, trigger } from "./g1-guard-trigger/worker.mjs";

const ENV = { GITHUB_TOKEN: "s3cret-token", GITHUB_REPOSITORY: "o/r" };

/** Answers in turn: a number is a status, anything else is thrown. */
function github(...answers) {
  const calls = [];
  const waits = [];
  return {
    calls,
    waits,
    sleep: async (ms) => void waits.push(ms),
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      const a = answers.shift();
      if (typeof a !== "number") throw a;
      return new Response(null, { status: a });
    },
  };
}

test("starts g1-guard on main, once", async () => {
  for (const status of [200, 204]) {
    const g = github(status);
    assert.equal(await trigger(ENV, g), status);
    assert.equal(g.calls.length, 1);
    const [c] = g.calls;
    assert.equal(c.url, "https://api.github.com/repos/o/r/actions/workflows/g1-guard.yml/dispatches");
    assert.equal(c.method, "POST");
    assert.equal(c.headers.Authorization, "Bearer s3cret-token");
    assert.ok(c.headers["User-Agent"], "GitHub refuses a request without one");
    assert.deepEqual(JSON.parse(c.body), { ref: "main" });
    assert.equal(c.redirect, "manual");
    assert.ok(c.signal instanceof AbortSignal, "a hung request must end");
  }
});

test("tries again after a server error or a network failure", async () => {
  for (const status of [502, 429]) {
    const g = github(status, new TypeError("network"), 204);
    assert.equal(await trigger(ENV, g), 204);
    assert.deepEqual(g.waits, RETRY_AFTER);
  }
});

test("gives up after the third failure", async () => {
  const g = github(502, 502, 503);
  await assert.rejects(trigger(ENV, g), /not started: HTTP 503/);
  assert.equal(g.calls.length, 3);
});

test("does not repeat a refusal or follow a redirect", async () => {
  for (const status of [301, 401, 403, 404, 422]) {
    const g = github(status);
    await assert.rejects(trigger(ENV, g), new RegExp(`HTTP ${status}`));
    assert.equal(g.calls.length, 1);
  }
});

test("fails without a token, before any request", async () => {
  const g = github();
  await assert.rejects(trigger({ ...ENV, GITHUB_TOKEN: undefined }, g), /GITHUB_TOKEN is not set/);
  assert.equal(g.calls.length, 0);
});

test("a failed run fails the cron and never logs the token", async (t) => {
  const lines = [];
  t.mock.method(console, "error", (l) => lines.push(l));
  t.mock.method(globalThis, "fetch", async () => new Response("s3cret-token", { status: 401 }));
  await assert.rejects(worker.scheduled({}, ENV), (e) => !e.message.includes("s3cret"));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes("guard_not_started") && !lines[0].includes("s3cret"));
});

test("a network error that quotes the token does not show it", async () => {
  const e = () => new TypeError("invalid header: Bearer s3cret-token");
  await assert.rejects(trigger(ENV, github(e(), e(), e())), (err) => !err.message.includes("s3cret"));
});

test("a cron run waits, tries again and logs the start", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(l));
  const answers = [502, 204];
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: answers.shift() }));
  const run = worker.scheduled({}, ENV);
  await new Promise((r) => setImmediate(r));
  assert.equal(answers.length, 1, "it waits before the second attempt");
  t.mock.timers.tick(RETRY_AFTER[0]);
  await run;
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ event: "guard_started", status: 204 }]);
});

test("the config has a cron after minute 20, no address and no token", () => {
  const text = readFileSync(new URL("./g1-guard-trigger/wrangler.jsonc", import.meta.url), "utf8");
  const cfg = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
  assert.equal(worker.fetch, undefined);
  assert.equal(cfg.workers_dev, false);
  assert.equal(cfg.preview_urls, false);
  assert.equal(cfg.routes ?? cfg.route, undefined);
  assert.deepEqual(Object.keys(cfg.vars), ["GITHUB_REPOSITORY"]);
  assert.equal(cfg.triggers.crons.length, 1);
  const minute = Number(cfg.triggers.crons[0].match(/^(\d+) \* \* \* \*$/)[1]);
  assert.ok(minute >= 20 && minute < 60);
  const guard = readFileSync(new URL("../.github/workflows/g1-guard.yml", import.meta.url), "utf8");
  assert.match(guard, /^  workflow_dispatch:/m);
});
