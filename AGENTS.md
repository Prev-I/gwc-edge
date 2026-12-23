# gwc-edge

Instructions for all AI coding agents (Claude Code, Codex, OpenCode).

## Project Overview

`gwc-edge`: a Gnutella2 Web Cache (GWebCache v2) in Rust on Cloudflare Workers
(Free plan), storing state in Cloudflare D1. Shareaza 2.7.x is the
compatibility oracle: where the written GWC spec and Shareaza's parser
disagree, Shareaza wins, and the deviation is recorded in `docs/protocol.md`
with a citation into Shareaza's `DiscoveryServices.cpp`. Classic Gnutella
(G1) is opt-in, with a D1 database (`G1_DB`) and a schedule of its own
(ADR-0028).

```
crates/gwc-core/    pure protocol logic, no `worker` dependency, >= 90% line coverage
crates/gwc-worker/  thin Workers adapter: routing, D1, cron (cdylib, wasm32)
crates/gwc-testclient/  native client that sends requests in Shareaza 2.7.10.6's shape
                    (its G2 gets carry `RAZA2.7.10.6`, a code no shipped build sends:
                    docs/protocol.md);
                    its tests/ run against wrangler dev (scripts/integration.sh);
                    src/bin/fake_peer.rs answers the cron's handshakes and pings;
                    src/bin/gwc_seed.rs is the seeding tool scripts/seed.sh runs.
                    Its HTTP client does not use gwc-core; gwc_seed and the D1
                    counter tests do
crates/gwc-core/testdata/hostnames.json  hostname cases shared with render-config.mjs (ADR-0017)
fuzz/               its own manifest, lockfile, targets and committed corpus
migrations/         D1 migrations, applied in order by wrangler
docs/protocol.md    the protocol authority: GWC v2 as Shareaza speaks it, with citations
docs/adr/           one record per decision; change a decision with a new record
docs/spec/          verbatim copies of the published GWC specs (GNU FDL), never edited; README.md is ours
docs/operations.md  logs, /stats, /healthz, and the expected failure modes
docs/deploying.md   your own cache: from a fork or by hand, zone settings, getting listed
docs/development.md  tools, tests, fuzzing
docs/field-test-plan.md  how to prove the deployed cache with real Shareaza clients and hubs
scripts/smoke.sh    wrangler dev + local D1 + /healthz and --prod checks (also run in CI);
                    `--prod <url>` checks a deployed cache as Shareaza sees it
scripts/deploy.sh   render wrangler.deploy.json, migrate, deploy, smoke --prod (ADR-0015);
                    `GWC_INSTANCE=<name>` (with `GWC_PRODUCTION_URL`) deploys an isolated test
                    instance, rendered to wrangler.deploy-<name>.json (operations.md)
scripts/g1-drill.mjs  ADR-0028's G1 abuse drill on a test instance, with its guard, fixtures, io, time, verdict,
                    billing (hourly reconciliation) and cases modules, tests, and g1-drill-meter.mjs, which
                    measures the local figures committed in g1-drill-figures.json (operations.md, "Running
                    the abuse drill")
scripts/g1-meter-worker.mjs  the meter-only entry `GWC_INSTANCE=<name> GWC_METER=1 scripts/deploy.sh` deploys
                    on a test instance: it logs the rows D1 reports for each statement
                    (its D1 wrapper is g1-meter-wrap.mjs)
scripts/teardown.sh <instance>  deletes a test instance's Worker and D1 databases
scripts/render-config.mjs  validates the deploy inputs, renders wrangler.deploy.json, and
                    derives every instance name (`instanceNames`); testdata/ holds the golden
                    renders that prove production's output unchanged
scripts/lib.sh      D1 database lookup shared by deploy.sh and seed.sh
scripts/wasm-size.sh the built module's byte budget (ADR-0026), run in CI after the build
scripts/ci-gate.mjs the deploy workflow's gate: an annotated release tag on main's first-parent history, with green CI
                    on its commit (ADR-0029; ADR-0018, 0025 before it)
scripts/g1-guard.mjs ADR-0028's hourly switch-off rule: projects the account's three daily quotas from the
                    GraphQL Analytics API and decides whether G1 goes off; `release-tag` names the tag to redeploy:
                    the highest that passes the deploy gate (g1-guard.yml runs it; operations.md, "The G1 soak")
scripts/g1-guard-trigger/  a Worker of its own whose cron starts g1-guard.yml every hour; published by hand, with a
                    GitHub token as its secret (operations.md, "The guard's trigger")
scripts/fuzz.sh     cargo fuzz on the dated nightly; fuzz/ is its own workspace
scripts/seed.sh     one-shot seeding from the known caches (dkac first) via the gwc_seed tool
scripts/integration.sh  wrangler dev + isolated seeded D1 + cron run + gwc-testclient tests
scripts/g1-test-worker.mjs  the Worker entry point of integration.sh's G1 phase
.github/workflows/  ci.yml (every check), deploy.yml (gated deploy of a release tag; G1 on when `GWC_G1_DATABASE_ID` is
                    set, off for a run by hand with `g1_off`), prod-smoke.yml (daily production check),
                    g1-guard.yml (hourly quota guard while G1 is on: starts a `g1_off` deploy and opens an issue)
wrangler.jsonc      Worker config; build runs worker-build
wrangler.no-d1.jsonc  tests only: the Worker without D1, for degraded-mode tests
mise.toml           every tool, pinned; CI installs from the same file
mise.lock           checksums and URLs for the tools mise downloads; `mise lock` refreshes it
.mise/locks/        wrangler's npm dependency lock, referenced from mise.lock by digest
Cargo.toml          workspace members, release version, pinned dependencies, release profile
deny.toml           cargo-deny's licence, advisory, ban and source policy
.repository-policy.yaml  how changes reach main
SECURITY.md         private vulnerability reporting and supported versions
```

