import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const id = (n) => "00000000-0000-0000-0000-00000000000" + n;

// A scratch copy of the deploy scripts with a fake `wrangler` in front of the
// PATH. `listing` is the shell the fake runs for `d1 list`; every call is
// appended to `calls`.
function scratch(t, listing) {
  const dir = mkdtempSync(join(tmpdir(), "gwc-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["wrangler.jsonc", "scripts/lib.sh", "scripts/deploy.sh", "scripts/render-config.mjs"]) {
    cpSync(new URL("../" + file, import.meta.url), join(dir, file));
  }
  writeFileSync(join(dir, "wrangler"), `#!/bin/sh
echo "$@" >> calls
case "$1 $2" in
  "d1 list") ${listing} ;;
esac
`, { mode: 0o755 });
  return {
    deploy: (g1Id) =>
      spawnSync("bash", ["scripts/deploy.sh"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: dir + ":" + process.env.PATH,
          GWC_CANONICAL_URL: "http://gwc.example.org/",
          GWC_G1_DATABASE_ID: g1Id,
          GWC_SKIP_SMOKE: "1",
        },
      }),
    calls: () => readFileSync(join(dir, "calls"), "utf8"),
  };
}

const both = `echo '[{"name":"gwc-edge","uuid":"${id(1)}"},{"name":"gwc-edge-g1","uuid":"${id(2)}"}]'`;

test("a wrong G1 id stops deployment before either migration", (t) => {
  const { deploy, calls } = scratch(t, both);
  const wrong = deploy(id(3));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /gwc-edge-g1/);
  assert.doesNotMatch(calls(), /migrations|deploy/);
  const right = deploy(id(2));
  assert.equal(right.status, 0, right.stderr);
  assert.match(calls(), /migrations apply G1_DB/);
});

test("a G1 id with no gwc-edge-g1 database stops deployment before anything else", (t) => {
  const { deploy, calls } = scratch(t, `echo '[{"name":"gwc-edge","uuid":"${id(1)}"}]'`);
  const result = deploy(id(2));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gwc-edge-g1/);
  // Only the listing ran: no database created, nothing migrated or deployed.
  assert.equal(calls().trim(), "d1 list --json");
});

test("a failing database listing stops deployment before anything else", (t) => {
  const { deploy, calls } = scratch(t, "exit 1");
  const result = deploy(id(2));
  assert.notEqual(result.status, 0);
  assert.equal(calls().trim(), "d1 list --json");
});
