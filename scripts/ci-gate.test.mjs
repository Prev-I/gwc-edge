// Tests for ci-gate.mjs, with the GitHub API mocked: `node --test scripts/*.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { API_UNAVAILABLE, compareVersions, decide, gate, listTags, parseRelease, workspaceVersion } from "./ci-gate.mjs";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = "refs/heads/main";
const TAG = "v1.2.3";
const sha = (n) => n.toString(16).padStart(40, "0");
const COMMIT = sha(0x1111);
const TAG_OBJECT = sha(0x3333);
const TIP = sha(0x4444);
const ROOT = sha(0x5555);
const OTHER = sha(0x6666);
const BRANCH = sha(0x7777);
const MERGE = sha(0x8888);

const cargo = (version = "1.2.3") => `[workspace]\nresolver = "3"\n\n[workspace.package]\nversion = "${version}"\nedition = "2024"\n`;
const file = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
let nextRunId = 1;
const ciRun = (over) => ({
  id: nextRunId++,
  head_sha: COMMIT,
  head_branch: TAG,
  event: "push",
  status: "completed",
  conclusion: "success",
  run_number: 7,
  run_attempt: 1,
  ...over,
});
const commit = (id, ...parents) => ({ sha: id, parents: parents.map((p) => ({ sha: p })) });

/** The API paths the gate may use. Anything else is a failed test. */
const path = {
  ref: (t) => `repos/o/r/git/ref/tags/${t}`,
  tagObject: (id) => `repos/o/r/git/tags/${id}`,
  tip: "repos/o/r/git/ref/heads/main",
  commits: (from) => `repos/o/r/commits?sha=${from}&per_page=100`,
  cargo: (id) => `repos/o/r/contents/Cargo.toml?ref=${id}`,
  runs: (id, n = 1) => `repos/o/r/actions/workflows/ci.yml/runs?head_sha=${id}&per_page=100&page=${n}`,
  tags: (n) => `repos/o/r/tags?per_page=100&page=${n}`,
};

/** `list` split into API pages of 100, with the empty page that ends an exact multiple. */
const pages = (list, route, set) => {
  for (let n = 1; n <= Math.floor(list.length / 100) + 1; n += 1) {
    set(route(n), list.slice((n - 1) * 100, n * 100));
  }
};

/** The API's runs pages: `total_count` and 100 runs a page, `total` replacing the true count. */
const runPages = (list, id, total, set) => {
  for (let n = 1; n <= Math.max(1, Math.ceil(Math.max(list.length, total ?? 0) / 100)); n += 1) {
    set(path.runs(id, n), { total_count: total ?? list.length, workflow_runs: list.slice((n - 1) * 100, n * 100) });
  }
};

/**
 * The repository as the API shows it, a Map of path to reply (null: 404). The
 * defaults are a valid release: annotated v1.2.3 on COMMIT, main's tip a child
 * of it, Cargo.toml saying 1.2.3, green CI from the tag's push, v1.2.3 the
 * only tag. Each option replaces one reply. `history` is main's commits in the
 * order the API lists them (newest first, merged branches between the first
 * parents); a commit list starts at the commit asked for, as the API's does.
 */
function world(o = {}) {
  const tag = o.tag ?? TAG;
  const id = o.commit ?? COMMIT;
  const routes = new Map();
  const set = (p, v) => routes.set(p, v);
  set(path.ref(tag), o.tagRef === undefined ? { ref: `refs/tags/${tag}`, object: { type: "tag", sha: TAG_OBJECT } } : o.tagRef);
  set(
    path.tagObject(TAG_OBJECT),
    o.tagObject === undefined ? { tag, object: { type: "commit", sha: id } } : o.tagObject,
  );
  const tip = o.tip ?? TIP;
  set(path.tip, o.tipRef === undefined ? { ref: "refs/heads/main", object: { type: "commit", sha: tip } } : o.tipRef);
  const history = o.history ?? [commit(TIP, COMMIT), commit(COMMIT, ROOT), commit(ROOT)];
  history.forEach((c, i) => c && set(path.commits(c.sha), history.slice(i, i + 100)));
  set(path.cargo(id), o.cargo === undefined ? file(cargo(tag.slice(1))) : o.cargo);
  runPages(o.runs ?? [ciRun({ head_branch: tag })], id, o.runsTotal, set);
  pages((o.tags ?? [tag]).map((name) => ({ name })), path.tags, set);
  return routes;
}

/** A fake `gh api` over `routes`, recording the paths asked for. */
const fakeApi = (routes, calls) => async (p) => {
  calls.push(p);
  const v = routes.get(p);
  if (v === undefined) throw new Error(`unexpected path ${p}`);
  if (v instanceof Error) throw v;
  return v;
};

const automatic = { event: "workflow_run", ref: MAIN, repo: "o/r", tag: TAG, trigger: { event: "push", sha: COMMIT, repo: "o/r" } };
const manual = { event: "workflow_dispatch", ref: MAIN, repo: "o/r", tag: TAG, rollback: false };

/** Run the gate; `inputs` replaces the workflow's own facts, `o` the repository's. */
async function run(o = {}, inputs = automatic) {
  const calls = [];
  const routes = o instanceof Map ? o : world(o);
  const result = await gate({ ...inputs, api: fakeApi(routes, calls) });
  return { ...result, calls };
}
const refused = (r, reason) => {
  assert.equal(r.deploy, false, r.reason);
  if (reason) assert.match(r.reason, reason);
};

// The deploying cases.

test("a valid release tag with green CI on its commit deploys that commit", async () => {
  const r = await run();
  assert.equal(r.deploy, true, r.reason);
  assert.deepEqual([r.tag, r.sha], [TAG, COMMIT]);
});

test("a run started by hand deploys the same", async () => {
  const r = await run({}, manual);
  assert.equal(r.deploy, true, r.reason);
  assert.equal(r.sha, COMMIT);
});

test("a CI run started by hand on the tag starts a deploy that goes ahead", async () => {
  const hand = { ...automatic, trigger: { event: "workflow_dispatch", sha: COMMIT, repo: "o/r" } };
  const r = await run({ runs: [ciRun({ event: "workflow_dispatch" })] }, hand);
  assert.equal(r.deploy, true, r.reason);
  assert.deepEqual([r.tag, r.sha], [TAG, COMMIT]);
});

