# gwc-edge

`gwc-edge` is a Gnutella2 Web Cache (GWebCache v2) written in Rust. It runs on
the Cloudflare Workers Free plan and stores its state in Cloudflare D1.

Classic Gnutella (G1) is an opt-in HTTP prototype. See
[ADR-0028](docs/adr/0028-classic-gnutella.md) for the separate D1 database,
schedule, limits and Gnutonium field check. Automated deploys turn it on only
when `GWC_G1_DATABASE_ID` is set.

A GWebCache is a small HTTP service that bootstraps peer-to-peer clients:
- G2 hubs register themselves with it;
- clients ask it for recent hubs and for other caches.

The compatibility target is Shareaza 2.7.x, which runs on almost every G2 hub
today. When this project started, in October 2026, the G2 network had about 35
hubs, and of the 14 caches in Shareaza 2.7.10.6's default list only one still
answered.

What it does:
- **Answers Shareaza's four request shapes** byte for byte, as its parser
  expects (`docs/protocol.md`). No reply can make a client drop the cache.
- **Lists only hubs it has verified itself.** A cron handshakes every
  registered hub over TCP before listing it, and re-checks each listed hub
  about every 90 minutes.
- **Follows hubs' hints, and checks other caches.** It reads `X-Try-Hubs`
  from hubs that answer, and pings other caches before listing them
  (ADR-0012).
- **Stays within the Free plan**: 100,000 requests and 100,000 D1 row writes
  a day. Gets are served from a cron-rendered snapshot; counters are sampled;
  rate limits use the Workers binding (`docs/adr/`).
- **Keeps answering when D1 is down or over quota.** The replies are still
  correct. A get lists only the hubs and caches the isolate still remembers
  from its last snapshot; a hub drops out 2 hours after it was last seen
  (ADR-0007).
- **Shows its own state**: a landing page at `/`, `/stats` (JSON) and
  `/healthz`, plus one structured log line per request
  (`docs/operations.md`).

Documentation:

| Document | What it covers |
|---|---|
| `docs/protocol.md` | The protocol as Shareaza speaks it, with citations, and conformance to the published specifications (`docs/spec/`) |
| `docs/adr/` | Every design decision, one record each |
| `docs/operations.md` | Logs, `/stats`, `/healthz`, expected failure modes |
| `docs/field-test-plan.md` | Seeding, a real Shareaza as leaf and hub, announcing the cache, a week of observation |

## Run your own (from a fork)

