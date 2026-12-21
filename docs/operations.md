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
Before the first G1 run it returns 503. Plain `/stats`, the landing page
and `/healthz` continue to describe the default database. With G1 off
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
`GWC_ADVERTISE` to `on` and deploy; check that `/healthz` then reports
`"advertise":"on"`. While it is on, each run advertises this cache to at most
one verified cache whose urlfile reply, read whole, lists other caches but not
this one, at most once in 30 days per host, never to a cache whose pong starts
with Skulls (ADR-0021). Watch `cron_advert` lines and the `adverts_*` fields
of `/stats`. To turn it off, set the variable to `off` or delete it, and
deploy.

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
- Fix: the zone settings in the README deployment guide (ADR-0014). A 301 to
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
  `unreachable` usually means a firewall or a host that went away.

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

## Deploying safely

`scripts/deploy.sh` applies the migrations, then deploys the Worker
(ADR-0015). The deploy workflow runs it only for `main`'s tip with green CI
on that commit, from a push or a CI run started by hand on `main`
(ADR-0018, ADR-0025). Order matters, because of what can fail between
the two steps.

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

Migrations are frozen once released (`migrations/SHA256SUMS`): a mistake is
fixed by a new migration, never by editing one.

**When the migrations succeed but the deploy fails** (permissions, Custom
Domain, build): production runs the previous Worker on the new schema, which
expand-only migrations keep safe. Fix the cause and run the deploy again.
`d1 migrations apply` skips the migrations already applied.

**When the deploy succeeds but the smoke check fails:**
- Read the output of `smoke.sh --prod`. A redirect, a challenge or
  compression is a zone setting (README, "Zone settings"), not the code;
  fix the zone, then run `scripts/smoke.sh --prod <url>` again.
- A failing reply from the Worker itself is the code: roll the Worker back
  (below), then investigate.

**Rolling back.** The Worker and the database roll back separately:
- **The Worker:** Workers & Pages → gwc-edge → Deployments, then roll back to
  an earlier version, or `wrangler rollback`. Cloudflare keeps the 100 most
  recent versions. "Resources connected to your Worker will not be changed
  during a rollback": D1 keeps its schema and data, so the older code must
  still work with them. Expand-only migrations guarantee that.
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

**Deploy refused by the gate** (ADR-0018). The step "main's tip, with
green CI?" fails with an `::error::` saying why:
- **CI still `in_progress` or `queued`:** wait for it, then run the deploy
  workflow again by hand on `main`.
- **CI failed or was cancelled, or there is no CI run on main** for the
  commit: fix CI. A commit pushed while Actions was disabled, or brought in
  by a fork sync that started nothing, never got a run: run the `ci`
  workflow by hand on `main` (ADR-0025); a green run starts the deploy.
- **GitHub API unavailable:** the gate fails closed; run it again later.
- **A ref other than `main`:** only `main` deploys.

A notice "no longer the tip of main" is not a failure: the newer commit's
own run deploys it.

**Deploy fails.** The `deploy` workflow stops at the first failing step of
`scripts/deploy.sh`.
- At `render-config`: `GWC_CANONICAL_URL` is not a lowercase `http://` URL
  on a DNS name, port 80, ending in a path; or `GWC_ADVERTISE` is anything
  but exactly `off` or `on` (the renderer does not trim it; unset or empty
  means `off`).
- At `d1 create` or `migrations apply`: the API token lacks D1 Edit, or the
  account is over its database quota.
- At `deploy`: the token lacks Workers Scripts Edit or the zone permissions
  for the Custom Domain, or the hostname already has a DNS record (a Custom
  Domain needs the name free).
- At the smoke check, with the deploy itself done: zone settings, as above.
  The script retries for two minutes first, since a new Custom Domain takes
  a moment to answer.

**A migration changed after release.** CI fails at "migrations are frozen":
an existing file under `migrations/` no longer matches `SHA256SUMS`. Revert
it and add a new `000N_*.sql` instead (ADR-0015).
