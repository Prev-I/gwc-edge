#!/usr/bin/env node
// The deploy workflow's gate (ADR-0029): deploy only an annotated release tag
// on main's first-parent history, whose version matches Cargo.toml, with CI
// green on that exact commit, and the highest release tag unless a rollback is
// asked for by hand. Missing evidence or an API failure refuses (fail closed).
//
//   node gate/scripts/ci-gate.mjs     (in the deploy workflow, from a checkout
//                                      of the workflow's own commit, main's)
//
// Env: TAG                the tag to deploy: the CI run's head_branch for an
//                         automatic run, the `tag` input for one started by hand
//      ROLLBACK           "true" lets a run started by hand deploy a lower tag
//      RUN_EVENT, RUN_SHA, RUN_REPO
//                         the CI run that triggered an automatic run: its event,
//                         head_sha and head_repository.full_name
//      GITHUB_EVENT_NAME  workflow_run or workflow_dispatch
//      GITHUB_REF         the workflow's ref (refs/heads/main for a deploy)
//      GITHUB_REPOSITORY  owner/repo
//      GH_TOKEN           read access to contents and actions
//      GITHUB_OUTPUT      where `deploy=true|false`, and for true `sha=<commit>`
//                         and `tag=<tag>`, are written
//
// Exit 0 with deploy=true: deploy that commit. Exit 1: refused.
import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The CI workflow whose success is required. */
export const CI_WORKFLOW = "ci.yml";

/** The CI run events that count: a push, or a run started by hand. */
export const COUNTED_EVENTS = ["push", "workflow_dispatch"];

/** How far down main's first-parent history a release commit may be. */
export const WALK_LIMIT = 1000;
const PAGE = 100;
/** A hard stop for the tag list, so a runaway listing fails instead of looping. */
const MAX_TAG_PAGES = 100;

const SHA = /^[0-9a-f]{40}$/;
// Decimal components without leading zeroes (ADR-0029, condition 1).
const RELEASE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** [major, minor, patch] as BigInt, or null when `name` is not a release tag. */
export function parseRelease(name) {
  const m = RELEASE.exec(typeof name === "string" ? name : "");
  return m ? [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])] : null;
}

/** Exact numeric comparison, component by component: negative, zero or positive. */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * `[workspace.package] version` of a Cargo.toml (ADR-0029, condition 5), or
 * null. Narrow on purpose: it takes only a plain `version = "X.Y.Z"` line in
 * the one `[workspace.package]` table and returns null on anything else it does
 * not recognise (multi-line strings, a header it cannot read, a second table or
 * key, an inherited or inline version, a pre-release).
 */