The quickest way to a cache of your own needs no local toolchain: fork this
repository and let the fork's GitHub Actions build, migrate, deploy and check
it. You need a domain on Cloudflare (see [Deploying](#deploying) for why) and
a GitHub account.

1. **Fork** `gnutella2-community/gwc-edge`.
2. **Enable workflows** in the fork's **Actions** tab. They do not run in a
   fork until you do.
3. **Choose the canonical URL** ([step 1 of Deploying](#1-choose-the-canonical-url)).
4. **Create the `production` environment** with its two secrets, and the
   **repository** variable `GWC_CANONICAL_URL` (and, optionally,
   `GWC_ADVERTISE`, see `docs/operations.md`, "Turning advertising on")
   ([Deploy from GitHub](#4-deploy-from-github-optional)). Not an environment
   variable: `prod-smoke` runs outside the environment and would skip.
   GitHub Free allows environments on public repositories, which a fork of
   this one is.
5. **Set the zone settings** by hand ([Zone settings](#3-zone-settings)).
6. **Run `ci` on a release tag.** `deploy` follows only a release tag: an
   annotated `vMAJOR.MINOR.PATCH` on a commit of `main` whose
   `Cargo.toml` version is the tag's (ADR-0029). When `ci` passes on the tag,
   `deploy` starts on its own: it creates the D1 database, applies the
   migrations, deploys the Worker and runs the smoke check. A manual run of
   `deploy` alone is refused until CI has passed on that commit
   (ADR-0018, ADR-0025). Which tag depends on your fork:
   - **Your `main` is upstream's, and the fork has the release tags:** run
     `ci` by hand on the tag (Actions → ci → Run workflow, choosing the tag
     under "Use workflow from"). This needs only the browser. A tag you push
     starts `ci` only if the tagged commit's own `ci.yml` has the tag trigger
     (ADR-0029), which `v0.7.0` and the tags before it lack, so for those start
     `ci` by hand. The tags up to `v0.5.0` have no `workflow_dispatch` in their
     `ci.yml` either: `ci` cannot be started on them, so deploy a later tag.
   - **Your `main` has commits of its own:** a sync brings upstream's changes
     in through a merge commit whose first parent is yours, so upstream's
     release commits are off your first-parent history and the gate refuses
     their tags. Tag your own commit, as in the next case.
   - **The fork has no release tag, or you want your own:** create an
     annotated tag with git or the API on a commit of your `main` whose
     workspace version matches it, and push it. The push starts `ci` if that
     commit has the tag trigger in its `ci.yml`; on an older commit, start `ci`
     by hand as above:

     ```bash
     git tag -a vX.Y.Z -m vX.Y.Z <commit> && git push origin vX.Y.Z
     ```

     Never create it through GitHub's "Create a new release" form: it makes a
     lightweight tag, which the gate refuses.

     If the fork already has a tag of that name on a commit the gate refuses,
     such as upstream's tag after your `main` diverged, do not reuse the name:
     a tag cannot be moved while the ruleset is on. Choose a version above
     every tag in the fork, set `[workspace.package] version` in `Cargo.toml`
     to it in a release commit on your `main`, and tag that commit.
7. **Enable `prod-smoke`** in the Actions tab: scheduled workflows stay
   disabled in a fork until you enable them. It reports a failure by opening
   an issue, so make sure Issues are enabled (Settings → General →
   Features). A fork that turns G1 on (by setting `GWC_G1_DATABASE_ID`, as
   step 4's variables) must enable `g1-guard` the same way and set the two
   secrets it reads (`docs/operations.md`, "The G1 soak"): without it nothing
   watches the daily quotas.
8. **To update,** use **Sync fork** on the fork's page, then deploy the new
   release as in step 6. GitHub does not document whether creating or syncing
   a fork copies upstream's tags, so an update may need git: fetch the tag
   from upstream and push it to your fork, which starts `ci`
   (`git fetch <upstream> tag v0.7.1 && git push origin v0.7.1`). A sync
   deploys nothing by itself. GitHub also disables scheduled workflows after
   60 days without activity in a public repository: re-enable `prod-smoke`
   when that happens.

The Worker and the D1 database are both named `gwc-edge`: if your
Cloudflare account already has a Worker or a D1 database of that name used
for something else, use another account. The deploy would replace that
Worker, and run the migrations against that database. Once the cache answers,
[Getting listed](#getting-listed) applies as to any instance.

## Deploying

This takes about 15 minutes on a free Cloudflare account. You need:
- **A domain on Cloudflare** (a zone in your account). Shareaza 2.7 speaks
  only plain HTTP, and `*.workers.dev` is HTTPS-only, so the cache must have
  its own hostname.
  - **Prefer a zone of its own.** Two settings Shareaza needs off can only be
    changed for a whole zone (see "Zone settings").
- **This repository and the tools a deploy needs**, at their pinned versions:

  ```bash
  git clone https://github.com/gnutella2-community/gwc-edge && cd gwc-edge
  mise trust && mise install rust@1.99.1 node npm:wrangler cargo:worker-build
  ```

  A plain `mise install` also installs the development tools, including the
  fuzzing nightly, which takes longer.
- **bash 4 or later** for the scripts (macOS ships 3.2: install a newer one).

### 1. Choose the canonical URL

Pick one URL, for example `http://gwc.example.org/`. It must be:
- **plain `http://`**;
- **on port 80;**
- **a hostname in your zone**, with no existing DNS record. Cloudflare creates
  the record.

This is the URL every client will store, and the cache lists it in its own
replies.
- **Keep it stable.** A client that stored another URL for this cache will
  not recognise it as the same one.
- **Use only this one.** No `*.workers.dev` address, and no second hostname
  used as an alias (ADR-0008). Other hostnames routed to the Worker answer `/`
  with a redirect to this URL.

### 2. Deploy

Log in with `wrangler login`, or set `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` (see the token permissions in step 4). If your login
has access to more than one account, set `CLOUDFLARE_ACCOUNT_ID` either way:
the script runs wrangler non-interactively. Then run:

```bash
GWC_CANONICAL_URL=http://gwc.example.org/ scripts/deploy.sh
```

The script does four things:
1. **The database:** creates the D1 database `gwc-edge`, on the first run
   only.
2. **The migrations:** applies them before the new code goes live.
3. **The Worker:** deploys it, with its 10-minute cron and a Custom Domain
   for the hostname.
4. **The check:** runs `scripts/smoke.sh --prod`, which sends Shareaza's
   request shapes with Shareaza's headers.

To try a change beside production, deploy a test instance of its own
(`GWC_INSTANCE` and `GWC_PRODUCTION_URL`, [operations](docs/operations.md#test-deployment)).

The committed `wrangler.jsonc` is never edited. The script renders
`wrangler.deploy.json` from it, adding the database id, the URL and the route
(ADR-0015).

### 3. Zone settings

Until the cron's first run, `/healthz` answers 200 with `"cron":"pending"`, or
503 with `"cron":"never_run"` once a get has been served from a live scan.
After a first deploy that run can take longer than the 10-minute schedule
suggests: 17 minutes on 2026-10-25 (`docs/field-test-plan.md`). The deploy
script accepts that; the daily check does not.

Several Cloudflare zone features reject or rewrite Shareaza's requests.
Shareaza sends no `Accept` and no `Accept-Encoding` header. It treats a
redirect to HTTPS, a challenge page, a 403, a missing reason phrase or a
compressed body as a failure, and drops the cache after two failures. If the
smoke check in step 2 failed, this is why.

| Setting | Needed | Where |
|---|---|---|
| Always Use HTTPS | **Off** | SSL/TLS → Edge Certificates. Zone-wide: Configuration Rules cannot turn it off for one hostname. |
| HTTP Strict Transport Security (HSTS) | **Off**, or at least not covering this hostname (`includeSubDomains`) | SSL/TLS → Edge Certificates. Zone-wide. |
| Bot Fight Mode | **Off** | Security → Bots. Zone-wide: on the Free plan it cannot be skipped per hostname. |
| Browser Integrity Check | Off for this hostname | Rules → Configuration Rules, scoped to `http.host eq "gwc.example.org"` |
| Security Level | Essentially Off for this hostname (never "I'm Under Attack") | The same Configuration Rule |
| Automatic HTTPS Rewrites | Off for this hostname | The same Configuration Rule |
| Managed WAF rules | Must not challenge or block this hostname | Security → WAF. Add an exception if `smoke.sh --prod` shows a 403 or a challenge. |

One Configuration Rule, matched on the hostname, covers the three
per-hostname settings. The zone-wide ones are the reason to give the cache a
zone of its own. If the zone must stay shared with HTTPS sites:
- a Single Redirect rule (`http.host ne "gwc.example.org" and not ssl`, to
  HTTPS) restores Always Use HTTPS for the other hostnames;
- a response-header Transform Rule restores their HSTS;
- Bot Fight Mode stays off for the whole zone.

ADR-0014 explains why the cache is exposed over plain HTTP at all.

Check the result at any time:

```bash
scripts/smoke.sh --prod http://gwc.example.org/
```

### 4. Deploy from GitHub (optional)

This is the path a fork takes ([Run your own](#run-your-own-from-a-fork)).

`.github/workflows/deploy.yml` deploys a release tag after `ci` passes on it,
or when started by hand from `main` with the tag as its `tag` input. A merge
to `main` deploys nothing (ADR-0029). Either way the gate, `main`'s own
`scripts/ci-gate.mjs`, first checks through the GitHub API that:
- the tag is an annotated `vMAJOR.MINOR.PATCH` that points directly at a
  commit;
- the commit is on `main`'s first-parent history (within 1,000 steps,
  counting the tip as the first) and its `Cargo.toml` version is the tag's;
- CI passed on that exact commit (ADR-0018, ADR-0025);
- the tag is the highest release version. A run started by hand with
  `rollback` set may deploy a lower one.

Anything else, or no evidence, fails the run; the gate never waits. The
workflow then deploys that commit with its own `scripts/deploy.sh`, at the
tool versions its own `mise.toml` pins. Releasing and rolling back are in
`docs/operations.md`, "Deploying safely".

In the repository settings:
1. **Create an environment `production`** (Settings → Environments), with
   Deployment branches limited to `main`.
2. **Add the two secrets to that environment**, not to the repository, so no
   other branch can read them:

   | Secret | Value |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | An API token with Account: Workers Scripts Edit, D1 Edit; Zone (this zone): Workers Routes Edit, DNS Edit, SSL and Certificates Edit, Zone Read. A Custom Domain creates a DNS record and an edge certificate. |
   | `CLOUDFLARE_ACCOUNT_ID` | Your account id |

3. **Add a repository variable** (Settings → Secrets and variables →
   Variables): `GWC_CANONICAL_URL`, the canonical URL from step 1. The
   `prod-smoke` workflow reads it too. Optionally `GWC_ADVERTISE`: `on`
   lets the cron advertise this cache to verified caches that do not list
   it (ADR-0021); unset, or `off`, is the default. Any other value fails the
   deploy. Optionally `GWC_G1_DATABASE_ID`: the id of a pre-created
   `gwc-edge-g1` D1 database turns classic Gnutella on (ADR-0028); unset is
   the default, G1 off. Set it only as `docs/operations.md`, "The G1 soak",
   describes.
4. **Protect the release tags** before the first tag deploys: a tag ruleset on
   `refs/tags/v*` that forbids deletion, update and non-fast-forward, with no
   bypass actor. Anyone with write access can push a tag or start the
   workflow, and the tagged commit's scripts run with the production token.
   Before anyone else gets write access, restrict tag creation to the owner
   with a ruleset of its own, and add required reviewers to the `production`
   environment (ADR-0029).

`.github/workflows/prod-smoke.yml` runs `smoke.sh --prod` every day. When it
fails it opens an issue labelled `prod-smoke` (Issues must be enabled), or
comments on the one already open; a later success closes it. Dashboard
changes to zone settings break Shareaza without failing anything else, which
is why this check exists. GitHub disables scheduled workflows after 60 days
without repository activity: re-enable it in the Actions tab when that
happens.

`.github/workflows/g1-guard.yml` runs every hour while `GWC_G1_DATABASE_ID`
is set. It projects the account's daily quotas, and when one is about to run
out it deploys with G1 off and opens an issue (`docs/operations.md`, "The G1
soak"). It needs the repository secrets `CLOUDFLARE_ANALYTICS_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`.

### 5. After deploying

These signs say the cache is healthy (`docs/operations.md`):
- `/healthz` reports `"status":"ok"`, `"cron":"ok"` and `"test_dial":false`,
  and `"advertise"` as `on` or `off`, as you set `GWC_ADVERTISE`;
- `/stats` shows the cron's last run and the request counts;
- the Workers Logs show one JSON line per request, plus one line per cron
  run.

## Getting listed

A new cache has no hubs and no clients until others know about it.
- **Other caches.** Submit this cache's URL to working caches with
  `?update=1&url=<canonical URL>&net=gnutella2&client=…`. Once their own
  verification has pinged this cache, they list it. `dkac`
  (`http://dkac.trillinux.org/dkac/dkac.php`) is one that answers. The
  production instance verified four caches in stage 1, and Beacon Cache II
  and Skulls caches found it on their own in stage 4.
  [`docs/field-test-plan.md`](docs/field-test-plan.md) covers this step, and
  the stages before it:
  - seeding this cache from the known caches, `dkac` first, with
    `scripts/seed.sh`;
  - testing it with a real Shareaza, as a leaf and as a hub;
  - a week of observation.
- **A Shareaza default list.** The
  [`Prev-I/Shareaza`](https://github.com/Prev-I/Shareaza) fork keeps a default
  list of its own, `Data/DefaultServices.dat`, built from caches it has
  tested. To propose a cache for it, open an issue in that repository. An
  entry is one line in the file's Gnutella2 block:

  ```
  2 http://gwc.example.org/
  ```

  The leading `2` marks a G2-only cache.
  - **Not `M`, which marks a cache as G1 and G2.** Shareaza would then also
    send it G1 gets, which by default receive only this cache’s own URL.
  - **Give the cache time first.** Let it run for a few weeks, with
    `prod-smoke` green, before asking.

  The production instance has been on that list since the fork's 2.7.11.2
  release.

## Development

Every tool is pinned in `mise.toml`, including one dated nightly that is used
only for fuzzing:

```bash
mise install
cargo test --workspace
wrangler d1 migrations apply DB --local
wrangler dev                         # http://127.0.0.1:8787/healthz
scripts/smoke.sh                     # build, start, check /healthz and the --prod checks
scripts/integration.sh               # seeded end-to-end tests, a Shareaza-shaped client and fake peers
scripts/fuzz.sh 60                   # fuzz each parser for 60 s (cargo fuzz, nightly)
```

`AGENTS.md` lists the rules that are not obvious from the code:
- the D1 budget;
- one log line per request;
- migrations are frozen from v0.1.0 on.

## Security

To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

MIT. See `LICENSE`.

The exception is the copied files in `docs/spec/`: verbatim copies of the
published GWebCache specifications, Copyright (c) 2003 Hauke Dämpfling and
distributed under the GNU Free Documentation License 1.1, together with that
licence's text. See `docs/spec/README.md`.
