# ADR-0029: Production deploys from release tags

**Status:** accepted, 2026-12-22 (proposed 2026-12-21). Amends ADR-0015 (when the workflow
deploys, and its "backward compatible for one deploy" consequence),
ADR-0018 (what the gate checks, and how the gate is run) and ADR-0025 (how
a fork deploys).

## Context

`deploy.yml` deploys `main`'s tip after CI passes on a push to it
(ADR-0015, ADR-0018). So every merge goes to production:
- **Pull requests that change nothing in production still deploy.** This
  includes documentation, CI and dependency updates.
- **A contributor's pull request goes live on the merge click,** with its
  migrations. Merging and releasing cannot be separated: PR #51 added G1
  code (switched off) and two migrations to production before any release
  named them.
- **The version does not identify the code.** Replies, pages and the cron's
  requests carry the workspace version (`Cargo.toml`), which moves only in a
  release pull request. After PR #51, production ran `4aac14e` as
  `gwc-edge 0.6.1`.

Releases already exist as a separate step. A release pull request moves the
workspace version and writes the notes. After it is merged, the owner pushes
an annotated tag `vX.Y.Z` on the merge commit and publishes a GitHub Release
from it. Tags `v0.4.1` to `v0.7.0` all follow this pattern. The Shareaza
fork already builds its releases from `v*.*.*` tags. There, a tag ruleset
keeps release tags from being moved or deleted.

GitHub runs the workflow file found at the ref that triggered it. A workflow
triggered by a tag push would run the tagged commit's own copy of the gate,
and a commit that was never merged could leave the gate out. A
`workflow_run` workflow always runs from the default branch. That is how
`deploy.yml` already follows CI.

## Decision

### Triggers

- **CI also runs on release tags.** `ci.yml` gains a trigger on pushes of
  tags matching `v*.*.*`. It can be started by hand on a tag as well. Both
  runs test the tagged commit.
  - A run on a tag gets a concurrency group of its own, keyed by the tag's
    ref. With the group keyed by commit, the tag's run waits behind the run
    on `main` for the same commit, and a third run on that commit cancels
    it, so no deploy follows.
- **Only a release tag deploys.**
  - `deploy.yml` keeps its `workflow_run` trigger on CI. Its `branches`
    filter changes from `main` to release tag names, so runs for `main`
    and for ordinary branches never start a deploy run. A run whose branch
    name passes the filter starts one, and the job's `if` and the gate
    decide whether it goes on (condition 6).
  - A merge to `main` therefore runs CI only.
  - The workflow can also be started by hand from `main`, with an input
    `tag` and an input `rollback` (default false).
  - In both cases the workflow file and the gate are `main`'s.
- **Concurrency moves from the workflow to the deploy job:** one deploy at
  a time, never cancelled half-way. A run whose job the `if` skips then
  never enters the group. At the workflow level it did: a pull request
  whose branch is named like a release tag passes the `branches` filter,
  and its run, although skipped, can cancel a pending deploy. GitHub still
  keeps one running and one pending deploy, and a newer pending one cancels
  the older. A deploy shown as cancelled is started again by hand.
- **The job's `if` checks the event.** The run must come from a `push` or
  `workflow_dispatch` CI run in this repository
  (`workflow_run.head_repository.full_name == github.repository`). The tag
  name reaches the gate only through an environment variable, never
  interpolated into a `run:` line.

### The gate

The gate is `main`'s `scripts/ci-gate.mjs`. It comes from a checkout of the
workflow's own commit, separate from the deploy checkout, and runs before
the deploy checkout. As in ADR-0018, it runs on the runner image's Node with
core modules and the preinstalled `gh` only. Every condition must hold.
Missing evidence or an API failure fails the job (fail closed).

1. The tag name is canonical `vMAJOR.MINOR.PATCH`: decimal components with
   no leading zeroes.
2. The tag exists, is annotated and points directly at a commit. This is
   read through the Git database API: the ref's object is a tag, whose name
   matches and whose target is a commit. Every later check, and the
   checkout, uses that commit SHA.
3. For an automatic run, that commit is the commit of the CI run that
   triggered the workflow.
4. The commit is on `main`'s first-parent history: walking first parents
   from `main`'s current tip, read from its exact ref, reaches it within
   1,000 steps. The walk lists commits 100 at a time, from the tip and then
   from each first parent it has not yet read, so the commits of merged
   branches that a list holds are not steps. It makes at most 50 list
   requests and refuses beyond. A merged branch's own commits are reachable
   from `main` but are not on that path, so a tag on one of them does not
   deploy.
5. `[workspace.package] version` in `Cargo.toml` at that commit equals the
   tag without its `v`. The file is read through the contents API at the
   SHA. A narrow, tested reader takes only that key, accepts only plain
   `bare_key = value` lines in the table whose value ends on the line, and
   fails on anything it does not recognise.