## Commands

Tools come only from `mise.toml` (`mise install`). Never install Rust tooling
another way, and pick stable releases. The one exception is the dated nightly
that `cargo fuzz` needs, which `mise.toml` pins beside the stable toolchain.
After changing `mise.toml`, run `mise lock` and commit both `mise.lock` and
`.mise/locks/`, deleting version directories under `.mise/locks/` that
`mise.lock` no longer references. The stable Rust version is repeated in
`.github/workflows/ci.yml` (both `install_args` and the toolchain check) and
`docs/deploying.md`'s install line: change them in the same commit. `deploy.yml` names
only mise's own version: it installs the other tools at the versions the
deployed commit's own `mise.toml` pins (ADR-0029). Three workflows use the
runner's own tools on purpose: the deploy gate's step (`scripts/ci-gate.mjs`,
ADR-0018, ADR-0029), the `prod-smoke` workflow (`scripts/smoke.sh --prod`,
and `gh` for its issue) and the `g1-guard` workflow (`scripts/g1-guard.mjs`,
and `gh` for its deploy and issue).

```bash
rustc --version                      # the stable version mise.toml pins
(cd migrations && sha256sum -c SHA256SUMS)   # CI also checks that every .sql is listed
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p gwc-worker --target wasm32-unknown-unknown -- -D warnings
cargo deny check
cargo test --workspace
cargo llvm-cov -p gwc-core --summary-only --fail-under-lines 90
GWC_CANONICAL_URL=http://gwc.example.org/ scripts/deploy.sh --dry-run   # render + bundle, no upload (see below)
scripts/wasm-size.sh                 # after a build: the module within its byte budget
node --test 'scripts/*.test.mjs'          # after cargo fetch --locked: the drill fixtures run cargo --offline
rustfmt --check --edition 2024 fuzz/fuzz_targets/*.rs   # fuzz/ is outside the workspace
scripts/fuzz.sh --replay             # every committed fuzz input once (CI); scripts/fuzz.sh 60 to fuzz
wrangler d1 migrations apply DB --local   # local development only; the scripts below use their own state
scripts/smoke.sh                     # SMOKE_PORT overrides the default 18787
scripts/integration.sh               # GWC_PORT overrides the default 18789
```

CI (`.github/workflows/ci.yml`) runs these checks, except the local
migration step, on every pull request, every push to `main` and every push
of a release tag `v*.*.*`, and when started by hand on `main` or on a tag
(ADR-0025, ADR-0029). Where this list and the workflow differ, the workflow
is authoritative.

**A merge to `main` deploys nothing.** Production deploys only from an
annotated release tag `vX.Y.Z` that the owner pushes on a merged release
commit, once CI passes on the tag. A deploy started by hand can rely on green
CI for the same commit on `main` instead (ADR-0029; the procedure is in
`docs/operations.md`, "Deploying safely").

