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

/** How far down main's first-parent history a release commit may be: steps of the walk. */
export const WALK_LIMIT = 1000;
const PAGE = 100;
/**
 * API requests the history walk may make. A commit list is in date order and
 * holds the commits of merged branches, so the first parents the walk needs can
 * be many pages apart. A walk that needs more refuses.
 */
const MAX_HISTORY_REQUESTS = 50;
/** The most results the workflow runs API lists, however many match (GitHub's search limit). */
const MAX_RUNS = 1000;
/**
 * A hard stop for the tag list, so a runaway listing fails instead of looping.
 * The page that would end a list of exactly MAX_TAG_PAGES * PAGE (10,000) tags
 * is never read, so a list that long or longer refuses.
 */
const MAX_TAG_PAGES = 100;
/** The largest reply `gh api` may print: a page of 100 workflow runs is some 1 MiB (as g1-drill-io.mjs). */
const MAX_REPLY_BYTES = 64 * 1024 * 1024;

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
 * Whether a TOML value, the text after `key =`, is complete on its line: every
 * string, array and inline table it opens is closed there. A trailing comment
 * is fine. A multi-line string is refused for the whole file before this runs.
 */
function closedOnLine(value) {
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < value.length && value[j] !== c) j += c === '"' && value[j] === "\\" ? 2 : 1;
      if (j >= value.length) return false;
      i = j;
    } else if (c === "#") {
      break;
    } else if (c === "[" || c === "{") {
      depth += 1;
    } else if (c === "]" || c === "}") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * `[workspace.package] version` of a Cargo.toml (ADR-0029, condition 5), or
 * null. Narrow on purpose: Cargo may read the table differently from a reader
 * that is not a TOML parser (a key in quotes, a value that goes on over several
 * lines and hides a line that looks like `version = ...`), so inside the one
 * `[workspace.package]` table it takes only blank lines, comments and plain
 * `bare_key = value` lines whose value ends on the line, and it returns null on
 * anything else it does not recognise (a quoted or dotted key, a value left
 * open, a multi-line string, a header it cannot read, a second table or
 * version key, an inherited or inline version, a pre-release).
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
    if (!inTable || /^\s*(?:#.*)?$/.test(line)) continue;
    const kv = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv || !closedOnLine(kv[2]) || /^(?:#.*)?$/.test(kv[2])) return null;
    if (kv[1] !== "version") continue;
    const m = /^"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))"\s*(?:#.*)?$/.exec(kv[2]);
    if (!m || version !== null) return null;
    version = m[1];
  }
  return tables === 1 ? version : null;
}

/** How the reason of a refusal starts when the GitHub API failed, which says nothing about the tag. */
export const API_UNAVAILABLE = "GitHub API unavailable";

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

  // 4. On main's first-parent history, within WALK_LIMIT steps of its tip.
  if (f.history === undefined) return need("history");
  if (f.history !== true) {
    return refuse(`${sha} is not on main's first-parent history (its first ${WALK_LIMIT} steps from the tip)`);
  }

  // 5. The workspace version at that commit is the tag's.
  if (f.cargoToml === undefined) return need("cargoToml");
  const declared = workspaceVersion(f.cargoToml);
  if (declared === null) return refuse(`Cargo.toml at ${sha} has no [workspace.package] version this gate can read`);
  if (declared !== tag.slice(1)) {
    return refuse(`tag ${tag} is on a commit whose workspace version is ${declared}`);
  }

  // 6. CI passed on that exact commit. The latest counted run decides, and the
  // gate never waits for one. A run counts when it is of that commit, of a push
  // or a run started by hand, and of main or of a ref named like the tag. The
  // last test is on the branch name alone, so a run started by hand on a branch
  // that is named like the tag counts too. It is of the tag's own commit, so it
  // ran the same ci.yml on the same code: it cannot change what deploys.
  if (f.runs === undefined) return need("runs");
  const counted = f.runs.filter(
    (r) =>
      r.head_sha === sha &&
      COUNTED_EVENTS.includes(r.event) &&
      (r.head_branch === "main" || r.head_branch === tag),
  );
  if (counted.length === 0) return refuse(`no CI run on main or on ${tag} for ${sha}`);
  // The order of the runs is the evidence: every counted run has to carry it.
  const positive = (n) => Number.isSafeInteger(n) && n > 0;
  if (!counted.every((r) => positive(r.run_number) && positive(r.run_attempt))) {
    return refuse(`a CI run for ${sha} has no valid run number and attempt, so the latest cannot be told`);
  }
  const latest = counted.reduce((a, b) =>
    b.run_number > a.run_number || (b.run_number === a.run_number && b.run_attempt > a.run_attempt)
      ? b
      : a,
  );
  const same = counted.filter((r) => r.run_number === latest.run_number && r.run_attempt === latest.run_attempt);
  if (same.some((r) => r.status !== latest.status || r.conclusion !== latest.conclusion)) {
    return refuse(`CI run ${latest.run_number} attempt ${latest.run_attempt} for ${sha} is listed with conflicting results`);
  }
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
  // main's tip is read first, by its exact ref, and the walk follows first
  // parents from it, WALK_LIMIT steps at most. A commit list holds the commits
  // of merged branches too, so the steps are counted apart from the pages: the
  // list is read from a commit only when the walk reaches one it has not seen,
  // and every list starts at that commit, from which the history cannot shift.
  history: async (f, api) => {
    const target = f.tagObject.object.sha;
    const main = await api(`repos/${f.repo}/git/ref/heads/main`);
    if (main?.ref !== "refs/heads/main" || main.object?.type !== "commit" || !SHA.test(main.object.sha ?? "")) {
      throw new Error("main's tip is unknown");
    }
    const parents = new Map(); // sha -> first parent, or null for a root
    let requests = 0;
    let at = main.object.sha;
    for (let step = 1; step <= WALK_LIMIT && at; step += 1) {
      if (at === target) return true;
      if (!parents.has(at)) {
        if (requests >= MAX_HISTORY_REQUESTS) throw new Error(`more than ${MAX_HISTORY_REQUESTS} requests for main's history`);
        requests += 1;
        const page = await api(`repos/${f.repo}/commits?sha=${at}&per_page=${PAGE}`);
        if (!Array.isArray(page)) throw new Error("the commit list is not a list");
        for (const c of page) parents.set(c.sha, c.parents?.[0]?.sha ?? null);
        if (!parents.has(at)) throw new Error(`the commit list from ${at} does not hold it`);
      }
      at = parents.get(at);
    }
    return false;
  },
  cargoToml: async (f, api) => {
    const file = await api(`repos/${f.repo}/contents/Cargo.toml?ref=${f.tagObject.object.sha}`);
    return file?.encoding === "base64" ? Buffer.from(file.content, "base64").toString("utf8") : "";
  },
  // No branch filter, and no event filter: the decision keeps the runs that
  // count. Every page, until the runs read are the total the API counts: the
  // gate needs the highest run number among them, and nothing orders the pages
  // for it. A total over MAX_RUNS is more than the API will list.
  runs: async (f, api) => {
    const base = `repos/${f.repo}/actions/workflows/${CI_WORKFLOW}/runs?head_sha=${f.tagObject.object.sha}&per_page=${PAGE}`;
    const runs = [];
    let total;
    for (let n = 1; total === undefined || runs.length < total; n += 1) {
      const body = await api(`${base}&page=${n}`);
      if (!Array.isArray(body?.workflow_runs)) throw new Error("the CI run list is not a list");
      if (total === undefined) {
        total = body.total_count;
        if (!Number.isSafeInteger(total) || total < 0) throw new Error(`the CI run count is ${total}`);
        if (total > MAX_RUNS) throw new Error(`${total} CI runs for the commit, more than the ${MAX_RUNS} the API lists`);
      }
      // A count that changes between pages means the list moved under the
      // reads: a run may have been skipped while another was read twice.
      if (body.total_count !== total) {
        throw new Error(`the CI run count changed from ${total} to ${body.total_count} between pages`);
      }
      if (body.workflow_runs.length === 0 && runs.length < total) {
        throw new Error(`the CI run list ends at ${runs.length} of ${total}`);
      }
      runs.push(...body.workflow_runs);
    }
    if (runs.length !== total) throw new Error(`read ${runs.length} CI runs of ${total}`);
    // Every run read once: a repeated id stands in for a run the pages missed.
    const ids = new Set();
    for (const r of runs) {
      if (!Number.isSafeInteger(r?.id) || r.id <= 0) throw new Error(`a CI run has no valid id: ${r?.id}`);
      ids.add(r.id);
    }
    if (ids.size !== total) throw new Error(`read ${ids.size} distinct CI runs of ${total}`);
    return runs;
  },
  tags: (f, api) => listTags(f.repo, api),
};

/** Every page of the tag list, until a short one. */
export async function listTags(repo, api) {
  const names = [];
  for (let n = 1; n <= MAX_TAG_PAGES; n += 1) {
    const page = await api(`repos/${repo}/tags?per_page=${PAGE}&page=${n}`);
    if (!Array.isArray(page)) throw new Error("the tag list is not a list");
    names.push(...page.map((t) => t.name));
    if (page.length < PAGE) return names;
  }
  throw new Error(`${MAX_TAG_PAGES * PAGE} tags or more: the tag list is not read to its end`);
}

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
    return refuse(`${API_UNAVAILABLE}: ${e.message}`);
  }
}

/** `gh api`, authenticated by GH_TOKEN. A 404 is null: the thing is not there. */
export function ghApi(path) {
  try {
    return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", stdio: "pipe", maxBuffer: MAX_REPLY_BYTES }));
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
    // One line: the annotation ends at a newline, and a failed `gh api` puts its HTTP status on a second one.
    console.log(`::error::Not deployed: ${result.reason.replace(/\s*[\r\n]+\s*/g, " ").trim()}`);
    process.exit(1);
  }
  console.log(result.reason);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main();
}