// Where and how the workflow runs.

test("a run started by hand from a ref other than main refuses, before calling the API", async () => {
  for (const ref of ["refs/heads/feature", "refs/tags/v1.2.3", "refs/pull/1/merge", undefined]) {
    const r = await run({}, { ...manual, ref });
    refused(r, /only main's workflow deploys/);
    assert.deepEqual(r.calls, [], String(ref));
  }
});

test("events other than a CI run or a run started by hand refuse", async () => {
  for (const event of ["pull_request", "push", "schedule", "repository_dispatch", undefined]) {
    const r = await run({}, { ...manual, event });
    refused(r, /does not deploy/);
    assert.deepEqual(r.calls, [], String(event));
  }
});

test("a CI run of a pull_request event refuses, whatever its branch is called", async () => {
  for (const event of ["pull_request", "pull_request_target", "schedule", "merge_group", undefined]) {
    const r = await run({}, { ...automatic, trigger: { event, sha: COMMIT, repo: "o/r" } });
    refused(r, /does not deploy/);
    assert.deepEqual(r.calls, [], String(event));
  }
});

test("a CI run from another repository refuses", async () => {
  for (const repo of ["x/r", "O/R", undefined, ""]) {
    const r = await run({}, { ...automatic, trigger: { event: "push", sha: COMMIT, repo } });
    refused(r, /belongs to/);
    assert.deepEqual(r.calls, [], String(repo));
  }
});

test("a deploy that knows no repository refuses, even when the CI run names none either", async () => {
  for (const repo of [undefined, null, ""]) {
    const r = await run({}, { ...automatic, repo, trigger: { event: "push", sha: COMMIT, repo } });
    refused(r, /belongs to/);
    assert.deepEqual(r.calls, [], String(repo));
  }
});

// 1. The tag name.

test("a tag name outside vMAJOR.MINOR.PATCH refuses, before calling the API", async () => {
  const names = [
    "", undefined, null, "main", "1.2.3", "V1.2.3", "v1.2", "v1.2.3.4", "v1.2.3-rc.1", "v1.2.3+build",
    "v01.2.3", "v1.02.3", "v1.2.03", "v-1.2.3", "v1.2.x", "v1.2.3\n", " v1.2.3", "v1.2.3 ", "refs/tags/v1.2.3",
    "../v1.2.3", "v1.2.3/../x", "v1.2.3;id", "v٣.2.3",
  ];
  for (const tag of names) {
    for (const inputs of [automatic, manual]) {
      const r = await run({}, { ...inputs, tag });
      refused(r, /not a release tag name/);
      assert.deepEqual(r.calls, [], JSON.stringify(tag));
    }
  }
});

test("components are decimal numbers of any size", () => {
  assert.deepEqual(parseRelease("v0.0.0"), [0n, 0n, 0n]);
  assert.deepEqual(parseRelease("v10.200.30000000000000000000"), [10n, 200n, 30000000000000000000n]);
  assert.equal(parseRelease("v1.2"), null);
});

// 2. The tag object.

test("an absent or deleted tag refuses", async () => {
  refused(await run({ tagRef: null }), /does not exist/);
  refused(await run({ tagRef: null }, manual), /does not exist/);
});

test("a ref the API names differently refuses", async () => {
  refused(await run({ tagRef: { ref: "refs/tags/v1.2.30", object: { type: "tag", sha: TAG_OBJECT } } }), /does not exist/);
});

test("a lightweight tag refuses", async () => {
  const r = await run({ tagRef: { ref: `refs/tags/${TAG}`, object: { type: "commit", sha: COMMIT } } });
  refused(r, /not an annotated tag/);
  assert.equal(r.calls.includes(path.tagObject(COMMIT)), false);
});

test("an annotated tag whose own SHA is malformed refuses, before its object is asked for", async () => {
  for (const bad of ["main", "", "A".repeat(40), TAG_OBJECT.slice(1), undefined, null]) {
    const r = await run({ tagRef: { ref: `refs/tags/${TAG}`, object: { type: "tag", sha: bad } } });
    refused(r, /not an annotated tag/);
    assert.equal(r.calls.some((p) => p.includes("/git/tags/")), false, String(bad));
  }
});

test("a tag of a tag, of a tree or of a blob refuses", async () => {
  for (const type of ["tag", "tree", "blob"]) {
    const r = await run({ tagObject: { tag: TAG, object: { type, sha: COMMIT } } });
    refused(r, /not directly at a commit/);
    assert.equal(r.calls.some((p) => p.includes("/commits")), false, type);
  }
});

test("a tag object that names another tag refuses", async () => {
  refused(await run({ tagObject: { tag: "v1.2.4", object: { type: "commit", sha: COMMIT } } }), /does not name it/);
  refused(await run({ tagObject: null }), /does not name it/);
});

test("a tag on a malformed SHA refuses", async () => {
  for (const bad of ["main", "", "A".repeat(40), COMMIT.slice(1)]) {
    const r = await run({ tagObject: { tag: TAG, object: { type: "commit", sha: bad } } });
    refused(r, /not a commit SHA/);
  }
});

// 3. The commit of the CI run that started the deploy.

test("a tag whose commit differs from the CI run's refuses, a run started by hand has none to compare", async () => {
  refused(await run({}, { ...automatic, trigger: { event: "push", sha: OTHER, repo: "o/r" } }), /tested/);
  refused(await run({}, { ...automatic, trigger: { event: "push", sha: undefined, repo: "o/r" } }), /tested/);
  assert.equal((await run({}, manual)).deploy, true);
});

// 4. main's first-parent history.

test("a tag on an unmerged commit refuses", async () => {
  const r = await run({ history: [commit(TIP, ROOT), commit(ROOT)] });
  refused(r, /not on main's first-parent history/);
});

test("a tag on a merged branch's own commit refuses, one on the merge commit or its first parent deploys", async () => {
  // MERGE merges BRANCH into main: BRANCH is reachable from main, not on its first-parent path.
  const history = [commit(TIP, MERGE), commit(MERGE, COMMIT, BRANCH), commit(BRANCH, ROOT), commit(COMMIT, ROOT), commit(ROOT)];
  refused(await run({ history, commit: BRANCH, cargo: file(cargo()) }, { ...automatic, trigger: { event: "push", sha: BRANCH, repo: "o/r" } }), /not on main's first-parent/);
  refused(await run({ history, commit: BRANCH, cargo: file(cargo()), runs: [ciRun({ head_sha: BRANCH })] }, manual), /not on main's first-parent/);
  assert.equal((await run({ history })).deploy, true);
  const onMerge = { history, commit: MERGE, runs: [ciRun({ head_sha: MERGE })] };
  assert.equal((await run(onMerge, { ...automatic, trigger: { event: "push", sha: MERGE, repo: "o/r" } })).deploy, true);
});

// A first-parent chain of `n` commits, numbered from the tip, as listed: depth 0 is the tip.
const chain = (n) => Array.from({ length: n }, (_, i) => commit(sha(0x10000 + n - i), sha(0x10000 + n - i - 1)));

/** The requests for commit lists the gate made. */
const lists = (r) => r.calls.filter((p) => p.includes("/commits?"));

test("the walk lists commits from main's tip, and again from the first commit it has not read", async () => {
  const history = chain(1500);
  const at = (depth) => history[depth].sha;
  // Commit number 220 is on the third list: from the tip, then from 100 and from 200.
  const r = await run({ history, tip: at(0), commit: at(220), runs: [ciRun({ head_sha: at(220) })] }, manual);
  assert.equal(r.deploy, true, r.reason);
  assert.deepEqual(lists(r), [0, 100, 200].map((d) => path.commits(at(d))));
});

test("the walk counts first-parent steps: the 1,000th commit from the tip is the last one that counts", async () => {
  const history = chain(1500);
  const at = (depth) => history[depth].sha;
  const tip = at(0);
  let r = await run({ history, tip, commit: at(0), runs: [ciRun({ head_sha: at(0) })] }, manual);
  assert.equal(r.deploy, true, "the tip is step 1");
  r = await run({ history, tip, commit: at(999), runs: [ciRun({ head_sha: at(999) })] }, manual);
  assert.equal(r.deploy, true, r.reason);
  r = await run({ history, tip, commit: at(1000), runs: [ciRun({ head_sha: at(1000) })] }, manual);
  refused(r, /not on main's first-parent/);
  assert.equal(lists(r).length, 10);
});

// A first-parent chain of `n` merges, each followed in the listing by `side` commits of the branch it
// merged, so that a list of 100 holds 50 first parents when side is 1. `at(i)` is the commit at depth i.
const merges = (n, side = 1) => {
  const at = (i) => sha(0x20000 + i);
  const history = [];
  for (let i = 0; i < n; i += 1) {
    history.push(commit(at(i), at(i + 1), sha(0x30000 + i * 1000)));
    for (let k = 0; k < side; k += 1) history.push(commit(sha(0x30000 + i * 1000 + k)));
  }
  history.push(commit(at(n)));
  return { history, at };
};

test("branch commits listed between the first parents do not count as steps", async () => {
  // main's tip merges a branch of 1,000 commits: the tip's first parent, the second
  // step, is listed behind ten lists' worth of them, and the tag's commit is step 3.
  const FIRST = sha(0x9999);
  const side = Array.from({ length: 1000 }, (_, i) => commit(sha(0x40000 + i), sha(0x40000 + i + 1)));
  const history = [commit(TIP, FIRST, side[0].sha), ...side, commit(FIRST, COMMIT), commit(COMMIT, ROOT), commit(ROOT)];
  const r = await run({ history });
  assert.equal(r.deploy, true, r.reason);
  assert.deepEqual(lists(r), [TIP, FIRST].map(path.commits));
});

test("step 1,000 of a merge-heavy history deploys and step 1,001 refuses, as for a straight one", async () => {
  const { history, at } = merges(1100);
  const base = { history, tip: at(0) };
  let r = await run({ ...base, commit: at(999), runs: [ciRun({ head_sha: at(999) })] }, manual);
  assert.equal(r.deploy, true, r.reason);
  assert.equal(lists(r).length, 20, "50 first parents to a list of 100");
  r = await run({ ...base, commit: at(1000), runs: [ciRun({ head_sha: at(1000) })] }, manual);
  refused(r, /not on main's first-parent/);
});

test("a walk that needs more than 50 lists refuses, however few steps it takes", async () => {
  // 100 side commits behind every merge: each first parent is on a list of its own.
  const { history, at } = merges(60, 100);
  const base = { history, tip: at(0) };
  let r = await run({ ...base, commit: at(50), runs: [ciRun({ head_sha: at(50) })] }, manual);
  assert.equal(r.deploy, true, r.reason);
  assert.equal(lists(r).length, 50);
  r = await run({ ...base, commit: at(51), runs: [ciRun({ head_sha: at(51) })] }, manual);
  refused(r, /GitHub API unavailable: more than 50 requests/);
  assert.equal(lists(r).length, 50);
});

test("a history shorter than the walk ends it without asking for more", async () => {
  const r = await run({ history: [commit(TIP, ROOT), commit(ROOT)], commit: OTHER, runs: [ciRun({ head_sha: OTHER })] }, manual);
  refused(r, /not on main's first-parent/);
  assert.deepEqual(lists(r), [path.commits(TIP)]);
});

test("a commit list that does not hold the commit it was asked from refuses", async () => {
  const w = world();
  refused(await run(new Map(w).set(path.commits(TIP), [commit(ROOT)])), /does not hold it/);
  refused(await run(new Map(w).set(path.commits(TIP), [])), /does not hold it/);
});

test("main's tip is read from its exact ref, and nothing else will do", async () => {
  const tip = { ref: "refs/heads/main", object: { type: "commit", sha: TIP } };
  assert.equal((await run({ tipRef: tip })).deploy, true);
  for (const bad of [
    null,
    [tip],
    { ...tip, ref: "refs/heads/main2" },
    { ...tip, ref: "refs/tags/main" },
    { ...tip, ref: undefined },
    { ...tip, object: { type: "tag", sha: TIP } },
    { ...tip, object: { type: undefined, sha: TIP } },
    { ...tip, object: undefined },
    { ...tip, object: { type: "commit", sha: "main" } },
    { ...tip, object: { type: "commit", sha: "A".repeat(40) } },
    { ...tip, object: { type: "commit" } },
  ]) {
    refused(await run({ tipRef: bad }), /main's tip is unknown/);
  }
});

// 5. Cargo.toml.

test("a version mismatch refuses, whichever way", async () => {
  for (const version of ["1.2.2", "1.2.4", "1.2.30", "0.1.2.3", "v1.2.3"]) {
    refused(await run({ cargo: file(cargo(version)) }), /workspace version|can read/);
  }
});

test("a missing, unreadable or oversized Cargo.toml refuses", async () => {
  refused(await run({ cargo: null }), /can read/);
  refused(await run({ cargo: { type: "file", encoding: "none", content: "" } }), /can read/);
  refused(await run({ cargo: file("") }), /can read/);
});

test("the Cargo.toml reader takes one plain version key and nothing it does not recognise", () => {
  const ok = [
    ['[workspace.package]\nversion = "1.2.3"\n', "1.2.3"],
    ['[workspace]\nmembers = ["a"]\n\n[workspace.package]\nedition = "2024"\nversion="0.10.0" # release\n\n[workspace.dependencies]\nversion = "9.9.9"\n', "0.10.0"],
    ['[package]\nversion = "5.0.0"\n[workspace.package]\r\nversion = "1.2.3"\r\n', "1.2.3"],
    // Whole values on their lines, comments, blank lines and indentation are plain.
    ['[workspace.package]\n# the release\n\n  version = "1.2.3"\nauthors = ["a", "b # c"] # two\nmeta = { a = 1, b = [2, 3] }\nname = "a\\"b[{"\nlic = \'x"y\'\n', "1.2.3"],
    ['[workspace.package]\nedition = "2024" # the [2024] edition\'s "year\nversion = "1.2.3" # one { release\n', "1.2.3"],
  ];
  for (const [text, want] of ok) assert.equal(workspaceVersion(text), want, text);
  const bad = [
    ["", "empty"],
    ['[package]\nversion = "1.2.3"\n', "no workspace.package table"],
    ['[workspace.package]\nedition = "2024"\n', "no version key"],
    ['[workspace.package]\nversion.workspace = true\n', "inherited"],
    ['[workspace.package]\nversion = { workspace = true }\n', "inline table"],
    ["[workspace.package]\nversion = '1.2.3'\n", "single quotes"],
    ['[workspace.package]\nversion = "1.2.3-rc.1"\n', "pre-release"],
    ['[workspace.package]\nversion = "1.2"\n', "two components"],
    ['[workspace.package]\nversion = "01.2.3"\n', "leading zero"],
    ['[workspace.package]\nversion = "1.2.3" trailing\n', "trailing text"],
    ['[workspace.package]\nversion = "1.2.3"\nversion = "1.2.4"\n', "twice"],
    ['[workspace.package]\nversion = "1.2.3"\n[workspace.package]\nversion = "1.2.3"\n', "table twice"],
    ['[workspace.package]\nedition = "2024"\n[workspace.package]\nversion = "1.2.3"\n', "table twice, version once"],
    ['[workspace.package]\nversion = "1.2.3"\n  [workspace.package.extra]\nx = 1\n[ workspace.package ]\n', "a header it cannot read"],
    ['[workspace.package]\nversion = "1.2.3"\nnotes = """\n[x]\n"""\n', "multi-line string"],
    ["[workspace.package]\nversion = \"1.2.3\"\nnotes = '''\n[x]\n'''\n", "multi-line literal string"],
    ['[workspace.package]\nversion = "1.2.3"\nmembers = [\n  [1],\n]\n', "an array line that looks like a header"],
    ['[workspace]\nmembers = [\n]\nworkspace.package.version = "1.2.3"\n', "dotted key"],
    ['[[workspace.package]]\nversion = "1.2.3"\n', "array of tables"],
    ['[workspace.packages]\nversion = "1.2.3"\n', "another table"],
    // Inside the table, a line the reader cannot take whole refuses, whatever it hides.
    ['[workspace.package]\n"edition" = "2024"\nversion = "1.2.3"\n', "a key in double quotes"],
    ["[workspace.package]\n'edition' = \"2024\"\nversion = \"1.2.3\"\n", "a key in single quotes"],
    ['[workspace.package]\nmeta.a = 1\nversion = "1.2.3"\n', "a dotted key"],
    ['[workspace.package]\nedition\nversion = "1.2.3"\n', "a line that is no key"],
    ['[workspace.package]\n= 1\nversion = "1.2.3"\n', "no key"],
    ['[workspace.package]\nedition =\nversion = "1.2.3"\n', "no value"],
    ['[workspace.package]\nedition = # none\nversion = "1.2.3"\n', "no value before a comment"],
    ['[workspace.package]\nextra = {\nversion = "1.2.3"\n', "an inline table left open"],
    ['[workspace.package]\nextra = [\nversion = "1.2.3"\n', "an array left open"],
    ['[workspace.package]\nextra = { a = [1,\nversion = "1.2.3"\n', "a nested value left open"],
    ['[workspace.package]\nextra = "a\nversion = "1.2.3"\n', "a string left open"],
    ["[workspace.package]\nextra = 'a\nversion = \"1.2.3\"\n", "a literal string left open"],
    ['[workspace.package]\nextra = "a\\"\nversion = "1.2.3"\n', "a string whose closing quote is escaped"],
    ['[workspace.package]\nextra = [1]]\nversion = "1.2.3"\n', "a bracket closed twice"],
    ['[workspace.package]\nextra = {}}\nversion = "1.2.3"\n', "a brace closed twice"],
    ['[workspace.package]\nextra = ][\nversion = "1.2.3"\n', "brackets closed before they open"],
  ];
  for (const [text, why] of bad) assert.equal(workspaceVersion(text), null, why);
  assert.equal(workspaceVersion(undefined), null);
});

test("a multi-line string anywhere in Cargo.toml refuses, since its lines may look like headers", () => {
  const text = '[other]\nnotes = """\n[x]\n"""\n[workspace.package]\nversion = "1.2.3"\n';
  assert.equal(workspaceVersion(text), null);
  assert.equal(workspaceVersion(text.replaceAll('"""', "'''")), null);
  // The same lines with the string on one line are read.
  assert.equal(workspaceVersion('[other]\nnotes = "x"\n[x]\n[workspace.package]\nversion = "1.2.3"\n'), "1.2.3");
});

test("a version hidden from a line reader by TOML syntax is not read", async () => {
  // The workspace version is 1.2.4: the quoted key is `version`, and the inline table opened
  // before the other version key goes on over lines. A reader that tracks only table headers
  // returns 1.2.3 and approves a tag of that name.
  const hidden = "[workspace.package]\n'version' = \"1.2.4\"\nextra = {\nversion = \"1.2.3\"\n}\n";
  assert.equal(workspaceVersion(hidden), null);
  refused(await run({ cargo: file(hidden) }), /can read/);
});

// 6. CI on that exact commit.

test("CI that is missing, queued, running, failed or cancelled refuses at once", async () => {
  refused(await run({ runs: [] }), /no CI run/);
  for (const over of [
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "timed_out" },
    { conclusion: "skipped" },
    { conclusion: null },
    { status: "in_progress", conclusion: null },
    { status: "queued", conclusion: null },
    { status: "waiting", conclusion: null },
    { status: "in_progress", conclusion: "success" },
  ]) {
    const r = await run({ runs: [ciRun(over)] });
    refused(r, /CI on/);
  }
});

test("the runs listed are those of the commit, with no branch or event filter", async () => {
  const r = await run();
  const asked = r.calls.filter((p) => p.includes("/actions/"));
  assert.deepEqual(asked, [path.runs(COMMIT, 1)]);
});

test("every page of the runs is read, and the run that decides may be on any of them", async () => {
  const noise = (n, from = 100) => Array.from({ length: n }, (_, i) => ciRun({ event: "pull_request", head_branch: "feature", run_number: from + i }));
  const pagesAsked = (r) => r.calls.filter((p) => p.includes("/actions/"));
  // The green run is on page 3, behind 200 runs of pull requests.
  let r = await run({ runs: [...noise(200), ciRun({ run_number: 7 })] });
  assert.equal(r.deploy, true, r.reason);
  assert.deepEqual(pagesAsked(r), [1, 2, 3].map((n) => path.runs(COMMIT, n)));
  // The green run on page 1 is not the latest: the failure is on page 2.
  r = await run({ runs: [ciRun({ run_number: 7 }), ...noise(99), ciRun({ run_number: 9, conclusion: "failure" })] });
  refused(r, /concluded failure/);
  assert.equal(pagesAsked(r).length, 2);
  // 1,000 runs, 10 pages, is the most the API lists.
  r = await run({ runs: [...noise(999), ciRun({ run_number: 7 })] });
  assert.equal(r.deploy, true, r.reason);
  assert.equal(pagesAsked(r).length, 10);
});

test("runs the API will not list in full refuse", async () => {
  const some = [ciRun()];
  // More than 1,000 match: the API lists no more, so the gate cannot know it has the latest.
  const r = await run({ runs: some, runsTotal: 1001 });
  refused(r, /1001 CI runs/);
  assert.equal(r.calls.filter((p) => p.includes("/actions/")).length, 1);
  // The pages end before the total, or hold more than it: the list changed, or the reply is wrong.
  refused(await run({ runs: Array.from({ length: 150 }, () => ciRun()), runsTotal: 230 }), /ends at 150 of 230/);
  refused(await run({ runs: Array.from({ length: 150 }, () => ciRun()), runsTotal: 120 }), /read 150 CI runs of 120/);
  refused(await run({ runs: [], runsTotal: 3 }), /ends at 0 of 3/);
  // A run read twice stands in for one the pages missed: the list moved between reads.
  {
    const list = Array.from({ length: 200 }, (_, i) => ciRun({ event: "pull_request", head_branch: "feature", run_number: 100 + i }));
    const w2 = world({ runs: list });
    w2.set(path.runs(COMMIT, 2), { total_count: 200, workflow_runs: [list[99], ...list.slice(101, 200)] });
    refused(await run(w2), /read 199 distinct CI runs of 200/);
    const w3 = world({ runs: list });
    w3.set(path.runs(COMMIT, 2), { total_count: 201, workflow_runs: list.slice(100, 200) });
    refused(await run(w3), /count changed from 200 to 201/);
  }
  // A run without a usable id cannot be told apart from another.
  for (const id of [undefined, null, 0, -1, 1.5, "3"]) {
    refused(await run({ runs: [ciRun({ id })] }), /no valid id/);
  }
  // No runs at all is an answer, and refuses by its own reason.
  refused(await run({ runs: [] }), /no CI run/);
  // A total that is not a count.
  const w = world();
  for (const total_count of [undefined, null, "1", -1, 1.5, NaN, Infinity, 2 ** 53, true]) {
    refused(await run(new Map(w).set(path.runs(COMMIT, 1), { total_count, workflow_runs: some })), /the CI run count is/);
  }
});

test("CI on the tag, on main, or started by hand on either counts", async () => {
  const counted = [
    ciRun({ head_branch: TAG, event: "push" }),
    ciRun({ head_branch: TAG, event: "workflow_dispatch" }),
    ciRun({ head_branch: "main", event: "push" }),
    ciRun({ head_branch: "main", event: "workflow_dispatch" }),
  ];
  for (const one of counted) {
    const r = await run({ runs: [one] });
    assert.equal(r.deploy, true, JSON.stringify(one));
  }
});

test("CI of a pull request, of another branch or tag, or of another commit does not count", async () => {
  // A run started by hand on a branch named like the tag is not told from one on the tag, and
  // need not be: it is on the tag's commit, so it ran the same workflow on the same code.
  for (const other of [
    ciRun({ head_branch: TAG, event: "pull_request" }),
    ciRun({ head_branch: "v1.2.4", event: "push" }),
    ciRun({ head_branch: "v1.2.4", event: "workflow_dispatch" }),
    ciRun({ head_branch: "feature", event: "workflow_dispatch" }),
    ciRun({ head_branch: "feature", event: "pull_request" }),
    ciRun({ head_branch: "main", event: "pull_request" }),
    ciRun({ head_branch: "main", event: "schedule" }),
    ciRun({ head_branch: "main", event: "merge_group" }),
    ciRun({ head_sha: OTHER }),
  ]) {
    refused(await run({ runs: [other] }), /no CI run/);
  }
});

test("the latest run decides: a failed re-run beats an earlier success, a later success a failure", async () => {
  refused(await run({ runs: [ciRun({ run_number: 7, run_attempt: 1 }), ciRun({ run_number: 7, run_attempt: 2, conclusion: "failure" })] }), /concluded failure/);
  assert.equal(
    (await run({ runs: [ciRun({ run_number: 7, run_attempt: 1, conclusion: "failure" }), ciRun({ run_number: 7, run_attempt: 2 })] })).deploy,
    true,
  );
  // Across the tag's run and main's: the highest run number counts.
  refused(await run({ runs: [ciRun({ run_number: 7 }), ciRun({ run_number: 8, head_branch: "main", conclusion: "failure" })] }), /concluded failure/);
  assert.equal(
    (await run({ runs: [ciRun({ run_number: 7, head_branch: "main", conclusion: "failure" }), ciRun({ run_number: 8 })] })).deploy,
    true,
  );
  // Listed in any order.
  refused(await run({ runs: [ciRun({ run_number: 8, conclusion: "failure" }), ciRun({ run_number: 7 })] }), /concluded failure/);
});

test("a higher attempt of an older run does not beat a newer run", async () => {
  const older = ciRun({ run_number: 7, run_attempt: 3 });
  const newer = ciRun({ run_number: 8, run_attempt: 1, conclusion: "failure" });
  refused(await run({ runs: [older, newer] }), /concluded failure/);
  refused(await run({ runs: [newer, older] }), /concluded failure/);
  const newerGreen = ciRun({ run_number: 8, run_attempt: 1 });
  const olderFailed = ciRun({ run_number: 7, run_attempt: 3, conclusion: "failure" });
  assert.equal((await run({ runs: [olderFailed, newerGreen] })).deploy, true);
  assert.equal((await run({ runs: [newerGreen, olderFailed] })).deploy, true);
});

test("the latest run decides across a push and a run started by hand", async () => {
  const push = (over) => ciRun({ event: "push", ...over });
  const hand = (over) => ciRun({ event: "workflow_dispatch", ...over });
  refused(await run({ runs: [push({ run_number: 7 }), hand({ run_number: 8, conclusion: "failure" })] }), /concluded failure/);
  refused(await run({ runs: [hand({ run_number: 7 }), push({ run_number: 8, conclusion: "failure" })] }), /concluded failure/);
  refused(await run({ runs: [hand({ run_number: 8, conclusion: "failure" }), push({ run_number: 7 })] }), /concluded failure/);
  assert.equal((await run({ runs: [push({ run_number: 7, conclusion: "failure" }), hand({ run_number: 8 })] })).deploy, true);
  assert.equal((await run({ runs: [hand({ run_number: 7, conclusion: "failure" }), push({ run_number: 8 })] })).deploy, true);
});

test("a counted run with no valid run number and attempt refuses, whatever the others say", async () => {
  const green = ciRun({ run_number: 7 });
  for (const bad of [
    { run_number: undefined },
    { run_number: null },
    { run_number: "8" },
    { run_number: 0 },
    { run_number: -1 },
    { run_number: 1.5 },
    { run_number: NaN },
    { run_number: 2 ** 53 },
    { run_attempt: undefined },
    { run_attempt: null },
    { run_attempt: "1" },
    { run_attempt: 0 },
    { run_attempt: -2 },
    { run_attempt: 1.5 },
    { run_attempt: Infinity },
  ]) {
    // A failed run that is the latest unless its number is wrong, and a lone green run.
    refused(await run({ runs: [green, ciRun({ conclusion: "failure", ...bad })] }), /run number and attempt/);
    refused(await run({ runs: [ciRun(bad)] }), /run number and attempt/);
  }
  // A run that does not count is not asked for its numbers.
  const other = ciRun({ event: "pull_request", run_number: undefined, run_attempt: undefined });
  assert.equal((await run({ runs: [green, other] })).deploy, true);
});

test("two counted runs with the same number and attempt but other results refuse", async () => {
  refused(await run({ runs: [ciRun(), ciRun({ conclusion: "failure" })] }), /conflicting/);
  refused(await run({ runs: [ciRun({ conclusion: "failure" }), ciRun()] }), /conflicting/);
  refused(await run({ runs: [ciRun(), ciRun({ status: "in_progress", conclusion: null })] }), /conflicting/);
  refused(await run({ runs: [ciRun(), ciRun({ status: "queued" })] }), /conflicting/);
  // Two runs with the same number, attempt and result do not conflict, and a tie below the latest does not matter.
  assert.equal((await run({ runs: [ciRun(), ciRun()] })).deploy, true);
  const tie = [ciRun({ run_number: 6 }), ciRun({ run_number: 6, conclusion: "failure" })];
  assert.equal((await run({ runs: [...tie, ciRun({ run_number: 8 })] })).deploy, true);
});

// 7. The highest release tag.

test("v1.10.0 is higher than v1.9.9, and the other way round refuses", async () => {
  const both = ["v1.9.9", "v1.10.0"];
  assert.equal((await run({ tag: "v1.10.0", tags: both }, { ...automatic, tag: "v1.10.0" })).deploy, true);
  const r = await run({ tag: "v1.9.9", tags: both }, { ...automatic, tag: "v1.9.9" });
  refused(r, /v1\.10\.0 is a higher release tag/);
});

test("components compare as numbers, however long", () => {
  const v = parseRelease;
  assert.ok(compareVersions(v("v1.10.0"), v("v1.9.9")) > 0);
  assert.ok(compareVersions(v("v2.0.0"), v("v1.99.99")) > 0);
  assert.ok(compareVersions(v("v0.0.10"), v("v0.0.9")) > 0);
  assert.ok(compareVersions(v("v0.0.9007199254740993"), v("v0.0.9007199254740992")) > 0);
  assert.equal(compareVersions(v("v1.2.3"), v("v1.2.3")), 0);
});

test("a higher tag on a later page of the tag list refuses, and every page is read", async () => {
  const many = Array.from({ length: 230 }, (_, i) => `v0.${i}.0`);
  const tags = [TAG, ...many.slice(0, 100), ...many.slice(100), "v1.2.4"];
  const r = await run({ tags });
  refused(r, /v1\.2\.4 is a higher release tag/);
  assert.deepEqual(r.calls.filter((p) => p.includes("/tags?")), [1, 2, 3].map(path.tags));
  // Without it, the same list lets the tag deploy.
  assert.equal((await run({ tags: tags.slice(0, -1) })).deploy, true);
});

test("tag names outside the release grammar do not count", async () => {
  const tags = [TAG, "v9.9.9-rc.1", "v10", "latest", "v01.0.0", "v2.0.0.0", "nightly-2026", "V9.0.0"];
  assert.equal((await run({ tags })).deploy, true);
});

test("an older tag refuses without rollback, automatic or by hand", async () => {
  const tags = [TAG, "v1.2.4"];
  refused(await run({ tags }), /higher release tag/);
  refused(await run({ tags }, manual), /higher release tag/);
  refused(await run({ tags }, { ...manual, rollback: "true" }), /higher release tag/);
});

test("a rollback started by hand deploys an older tag, the CI run's own flag cannot", async () => {
  const tags = [TAG, "v1.2.4"];
  const r = await run({ tags }, { ...manual, rollback: true });
  assert.equal(r.deploy, true, r.reason);
  assert.match(r.reason, /rollback/);
  refused(await run({ tags }, { ...automatic, rollback: true }), /higher release tag/);
  // The highest tag deploys the same with the flag set, and says nothing of rollback.
  const same = await run({}, { ...manual, rollback: true });
  assert.equal(same.deploy, true);
  assert.doesNotMatch(same.reason, /rollback/);
});

test("a historical tag deployed by hand needs rollback, and then the same conditions", async () => {
  const old = { tag: "v0.6.1", commit: ROOT, history: [commit(TIP, COMMIT), commit(COMMIT, ROOT), commit(ROOT)], tags: ["v0.6.1", "v0.7.0"], runs: [ciRun({ head_sha: ROOT, head_branch: "main" })] };
  const inputs = { ...manual, tag: "v0.6.1" };
  refused(await run(old, inputs), /higher release tag/);
  const r = await run(old, { ...inputs, rollback: true });
  assert.equal(r.deploy, true, r.reason);
  assert.deepEqual([r.tag, r.sha], ["v0.6.1", ROOT]);
  refused(await run({ ...old, runs: [] }, { ...inputs, rollback: true }), /no CI run/);
  refused(await run({ ...old, cargo: file(cargo("0.6.0")) }, { ...inputs, rollback: true }), /workspace version/);
});

test("a tag the tag list does not show refuses", async () => {
  refused(await run({ tags: ["v1.0.0"] }), /missing from the tag list/);
  refused(await run({ tags: [] }), /missing from the tag list/);
});

// The API.

test("an API failure at any step refuses (fail closed)", async () => {
  const w = world();
  // Every request the gate makes for a valid release, each failing in turn.
  const asked = [...new Set((await run(w)).calls)];
  assert.deepEqual(asked, [
    path.ref(TAG),
    path.tagObject(TAG_OBJECT),
    path.tip,
    path.commits(TIP),
    path.cargo(COMMIT),
    path.runs(COMMIT, 1),
    path.tags(1),
  ]);
  for (const p of asked) {
    const r = await run(new Map(w).set(p, new Error("HTTP 502")));
    refused(r, /GitHub API unavailable/);
  }
});

test("a reply of the wrong shape refuses", async () => {
  refused(await run({ tip: "main" }), /GitHub API unavailable/);
  refused(await run({ history: [commit(TIP, COMMIT)].concat(null) }), /GitHub API unavailable/);
  const w = world();
  for (const [p, bad] of [
    [path.runs(COMMIT, 1), {}],
    [path.tags(1), { name: TAG }],
    [path.commits(TIP), {}],
    [path.tip, null],
  ]) {
    refused(await run(new Map(w).set(p, bad)), /GitHub API unavailable/);
  }
  for (const workflow_runs of [undefined, null, {}, "x", 1]) {
    refused(await run(new Map(w).set(path.runs(COMMIT, 1), { total_count: 1, workflow_runs })), /the CI run list is not a list/);
  }
});

test("a runaway tag list is capped, and one of 10,000 tags or more refuses", async () => {
  const routes = world();
  const full = Array.from({ length: 100 }, (_, i) => ({ name: `v0.0.${i}` }));
  for (let n = 1; n <= 101; n += 1) routes.set(path.tags(n), full);
  const r = await run(routes);
  refused(r, /10000 tags or more/);
  assert.equal(r.calls.filter((p) => p.includes("/tags?")).length, 100);
});

test("decide asks for what it lacks and never decides from a missing fact", () => {
  assert.deepEqual(decide(automatic), { need: "tagRef" });
  assert.deepEqual(decide({ ...automatic, tagRef: { ref: `refs/tags/${TAG}`, object: { type: "tag", sha: TAG_OBJECT } } }), { need: "tagObject" });
  const known = { ...automatic, tagRef: { ref: `refs/tags/${TAG}`, object: { type: "tag", sha: TAG_OBJECT } }, tagObject: { tag: TAG, object: { type: "commit", sha: COMMIT } } };
  assert.deepEqual(decide(known), { need: "history" });
  assert.deepEqual(decide({ ...known, history: true }), { need: "cargoToml" });
  assert.deepEqual(decide({ ...known, history: true, cargoToml: cargo() }), { need: "runs" });
  assert.deepEqual(decide({ ...known, history: true, cargoToml: cargo(), runs: [ciRun()] }), { need: "tags" });
  const all = decide({ ...known, history: true, cargoToml: cargo(), runs: [ciRun()], tags: [TAG] });
  assert.deepEqual([all.deploy, all.sha, all.tag], [true, COMMIT, TAG]);
});

test("only a refusal caused by the API starts with API_UNAVAILABLE, so a caller can tell it from a verdict on the tag", async () => {
  const down = await run(new Map(world()).set(path.tip, new Error("HTTP 502")));
  assert.ok(down.reason.startsWith(`${API_UNAVAILABLE}: `), down.reason);
  for (const r of [await run({ tagRef: null }), await run({ runs: [ciRun({ conclusion: "failure" })] }), await run({ cargo: file(cargo("9.9.9")) })]) {
    refused(r);
    assert.ok(!r.reason.startsWith(API_UNAVAILABLE), r.reason);
  }
});

test("listTags reads every page of the tag list, until a short one", async () => {
  const names = Array.from({ length: 205 }, (_, i) => `v0.0.${i}`);
  const routes = new Map();
  pages(names.map((name) => ({ name })), path.tags, (p, v) => routes.set(p, v));
  const calls = [];
  assert.deepEqual(await listTags("o/r", fakeApi(routes, calls)), names);
  assert.deepEqual(calls, [path.tags(1), path.tags(2), path.tags(3)]);
  await assert.rejects(listTags("o/r", async () => ({})), /not a list/);
});

// The CLI as the workflow runs it, with a fake `gh` first on PATH.

function cli({ routes = world(), env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ci-gate-"));
  const table = join(dir, "routes.json");
  writeFileSync(table, JSON.stringify(Object.fromEntries(routes)));
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const routes = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(table)}, "utf8"));
const p = process.argv[3];
if (!(p in routes)) { console.error("unexpected path " + p); process.exit(1); }
if (routes[p] === null) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
if (routes[p].__fail) { console.error("gh: Bad Gateway (HTTP 502)"); process.exit(1); }
console.log(JSON.stringify(routes[p]));
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const output = join(dir, "output");
  writeFileSync(output, "");
  let status = 0;
  let stdout = "";
  try {
    stdout = execFileSync(process.execPath, [new URL("./ci-gate.mjs", import.meta.url).pathname], {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_EVENT_NAME: "workflow_run",
        GITHUB_REF: MAIN,
        GITHUB_REPOSITORY: "o/r",
        TAG,
        RUN_EVENT: "push",
        RUN_SHA: COMMIT,
        RUN_REPO: "o/r",
        GITHUB_OUTPUT: output,
        ...env,
      },
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (e) {
    status = e.status;
    stdout = e.stdout;
  }
  return { status, output: readFileSync(output, "utf8"), stdout };
}

test("the CLI deploys, or refuses, with the right exit code and output", () => {
  const ok = cli();
  assert.deepEqual([ok.status, ok.output], [0, `deploy=true\nsha=${COMMIT}\ntag=${TAG}\n`]);

  const lower = cli({ routes: world({ tags: [TAG, "v1.2.4"] }) });
  assert.deepEqual([lower.status, lower.output], [1, "deploy=false\n"]);
  assert.match(lower.stdout, /^::error::Not deployed: v1\.2\.4 is a higher release tag/);

  const rollback = cli({ routes: world({ tags: [TAG, "v1.2.4"] }), env: { GITHUB_EVENT_NAME: "workflow_dispatch", ROLLBACK: "true", RUN_EVENT: "", RUN_SHA: "", RUN_REPO: "" } });
  assert.deepEqual([rollback.status, rollback.output], [0, `deploy=true\nsha=${COMMIT}\ntag=${TAG}\n`]);

  const hand = cli({ env: { GITHUB_EVENT_NAME: "workflow_dispatch", ROLLBACK: "false" } });
  assert.equal(hand.status, 0);
  assert.equal(cli({ env: { RUN_SHA: OTHER } }).status, 1);
  assert.equal(cli({ env: { TAG: "" } }).status, 1);
  assert.equal(cli({ env: { GITHUB_REF: "refs/heads/feature" } }).status, 1);
});

test("the CLI treats a 404 as a missing tag and any other failure as an unavailable API", () => {
  const gone = cli({ routes: world({ tagRef: null }) });
  assert.deepEqual([gone.status, gone.output], [1, "deploy=false\n"]);
  assert.match(gone.stdout, /does not exist/);
  const routes = world();
  routes.set(path.tip, { __fail: true });
  const down = cli({ routes });
  assert.deepEqual([down.status, down.output], [1, "deploy=false\n"]);
  assert.match(down.stdout, /GitHub API unavailable/);
  // The annotation is one line, so that the HTTP status of the failure shows in it.
  assert.match(down.stdout.split("\n")[0], /^::error::Not deployed: GitHub API unavailable: .*HTTP 502/);
  assert.equal(down.stdout.trim().split("\n").length, 1);
  // A fake gh that knows no path at all.
  assert.equal(cli({ routes: new Map() }).status, 1);
});

test("the CLI refuses a lower tag started by hand unless rollback is exactly true", () => {
  const routes = world({ tags: [TAG, "v1.2.4"] });
  const hand = { GITHUB_EVENT_NAME: "workflow_dispatch", RUN_EVENT: "", RUN_SHA: "", RUN_REPO: "" };
  for (const ROLLBACK of ["false", "", "TRUE", "True", "1", "yes", " true", "true "]) {
    const r = cli({ routes, env: { ...hand, ROLLBACK } });
    assert.deepEqual([r.status, r.output], [1, "deploy=false\n"], JSON.stringify(ROLLBACK));
  }
  const unset = cli({ routes, env: hand });
  assert.deepEqual([unset.status, unset.output], [1, "deploy=false\n"]);
  assert.equal(cli({ routes, env: { ...hand, ROLLBACK: "true" } }).status, 0);
});

test("the CLI reads a reply of several MiB, as a page of 100 CI runs can be", () => {
  const routes = world();
  const padding = "x".repeat(3 * 1024 * 1024);
  routes.set(path.runs(COMMIT, 1), { total_count: 1, workflow_runs: [{ ...ciRun(), padding }] });
  const r = cli({ routes });
  assert.deepEqual([r.status, r.output], [0, `deploy=true\nsha=${COMMIT}\ntag=${TAG}\n`]);
});