`scripts/deploy.sh --dry-run` uploads nothing, but it replaces
`wrangler.deploy.json` with a render whose database id is a placeholder. A
wrangler command run by hand with `-c wrangler.deploy.json` after a dry run
reaches no real database. `scripts/deploy.sh` renders the file again before
every deploy.

## Rules that are not obvious from the code

- **`docs/protocol.md` is the protocol authority.** If a brief or a request
  conflicts with it, stop and ask; never change a reply Shareaza parses without
  checking it against `shareaza_model` and the cited source.
- **Every D1 call made while answering a request goes through `Probe::run`**,
  with a statement name (the cron and the post-response writes are the
  exceptions, and log their own failures). The first failure switches the
  request to degraded mode: no further D1 access, and a reply that is still
  protocol-correct (ADR-0007). A write the reply does not depend on (the
  snapshot write-back) uses `Probe::try_run`: logged and counted, not
  degrading (ADR-0030).
- **Exactly one `console_log!` line per request** (`gwc_core::log::RequestLine`),
  on every path, and never the requester's IP. D1 errors add one error-level
  line by statement name (ADR-0009). The one exception is the meter entry of a
  test instance (`GWC_METER=1`, `docs/operations.md`), which adds a marker line
  per invocation and one per D1 statement.

- **Logic goes in `gwc-core`.** Anything testable without the Workers runtime
  (parsing, formatting, validation, handshake parsing, time math) belongs there,
  written test-first. `gwc-worker` only moves data between HTTP, D1 and core.
- **Never `strip` the release profile.** It removes the custom sections
  wasm-bindgen needs and the build fails with "externref table required for
  catch wrappers".
- **Count D1 row writes.** The Free plan allows 100,000 rows written per day and
  fails every query beyond it until 00:00 UTC. Each row a statement changes is
  one written row, an in-place `UPDATE` included, and each index on a changed
  column adds one more. Aggregating counters by hour merges an hour's
  repeated keys; it bounds neither writes nor storage, and `request_log` rows
  never expire (ADR-0031).
- **The request path writes nothing** unless a read in the same invocation
  showed a row will change. The exceptions are the sampled request counter
  (1 request in 8 writes `n = n + 8`) and the health flush (at most two rows
  per isolate per minute, only when there are D1 errors or degraded replies to
  record); both run after the response and never from a degraded request.
- **Gets read one row**, the cron-rendered hostfile snapshot, or none while the
  isolate remembers a copy (`memo`): 60 s for a stored copy, 600 s for a copy
  built by a live read, 60 s for a copy made after a D1 failure. A get scans
  `hubs` and `caches` only when the stored snapshot is missing, stale (cron
  stalled) or unparsable. It writes the scan back only over a missing row or
  one older than `MAX_SNAPSHOT_AGE`, guarded on the timestamp it read, so
  concurrent isolates write once; a fresh row this build cannot parse is left
  alone. While the cron is down that is an estimated one scan per 30 min
  overall, more when isolates scan before the write-back lands. `/stats`
  serves only the cron-rendered document (503 before the first run), grouped
  in SQL by the cron. `crates/gwc-worker/src/store.rs` runs the Worker's D1
  statements and states each one's cost; the shared counter statements are
  in `gwc_core::update` and the seed statements in `gwc_core::seed`. The
  header of migration 0001 states the original rules; where it differs,
  `store.rs` and the ADRs win.
- **Stay inside one invocation's budget:** 10 ms CPU, 50 D1 queries, 50 external
  subrequests, 6 simultaneous connections (TCP sockets included). The 10 ms is
  for the request's own work: a fresh isolate's start-up appears inside
  `cpuTime` and to dominate it, and a smaller module did not measurably
  lower it (ADR-0026). Keep the module within its byte budget
  (`scripts/wasm-size.sh`) all the same. The cron
  counts every socket, fetch and D1 statement against a ledger
  (`gwc_core::verify::Ledger`, ceiling 45); a new statement in the cron's
  path must be added to `cron::TAIL` or `store::*_STATEMENTS` (ADR-0012),
  except the ADR-0021 advertisement (the stamp and the request), which
  takes only free ledger units and is not reserved.
