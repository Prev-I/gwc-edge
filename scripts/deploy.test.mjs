import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a wrong G1 id stops deployment before either migration", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gwc-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["wrangler.jsonc", "scripts/lib.sh", "scripts/deploy.sh", "scripts/render-config.mjs"]) {
    cpSync(new URL("../" + file, import.meta.url), join(dir, file));
  }
  const id = (n) => "00000000-0000-0000-0000-00000000000" + n;
  writeFileSync(join(dir, "wrangler"), `#!/bin/sh
echo "$@" >> calls
echo '[{"name":"gwc-edge","uuid":"${id(1)}"},{"name":"gwc-edge-g1","uuid":"${id(2)}"}]'
`, { mode: 0o755 });
  function deploy(n) {
    return spawnSync("bash", ["scripts/deploy.sh"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: dir + ":" + process.env.PATH,
        GWC_CANONICAL_URL: "http://gwc.example.org/",
        GWC_G1_DATABASE_ID: id(n),
        GWC_SKIP_SMOKE: "1",
      },
    });
  }
  const calls = () => readFileSync(join(dir, "calls"), "utf8");
  const wrong = deploy(3);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /gwc-edge-g1/);
  assert.doesNotMatch(calls(), /migrations|deploy/);
  const right = deploy(2);
  assert.equal(right.status, 0, right.stderr);
  assert.match(calls(), /migrations apply G1_DB/);
});