export function workspaceVersion(text) {
  if (typeof text !== "string" || /"""|'''/.test(text)) return null;
  let inTable = false;
  let tables = 0;
  let version = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const header = /^\[([A-Za-z0-9_.-]+)\]\s*(?:#.*)?$/.exec(line);
      if (!header) return null;
      inTable = header[1] === "workspace.package";
      if (inTable) tables += 1;
      continue;
    }
    if (!inTable || !/^\s*"?version\b/.test(line)) continue;
    const m = /^version\s*=\s*"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))"\s*(?:#.*)?$/.exec(line);
    if (!m || version !== null) return null;
    version = m[1];
  }
  return tables === 1 ? version : null;
}

/**
 * Follow first parents from `tip` through `parents` (sha -> first parent, or
 * null for a root) and say whether `target` is on that path, within `limit`
 * commits. A commit that is not in `parents` ends the walk.
 */
export function onFirstParentPath(tip, parents, target, limit = WALK_LIMIT) {
  let at = tip;
  for (let seen = 0; seen < limit && at; seen += 1) {
    if (at === target) return true;
    at = parents.get(at);
  }
  return false;
}

const refuse = (reason) => ({ deploy: false, reason });
const need = (fact) => ({ need: fact });

/**
 * Decide from the facts gathered so far (ADR-0029). A fact still `undefined`
 * is asked for: the result is `{ need: <name> }`, and `gate` fetches it and
 * decides again. A fact that is `null` is known to be absent. The result is
 * `{ deploy: true, sha, tag, reason }` or `{ deploy: false, reason }`.
 *
 * Facts: event, ref, repo, tag, rollback; trigger { event, sha, repo } for an
 * automatic run; then, as the conditions ask for them, tagRef, tagObject
 * (condition 2), history (4), cargoToml (5), runs (6) and tags (7).
 */
export function decide(f) {
  // Where and how the workflow runs.
  if (f.event === "workflow_run") {
    const t = f.trigger ?? {};
    if (!COUNTED_EVENTS.includes(t.event)) {
      return refuse(`a CI run of a ${t.event} event does not deploy`);
    }
    if (!f.repo || t.repo !== f.repo) {
      return refuse(`the CI run belongs to ${t.repo}, not to ${f.repo}`);
    }
  } else if (f.event !== "workflow_dispatch") {
    return refuse(`a ${f.event} event does not deploy`);
  }
  if (f.ref !== "refs/heads/main") return refuse(`only main's workflow deploys, not ${f.ref}`);

  // 1. A canonical release tag name.
  const version = parseRelease(f.tag);
  if (!version) return refuse(`${JSON.stringify(f.tag)} is not a release tag name (vMAJOR.MINOR.PATCH)`);
  const tag = f.tag;

  // 2. The tag exists, is annotated, and points directly at a commit.
  if (f.tagRef === undefined) return need("tagRef");
  if (f.tagRef === null || f.tagRef.ref !== `refs/tags/${tag}`) return refuse(`tag ${tag} does not exist`);
  if (f.tagRef.object?.type !== "tag" || !SHA.test(f.tagRef.object.sha ?? "")) {
    return refuse(`tag ${tag} is not an annotated tag`);
  }
  if (f.tagObject === undefined) return need("tagObject");
  if (f.tagObject === null || f.tagObject.tag !== tag) {
    return refuse(`tag ${tag}: the tag object does not name it`);
  }
  if (f.tagObject.object?.type !== "commit") {
    return refuse(`tag ${tag} points at a ${f.tagObject.object?.type}, not directly at a commit`);
  }
  const sha = f.tagObject.object.sha;
  if (!SHA.test(sha ?? "")) return refuse(`tag ${tag} points at ${sha}, not a commit SHA`);

  // 3. An automatic run deploys the commit of the CI run that triggered it.
  if (f.event === "workflow_run" && f.trigger.sha !== sha) {
    return refuse(`tag ${tag} is on ${sha}, but the CI run that started this deploy tested ${f.trigger.sha}`);
  }

  // 4. On main's first-parent history, within WALK_LIMIT commits of its tip.
  if (f.history === undefined) return need("history");
  if (f.history !== true) {
    return refuse(`${sha} is not on main's first-parent history (the last ${WALK_LIMIT} commits)`);
  }

  // 5. The workspace version at that commit is the tag's.
  if (f.cargoToml === undefined) return need("cargoToml");
  const declared = workspaceVersion(f.cargoToml);
  if (declared === null) return refuse(`Cargo.toml at ${sha} has no [workspace.package] version this gate can read`);
  if (declared !== tag.slice(1)) {
    return refuse(`tag ${tag} is on a commit whose workspace version is ${declared}`);
  }

  // 6. CI passed on that exact commit. The latest counted run decides, and the
  // gate never waits for one.
  if (f.runs === undefined) return need("runs");
  const counted = f.runs.filter(
    (r) =>
      r.head_sha === sha &&
      COUNTED_EVENTS.includes(r.event) &&
      (r.head_branch === "main" || r.head_branch === tag),
  );
  if (counted.length === 0) return refuse(`no CI run on main or on ${tag} for ${sha}`);
  const latest = counted.reduce((a, b) =>
    b.run_number > a.run_number || (b.run_number === a.run_number && b.run_attempt > a.run_attempt)
      ? b
      : a,
  );
  if (latest.status !== "completed") return refuse(`CI on ${sha} is still ${latest.status}`);
  if (latest.conclusion !== "success") return refuse(`CI on ${sha} concluded ${latest.conclusion}`);

  // 7. The highest release tag, unless a run started by hand asks for a rollback.
  if (f.tags === undefined) return need("tags");
  if (!f.tags.includes(tag)) return refuse(`tag ${tag} is missing from the tag list`);
  const highest = f.tags
    .map((name) => ({ name, v: parseRelease(name) }))
    .filter((t) => t.v)
    .reduce((a, b) => (compareVersions(b.v, a.v) > 0 ? b : a));
  const lower = compareVersions(version, highest.v) < 0;
  const rollback = f.event === "workflow_dispatch" && f.rollback === true;
  if (lower && !rollback) {
    return refuse(`${highest.name} is a higher release tag than ${tag}; a rollback needs a run started by hand with rollback`);
  }

  return {
    deploy: true,
    sha,
    tag,
    reason: `${tag} (${sha}) passed CI run ${latest.run_number}${lower ? ", deployed as a rollback" : ""}`,
  };
}

/**
 * How each fact is fetched, with `api(path)` (GitHub REST, parsed JSON, null
 * for a 404). `f` holds the facts known so far.
 */
const FETCH = {
  tagRef: (f, api) => api(`repos/${f.repo}/git/ref/tags/${f.tag}`),
  tagObject: (f, api) => api(`repos/${f.repo}/git/tags/${f.tagRef.object.sha}`),
  // main's tip is read first, then the commits are listed from that very SHA,
  // so a push meanwhile cannot shift the pages. Pages are read until the walk
  // finds the commit, the history ends, or WALK_LIMIT commits are in.
  history: async (f, api) => {
    const sha = f.tagObject.object.sha;
    const tip = (await api(`repos/${f.repo}/commits/main`))?.sha;
    if (!SHA.test(tip ?? "")) throw new Error(`main's tip is unknown: ${tip}`);
    const parents = new Map();
    for (let n = 1; n <= WALK_LIMIT / PAGE; n += 1) {
      const page = await api(`repos/${f.repo}/commits?sha=${tip}&per_page=${PAGE}&page=${n}`);
      if (!Array.isArray(page)) throw new Error("the commit list is not a list");
      for (const c of page) parents.set(c.sha, c.parents?.[0]?.sha ?? null);
      if (onFirstParentPath(tip, parents, sha) || page.length < PAGE) break;
    }
    return onFirstParentPath(tip, parents, sha);
  },
  cargoToml: async (f, api) => {
    const file = await api(`repos/${f.repo}/contents/Cargo.toml?ref=${f.tagObject.object.sha}`);
    return file?.encoding === "base64" ? Buffer.from(file.content, "base64").toString("utf8") : "";
  },
  // No branch filter, and no event filter: the decision keeps the runs that count.
  runs: async (f, api) =>
    (
      await api(
        `repos/${f.repo}/actions/workflows/${CI_WORKFLOW}/runs?head_sha=${f.tagObject.object.sha}&per_page=${PAGE}`,
      )
    )?.workflow_runs,
  // Every page of the tag list, until a short one.
  tags: async (f, api) => {
    const names = [];
    for (let n = 1; n <= MAX_TAG_PAGES; n += 1) {
      const page = await api(`repos/${f.repo}/tags?per_page=${PAGE}&page=${n}`);
      if (!Array.isArray(page)) throw new Error("the tag list is not a list");
      names.push(...page.map((t) => t.name));
      if (page.length < PAGE) return names;
    }
    throw new Error(`more than ${MAX_TAG_PAGES} pages of tags`);
  },
};

/**
 * Gather the facts through `api(path)`, asking `decide` which one it needs
 * next, until it has an answer. `trigger` and `rollback` come from the event.
 */
export async function gate({ event, ref, repo, tag, rollback, trigger, api }) {
  const facts = { event, ref, repo, tag, rollback, trigger };
  try {
    for (;;) {
      const r = decide(facts);
      if (!r.need) return r;
      facts[r.need] = await FETCH[r.need](facts, api);
      if (facts[r.need] === undefined) throw new Error(`no ${r.need} in the reply`);
    }
  } catch (e) {
    return refuse(`GitHub API unavailable: ${e.message}`);
  }
}

/** `gh api`, authenticated by GH_TOKEN. A 404 is null: the thing is not there. */
function ghApi(path) {
  try {
    return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", stdio: "pipe" }));
  } catch (e) {
    if (/HTTP 404/.test(e.stderr ?? "")) return null;
    throw e;
  }
}

async function main() {
  const env = process.env;
  const result = await gate({
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    repo: env.GITHUB_REPOSITORY,
    tag: env.TAG,
    rollback: env.ROLLBACK === "true",
    trigger: { event: env.RUN_EVENT, sha: env.RUN_SHA, repo: env.RUN_REPO },
    api: ghApi,
  });
  if (env.GITHUB_OUTPUT) {
    const lines = [`deploy=${result.deploy}`];
    if (result.deploy) lines.push(`sha=${result.sha}`, `tag=${result.tag}`);
    appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  if (!result.deploy) {
    console.log(`::error::Not deployed: ${result.reason}`);
    process.exit(1);
  }
  console.log(result.reason);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main();
}