- **Only the cron changes a hub's status to listed or `dead`, writes
  `last_checked`, or resets `failures`**; no request deletes a row
  (ADR-0012).
- **A request never contacts a hub or a submitted cache.** Verification runs
  only in the cron. The request path calls nothing beyond D1, the Rate
  Limiting binding and the Cache API (ADR-0013).
- **Keep the admission and reply guards:** a hub registers only from its own
  address (`CF-Connecting-IP` equals `ip=`), an update for a hub row seen
  less than 30 minutes ago writes nothing (`update::COALESCE`), and a reply
  lists at most one hub per /24 and four per /16 (ADR-0010, ADR-0011,
  `docs/protocol.md`).
- **Rate limiting fails open** (ADR-0005): a binding that is missing or
  fails does not refuse, and the request is logged `rate_limit:
  "unavailable"`. On G1 the other limiter can still refuse it (ADR-0028). A
  limited request still gets a successful protocol reply, without data
  (ADR-0002).
- **Advertising is opt-in** (ADR-0021): `ADVERTISE` stays `"off"` in the
  committed `wrangler*.jsonc` files; core tests check both.
- **Hostname validation has one set of cases.** `gwc_core::cache_url` and
  `scripts/render-config.mjs` are tested against the same cases,
  `crates/gwc-core/testdata/hostnames.json`; change the rule in both and add
  the case there (ADR-0017).
- **Never paste `wrangler tail` output** into an issue, a pull request or a
  document: it carries requesters' addresses and locations
  (`docs/operations.md`).
- **`TEST_DIAL` is for `scripts/integration.sh` only.** Never put it in a
  `wrangler*.jsonc`; a core test enforces it.
- **Migrations are frozen** (ADR-0015): `migrations/SHA256SUMS` lists each
  file's hash and CI checks it. A schema change is a new
  `migrations/000N_*.sql`, plus its line in `SHA256SUMS`; never edit an
  existing one. Core tests check that the CHECK constraints match core's
  bounds (`Kind`, `MIN_PORT`); keep it that way when adding columns. A
  migration lands before the code, so it must also work with the Worker
  already deployed, and every prefix of a release's migrations must work with
  the Worker serving production then, since a release can bring several:
  expand in one release, contract in a later one (ADR-0015, ADR-0029;
  `docs/operations.md`, "Deploying safely").
- **ADRs change by new records** (`docs/adr/README.md`). A new record gets a
  row in the index, and every record it amends or supersedes gets the link
  in its status line and its index row. An accepted record's decision text
  is otherwise left as it is; a correction is a dated note.
- **The committed `wrangler.jsonc` is a template** (ADR-0015): never commit a
  `database_id`, a route or a real `CANONICAL_URL`. `scripts/deploy.sh`
  renders `wrangler.deploy.json` (git-ignored) with them.
- **Pin exact versions** (`=x.y.z`) in `[workspace.dependencies]`, and pin
  GitHub Actions by commit SHA.

## Conventions

- Code, commit messages, branch names and documentation in **English**.
- Conventional commits: `feat:`, `fix:`, `docs:`, `chore:`, `refactor:`,
  `test:`. Keep commits atomic.
- Integration follows `.repository-policy.yaml`: work goes on a branch and
  reaches `main` through a pull request.
- **Parallel work uses git worktrees.** A session or task that runs beside
  another works in a worktree of its own, `.worktrees/<task>` (git-ignored), on
  its own branch:
  `git fetch origin && git worktree add --no-track -b <branch> .worktrees/<task> origin/main`.
  Never commit in another session's worktree, and never switch the branch of
  the main checkout while someone else is working in it. Each worktree has its
  own `target/` and `.wrangler/`, so builds and local D1 state do not collide.
  Local ports do. When two sessions run the scripts at once, set `SMOKE_PORT`,
  and set `GWC_PORT` at least 30 away from the other session's:
  `scripts/integration.sh` also uses `GWC_PORT + 1` and 17 ports from
  `GWC_FAKE_PORT` (default `GWC_PORT + 10`). mise also reads the main
  checkout's `mise.toml` above a worktree; the worktree's own file wins where
  both name a tool. Remove the worktree and its branch when the pull request
  is merged.
- `AGENTS.md` is the only place agent guidance is written; `CLAUDE.md` stays a
  one-line `@AGENTS.md` import.
- No secrets, tokens, API keys or connection strings in any committed file.
