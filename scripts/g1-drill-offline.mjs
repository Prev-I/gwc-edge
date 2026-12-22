// The drill's tests are offline: no test may reach Cloudflare. A test file calls
// `guardOffline()` before anything else. It puts `wrangler` and `curl` shims
// first on PATH that record the call and exit 99, so a test path that spawns a
// real tool fails (the shims answer nothing), and an `after` hook fails the file
// if a shim was ever called. The shims hold no credentials and print nothing.
// The record's path reaches them through G1_NO_NETWORK_LOG; the script text
// holds it only as an escaped fallback for a process that lost the variable.
// A test that replaces PATH on purpose with fakes of its own calls
// `guardedPath(fakes)` so the guard directory stays behind them.
import { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

let state = null;

/** Install the shim and the check, once per process. Returns {dir, log, calls()}. */
export function guardOffline() {
  if (state) return state;
  const dir = mkdtempSync(join(tmpdir(), "g1-no-wrangler-"));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  for (const tool of ["wrangler", "curl"]) {
    const shim = join(dir, tool);
    // The variable names the record; unset (a child that lost the environment), the shim still records, in the same file.
    writeFileSync(shim, `#!/bin/sh\necho "${tool}" >> "\${G1_NO_NETWORK_LOG:-${log.replace(/[\\"$`]/g, "\\$&")}}"\nexit 99\n`);
    chmodSync(shim, 0o755);
  }
  process.env.G1_NO_NETWORK_LOG = log;
  process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ""}`;
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  state = { dir, log, calls, reset: () => writeFileSync(log, "") };
  after(() => {
    const n = calls();
    rmSync(dir, { recursive: true, force: true });
    assert.equal(n, 0, `${n} test path(s) ran a real wrangler or curl: the drill's tests are offline`);
  });
  return state;
}

/** A PATH for a test that replaces it with fakes of its own: the fakes first, then the guard's shims, then the given rest. */
export function guardedPath(fakes, rest = "") {
  return [fakes, state?.dir, rest].filter(Boolean).join(delimiter);
}
