# Operating gwc-edge

How to see what the cache is doing, and what to do when it goes wrong.
`docs/adr/` explains why things are the way they are; this page is about
running it.

## Where to look

| Question | Look at |
|---|---|
| Is it up, and is the cron running? | `GET /healthz` |
| How many hubs and caches, how many requests, any D1 trouble? | `GET /stats`, or the landing page `GET /` |
| What happened to one request, or in the last hour? | Workers Logs |
| Does Shareaza still get through the zone's protections? | `scripts/smoke.sh --prod <canonical URL>`; the daily `prod-smoke` workflow, which opens an issue labelled `prod-smoke` on failure |
| What was deployed, and did it pass its checks? | The `deploy` workflow run: migrations, deploy, then `smoke.sh --prod` |

`/stats` and `request_log` are the durable record. Workers Logs is the
debugging channel: 7 days, at most 200,000 events a day on the Free plan.

## Optional G1 monitoring

When enabled ([ADR-0028](adr/0028-classic-gnutella.md)), use
`GET /stats?net=gnutella` for the G1 verifier and hourly requests.
It reads the same two documents from `G1_DB` under its own cache key.
Before the first G1 run it returns 503. Plain `/stats` and `/healthz`
continue to describe the default database. The landing page shows both
networks side by side. With G1 off
the stats handler ignores the selector.

Filter parsed request logs, verification lines (`cron_hub`, `cron_cache`,
`cron_trace` and `cron_leaks`) and run summaries by `net` (`gnutella`
or `gnutella2`). Unsupported requests
use `other`. Check `cron_g1` for G1 runs and `cron` for G2 runs. An
`unexpected_schedule` error records the trigger and runs neither verifier.
A disabled or invalid G1 configuration on a G1 trigger logs
`cron_misconfigured`. A failed G1 run logs `cron_failed` with kind
`cron_g1` and uses `cron_g1` for the associated error statement.
`ip:full` and `url:full` indicate capacity refusals. `ip:race` and
`url:race` mean the guarded write lost a race after the initial checks.
`ip:no_counter` and `url:no_counter` mean a row of the `counts` table is
missing from `G1_DB`. That is a damaged database, not a full pool. The
admission part that needs the row is refused without a write and without
degrading the request, so every registration of that kind ends this way
until the row is back. Only that part is affected: the other part of a
combined update, and the refresh of a host that already holds a slot, still
proceed, and the sampled post-response count can still write.

The cron's recount only updates rows that exist and does not repair a
missing one. Insert the row at its cap, not at zero: `hubs_live` at 64,
`hubs_unverified` at 12 and `caches` at 24.

```sql
INSERT INTO counts (k, n) VALUES ('hubs_live', 64);
```

The admission guard trusts these rows, so a row restored below the real
count would let registrations past a cap until the next run. At the cap the
guard refuses until the next G1 run recounts the row down from the table.