6. CI passed on that exact commit. The latest counted run for the commit has
   completed with conclusion `success`. The latest run is the highest run
   number, then the highest attempt, as in ADR-0018. Counted runs are a push
   of the tag, a push to `main`, a run started by hand on `main` (ADR-0025)
   and a run started by hand on the tag (this ADR). The gate lists the runs
   for the commit without a branch filter and keeps only those. A run
   started by hand on a branch named like the tag cannot be told apart from
   one on the tag and counts too: it ran the same `ci.yml` on the same
   commit. The gate reads every page, and refuses when the pages do not add
   up to the total the API counts, when that total changes between pages,
   when a run is read twice or has no valid id, or when the total is above
   the 1,000 the API lists. It refuses when a counted run lacks a valid run
   number or attempt.
   - Missing, queued, running, failed or cancelled CI refuses the deploy at
     once. The gate never waits.
7. The tag is the highest release version among all the repository's tags.
   Versions compare numerically and exactly, component by component. The
   gate reads every page of the tag list and ignores names outside the
   release grammar.
   - A run started by hand may deploy a lower version only with
     `rollback: true`. That is the rollback path.

### Deployment

- **The workflow then checks out the validated commit, installs the tools
  that commit's `mise.toml` pins, and runs its `scripts/deploy.sh`.**
  `deploy.yml` names the deploy tools without versions (`rust node
  npm:wrangler cargo:worker-build`), so the development tools are not
  installed. Naming `rust` still installs every Rust toolchain that
  `mise.toml` lists, the fuzzing nightly included; the stable one stays
  active. The only version it still names is mise's own. Migrations, deploy and the
  smoke check run in the same order as before (ADR-0015).
- **The tagged commit's scripts run with the production token.** That is
  `deploy.sh` and the scripts it calls, the tools its `mise.toml` installs
  and its dependencies' build scripts. Conditions 4 and 6 are what make this
  acceptable: the commit was merged into `main` through a pull request, and CI
  passed on it.
- **The run summary records** the tag, the commit and the Worker version
  deployed.
- **The `production` environment accepts the branch `main` only,** as
  today. The deploy job always runs from `main`, through `workflow_run` or a
  run started by hand, so tags never need access to the environment.

### Tags and who may deploy

- **Release tags cannot be moved or deleted while the ruleset is on.** A tag
  ruleset `release-tags`, as in the Shareaza fork, targets `refs/tags/v*`.
  - It forbids deletion, update and non-fast-forward, with no bypass actor.
  - It is in place before the first tag deploys.
  - A mistaken high version, such as `v9.0.0`, would block automatic deploys
    of every lower version. To remove it, the owner switches the ruleset
    off, deletes the tag, and switches the ruleset on again.
- **Release tags are created with git or the API, never through GitHub's
  "Create a new release" form.** The gate requires an annotated tag, and
  that form is expected to create a lightweight one. This holds for the
  owner and for forks.
- **Deploying is the owner's alone because the owner is the only writer.**
  Anyone with write access can push a tag, start the workflow by hand or
  re-run a deploy. A GitHub App or a deploy key with write access can push
  a tag too. Before anyone else
  gets write access, three things come first:
  - a separate ruleset that restricts tag creation to the owner;
  - required reviewers on the `production` environment;
  - a review of who may start or re-run the workflow.

### Procedures

- **The release procedure is written down in `docs/operations.md`:**
  1. A release pull request moves the version and writes the notes.
  2. It is merged, and CI passes on the merge commit.
  3. The owner pushes an annotated tag `vX.Y.Z` on that commit. CI runs on
     the tag, and the deploy follows when it passes.
  4. If the deploy is refused or fails, the owner fixes the cause, then
     starts `deploy` by hand from `main` with input `tag`. Re-running the
     old run would replay it with `main` as it was then.
  5. Once the deploy and its smoke check have succeeded, the owner publishes
     the GitHub Release from the tag. A run that skipped the deploy because
     the configuration was missing is not a release.
- **After a rollback, the way forward is a new patch release.** The
  rolled-back tag is still the highest, so any new CI run on it would deploy
  it again. Its CI is not re-run.
- **A fork deploys a release tag of its own repository,** under the same
  gate.
  - If the fork has the upstream release tag, its owner starts CI by hand on
    that tag, and the deploy follows when it passes. This needs only the
    browser.
  - A fork whose `main` has commits of its own gets upstream's changes
    through a merge commit whose first parent is its own. Upstream's release
    commits are then off its first-parent history, so it tags its own merge
    commit instead, as in the next case.
  - If it has none, the fork's owner creates an annotated tag with git or
    the API on a commit of the fork's `main` whose workspace version matches
    it.
  - GitHub does not document whether creating or syncing a fork copies
    upstream tags. Updating a fork after "Sync fork" may therefore need git,
    where ADR-0025 needed only the browser.
  - The README's "Run your own (from a fork)" describes these steps.

### Checked on a test repository

On 2026-12-21, on a private repository with copies of this repository's
triggers and concurrency settings and no code:
- **A CI run on a tag** reaches `deploy.yml` with `event` `push`, or
  `workflow_dispatch` when started by hand on the tag. Its `head_branch` is
  the tag's name and its `head_sha` is the commit, not the tag object. The
  deploy job runs with `github.ref` `refs/heads/main`.
- **The `branches` filter `v[0-9]*`** starts a deploy run for CI runs on
  tags and none for runs on `main`. A pull request from a branch named
  `v9.9.9` passes it too, and its job is skipped.
- **With concurrency at the workflow level,** that skipped run waited as the
  pending deploy and was cancelled by the next one; it could as well have
  cancelled a real one. With concurrency on the job, it was skipped at once
  and a pending deploy ran.
- **With `ci.yml`'s group keyed by commit,** a tag's CI run was cancelled by
  two later runs on the same commit. Keyed by the tag's ref, the tag's run
  ran beside the run on `main` and a run started by hand, and its deploy
  followed.
- **A release created through the API on a new tag name** creates a
  lightweight tag, and that tag's push starts CI. The gate refuses it at
  condition 2.

## Consequences

- **A merge no longer reaches production.** `main` may be ahead of
  production, and the version that replies carry names the deployed code.
- **Every code change needs a release.** An urgent fix is a patch release:
  one release pull request and one tag, as for v0.6.1. A change of
  variables, such as `GWC_ADVERTISE`, needs only a run started by hand for
  the deployed tag, with `rollback: true` if production runs a lower tag
  than the highest.
- **Migrations still freeze when merged** (`migrations/SHA256SUMS`), but
  they reach production with the next release deployed, possibly several at
  once. ADR-0015's "backward compatible for one deploy" becomes the
  following rule, written into `docs/operations.md`, "Deploying safely":
  - every prefix of a release's migrations must work with the Worker
    serving production at that moment. A failed migration leaves the
    earlier ones applied (Cloudflare D1), and the old Worker keeps running;
  - this includes the data the new Worker writes, not only the schema;
  - a release may skip an undeployed release only when these conditions
    still hold;
  - before a release contracts the schema, check that production no longer
    runs code that needs the old shape.
- **Rolling back** is a run started by hand with an older tag and
  `rollback: true`.
  - That tag's `deploy.sh` finds no migration to apply. Its Worker then runs
    against the newer schema and data. Rollback is safe only when both are
    still compatible with it. The run does not check this, and a rollback
    past a release that contracted the schema is not supported.
  - The Cloudflare dashboard and `wrangler rollback` still roll back the
    Worker alone, without a build (`docs/operations.md`).
- **Cutover.**
  - Tags `v0.4.1` to `v0.7.0` carry the old workflows and do not deploy on
    push. Their commits have green CI from pushes to `main`, so the gate
    accepts them in a run started by hand.
  - Whether their trees still deploy with the new workflow is checked
    before the cutover on `v0.7.0`, the highest tag: install the tools as the
    new workflow does, with `main`'s mise version, then run
    `deploy.sh --dry-run`.
  - The first automatic deploy is the first release whose tag carries the
    new `ci.yml` trigger.
  - The cutover records the production commit and the migrations applied.
- **`prod-smoke` still checks out `main`.** A change to `smoke.sh` must stay
  compatible with the release in production until it is released.
- **The gate's tests change** (`scripts/ci-gate.test.mjs`). Besides each
  condition above, they cover:
  - a run started by hand from a ref other than `main`;
  - an absent or deleted tag, and an empty or malformed `tag` input;
  - a lightweight tag, a tag of a tag, and a tag whose commit differs from
    the CI run's;
  - a CI run of a pull request from a branch named like a release tag;
  - a run from a `pull_request` event or from another repository;
  - a tag on an unmerged commit, a tag on a merged branch's own commit, and
    a version mismatch;
  - `v1.10.0` against `v1.9.9`, and a higher tag on a later page;
  - CI runs found only on the tag, CI still running, and a failed re-run
    after an earlier success;
  - an older tag without `rollback`, and a rollback;
  - a historical tag deployed by hand;
  - the existing API-failure, malformed-SHA, wrong-event and exit-code
    cases.
- **Documents that say a merge deploys** are updated in the same pull
  request that changes the workflows:
  - `AGENTS.md` (the gate's line and the CI line);
  - the README: "Deploy from GitHub" and "Run your own (from a fork)";
  - `docs/operations.md`: "Deploying safely" (including "frozen once
    released", which becomes "frozen once merged"), the gate's refusals,
    "Turning advertising on" and the release procedure;
  - `SECURITY.md`, on when a fix reaches the instance;
  - the comments in `ci.yml` and `deploy.yml`;
  - the status lines of ADR-0015, ADR-0018 and ADR-0025.
- **What it does not cover:** as in ADR-0018, someone with the token who
  runs `wrangler deploy` by hand.

Note, 2026-12-22, cutover: the last deploy started by a merge put `3bdb6b7`
(`main` after #67, `v0.7.0` plus tests, tooling and documentation) in
production, with migrations `0001` to `0005` applied. The merge of this
record's implementation (#57) deployed nothing. Release `v0.7.1` is the
first to be deployed from its tag.