The reserves below are the busiest hour of a G2-only baseline week for
each account metric. Use them in the
[ADR-0028 switch-off rule](adr/0028-classic-gnutella.md#when-to-switch-g1-off).

| Account metric | Daily quota | Peak hour reserve |
|---|---:|---:|
| D1 rows read | 5,000,000 | 9,941 |
| D1 rows written | 100,000 | 155 |
| Worker requests | 100,000 | 2,303 |

The baseline week is 2026-12-14 to 2026-12-20 UTC, with G2 alone on the
account: one Worker and one D1 database, running the builds deployed from
`main` before 0.7.0, up to 0.6.1. The figures come from the account's
GraphQL Analytics API, which keeps 90 days of data on this account
(`notOlderThan` in the account's dataset settings):
`d1AnalyticsAdaptiveGroups` (`rowsRead`, `rowsWritten`) and
`workersInvocationsAdaptive` (`requests`), summed by `datetimeHour`. In a
day, the account read at most 211,539 rows, wrote at most 2,179 rows and
served at most 5,638 requests that week. The request peak came from a
scanner probing paths the Worker answers with 404, without D1. It stays
the reserve, because the switch-off rule counts the account's requests.

Every run of the G2 cron (`*/10 * * * *`) that week succeeded, with a CPU
time of 27.9 ms at the median, 51.6 ms at the 95th percentile and 129 ms
at most (`workersInvocationsScheduled`, `cpuTimeUs`). These are above the
Free plan's 10 ms per Cron Trigger. Part of it is a fresh isolate's
start-up, which appears inside `cpuTime` (ADR-0026, inferred, not
documented by Cloudflare); the rest is the run's own work. No run has
ended `exceededCpu`, which is the failure signal. Compare the G1
schedule's runs with these figures: a G1 run well above the G2 maximum, or
any `exceededCpu`, is worth investigating before the soak goes on.

Each UTC hour, add the last hour's usage times the hours remaining to
usage since midnight. If any projection reaches its quota minus its
reserve, unset `GWC_G1_DATABASE_ID` and redeploy. Check that the G1
trigger is gone and G2 still passes the production smoke test.

The `g1-guard` workflow makes this check every hour while G1 is on, and
asks for the redeploy itself ([The G1 soak](#the-g1-soak)).
`scripts/g1-guard.mjs` holds the quotas and reserves of the table above,
and a test fails when they differ from it: change both together.

## The G1 soak

Gate 4 of [ADR-0028](adr/0028-classic-gnutella.md#before-switching-g1-on) runs
G1 in production for a week. The `deploy` workflow turns G1 on from a
repository variable, and the hourly `g1-guard` workflow turns it off when a
daily quota is projected to run out, so the soak does not depend on anyone's
computer.

**Before switching G1 on.** Production runs the highest release tag that
passes the deploy gate, and the guard's switch-off deploys that one again: a
rollback by hand to a lower tag would be undone by it. Gates 2 and 3 are
accepted, and the release that carries the `CRUX,FOXY` denylist is the one to
switch G1 on with.

**Switching G1 on**, in this order:
1. **Create the database.** With the owner's own wrangler login:
   `wrangler d1 create gwc-edge-g1 --update-config=false`. The flag keeps
   wrangler from writing the id into `wrangler.jsonc`, which stays a template
   (ADR-0015). The name is fixed: `deploy.sh` finds the database by it and
   applies the migrations to it at the next deploy. Note its id
   (`wrangler d1 list --json`, or the dashboard).
2. **Create the analytics token.** Cloudflare dashboard, API tokens, a custom
   token with one permission: Account, Account Analytics, Read. Account
   resources: this account only. No zone permission and no write permission:
   it reads usage and changes nothing. An expiry is optional, and if set it
   has to outlast the soak, since an expired token fails every run.
3. **Set two repository secrets** (Settings, Secrets and variables, Actions,
   Secrets, not the `production` environment's): `CLOUDFLARE_ANALYTICS_TOKEN`,
   the token, and `CLOUDFLARE_ACCOUNT_ID`, the same account id the deploy
   secret holds.
4. **Set the repository variable** `GWC_G1_DATABASE_ID` to the id from step 1:
   a repository variable, not a variable of the `production` environment. The
   guard runs outside that environment (an hourly run must leave no
   deployment record), so it would not see the variable and would stay
   skipped. From now on the guard runs every hour, and the next deploy turns
   G1 on.
5. **Start `g1-guard` once by hand** (Actions, g1-guard, Run workflow, from
   `main`) before G1 is deployed, after minute 20 of an hour, as the schedule
   does. Its summary shows each metric. Compare them with the dashboard's
   figures for the day: this is the first read of the real analytics, and it
   needs the token to work. With G1 still off the projections are far under
   their limits. A run that fails names the cause.
6. **Release.** The normal procedure (Deploying safely): the tag's deploy
   run reads the variable and deploys with G1 on, and its summary says
   `G1: on`. When production already runs the release to use, start `deploy`
   by hand from `main` with that tag instead.
7. **Watch what gate 4 lists** (ADR-0028): `ip:race`, `no_counter`,
   `rate_limiter_unavailable` for `G1_GROUP_LIMITER`, `evicted` per `cron_g1`
   run, the duration and overlap of `cron_g1` runs, and account reads against
   the estimate. `/stats?net=gnutella` shows the verifier.

**The guard.** `.github/workflows/g1-guard.yml` is scheduled four times an hour
(minutes 20, 32, 44 and 56), started every hour by the trigger below, and can be
started by hand, on `main` only, and only while `GWC_G1_DATABASE_ID` is set. A
run that the trigger starts counts as one by hand: it always looks. The first run from minute 20 that decides,
scheduled or by hand, ends that hour: later scheduled ones stop after looking it
up. A run that could not read the analytics, or could not start its deploy,
leaves the hour to the next attempt. So does one that starts before minute 20,
late for its own hour: it reads an hour that may not have settled. It runs `scripts/g1-guard.mjs`, which reads the
account's usage for the UTC day by hour from the GraphQL Analytics API: D1
rows read and written over every database, and Worker requests over every
script. For each quota it projects through midnight:

> usage in the day's complete hours + the last complete hour's usage × the
> hours left from the end of that hour

At 14:20 UTC that is hours 0 to 13, plus hour 13's usage times 10. At 00:20 no
hour of the day is complete, so it is yesterday's 23:00 usage times 24, and at
23:20 it is hours 0 to 22 plus hour 22's usage times 1. The hour in progress
is not read. G1 goes off when any projection reaches its quota minus its
reserve (the table under "Optional G1 monitoring"). Every run that reads them
writes the three figures into its summary.

Starting at minute 20 should let the hour that just ended settle in the
analytics. How long that takes has not been measured: the drill allows up to 25
minutes for two readings to agree, and Cloudflare documents no figure. A later
minute would delay every switch-off by as much, so it is a trade-off to
revisit once the soak shows how late the totals really settle.

Early in the day the projection has one hour to go on. At 00:20 and at 01:20 it
is 24 times a single hour (yesterday's 23:00, then hour 0), so one busy hour
can switch G1 off: for requests, an hour of 4,071 is enough, about twice the
baseline's busiest hour (2,303), which a scanner can send. That errs on the
safe side: G1 goes off.

- **A projection below its limit:** the run is green and nothing else
  happens.
- **A projection at or over a limit:** the run starts `deploy` from `main`
  with `g1_off`, opens an issue labelled `g1-guard` ("G1 quota guard:
  switch-off requested, check the deploy", or a comment on the open one) with
  the projections, and fails, so that the owner gets mail. The `g1_off` deploy
  renders no G1 binding and no G1 schedule. G1's D1 cost ends with the
  redeploy, once runs already dispatched finish: the G1 schedule can fire once
  more after the deploy, and the Worker refuses it as `cron_misconfigured`
  (ADR-0028, drill of 2026-12-22). A WireShare client that sends an update
  meanwhile still reads its `OK`. It would not from a release before 0.8.3,
  with G1 on or off, and would ban the cache for good: do not go back to one
  by hand. While the variable stays set and a projection stays over its limit,
  the guard does all of this again every hour: another deploy and another
  comment.
  - **Which tag it deploys.** The tag production runs: `scripts/g1-guard.mjs
    release-tag` takes the release tags from the highest down, at most ten,
    and asks the deploy gate about each one (ADR-0029), as a run started by
    hand from `main` with `rollback` allowed. The first that passes is
    deployed, with `rollback` when it is not the highest tag of all. A release
    whose CI is red or still running is skipped, and production still runs the
    one before it. If a GitHub API call fails, or none of the ten passes, the
    step fails, no deploy is started, and the issue says so. After an API
    failure, start `deploy` by hand. When no tag passed the gate, a run by
    hand is refused too: get CI green on the tag production runs, or run
    `scripts/deploy.sh` from a checkout of that tag without
    `GWC_G1_DATABASE_ID` (the script run by hand has no gate).
  - **Do not start `ci` again on the release production runs during the
    soak.** While that run is in progress, or if it turns red, the gate no
    longer passes the tag production runs, and a switch-off in that window
    deploys the release before it as a rollback. For 0.8.3 that is
    0.8.2, whose replies make WireShare ban the cache.
  - **A D1 quota that is already used up.** D1 refuses every query until 00:00
    UTC, so the `g1_off` deploy fails at its migration step. The way out is
    to delete the variable and deploy again after 00:00 UTC.
- **Analytics it cannot read** (the API refuses the token, a reply with
  errors, a reply that does not match the query): the run fails with the
  reason and decides nothing. G1 stays on and unwatched, so a failed run
  without an issue is to be fixed the same day.
- **No D1 row for the last complete hour,** for rows read and rows written,
  with no quota over its limit: the run fails with one `::error::` and
  decides nothing. The G2 cron runs every ten minutes and always writes to
  D1, so a complete hour without a D1 row means stale or broken analytics,
  and counting it as no usage could hide a breach. A breach found all the
  same still switches G1 off. A request count with no row for the hour is only
  a warning, counted as no usage. Any earlier hour with no row is counted as
  no usage without one.
- **A secret that is missing:** the run fails and names it.

A switch-off leaves two things to the owner. First, check the `deploy` run it
started, and that G2 passes the production smoke test: the guard does not wait
for it. If the run failed, check at which step. A failure before the deploy
step (the gate, a migration) leaves G1 on, and the next hourly run asks again
while a projection stays over. A failure of the smoke test after the deploy
step leaves G1 off. Second, **delete the repository variable
`GWC_G1_DATABASE_ID`**: the workflow token cannot change variables, and while
the variable is set the next release deploy turns G1 back on and the guard
keeps running. To go on with the soak later, set the variable again and
deploy.

**Switching G1 off by hand.** Delete the repository variable
`GWC_G1_DATABASE_ID`, then start `deploy` by hand from `main` with `tag` the
release in production (and `rollback` if it is not the highest). The deploy
then renders no G1 binding. To switch off without deleting the variable first,
tick `g1_off` in the same run. Then check that the G1 cron trigger
(`5,15,25,35,45,55 * * * *`) is gone from the Worker's Cron Triggers in the
dashboard and that G2 still passes the production smoke test.

**The guard's trigger.** GitHub drops most of the guard's scheduled runs, so a
Worker of its own, `g1-guard-trigger` (`scripts/g1-guard-trigger/`), starts the
workflow at minute 25 of every hour from a Cloudflare Cron Trigger. GitHub's
schedule stays as a reserve. The Worker holds a GitHub token and nothing else,
has no address and reads no database. It is published by hand, apart from
gwc-edge, so changing it is not a release.
1. **Create the token.** GitHub, Settings, Developer settings, Fine-grained
   tokens. Resource owner: the repository's owner. Repository access: this one
   only. Permissions: Actions, read and write, which adds Metadata, read. An
   expiry some days after the soak. Whoever holds the token can start any
   workflow that can be started by hand, `deploy` with `rollback` included, so
   they can put back an older release that passes the gate (ADR-0029). They can
   also cancel or disable workflows, this guard among them, and delete runs.
   They cannot read secrets, change variables or push code. If it leaks, revoke
   it at once, then check that g1-guard is enabled and which tag production
   runs.
2. **Publish the Worker, then give it the token:**
   `wrangler deploy -c scripts/g1-guard-trigger/wrangler.jsonc`, then
   `wrangler secret put GITHUB_TOKEN -c scripts/g1-guard-trigger/wrangler.jsonc`,
   which asks for the value. A fork first sets its own `GITHUB_REPOSITORY` there.
3. **Check it** after the next minute 25 that is at least 15 minutes away, since
   a new Cron Trigger takes a while to start: a `workflow_dispatch` run in Actions,
   g1-guard. When there is none, the Worker's log has a `guard_not_started`
   line: HTTP 401 is a wrong or expired token, 403 or 404 a missing permission
   or a wrong repository, 422 a workflow that is disabled. Nobody gets mail for that, so the daily look at the
   run list stays.
4. **After the soak**, if G1 goes off: `wrangler delete -c
   scripts/g1-guard-trigger/wrangler.jsonc`, and revoke the token. If G1 stays
   on, replace the token before it expires (`wrangler secret put` again).

It costs 24 invocations a day and one of the account's five Cron Triggers on the
Free plan. gwc-edge uses two with G1 on, and so does a test instance with G1 on.

**What the guard does not do.**
- It sees account usage once an hour, and the reserves are what one hour can
  cost: a burst that exhausts a quota within an hour is not stopped by it.
- It cannot tell G1's usage from G2's, since the quotas are shared.
- It does not run on time. GitHub schedules workflows on a best-effort basis:
  a run can start late, and some are dropped. On the soak's first night, with one
  attempt an hour, runs started only at 00:34 and 07:23 UTC, and none of the
  first eight attempts of the four-an-hour schedule started. The trigger above
  covers that. During the soak the owner looks at the
  guard's run list (Actions, g1-guard) every day, and a gap in it is looked
  into then.
- It does not wait for approvals. Required reviewers on the `production`
  environment, which ADR-0029 asks for before anyone else gets write access,
  would hold the `deploy` run it starts until someone approves it, and the
  switch-off waits with it. Until anyone else has write access there are
  none.
- The issue needs Issues enabled, as for `prod-smoke`.

## Logs

Follow live:

```bash
wrangler tail --format pretty            # everything
wrangler tail --format json | jq 'select(.logs[].message[0] | fromjson? | .outcome == "degraded")'
```

In the dashboard: Workers & Pages → gwc-edge → Observability → Events. Filter on
`outcome`, `kind` or `event`.

**One line per request**, on every path:

| Field | Meaning |
|---|---|
| `kind` | GWC kinds as in `request_log` (`ping`, `hostfile`, `urlfile`, `update`, `other_net`, `limited`, `denied`, `error`), or a page kind (`page`, `stats`, `healthz`, `robots`, `redirect`, `method_not_allowed`, `not_found`, `config_error`, `internal_error`). |
| `net` | Selected network on parsed requests, or `other` for unsupported networks. |
| `client`, `version` | From the query; `-` when absent. |
| `scheme` | `http` or `https`. |
| `outcome` | `ok`, `rate_limited` (over a per-source limit: kind `limited`), `denied`, `degraded`, `malformed`. |
| `rate_limit` | Only `unavailable`, on a request that at least one Rate Limiting binding could not check because it was missing or failed (fail-open, ADR-0005). Absent otherwise, and absent on a request another limiter refused. |
| `hosts_sent`, `caches_sent` | `h|` lines, and `u|` lines other than the cache's own. |
| `d1_ms` | Time spent waiting on D1. |
| `cf_colo` | Cloudflare data centre. |
| `snapshot` | For gets: where the hostfile came from (`memo`, `stored`, `live`, `stale`, `fallback`). |
| `update` | For updates: what each part did, as labels, e.g. `ip:inserted url:domain_full`. `ip:` is `inserted` (stored `unverified`), `refreshed`, `demoted` (new port: back to `unverified`), `requeued` (an `unverified` hub queued again for the cron), `reregistered` (a `dead` hub queued for a new check after its backoff; still `dead`), `backoff` (a `dead` hub within its backoff: nothing written), `queued` (a `dead` hub already waiting for a check), `coalesced`, `full`, `error`, or a decline (`source_mismatch`, `not_public`, `bad_port`, `malformed`, `not_g2`); `url:` is `inserted`, `known`, `full`, `domain_full`, `dead` (the cron deleted it after failed pings in the last 48 h, ADR-0022), `error`, or a decline (`https`, `invalid`, `self`, `not_g2`). On G1, either part can also report `race` (the guarded write lost to a concurrent admission after the checks passed) or `no_counter` (a row of the `counts` table is missing: a damaged database, not a full pool; that admission part writes nothing and the request does not degrade, so look for the label; the other part of a combined update and the sampled post-response count are not blocked). No address or URL. |

No line carries the requester's address.

**Other lines** are not requests: they carry an `event`, no `outcome`.
- `{"level":"error","event":"d1_error","statement":…,"error":…}`: a D1 call failed. `statement` is a name (`read_snapshot`, `live_snapshot`, `binding`, …), never SQL; `error` is D1's own text.
- `{"level":"error","event":"internal_error",…}`: a handler failed; the request line follows with kind `internal_error`.
- `{"kind":"cron","event":"cron_failed","error":…}`: the cron failed. It has no `level`, and comes right after a `d1_error` line with `statement: "cron"`, written for any cron error, D1 or not. A filter on `kind == "cron"` therefore matches failed runs as well as the per-run summary below; add `event` to tell them apart.
- `{"level":"warn","event":"rows_dropped",…}`: rows that could not be decoded were skipped.
- `{"level":"warn","event":"snapshot_unparsable",…}`: a stored document this build cannot read; the cron re-renders the stats part on its next run.
- `{"level":"warn","event":"count_rows_written",…}`: a counter write billed other than 1 row (the budget assumes 1).
- `{"level":"warn","event":"rate_limiter_unavailable",…}`: the Rate Limiting binding failed and is skipped (fail-open): it refuses nothing, though on G1 the other binding can still refuse the update. Logged once per binding and isolate, naming the binding (`GET_LIMITER`, `UPDATE_LIMITER` or, on G1, `G1_GROUP_LIMITER`), so it does not say how long the failure lasted: count the request lines with `rate_limit: "unavailable"` for that.
- `{"kind":"cron",…}`: one per cron run (ADR-0012). Fields:
  `picked` (hubs picked for a handshake), `verified`, `alive_full`, `dead` (verdicts),
  `deleted` (failed `X-Try-Hubs` candidates), `candidates_added`, `purged`
  and `evicted` (`dead` rows removed), `caches_pinged`, `caches_verified`,
  `caches_failed`, `skipped_budget` (picked but not dialled), `leaked_sockets`
  (sockets whose close timed out, usually because their connection never
  opened; each shrinks the run's concurrency until its close succeeds,
  ADR-0019 and ADR-0020), `slot_wait_ms` (time spent waiting for those
  slots to come back),
  `verification_failed` (the verification's D1 work failed: see the
  `d1_error` line; nothing it decided was stored), `subrequests`
  (counted against the run's ceiling of 45), `test_dial`, `ms`,
  `hubs_served`, `caches`, `stats_rendered`, and, from ADR-0021,
  `advertise` (`on` or `off`), `caches_advertised` (at most one a run),
  `adverts_ok`, `adverts_warned`, `adverts_failed` (how each reply was
  classified) and `advert_skipped` (a cache qualified but was not sent the
  advertisement: the ledger or the connection slots had no room, the stamp
  failed as a D1 error (`d1_error` line, statement `stamp_advertised`), or
  `TEST_DIAL` blocked its host; apart from `skipped_budget`).
- `{"kind":"cron_hub",…}`: one per hub checked: `ip`, `port`, `class` (`new`,
  `recheck`, `returning`, `candidate`), `was` (status before), `result` (the
  reply's status code, or `unreachable`, `timeout`, `closed`, `invalid`,
  `blocked`), `now` (status after, or `deleted`), `try_hubs` (entries
  offered). `ip` is set only for a listing (a hub that was or is now listed,
  an `X-Try-Hubs` candidate, a seed); for a self-registration that never
  passed a check it is `null`, since that address is only a requester's.
  On G1 the line reports the verdict the run proposed, written before the
  guarded update. The update applies only to a row that still holds an active
  slot (ADR-0028), so a row that another run already made dead can show
  `now: "verified"` and an `ip` here while the stored row stays dead. The
  `cron_g1` run's `verified`, `alive_full` and `dead` counts come from the
  same proposed verdicts. The table, not these lines, says what was applied.
- `{"kind":"cron_cache",…}`: one per cache pinged: `url`, `result`
  (`verified`, `failed`, `deleted`). A `deleted` URL is recorded in
  `dead_caches`, and its submissions and seeds are declined for 48 hours
  (`url:dead`, ADR-0022). To lift that early:
  `DELETE FROM dead_caches WHERE url = '…'` (matched case-insensitively).
- `{"kind":"cron_advert",…}`: one per advertisement sent (ADR-0021): `url`
  (the cache it was sent to), `pong` (its pong name), `class` (`ok`,
  `warned`, `failed`: the reply's first line containing `OK`, with
  `WARNING` on it, or anything else) and `ms`. The class is logged, never
  stored.
- `{"kind":"cron_leaks",…}`: after the `cron` line of a run that completes
  with leaked sockets (ADR-0019): `leaked`, `settled`, `open_ms` (for each
  close that completed, how long its connection stayed open, from the
  connect call, sorted; never below about 9,000, the handshake deadline
  plus the close timeout), `close_errors` (closes that failed: their slots
  stayed taken, ADR-0020), `unsettled` (still open when the wait ended),
  `waited_ms` (about 30,000 at most).
- `{"kind":"cron_trace",…}`: only with `GWC_TRACE=1`: each hub's full reply
  status and headers. Off by default. Not written for a hub whose `ip` is
  `null`: its headers can carry its address (`Listen-IP`).

A panic writes no request line; it appears as an uncaught exception in the
invocation log.

## `/stats`

| Field | Meaning |
|---|---|
| `hubs.served` | Hubs a hostfile could list at the last cron run: `verified` and `alive_full` hubs seen within the 2 h listing window, before a reply's count limit and its /24 and /16 limits. |
| `hubs.verified`, `alive_full` | Servable hubs seen within the 2 h listing window, at the last cron run. |
| `hubs.unverified`, `dead` | All hubs with that status, whatever their age. |
| `hubs.total` | Every row in `hubs`, expired ones included. |
| `caches.*` | Rows in `caches` by status. |
| `cron` | The last cron run: `last_run_at` and `last_run_ms`, then the fields of the `cron` log line (ADR-0012) except `ms` (here `last_run_ms`), `hubs_served`, `caches` and `stats_rendered`; they include the ADR-0021 fields `advertise`, `caches_advertised`, `adverts_ok`, `adverts_warned`, `adverts_failed` and `advert_skipped`. `test_dial: true` means an integration-test configuration. |
| `requests` | The last 24 h, estimated from 1-in-8 sampling (`sample_rate`). |
| `health.d1_errors_24h` | D1 calls that failed. |
| `health.degraded_responses_24h` | Replies that were not the full reply: a D1 failure, a copy remembered after one, a configuration or internal error. |
| `generated_at` | When the hourly part (`requests`, `health`) was rendered. |
| `schema`, `product`, `git_sha`, `canonical_url`, `window_hours`, `sample_rate` | The document's format version, this build's name and version, its commit, the cache's own URL, the hours the request counts cover (24) and the counters' sampling rate (8). |

### Client codes seen in the field

`requests.by_client` lists the 50 most frequent vendor code and version pairs
of the last 24 h, the rest counted in `other_clients`. Each count is an
estimate: one sampled request shows as 8, and a client that sent only a few
requests may be missing on a given day.

The codes below were seen in production from 2026-11-09 to 2026-11-13,
unless a row gives a later date. The request log line never carries the
User-Agent; `wrangler tail --format json` shows it, under
`event.request.headers`. Tail output also carries the
requester's address and location (`cf-connecting-ip`, the `cf` object): never
paste it into an issue, a pull request or a document.

| Code, version | User-Agent | What it is |
|---|---|---|
| `RAZA 2.7.10.2` | `Shareaza 2.7.10.2` | Shareaza 2.7.10.2, the last official release (SourceForge, 2017). About 60% of the sampled third-party requests over 15 hours on 2026-11-09 and 10. |
| `RAZI 2.7.10.3` | (not in a tail) | ivan386's iShareaza fork: it moved to 2.7.10.3 on 2017-09-25 and to the vendor code `RAZI` on 2017-10-03 ("Soft name change"), and stayed at 2.7.10.3 until ansani's 2.7.10.4 in 2022. |
| `RAZI 2.7.11.x` | `iShareaza 2.7.11.x` | The Prev-I fork, the client this project tests with (`previ.5` and later). ansani's 2.7.10.4 to 2.7.10.6 builds, and this fork's `previ.1` to `previ.4` (2.7.10.6), send `RAZI` too. |
| `RAZA 3.0.0.0` | `Shareaza 3.0.0.0` | No official Shareaza 3.0 exists: probably a self-built or relabelled Shareaza. In one evening's tail it queried about every 30 minutes, Shareaza's default access period. |
| `RAZA 2.2.3.0` | (not in a tail) | Shareaza 2.2.3.0: its source carried that version from November to December 2006 (2.2.4.0). First sampled on 2026-11-13. |
| `ENVY 4.0` | `Envy 4.0` | Envy 4.0, GetEnvy's multi-network P2P client for Windows: tagged `4.0` on 2020-01-21, moved to 4.1 on 2020-02-13. It reports only major.minor, glued to the code on G2 (`client=ENVY4.0`). First sampled on 2026-11-13. |
| `GNUC 1.1.1.6` | `Mozilla/4.0` | GnucDNA, the Gnucleus engine (around 2004), embedded in applications such as Gnucleus and, reportedly, Morpheus and Kiwi Alpha; which application is not known. |
| `SHLN 0.2.0` | `Sharelin-0.2.0` | Sharelin, a terminal G2 leaf for Linux and BSD; its project page shows no activity since 2014. It sends both `connection` and a misspelt `conection` header. It asks with `support=1`, and bans a cache whose reply lacks `i\|support\|gnutella2` (ADR-0024). |
| `DOXU 1.2` | (not in a tail) | Probably g2paranha, the G2 crawler behind crawler.doxu.org. |
| `TEST BCII` | `Beacon Cache II 0.8.0.1 (BCII)` | A Beacon Cache II web cache verifying this one: a ping plus a hostfile get. |
| `SKLL 0.3.6` | `Skulls 0.3.6-<suffix>` | A Skulls web cache verifying this one: a ping. |
| `GCII 8.2.18.10` | `G1G2WebCache/8.2.18` | G1-G2 WebCache V8.2.18.10, a closed-source PHP web cache serving Gnutella, Gnutella2 and Foxy, verifying this one. It pings with `ping=1&net=gnutella-gnutella2&v3=1` while it handles an update that submits this cache's URL, before it replies. First sampled on 2026-11-17. |
| `GWCE smoke` | `Shareaza 2.7.10.6` | `scripts/smoke.sh --prod`, run by the deploy workflow and the daily `prod-smoke` workflow; the script's header says why it uses its own code. |

"(not in a tail)" means the code was seen only in the sampled counters.
Treat the identifications as of those dates: a vendor code can be reused, and
a version can be set by hand.

## `/healthz`

`status` is `ok` (HTTP 200) or `degraded` (HTTP 503). With a missing or invalid
`CANONICAL_URL` or `TEST_DIAL`, `status` is `degraded` and the HTTP code is
500. `test_dial` must be `false` in production: when `true`, the cron dials
only loopback test peers, so every real check fails (ADR-0012). `cron` is:

| Value | Meaning |
|---|---|
| `pending` | No cron run yet and no traffic: a fresh deploy. |
| `never_run` | Requests were served but no cron run has completed: check the trigger. |
| `stalled` | The last completed cron run is over 30 minutes old (three missed runs). |
| `ok` | Running. |

`advertise` is `on` or `off`: the effective `ADVERTISE` mode (ADR-0021).

### Turning advertising on

Advertising is off by default. To turn it on, set the repository variable
`GWC_ADVERTISE` to `on` and start `deploy` by hand from `main` with the tag
production runs (`rollback` set when that tag is lower than the highest; a
variable change deploys nothing by itself, ADR-0029); check that `/healthz`
then reports `"advertise":"on"`. While it is on, each run advertises this cache to at most
one verified cache whose urlfile reply, read whole, lists other caches but not
this one, at most once in 30 days per host, never to a cache whose pong starts
with Skulls (ADR-0021). Watch `cron_advert` lines and the `adverts_*` fields
of `/stats`. To turn it off, set the variable to `off` or delete it, and
start `deploy` the same way.

## Expected failure modes

**Zone protection blocks Shareaza.** Shareaza sends no `Accept` and no
`Accept-Encoding` header. Browser Integrity Check, Bot Fight Mode and managed WAF
rules may answer it with a 403 or a challenge; to Shareaza that is a failure, and
two failures delete the cache from the client.
- Symptom: `/stats` requests fall while the cache looks healthy in a browser;
  few `hostfile` lines in the logs.
- Check: `scripts/smoke.sh --prod <canonical URL>`, which replays Shareaza's
  four request shapes with its headers and names what is wrong (status line,
  content type, compression, missing self line). The `prod-smoke` issue holds
  the same output.
- Fix: the [zone settings](deploying.md#3-zone-settings) in the deployment guide (ADR-0014). A 301 to
  `https://` is Always Use HTTPS; a 403 or an HTML challenge is Bot Fight
  Mode, Browser Integrity Check, Security Level or a WAF rule.

**D1 quota exhausted.** D1 fails every query until 00:00 UTC.
- Symptom: `outcome: degraded` lines and `d1_error` lines; `/healthz` `database: error`;
  `health` counts rising in `/stats` once D1 is back.
- Effect: clients still get a successful reply (pong and the cache's own URL),
  with only the hubs and caches the isolate still remembers from its last
  snapshot; a hub drops out 2 hours after it was last seen (ADR-0007,
  `docs/protocol.md`). Nothing to do but wait for
  00:00 UTC; then find what used the budget (`d1_ms`, request volume by
  `kind`).

**Cron failing or cut short.** The Free plan's limit is 10 ms of CPU per
Cron Trigger, but a `cpuTime` above it is not a symptom by itself: the
production cron measured 27.9 ms at the median and up to 129 ms in the
G2 baseline week ([Optional G1 monitoring](#optional-g1-monitoring)), and
no run was cut short (ADR-0026). A run that ends `exceededCpu` is.
- Symptom: `/healthz` `cron: stalled` or `never_run`; `cron_failed` lines;
  gets logging `snapshot: live` (the read path rebuilt the snapshot itself).
- Effect: hostfiles still work, from the live fallback, at more D1 reads.
- Fix: look at the cron's `ms` in its log line and at what it scans.

**Cron over its subrequest budget.** Every socket, fetch and D1 statement
counts against a ceiling of 45 of the 50 the Free plan allows.
- Symptom: `skipped_budget` above 0 in the `cron` line; new hubs listed later
  than 10–20 minutes after their first update. `skipped_budget` also counts
  hubs and pings left out because leaked sockets held every connection slot
  for longer than the run waits for one (`SLOT_WAIT_MS`, 15 s; ADR-0020).
  Hubs skipped that way still count in `subrequests`, which is charged
  before dialling.
  - A leak follows a handshake or ping whose connection never opened. The
    runtime cannot close such a socket until the attempt fails (ADR-0019).
  - Leaks up to the run's `timeout` results plus its `caches_failed` are
    expected; more is a bug.
  - The `cron_leaks` line says how long they stayed open: about 19,500 ms
    in production on 2026-10-25. Much longer means the platform's connect
    timeout changed: `SLOT_WAIT_MS` must follow it (ADR-0020).
- Effect: the hubs left over wait for the next run (10 minutes).
- Fix: compare `subrequests` with the 50 limit; the queue's reserved shares
  (`gwc_core::verify::Class::reserved`) and `HANDSHAKES_PER_RUN` set the load.

**Hubs flapping between listed and `dead`.** A listed hub becomes `dead` after
two failed handshakes in a row, 10 minutes apart.
- Check: its `cron_hub` lines (`result`); turn on `GWC_TRACE=1` briefly to
  see its replies' headers.
- A `503` with `Shielded leaf node`, `Need an Ultrapeer`, `Ultrapeer
  disabled` or `Wrong Protocol` means it is not a hub; `timeout` or
  `unreachable` usually means a firewall or a host that went away. On
  `gnutella`, a `503` that names no role is judged `dead` as well, whatever
  sent it, except for three WireShare refusals (`docs/protocol.md`).

**Rate limiter unavailable, or limits exceeded.** The Rate Limiting binding
is approximate: Cloudflare counts per location ("local to the Cloudflare
location that your Worker runs in"), eventually consistent across
instances, and a client can exceed the limit before the counts converge.
Traffic spread over many locations, or many source addresses, is not held
to the configured rates. When a binding is missing or fails, it
does not refuse (fail-open, ADR-0005): rejecting Shareaza's requests
would cost the cache its place in their lists (ADR-0002). A G1 update meets
two bindings, so the other one can still refuse it.
- Symptom: request lines with `rate_limit: "unavailable"`, one
  `rate_limiter_unavailable` warning per binding and isolate; or, with the binding
  working, a rising request count from few clients with no `limited` lines.
- On G1 an update meets two limits, its address and then its /24 or /48
  group (`G1_GROUP_LIMITER`, four a minute). With only the address binding
  unavailable the group still counts and can refuse: that request is
  `rate_limited` with no `rate_limit: "unavailable"` on its line. The group
  is then the only limit, so one address can use up its four a minute.
- What it can cost, with no limiter at all:
  - **Gets** read the snapshot, 0 or 1 row each, and write nothing but the
    sampled counter. The 100,000 requests a day are the binding limit, well
    before the 5 million rows read.
  - **Updates** stay bounded by what the write path allows regardless of the
    limiter: one write per hub per 30 minutes (coalescing), new hubs only
    from their own address and only up to 500 live, caches up to 50 and 3 per
    host (ADR-0006, ADR-0010, ADR-0012). An attacker with many addresses can
    still spend writes faster than with the limiter.
- Check: Workers Logs, filtered on `rate_limit`; the D1 dashboard's rows
  written per day; `/stats` `requests.by_kind` and `limited`.
- Fix: a missing binding is a deployment fault (the rendered
  `wrangler.deploy.json` lists `ratelimits`); redeploy. For abuse from a few
  vendors, `CLIENT_DENYLIST`. A strict global limit would need a Durable
  Object, which this design deliberately avoids.

**Verification failing on D1.** The `cron` line says
`verification_failed: true`, after a `d1_error` line naming `cron_queue` or
`apply_cron`.
- Effect: nothing the checks decided is stored, and `last_checked` is not
  written, so the next runs dial the same hubs again (every 10 minutes) until
  it is fixed. Snapshots and `/stats` still update.
- Check: the `d1_error` text; the usual cause is the D1 quota (see above).
  `no such table: dead_caches` means the migrations were not applied:
  `scripts/deploy.sh` applies them before it deploys.

**`TEST_DIAL` in production.** `/healthz` shows `test_dial: true` and every
`cron_hub` line says `blocked` or names a loopback failure; nothing new is
ever listed. Remove the variable.

## Test deployment

A test instance runs beside production with a Worker, D1 databases and
rate-limit namespaces of its own. It never advertises. ADR-0028's abuse drill
runs on it. `scripts/deploy.sh` resolves every name from `GWC_INSTANCE`; a
run without it deploys production, so the script refuses a variable that is
set but empty, and the checks below run before the first `wrangler` call.

1. Choose a name: a lowercase letter, then 1 to 15 lowercase letters or
   digits, and not `g1`. The examples use `drill`.
2. Pick a hostname on a zone of the account: `drill.<zone>`. `wrangler
   deploy` creates its Custom Domain, and replaces whatever Worker held that
   host (it overrides an existing origin and DNS record when it runs
   non-interactively). So the script requires `GWC_PRODUCTION_URL`, the
   canonical URL of production, from the environment and never committed, and
   refuses a host equal to production's or sharing its first label. The host
   must also start with the instance name. Never commit either host. The guard
   trusts that variable: take it from the repository's `GWC_CANONICAL_URL`
   variable (the one the deploy workflow uses), not from memory, because a
   wrong value defeats the comparison. The script also refuses
   `GWC_PRODUCTION_URL` without `GWC_INSTANCE`, so a shell prepared for the
   drill cannot deploy production by omitting the instance.
3. Create the G1 database once, declining the offer to edit the config:
   `wrangler d1 create gwc-edge-drill-g1 --update-config=false`. Its id goes
   in `GWC_G1_DATABASE_ID`. The script creates `gwc-edge-drill` itself.
4. Deploy:

   ```bash
   GWC_INSTANCE=drill GWC_CANONICAL_URL=http://drill.<zone>/ \
     GWC_PRODUCTION_URL=<production's canonical URL> \
     GWC_G1_DATABASE_ID=<id of gwc-edge-drill-g1> scripts/deploy.sh
   ```

   The render goes to `wrangler.deploy-drill.json` (git-ignored) and every
   `wrangler` call of the run passes it with `-c`; production's
   `wrangler.deploy.json` is not touched. The script refuses to run when
   `WRANGLER_CI_OVERRIDE_NAME` or `CLOUDFLARE_ENV` is set in the environment,
   even empty: wrangler would replace the Worker's name, or add an
   environment suffix to it, and deploy the instance over another Worker.
   Every instance call also passes `--env-file /dev/null`, which makes
   wrangler load no `.env` file of the repository (it replaces the default
   files, it does not add to them); a `.env` or `.dev.vars` that mentions
   either variable is still refused, as a diagnostic. Authentication comes
   from the environment or `wrangler login`. One deploy per target at a time:
   `wrangler.deploy-drill.json.lock` (a directory) is held until the run ends;
   if a killed run left it behind and no deploy is running, remove it.
5. `scripts/seed.sh apply` does not know instances yet and refuses to run
   while `GWC_INSTANCE` is set.
6. Tear it down when the drill is done: `scripts/teardown.sh drill`. On a
   terminal it asks for the instance name once. It deletes the Worker
   (`wrangler delete`, with its prompts answered by their non-interactive
   default, yes) and then proves, with `wrangler deployments list --json`, that the
   Worker no longer exists (wrangler's "does not exist" error, code 10007)
   before it deletes either database; `wrangler delete` exits 0 even when its
   confirmation is declined, so its status alone proves nothing. If the check
   cannot tell (no credentials, network), nothing is deleted. A Worker that
   is already gone is not an error: the script goes on to the databases. Each
   database is deleted only if it exists, a failing listing stops the script,
   and every call names the committed `wrangler.jsonc` template (its one D1
   binding has no id, so a `wrangler.json` found elsewhere cannot remap a
   name) and an empty env file. It removes `wrangler.deploy-drill.json`, which
   holds the databases' ids, at the end. It takes the same lock as a deploy
   of the instance, so the two never run at once.

Limits: the instance shares the account's daily quotas with production: D1
rows read and written, Worker requests (100,000 a day on the Free plan) and
Workers Logs events (200,000 a day), which the instance's invocation logging
adds to. Start the drill with the account's headroom checked against the
[reserves above](#optional-g1-monitoring) and watch all four while it runs;
stop it when a projection reaches its quota minus its reserve. No Logs
reserve was measured. Each request writes about two events (its invocation log
and the Worker's request line), so the request stop, 100,000 - 2,303 = 97,697
requests, is about 195,000 events: stop when the dashboard's Workers Logs count
for the UTC day reaches 190,000 (the cron invocations of both Workers account
for the rest), or at the request stop, whichever comes first. An estimate to
replace with a measured figure. Its rate-limit
namespaces are production's ids plus 100 (4901 to 4903), so run one instance
at a time. The instance's peers and caches are real hosts unless the drill
points it at controlled ones.

### Running the abuse drill

`scripts/g1-drill.mjs` runs the cases of ADR-0028's gate 2 against a deployed
test instance. For each operation it records the rows D1 itself reported to
the deployed Worker, statement by statement, beside the local figure and the
ADR's allowance. Once per run it reconciles Cloudflare's hourly totals with
the sum of every statement it saw. It needs the instance deployed with
`GWC_METER=1` and `GWC_G1_DATABASE_ID` (a drill needs G1), wrangler and cargo
from mise, `GWC_PRODUCTION_URL`, an IPv4 connection, and a local resolver that
already resolves the instance's host: the drill sends no request to a name it
cannot resolve and has no connection override.

```bash
GWC_INSTANCE=drill GWC_METER=1 GWC_CANONICAL_URL=http://drill.<zone>/ \
  GWC_PRODUCTION_URL=<production's canonical URL> \
  GWC_G1_DATABASE_ID=<id of gwc-edge-drill-g1> scripts/deploy.sh        # the meter entry
node scripts/g1-drill.mjs --list
GWC_INSTANCE=drill node scripts/g1-drill.mjs --dry-run                  # plan only: no tool, no file
GWC_INSTANCE=drill GWC_PRODUCTION_URL=<production's URL> \
  node scripts/g1-drill.mjs --report-dir <new directory, git-ignored or outside any work tree> \
  [--billing-lag 8] [--stable-wait 5]      # --stable-wait is 1 to 1440 (minutes), --billing-lag 0 to 1440
```

Cases run in the order of `--list` whatever order is named, and can be named
to rerun one in a new report directory. `billing` runs before `switch-off`,
which runs only when named, last, and leaves the instance without G1 and
without the meter entry: **run billing first.** `billing --report-dir <the
run's directory>` reruns it later (each attempt writes its own
`billing-<time>` files); it, like `switch-off`, refuses a directory whose run
was another target (instance, databases, deployed commit or meter entry).
`switch-off` also refuses unless billing has a PASS for the directory, or
`--force-switch-off` says the owner accepts that. `--operator-ip` replaces the
discovery below and must match what the Worker sees. After the drill, tear
the instance down with `scripts/teardown.sh drill`.

- **The meter entry.** `GWC_METER=1 scripts/deploy.sh` (an instance only: the
  script refuses it without `GWC_INSTANCE`, and any value but 1, before the
  first wrangler call) deploys `scripts/g1-meter-worker.mjs` as the entry
  around the same wasm. For each D1 statement of either binding it logs one
  line with the binding, the SQL text with its placeholders and the rows read
  and written from the statement's own meta, and one marker line per
  invocation. It logs no bind value, request, header or address, honours no
  header, changes no response and keeps no state, and a D1 method it does not
  wrap throws. The render is the same as without it. The instance therefore
  writes more log lines than ADR-0009's one per request: they count against
  the Workers Logs reserve above. A run of the drill that reaches the
  instance without the entry stops at the tail proof, which needs the marker.
  The wrapper is `scripts/g1-meter-wrap.mjs` (unit-tested without the wasm):
  `first(column)` throws on a missing column as D1 does; a result without
  usable meta is returned unchanged and logged as a failed-meter line; a
  rejected call is logged and its original error rethrown. The marker and
  the meter lines are the only exception to the one-line rule, on a test
  instance. The entry's identity is proven by that marker alone.
- **Armed late.** The script holds the deploy lock first (a lock held by
  another run makes it refuse at once, whatever the lock's age: the lock is
  checkout-local), then proves the remote database ids, that the host
  resolves, that the fixture names do not (A and AAAA), that the deployed
  Worker's D1 bindings are exactly the instance's two databases (read from
  Cloudflare's settings API with the same token as the billing, read-only,
  before the first HTTP request), that the deployed code is this working
  tree's, and that the tail sees the drill's own request, with the meter
  marker, and is still healthy. The proof get may make the Worker write
  (its own counters): the guarantee is about the drill's SQL, which runs
  nothing before the arming. Only then does it arm, and it writes
  to the G1 database only while armed: a failed preflight, however it fails,
  runs no `d1 execute`. It disarms after the final verified scrub, before
  releasing the lock. A final scrub that fails stops the run before the
  window is closed, billing or switch-off. Every `d1 execute` must return one
  successful result per statement sent, or the run stops with cleanup.
- **Instance only.** The script requires `GWC_INSTANCE` and
  `GWC_PRODUCTION_URL`, resolves every name through `render-config.mjs
  names`, refuses production's names, its host (`canonicalHost` and
  `checkInstanceHost`) and `refuse_name_override`'s variables, accepts only a
  render with exactly the `DB` and `G1_DB` bindings, and checks that the
  account's databases carry the render's ids. Every wrangler call (whoami
  included) names the render by its absolute path, runs from the repository
  root, passes `--env-file /dev/null`, and first checks the render's hash. The
  script holds the deploy lock (`wrangler.deploy-<instance>.json.lock`) for
  the whole run, so `deploy.sh` and `teardown.sh` refuse while it runs (they
  do not wait). curl ignores its config file and any proxy. It also refuses a
  Worker whose commit differs from this working tree in `crates/`,
  `migrations/` or `Cargo.*` (`--allow-code-mismatch` overrides; switch-off
  checks it too). The tail proves the host reaches the instance's Worker, and
  the reconciliation below proves that the instance's G1 database receives
  exactly the statements the Worker reported.
- **The tail is mandatory.** Before any fixture is loaded, a get from the
  drill must show up in `wrangler tail`; the operator's address is learned from
  that event (in memory, never printed) unless `--operator-ip` gives it. Each
  update carries a per-run nonce in its version, so its log line is matched by
  nonce, client, network and kind (`update`, or `limited`, which is an error),
  exactly once, from an invocation that did not fail. A tail that reconnects,
  overflows, reports `overload`, fails to parse, delivers an event without a
  usable time, or ends stops the run, after cleanup. The tail's failure is one
  irreversible fact with its time (an `overload` notice is read from its nested
  `event.type`): it is persisted, the window's reliability ends there and
  billing is INCONCLUSIVE. The tail is stopped and drained before the
  evidence is judged, once: the drill waits for the child's output to end
  (not only its exit), and a timeout, or an event left half-read when the output
  ends, is a reliability failure; what a stop the drill asked for cuts off is
  not. A refusal or admission
  passes only with the exact label of that line (outcome `ok`), the rows read
  back by SQL, and the counters.
- **No third party.** Filler hosts are in 198.18.0.0/15. Neighbour rows in
  the operator's /24 (often an ISP's gateway) are seeded `verified` with a
  `last_checked` in the year 2100 and a `last_seen` outside the snapshot's
  window: they count for admission but the cron never dials them and no
  hostfile lists them, even if a run is abandoned (the tests run the real queue
  and snapshot statements over them, at clocks up to 70 years ahead; the
  guarantee is finite and ends in 2100). Cache URLs are `nx<N>.` names under
  the instance's own host, which the drill checks do not resolve before
  seeding them. **No G1 servent may listen on
  the operator's address during the drill**: a host the operator's address
  registers (the admission cases) is deleted within seconds, but until then a
  cron run would dial it.
- **Cleanup always runs once armed.** Each case ends with a verified scrub of
  the instance's G1 database (in `finally`, and on SIGINT, SIGTERM, SIGHUP or
  exit), and the run starts and ends with one, which also recovers a crashed
  run. A scrub is tried three times, then falls back to a narrow delete; one
  that still fails prints a loud message naming `scripts/teardown.sh
  <instance>` and the next G1 cron tick, and the run exits non-zero. Every
  wrangler and git call runs under a timeout.
- **Timing.** Updates go out at least 61 s apart (the update limiter). A case
  whose state a cron run would consume (pending fillers, an admitted host)
  starts when its updates, checks and cleanup fit in seconds before the next
  tick, and the sensitive interval (which ends at the verified deletion of the
  admitted host) is judged afterwards, on the final set of cron runs, by their
  scheduled times in the tail. A run is matched to its nominal tick, the
  ten-minute slot its scheduled time falls in: Cloudflare's `scheduledTime`
  can trail the tick by seconds (46 s on the first live run). The drill runs
  no SQL from just before a tick
  until that run's summary is seen. A summary is complete when its event carries
  the summary line with a usable duration and a verification result; an
  invocation without it, a failure line or a reduced line clears nothing. One
  deadline, five minutes after the tick, serves every wait (before SQL, after a
  tick, for a case's cron run): a summary still missing then ends the run, even
  if the next tick's run is seen, after the emergency cleanup, which never
  waits and whose scheduling failure is raised again afterwards. The deadline
  is judged on when the drill received the summary, not on the event's own
  time: a summary received after it is as fatal as a missing one. Every G1
  tick from the tail's proof to the disarming is required, in order, so
  waiting for a later tick (or choosing one) never makes up for an earlier
  one; the check runs before any ordinary SQL, in every wait and during the
  opening hold (a miss ends the run). In the closing hold, after the final
  cleanup, a miss is recorded as a reliability failure instead, so the
  evidence is incomplete and billing is INCONCLUSIVE; the hold checks once
  more after its last wait, so a delayed timer cannot step over the final
  deadline, and the drained evidence is judged again up to the tail's stop
  before the run is called complete. Both holds therefore need the summary of
  every G1 tick within five minutes of it (about six ticks each): a tick that
  Cloudflare skips or delays wastes the run, which ends in the opening hold and
  is incomplete after the closing one. That is the fail-safe side, and the
  owner should expect a rerun when it happens. There is no timeout path to
  ordinary SQL. A drill `d1 execute`
  that fails, returns the wrong number of results or reports a failed
  statement ends the run too, after the call is recorded; the cleanup retries
  are independent of it. An update that carries an address (`ip=`) leaves a row
  a cron run would dial, so it goes out only with 120 s before the next tick
  (the worst cleanup that waits for the tick lead takes about 107 s, for one
  call between the update and the deletion: a sensitive case makes exactly one,
  reading back and deleting together). An update with only a URL leaves no such
  row and does not wait for the tick. The time a call takes (20 s) is an
  assumption: a call that overruns it is caught afterwards, by the check that no
  run overlapped the sensitive interval.
  The reconciliation window is anchored to the cases: it opens at a quiet hour
  boundary after the arming and the start scrub (the one call the drill makes
  before the window, ending at least two quiet minutes before it) and before
  the first case (about two quiet minutes after it); all cases and the final
  cleanup run inside it, and it closes at the first hour boundary at least two
  minutes
  after the last operation, with the tail held through it. Every measured
  operation and every `d1 execute` of the drill after the start scrub must lie
  inside hours the window reconciles, or the result is INCONCLUSIVE. The start
  scrub is the one exception: it ends at least two quiet minutes before the
  window opens, and the tail does not see it. A `limited` reply is an
  error, not a result. A full drill takes between 2.5 and 4.5 hours, mostly
  waiting for the two boundaries.
- **The lost race** cannot be produced from one address (limiters, and
  `CF-Connecting-IP` must equal `ip=`); the case says so and points to the
  local test in `scripts/integration.sh`, which covers it. It is not measured
  live.
- **Eviction statement.** Its text comes from `store.rs` through an ignored
  test (`emit_g1_statements_for_the_drill`), so `EXPLAIN QUERY PLAN` and the
  per-operation match use the code's own statement. The plan must show the
  range search of the primary key, as the local test asserts.
- **Per operation.** From the tail, the drill lists the statements the deployed
  Worker ran for each update (leaving out the sampled request counter, which
  runs after the response, as the local figure does) with the rows D1 reported
  for each, and for each cron run the eviction statement. The statement list
  must equal the local one; a refusal must have written nothing and an
  admission something, and each insert or update of an admission must report a
  written row itself (a measurement that moves the writes elsewhere is a FAIL);
  a missing or non-integer figure is INCONCLUSIVE.
  Each statement is judged on its own against the local figure (binding,
  shape, multiplicity, rows read, rows written); an operation whose request
  line lacks the fetch marker, the expected label or the cron's one eviction
  statement, that carries a malformed or rejected meter line, or that ran a
  statement of the other binding the local figure does not hold, is
  INCONCLUSIVE and makes its case INCONCLUSIVE. The recount after the cap (the
  three reconcile statements, from `store.rs`, which must be exactly three
  distinct shapes) is judged against its local figure; without them, without a
  local figure, or with statements that are not the local ones, it is
  INCONCLUSIVE, never recorded.
  The reconcile statement for `hubs_live`, whose repair the case reads back by
  SQL, must report written rows (a FAIL if it reports none); the other two may
  report none.
  Outcomes: `PASS` (the local figure, within the allowance), `DIFFERS` (other
  rows, within the allowance), `EXCEEDS` (over ADR-0028's allowance, or over
  the local figure where the ADR gives none). `EXCEEDS` and `DIFFERS` are
  recorded, not failures: the gate recomputes its estimates. Local figures are
  measured on a local D1 with the drill's exact fixtures, through the same meter
  entry, by `scripts/g1-drill-meter.mjs`, and committed in
  `scripts/g1-drill-figures.json`; a test fails when a statement, the admission
  source, the schema, the fixtures, the metering or the entry changed since.
- **Reconciliation** (the `billing` step, once per run) asks Cloudflare's
  GraphQL Analytics for `d1AnalyticsAdaptiveGroups` (fields from the API's own
  schema), per UTC hour and database: rows read, rows written, and queries.
  The window is the whole UTC hours of the run (above). Each hour is compared on
  its
  own, and observed and billed are persisted per hour, so a difference in one
  hour never cancels another's. For the G1 database, exactly one analytics
  group per hour must come back, and the billed totals must equal the sum of
  the statements the drill saw: every invocation of the
  instance's Worker (the drill's, anyone's: scanners reach a new host within
  minutes, and their statements are counted but nothing else about them is
  kept) and every `wrangler d1 execute` of the drill, from the meta D1 returned.
  The statement count is the completeness check and has no tolerance. Equal is
  `EXACT`; up to 1% off in rows is a pass with the delta shown; beyond keeps the
  gate open until the
  difference is explained (`OPEN`). The instance's other database is shown, not
  gated. Anything missing makes it INCONCLUSIVE: a covered hour in which the
  tail saw no invocation, or in which neither it nor the drill's own calls
  show a statement on the G1 database (invocations of the G2 schedule do not
  count), an observation that was
  not finished (below), an invocation without the
  meter marker, a statement without usable meta, a tail that was unreliable,
  sampled analytics, a `sampleInterval` the schema offers but a reading
  leaves out, a schema that cannot be read (an introspection error, a missing
  type or field list), a figure that is not a non-negative integer, two readings
  `--stable-wait` minutes (at least 1)
  apart that differ (both are validated; they are asked again for up to 25
  minutes), a missing or duplicate group, or a drill call outside the window.
  The instance's other database failing to read, reading unstably or carrying
  malformed meter lines is shown apart, marked `UNUSABLE` or `UNSTABLE` with
  the stability and the count of malformed lines printed, and decides nothing.
  Each query count (`readQueries`, `writeQueries`) is validated on its own
  before they are added.

  A schema that does not offer `sampleInterval` at all is the one permitted
  case, and only after introspection has succeeded and shown the field is
  absent: a schema that cannot be read is INCONCLUSIVE, with the error codes
  only. Then no reading carries sampling metadata, and the report says so. It
  is the owner's accepted evidence threshold, not a proof: the meter counts
  every statement exactly, and an exact match of the statement count between
  the meter and the analytics is what is accepted as showing the reading was
  not sampled. A weighted sample could in principle reproduce an exact
  aggregate, and the live dataset's sampling semantics have not been verified.
  Where the schema does offer the field, every group of both readings must
  carry 1. The report states the schema's offer and the validation of the two
  readings on separate lines.
  A third party's request that straddles a window boundary can still move the
  count: rerun `billing` for the directory. Data lags by minutes:
  `--billing-lag` (default 8) waits after the window. The hours that hold the
  instance's deploy and migrations are outside the window, because the tail did
  not see their SQL. "Billed" is what the account's D1 analytics count; the
  drill shows that this equals the meta D1 returns for each statement, which is
  what ADR-0028's allowances are written in. The token is
  `CLOUDFLARE_API_TOKEN` or the OAuth one `wrangler login` left; it is never
  printed.
- **Output.** The report directory holds `observations.json` and `report.md`
  (written once, never overwritten; the script refuses a directory that
  already holds a run), `tail-<time>.ndjson` (the whitelisted fields of the
  cron summary lines and the drill's own request lines, with their statements
  by shape: no address, URL, client string, error text or location),
  `billing-<stamp>.md` and `.json` per billing attempt, and
  `switch-off-<stamp>.md`
  and `tail-switch-<stamp>.ndjson` per attempt. A stamp is the time to the
  millisecond and a random suffix, and the file is reserved before anything
  runs, so attempts never overwrite each other. `observations.json` (version 7)
  holds the window, the required G1 tick range with each tick's receipt time
  (the drill's local clock, when the first valid summary arrived), per-hour
  counts, the tail's reliability and `complete`,
  which needs the closing hold to have run to its end (`holdDone`), the tail
  proven before the first case, stopped at or after the window's close plus its
  settle time and drained, no failure, and no signal (`interrupted`). A
  reliability failure counts until the tail's output has really closed: after
  the drill asks the tail to stop, the shutdown's own stderr is ignored: an
  overload notice, invalid JSON, a missing timestamp, a reader failure or a
  stderr line that says events were lost (overload, sampling, dropped events,
  a reconnect, a lost connection) still fails it, and a child or stream error
  is not a close. stderr is judged by line (`\r\n`, `\r` or `\n`), whatever
  the chunks, by the rules of the time its text arrived: text received before
  the stop keeps the strict rules even if its newline comes after, an
  unterminated fragment is judged on every chunk (and at 64 KiB), and the tail
  runs with `WRANGLER_LOG=warn`, because wrangler prints its JSON events
  whatever the level while its reconnect warnings need `warn` or lower. What
  the stop itself prints (a signal notice, a shutdown notice, `Tail closed`)
  names no lost events, so after the stop only a line that does fails; this is
  the expected list, not a separate rule. Before the stop every trouble word
  (reconnect, connection lost, disconnect, websocket, closed, overload,
  dropped, sampling, error, fail, warn) fails. A
  measurement that is not complete exits non-zero even when `billing` is left
  out. Billing reads the file from disk and writes the digest it judged;
  `switch-off` accepts only the latest billing attempt, for these observations,
  if it PASSED and the observations are version 7, complete and valid, judged
  again under the current rules (the window's coverage, every required tick's
  summary received in time and, for every hour, the tail's invocations and a
  statement on the G1 database), so an earlier PASS recorded under older rules
  authorises nothing. Cargo's output and
  Cloudflare's error texts are never kept, only a category or an error code.
  Every text masks addresses, ids and the instance's host and zone. The
  directory is resolved to its real path and refused inside any git
  work tree unless git ignores it there (the workspace's `untracked/` is
  ignored). Other people's invocations are kept only as counts per hour.
- **Switch-off** redeploys with `scripts/deploy.sh` without
  `GWC_G1_DATABASE_ID` and without the meter (releasing the lock for it) and
  times, from its start, until Cloudflare's schedule list for the Worker no
  longer holds the G1 cron (the reply's shape is checked, the schedule must be
  there before, the deploy must exit successfully and the schedule must still
  be gone after). A fresh tail, started on the re-read render after the deploy,
  must first show a correlated request of the drill (proving it is fresh), then
  a G2 run (with its summary, verification not failed) at or after the next
  `:x0` tick the G1 schedule would have fired beside, with no `cron_g1` run.
  Two kinds of run are noted and not counted: a run of a tick before the
  removal that Cloudflare dispatched late, and a stale trigger of the removed
  schedule that the redeployed Worker refused (`cron_misconfigured`, logged
  before any D1 call because the Worker has G1 off: no `G1=on`, no `G1_DB`).
  On 2026-12-22 the schedule left the list 28 s after the redeploy started and
  still fired once more, 108 s later, on the new version: G1's D1 cost ends
  with the redeploy once runs already dispatched finish, not with the list.
  The observation lasts through that G1 tick, its five-minute run span and the
  settle time, even when the G2 evidence is in sooner. After the last API
  call the fresh tail is stopped and drained, and then the schedules, the
  tail's health and the absence of G1 are checked again (the proof invocation
  must have succeeded without exceptions); a tail that reconnects or fails
  makes the result INCONCLUSIVE.
- **Tests.** The drill's tests are offline: the D1 executor, wrangler, curl,
  the tail and the clock are fakes, the fixtures run on an in-memory SQLite
  (`node:sqlite`, a SQLite build that may differ from D1's; the fixtures test
  prints its `sqlite_version()` and runs cargo with `--offline`, so the crates
  must be fetched first: CI runs `cargo fetch --locked`), and `wrangler` and
  `curl` shims first on `PATH` (behind the fakes of the tests that replace it)
  record any real call, through an environment variable, and exit 99; the
  suite fails if one was ever called.
- **Residuals, not closed by the drill.** Negative DNS is the local resolver's A
  and AAAA answer, not an authoritative proof. Inbound traffic to the instance
  cannot be restricted. A Custom Domain's ownership is shown only by the tail
  proof and the bindings check. These stay the operator's judgment.

## Deploying safely

`scripts/deploy.sh` applies the migrations, then deploys the Worker
(ADR-0015). The deploy workflow runs it only for a release tag: an annotated
`vX.Y.Z` on `main`'s first-parent history, with green CI on that commit
(ADR-0029, ADR-0018, ADR-0025). A merge to `main` deploys nothing, so `main`
may be ahead of production, and the version that replies carry names the
deployed code. The daily `prod-smoke` check runs `scripts/smoke.sh` from
`main` against the release in production, so a change to `smoke.sh` must stay
compatible with that release until the next one is deployed. Order matters,
because of what can fail between the two steps.

**Releasing.**
1. A release pull request moves `[workspace.package] version` in `Cargo.toml`
   and writes the notes.
2. It is merged, and CI passes on the merge commit.
3. The owner pushes an annotated tag `vX.Y.Z` on that commit, with git or the
   API (`git tag -a vX.Y.Z -m vX.Y.Z <commit> && git push origin vX.Y.Z`).
   Never through GitHub's "Create a new release" form: it is expected to make a
   lightweight tag, and the gate refuses one. CI runs on the tag, and the
   deploy follows when it passes. The run summary records the tag, the commit
   and the Worker version deployed.
4. If the deploy is refused, fails or is cancelled, fix the cause (a
   cancelled one, replaced by a newer pending deploy, has none), then start
   `deploy` by hand from `main` (Actions → deploy → Run workflow) with the
   `tag` input. Re-running the old run would replay it with `main` as it was
   then.
5. Once the deploy and its smoke check have succeeded, publish the GitHub
   Release from the tag. A run that skipped the deploy because the
   configuration was missing is not a release.

Every code change needs a release; an urgent fix is a patch release, one
release pull request and one tag. A change of variables, such as
`GWC_ADVERTISE` or `GWC_G1_DATABASE_ID`, needs only a run of `deploy` started by
hand for the deployed tag, with `rollback` set when that tag is lower than the
highest.

**Release tags.** The ruleset `release-tags` (`refs/tags/v*`: no deletion, no
update, no non-fast-forward, no bypass actor) is in place before the first tag
deploys, so a tag cannot be moved. A mistaken high tag such as `v9.0.0` blocks
the automatic deploy of every lower version. To remove it, switch the ruleset
off, delete the tag, and switch the ruleset on again. Deploying is the owner's
alone because the owner is the only writer: anyone with write access can push
a tag, start the workflow or re-run a deploy, and so can a GitHub App with
write access. A deploy key with write access can push a tag, and CI and the
deploy follow, but the key does not itself start or re-run a workflow: that
takes a token with Actions write access. Before anyone else gets write access,
restrict tag creation to the owner with a separate ruleset, add required
reviewers to the `production` environment, and review who may start or re-run
the workflow.

**Schema changes are expand, then contract.** A migration lands while the
previous Worker is still serving, and stays if the new Worker never
deploys. So every migration must work with the Worker already running:
- **Expand** in one release: new tables, new nullable or defaulted columns,
  and new CHECK values the old code never writes. In SQLite a changed CHECK
  means rebuilding the table, which rewrites every row and its indexes:
  count those rows against the day's write budget, and run such a migration
  early in the UTC day.
- **Contract** in a later release, once no deployed code reads the old shape
  any more: dropping or renaming a column, tightening a CHECK.

A migration reaches production with the next release deployed, possibly
with the migrations of several releases at once. So every prefix of a
release's migrations must work with the Worker serving production at that
moment:
- a failed migration leaves the earlier ones applied (Cloudflare D1), and the
  old Worker keeps running;
- this includes the data the new Worker writes, not only the schema;
- a release may skip an undeployed release only when these conditions still
  hold;
- before a release contracts the schema, check that production no longer runs
  code that needs the old shape.

Migrations are frozen once merged (`migrations/SHA256SUMS`): a mistake is
fixed by a new migration, never by editing one.

**When the migrations succeed but the deploy fails** (permissions, Custom
Domain, build): production runs the previous Worker on the new schema, which
expand-only migrations keep safe. Fix the cause and run the deploy again.
`d1 migrations apply` skips the migrations already applied.

**When the deploy succeeds but the smoke check fails:**
- Read the output of `smoke.sh --prod`. A redirect, a challenge or
  compression is a zone setting ([Zone settings](deploying.md#3-zone-settings)), not the code;
  fix the zone, then run `scripts/smoke.sh --prod <url>` again.
- A failing reply from the Worker itself is the code: roll the Worker back
  (below), then investigate.

**Rolling back.** The Worker and the database roll back separately:
- **The Worker, with a build:** start `deploy` by hand from `main` with an
  older tag as `tag` and `rollback` set (ADR-0029). That tag's `deploy.sh`
  finds no migration to apply, so its Worker runs against the newer schema and
  data. It is safe only when both are still compatible with it. The run does
  not check this, and a rollback past a release that contracted the schema is
  not supported. The rolled-back tag stays the highest, so any new CI run on
  it would deploy it again: its CI is not re-run, and the way forward is a new
  patch release.
- **The Worker alone, without a build:** Workers & Pages → gwc-edge →
  Deployments, then roll back to an earlier version, or `wrangler rollback`.
  Cloudflare keeps the 100 most recent versions. "Resources connected to your
  Worker will not be changed during a rollback": D1 keeps its schema and data,
  so the older code must still work with them. Expand-only migrations
  guarantee that.
- **The schema:** never by reverting a migration file. Write a new migration
  that undoes the change, as a forward step.
- **The data:** D1 Time Travel restores the whole database to a minute in
  the last 7 days (Free plan; 30 days on Paid):
  - `wrangler d1 time-travel info gwc-edge` gives the current bookmark;
  - `wrangler d1 time-travel restore gwc-edge --bookmark=<bookmark>` (or
    `--timestamp=…`) restores it.

  A restore is destructive. It overwrites the database in place and cancels
  in-flight queries, which the Worker answers in degraded mode. It returns a
  bookmark of the state it replaced, so it can be undone.

**Before a destructive migration** (anything a contract step drops or
rewrites):
1. note the Time Travel bookmark;
2. export the database with
   `wrangler d1 export gwc-edge --remote --output=backup.sql`;
3. keep the export outside the repository.

The cache's data can be rebuilt (hubs re-register within hours, and
`scripts/seed.sh` refills an empty cache), so the export is for
convenience. Without the bookmark, though, a bad migration costs the hours
of rebuilding.

None of this runs automatically: restores, exports and rollbacks are
operator actions.

**Deploy refused by the gate** (ADR-0018, ADR-0029). The step "release tag
with green CI?" fails with an `::error::` saying why:
- **The tag name is not `vMAJOR.MINOR.PATCH`** (decimal, no leading zeroes), or
  the `tag` input is empty or mistyped: start `deploy` again with the right
  name.
- **The tag does not exist:** create it with git as an annotated tag on the
  release commit, and push it.
- **The tag is lightweight, or points at a tag:** a lightweight tag comes from
  GitHub's "Create a new release" form. A tag cannot be moved while the
  ruleset is on (see "Release tags" above), so a wrong one is replaced by a
  new patch release.
- **The tag is on another commit than the CI run's** (automatic runs only):
  first check which commit the tag names now
  (`git ls-remote origin 'refs/tags/vX.Y.Z^{}'`) and why it is not the one CI
  tested. The ruleset keeps a tag from moving, so the tag was deleted and
  recreated while the ruleset was off, or the CI run was one started by hand on
  a branch of that name.
  Start `deploy` by hand only when the commit the tag names is the one to
  release; the gate then checks CI on that commit.
- **The commit is not on `main`'s first-parent history within 1,000 steps,
  counting the tip as the first:** it is unmerged, a merged branch's own
  commit, or too far back. Tag the merge commit on `main`.
- **The `Cargo.toml` version differs from the tag,** or the gate cannot read
  `[workspace.package] version`: the release pull request did not move the
  version. Publish a new patch release.
- **CI is missing, `in_progress` or `queued`, failed or cancelled on that
  commit:** the gate never waits. Wait for CI or fix it, then start `deploy`
  by hand. A commit that never got a run, such as one pushed while Actions was
  disabled, needs the `ci` workflow started by hand on the tag (ADR-0025); a
  green run starts the deploy.
- **A higher release tag exists:** only the highest tag deploys on its own.
  To deploy a lower one on purpose, start `deploy` by hand with `rollback`
  set. A mistaken high tag blocks every lower one until it is removed (see
  "Release tags").
- **GitHub API unavailable:** the gate fails closed; run it again later.
  When the message names one of the gate's limits instead (more than 50
  history requests, more than 1,000 CI runs for the commit, 10,000 tags or
  more), running it again does not help. For the history limit, tag a newer
  release commit on `main`.
- **A ref other than `main`, or an event other than a green push or manual CI
  run of this repository:** only `main`'s workflow deploys.

**Deploy fails.** The `deploy` workflow stops at the first failing step of
`scripts/deploy.sh`.
- At `render-config`: `GWC_CANONICAL_URL` is not a lowercase `http://` URL
  on a DNS name, port 80, ending in a path; or `GWC_ADVERTISE` is anything
  but exactly `off` or `on` (the renderer does not trim it; unset or empty
  means `off`).
- At the G1 check, before any migration: `GWC_G1_DATABASE_ID must identify
  gwc-edge-g1`. The variable holds another id, or the database has another
  name. Correct the variable, or delete it to deploy with G1 off.
- At `d1 create` or `migrations apply`: the API token lacks D1 Edit, or the
  account is over its database quota.
- At `deploy`: the token lacks Workers Scripts Edit or the zone permissions
  for the Custom Domain, or the hostname already has a DNS record (a Custom
  Domain needs the name free).
- At the smoke check, with the deploy itself done: zone settings, as above.
  The script retries for two minutes first, since a new Custom Domain takes
  a moment to answer.

**A migration changed after it was merged.** CI fails at "migrations are frozen":
an existing file under `migrations/` no longer matches `SHA256SUMS`. Revert
it and add a new `000N_*.sql` instead (ADR-0015).
