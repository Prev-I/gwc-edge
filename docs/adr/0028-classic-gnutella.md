# ADR-0028: Opt-in Gnutella hosts over HTTP

**Status:** accepted, 2026-12-21, for [#50](https://github.com/gnutella2-community/gwc-edge/issues/50),
released in 0.7.0 switched off. Switching G1 on follows
["Before switching G1 on"](#before-switching-g1-on). Amends ADR-0002, ADR-0006, ADR-0012 and ADR-0024.
Amended by ADR-0032 (the landing page). No UDP, GWC1 output or redirects.

Note, 2026-12-21: gate 2's test deployment is made and removed as the
[runbook](../operations.md#test-deployment) describes. The decision is unchanged.

Note, 2026-12-21: `scripts/g1-drill.mjs` runs gate 2's checks on that
deployment ([runbook](../operations.md#running-the-abuse-drill)). The decision
is unchanged. The drill reads what D1 reports for each statement (rows read and
written, in the statement's own meta) through a meter-only entry, `GWC_METER=1`
on a test instance, which logs one line per statement and one marker line per
invocation beside ADR-0009's one request line and changes nothing else.
"Billed" in the gates means those rows: once per run the drill checks that
Cloudflare's hourly totals for the instance's G1 database equal their sum. The
owner's decisions of 2026-12-21: the per-statement rows are the evidence
(option B); an exact match passes, up to 1% off passes with the delta shown,
and more keeps the gate open until explained; the lost race is covered by
`scripts/integration.sh`, not measured live.

Note, 2026-12-22: the first full drill ran on a test instance, its cases and
billed hours from 09:00 to 11:00 UTC. Every case passed (the lost race skipped,
as above). Each of the 17 measured operations matched its local figure
statement by statement and stayed within this record's figures. Cloudflare's
hourly totals for the instance's G1 database equalled the measured rows
exactly: 472 statements, 9,745 rows read, 1,046 written. In the switch-off
rehearsal the G1 schedule left Cloudflare's list 28 s after the redeploy
started and fired once more 108 s later. That run reached the redeployed
Worker, which has G1 off, and stopped before any D1 call: G1's D1 cost ends
with the redeploy once runs already dispatched finish
([runbook](../operations.md#running-the-abuse-drill)). The decision is
unchanged.

Note, 2026-12-22: the owner accepted gate 2 (*Before switching G1 on*) on
that run's results ([#64](https://github.com/gnutella2-community/gwc-edge/pull/64)).
Gates 3 (the Gnutonium 2.3.0 test) and 4 (the soak) remain. The decision is
unchanged.

Note, 2026-12-22: gate 3 ran against a test instance with G1 on. The released
Gnutonium 2.3.0 Windows build (its checksum checked against the release's
`SHA256SUMS`) ran as an ultrapeer on a publicly reachable TCP port, with this
instance as its only cache. After an hour connected, with inbound peer
connections accepted, it announced itself (`NIUM`, numeric version `2.3.0`,
`ip:inserted`). The next `cron_g1` run checked it on `gnutella`: `200`, from
unverified to verified. It was not full, so `alive_full` did not apply. The
hostfile, read from another address afterwards, listed it. The owner accepted
gate 3. Gate 4 (the soak) remains. The decision is unchanged.

Note, 2026-12-22: the deploy path that gate 4 asks for is settled. `deploy.yml`
passes the repository variable `GWC_G1_DATABASE_ID` to `deploy.sh`, so G1 is on
exactly when the variable is set, and a run started by hand can set `g1_off` to
deploy with G1 off. This replaces "The GitHub workflow remains G2-only. Its next
deploy will disable a manual opt-in" under *Trying the prototype*. The hourly
rule of *When to switch G1 off* is automated by `.github/workflows/g1-guard.yml`
and `scripts/g1-guard.mjs`, which project the account's usage from the GraphQL
Analytics API and start a `g1_off` deploy when a projection reaches its limit;
the owner still deletes the variable
([runbook](../operations.md#the-g1-soak)). FOXY joins CRUX in the shipped
`CLIENT_DENYLIST`, as the owner decided before G1 goes on: a second layer, since
a Foxy vendor is already blanked in every host line and the G1 handshake rejects
a Foxy user agent. The decision is unchanged.

Note, 2026-12-23: gate 4's soak started on 2026-12-22 at 21:36 UTC with v0.8.0.
On its first day no host had registered on G1, and the owner decided to release
v0.8.1 and start the week again from that deploy. The decision is unchanged.

Note, 2026-12-25: in the soak's first two days two WireShare ultrapeers
registered and both were judged `dead`; the log of one check shows that it
answered, with a `503`. WireShare refuses a leaf with a reason and
`X-Try-Ultrapeers`, and no `X-Ultrapeer`, which the check required of every
reply. The check now takes three WireShare reasons in a 503 as the role
([protocol](../protocol.md#optional-gnutella-prototype-adr-0028)); every other
reply still has to name it. The decision is unchanged.

Note, 2026-12-25: the owner decided to release that change as v0.8.2 and start
gate 4's week again from its deploy. The decision is unchanged.

Note, 2026-12-25: the line codes of G1 replies are now in capitals, as the GWC2
specification writes them. WireShare reads nothing else, and it bans a cache
for good when it sees no `OK` after an update. The two that registered in the
soak are recorded once each, though a connected WireShare ultrapeer updates
every hour. An update on `gnutella` gets the capitals with G1 off too, or a switch-off would cost the
same bans. A G1 update that asks for a pong now gets one, and a G1 list leaves
out cache URLs that some readers refuse. G2 replies are unchanged
([protocol](../protocol.md#optional-gnutella-prototype-adr-0028)). The decision
is unchanged.

Note, 2026-12-25: the owner decided to release that change as v0.8.3 and start
gate 4's week again from its deploy. The decision is unchanged.

## Isolation

Give G1 its own D1 binding (`G1_DB`) with the same migrations. Use separate
rate keys and hostfile memory. The same IP can register on both networks.
Only `G1=on` enables G1, including missing and empty `net`. Turning it off
restores the self-only get and stops G1 writes and checks. G2 keeps its
500 live hubs, 150 candidate slots and 50 caches. G2 protocol replies
stay byte-identical with G1 on or off. The databases isolate records,
admission counters and snapshots. Both networks draw on the same account
quotas for D1 rows read, D1 rows written and Worker requests.

Record sampled requests by kind in the selected database, including limited
and denied requests. Each cron renders its own hourly document. Operators
can compare `/stats?net=gnutella` with `/stats`. The landing page and
`/healthz` still use the default database. Malformed queries without a
parsed network and unsupported traffic stay there too.

Run G2 at `*/10 * * * *` and G1 at `5,15,25,35,45,55 * * * *`. Reject
and log other triggers. Each invocation has its own CPU allowance and
45-unit ledger for up to 16 handshakes and two pings. Keep the 90-minute
recheck, 10-minute retry and two-hour listing window. Use the
[G1 handshake and cache ping](../protocol.md#optional-gnutella-prototype-adr-0028).
Ignore peer hints and disable advertising for G1. Only self-registrations
enter its host queue.

Reserve 12 of G1's 16 handshakes for rechecks, two for new hosts and two
for returning hosts. Redistribute unused places in queue order. This lets
the verifier recheck a full batch of 12 successful registrations when
they come due. With G2's priorities, 12 new arrivals every run would leave
four rechecks for 52 established hosts. A sweep would take 130 minutes,
longer than the two-hour listing window.

## G1 admission

Allow 64 active hosts, at most 12 awaiting initial or returning checks.
Two per IPv4 /24 means a full pool spans at least 32 subnets. Replies
still list at most one per /24 and four per /16. A listed host changing
port keeps its active slot. Once past coalescing, the update marks it
unverified and the next snapshot omits it until verification succeeds.
It has a previous check, so it enters the recheck queue even when all
12 new and returning slots are taken.

A host going dead releases its slot. Only an accepted registration after
backoff can leave a dead row with `last_seen > last_checked`. It reserves
space under all three caps and keeps its failures until a successful
handshake. A failed G1 check stamps `last_checked` no earlier than the
stored `last_seen`, so a refresh during the dial cannot reserve a slot.
The cron counts non-dead hosts in the queue batch to leave room for
reserved returns. A successful return consumes its reservation.

Exclude reservations from expiry, the eviction count and eviction itself.
Keep up to 128 other dead hosts for 48 hours, and at most 8 from one IPv4
/24. Evict the lowest failure counts first, oldest check first on ties.
With equal failures, 12 new failures per run can displace a whole history
in 11 runs (110 minutes). With 128 higher-failure rows, a new failure can
lose its history in the same run. Evicted addresses may start again but
still face admission caps.

The per-/24 allowance keeps the 8 rows that rank highest in eviction's
own order: the most failures, then the most recent check. It is part of
the existing eviction statement, so the cron's ledger does not change for
either network. The statement deletes the union of the two rules, at most
100 rows a run. Where both apply, the global overflow is counted before the
/24 trimming, so a run can evict more rows than the final state needs, by
at most the rows the /24 rule trimmed that run. When more than 100 rows
qualify, which 100 go is not specified: all of them qualify. A /24 that
holds 128 dead rows takes two runs to reach 8: 28 remain after the first
(at most 100 rows go) and 8 after the second. Once the backlog has
converged, only the cron creates dead rows and each run trims in the same
batch, so between runs a /24 holds at most 8 dead history rows and its 2
active hosts. That bounds the range scan of a refusal (Admission and
concurrency).

Allow 24 URLs, at most three per cache hostname and three per submitting
IPv4 /24 or IPv6 /48 across hostnames. Migration 0004 stores only a prefix
until deletion. Migration 0005 indexes non-null prefixes, so G2 rows
have no entries in that index.

The G1 update limiter allows one attempt per minute per address (IPv6
/64) and four per minute per registration group (/24 or /48). Four lets
one group fill its three URL slots and retry once. The group is checked
unless the address was limited, so one noisy address cannot drain it. A
failed address binding does not skip it: the two results combine as
limited if either is, otherwise unchecked if either is. While the address
binding fails nothing is counted per address, so every request from a /24
counts against its group and one address can use up its four a minute.
Limits are approximate, local to a data centre and fail open if a binding
is unavailable. The warning for an unavailable binding names each binding
once per isolate, so a missing `G1_GROUP_LIMITER` is not hidden by another
binding's warning.

### Admission and concurrency

In `G1_DB`, `hubs_live` counts active slots including reservations,
`hubs_unverified` counts initial and returning slots, and `caches` counts
all URLs. Check these before looking up the submitting prefix. A full pool
or group refuses the registration without scanning either table. Host
prefixes use a primary-key range from `a.b.c.` inclusive to `a.b.c/`
exclusive. Cache prefixes use the partial index. A missing counter row is
neither room nor a full pool: the update reports `no_counter`. That
admission part writes nothing and does not degrade the request, so a
damaged database shows in the log under its own label. Only the part that
needs the row is blocked: the other part of a combined update, the refresh
of a host that already holds a slot and the sampled post-response count
still run.

When there is room, the admission statement rechecks the caps. For a host
it reads the two counter rows by primary key and the /24's range, not
the `hubs` table. The counters can only overstate. Every admission bumps
them in its own batch, and the cron recounts them in its batch, so a
counter is never lower than the rows it counts between cron runs. That
holds while every statement that makes a row newly active or pending bumps them
in the same batch. A cron verdict is applied only to a row that still holds
an active slot, so two runs that overlap cannot list again a row the other
has failed, which would leave the counters low. The batch is one
transaction, which keeps the recheck atomic. For a URL it
scans the at most 24 `caches` rows, comparing URLs case-insensitively so
two concurrent submissions differing only in path case share one slot.
Only a successful change increments the applicable
counters in the same batch, guarded by `changes() = 1`. A concurrent
admission or verdict can win after the first read. Log that as `race`,
separately from a `full` refusal. The snapshot batch reconciles all three
counts every run. Between a failed verification and reconciliation a
freed slot can briefly look occupied.

### Residual risks

- **The host guard trusts the counters.** `hubs_live` and `hubs_unverified`
  may overstate until the cron's recount and must never understate. That
  holds while every statement that makes a G1 row newly active or pending bumps
  them in the same batch (the comment at `ACTIVE` in `store.rs` says so).
  Two things can break it. An operator can restore a missing row below the
  real count: the runbook restores it at its cap, so the guard refuses until
  the next run recounts it down. Two cron runs can overlap: a verdict now
  applies only to a row that still holds an active slot, so a stale success
  cannot list a row the other run has failed.
- **A stale verdict can overwrite a newer registration.** The guard on a
  verdict says the row still holds an active slot, not that it is the
  registration the run checked. Two runs that overlap, with an eviction and a
  new registration of the same address between them, could let the older
  run's verdict land on the new row. The counters stay conservative, but the
  row's verification state can be wrong. It needs two `cron_g1` runs in
  flight together and predates this change, so the code is not changed now.
  The switch-on gates check it instead: no `cron_g1` run lasts near 10
  minutes, and no two overlap (compare their log timestamps in the drill and
  the soak). If an overlap is seen, carry the queued row's `first_seen` and
  `last_checked` through the G1 verdict and guard the update on them before
  switching G1 on.
- **A rejected verdict still appears in `cron_hub`** and in the run's
  `verified`, `alive_full` and `dead` counts. Both are written from the
  verdicts the run proposed, before the guarded update. A row that
  another run made dead can log `now: "verified"` and its address while the
  stored row stays dead. The table is the record of what was applied; the
  runbook says so next to `cron_hub`.
- **Recycling.** An evicted history row registers again with no backoff. With
  8 rows kept per /24, about 10 addresses of a /24 can take turns, and the 2
  active slots per /24 bound how many are pending at once. Six such /24s,
  about 60 addresses, can keep the 12 pending slots full, so honest new hosts
  read `full`. It costs availability, not budget. The global rule alone left
  about 140 addresses (128 history rows and 12 pending slots).
- **Over-eviction** is at most the rows the /24 rule trims in that run. When
  more than 100 rows qualify, which 100 go is not specified, and each is
  eligible.
- **The sort key** assumes non-negative integers of at most 19 digits and
  IPv4 addresses, and breaks ties by address text.
- **The join order** of `FROM hubs, crowded` is the planner's choice. Either
  order is bounded by the table (192 rows) and by the crowded prefixes (each
  needs 9 history rows, out of about 140).
- **Local figures.** The read figures here come from local D1. The deployed
  `rows_read` and the query plan of the eviction are confirmed by the abuse
  drill.
- **Whole runs read more than their scans count.** A run at full occupancy
  that applied verdicts and evicted rows measured 3,130 to 3,248 reads in
  local D1, against the 3,072 the table allows (16 scans of 192 rows). At
  3,248 on every run that is 25,344 reads a day more than the table counts.
  The margin it comes out of is the 1.51 million reads left of the shared
  five million; with this figure and the crowded /24, 1,373,312 remain
  (1,398,656 − 25,344).

## Trying the prototype

Run `GWC_PORT=28789 scripts/integration.sh` for the local test with fake
peers. The deployment script opts in only when `GWC_G1_DATABASE_ID` names a
separate, pre-created `gwc-edge-g1` database. Before either migration,
a live deploy resolves that name and checks the supplied ID. It renders the binding,
`G1=on` and the second schedule, and applies the same migrations to both.
Omit the variable to disable it. The GitHub workflow remains G2-only.
Its next deploy will disable a manual opt-in.

For a real [Gnutonium 2.3.0](https://github.com/gnutonium/Gnutonium/releases/tag/v2.3.0)
test, configure the cache and a publicly reachable TCP listening port.
Keep the ultrapeer connected for at least an hour and confirm it has
accepted at least one inbound peer connection. Both are required for
automatic announcements. Watch for `NIUM` with numeric version `2.3.0`
and an update to this cache, then a `cron_hub` check on `gnutella`.
A full ultrapeer answers 503 with `X-Ultrapeer: True` and should appear
as `alive_full`. Check the hostfile from another address after verification.

## Daily cost estimate

[Gnutonium's author](https://www.gnutellaforums.com/general-gnutella-development-discussion/104820-gwc-edge-new-open-source-g2-gwebcache.html#post379952)
estimates usage in the high single digits. Gnutonium (`NIUM`) sends
`net=gnutella` and combines its ping with a GWC2 get. It contacts each
cache at most once per hour. After an hour online, an ultrapeer announces
itself to one cache per hour.

Nine always-on clients give at most 216 requests/day to this cache.
Even counting a separate hourly update from every client gives 432.
Adding the 1,750/day high in #50 and 144 runs of each cron gives 2,470
invocations against 100,000.

### Rows written

For the full pool estimate, use 64 hosts refreshing every 30 minutes
(including 12 awaiting verification), 24 caches and 216 gets. Budget
all check slots even though a verified cache is due only every six hours.

| G1 rows written | Per day |
|---|---:|
| 64 hosts × 48 refreshes | 3,072 |
| 16 handshake results × 144 | 2,304 |
| 2 cache ping results × 144 | 288 |
| Up to 3 documents and 3 counter reconciles × 144 | 864 |
| Expected sampled requests (3,072 + 216) / 8 | 411 |
| Total | 6,939 |

Replacing 12 hosts and two URLs every run adds 9,756 writes/day.
Allow four per host (delete, insert and two counters) and nine per URL
(insert and delete with both indexes, one counter, the dead-cache record
and its expiry). That gives 66 × 144 plus 252 sampled counts. Another
1,000 refused registrations add 125 expected sampled writes. With
ADR-0012's 30,000 G2 estimate, this leaves 53,180 of 100,000 writes/day.

### Rows read

Estimate from the SQL in `store.rs`. A normal get reads zero or one snapshot
row. A refresh, port change or requeue uses an IP lookup and a guarded
update. Coalescing and backoff stop after the lookup. Rate-limited
requests skip the admission checks. Count sampling separately.

In local D1, `scripts/integration.sh` measured **3 reads** for a combined
host and URL refusal with 64 active hosts, 128 dead records and 24 URLs,
**3** with the pending and URL pools full, and **9** at the two prefix
caps with global room. All three wrote zero admission rows. These tests use
a fresh IP and hostname. Allow 16 reads for a typical combined refusal,
including up to three same-host rows and a dead-URL lookup.

A subnet lookup also visits any dead history in that /24, and the active
hosts there. Once the cron has trimmed the /24 that is at most 8 dead history
rows plus 2 active hosts. The same script measured **45 reads** for a host
refused in a /24 holding 39 dead rows, 2 active hosts and a reserved return
before the cron ran, and **14** after one run kept 8 of the dead rows, with
the two counters and the host lookup included. The fixture overfills the
/24: it holds 3 active rows (two hosts and the reserved return), and the cap
allows only 2. A /24 at the cap costs one read less: 13. Before the per-/24 allowance all 128 records could share
the prefix, and a refusal read about 130. A /24 of 128 dead rows takes two
runs to trim (100 rows at most per run). At four attempts per minute in one
data centre, sustained all day, a crowded /24 refused on its host costs
5,760 × 13 = 74,880 reads per day. An update that also carries a `url=`
costs more. The script measures that combined refusal in the same
crowded /24 (the fixture, 14 reads for the host) with a URL the full pool
refuses: **15 reads**, 1 more than the host alone. A URL that gets further
reads up to 2 rows of the same host (a third ends the request as
`domain_full`) and 1 `dead_caches` record, then in the pool check the `caches`
counter and up to 3 entries of the submitting group: 7 in all. The estimate allows 7 for the
URL on top of the 13 a host costs at the cap, so 20: 5,760 × 20 = 115,200
reads per day. One more such /24
in another data centre costs the same again. A global refusal skips this
range entirely.

A successful host admission now reads the two counters and the /24's range
twice (preflight and guard), plus the host lookup and the counter update
that follows. In local D1 it measured **13 reads** with 63 active hosts and
128 dispersed dead records (201 before the guard read the counters), and
**29 reads** in a /24 at its allowance of one active host and 8 dead
history rows. Each row of the /24 is read twice, so a few rows not yet
trimmed add 2 each: the estimate allows 32. A lost race at the guard measured 8 when the
counters are full. In the test's overfilled /24 (3 active rows, 8 dead) it
measured **33**, reading each of the 11 rows twice. A /24 at its cap has one
row fewer, so it reads 2 fewer: 31 (inferred, not measured). Both are far
under the 200 the guard read when it scanned `hubs`. A URL still scans up
to 24 `caches` rows in its guard: allow 40 per URL (24 plus 16). The
estimates assume 12 host and two URL replacements per run, with no
additional lost races.

The eviction statement now also ranks the history of each /24 every run.
In local D1 at full occupancy (64 active hosts, 128 dead hosts in 128
/24s) it reads **517 rows** when it evicts nothing, against 194 for the
global overflow alone. The extra 323 is the grouping scan that finds /24s
over their allowance. A run that evicts reads more, for the rows it
deletes: with 12 evicted, the replacements the estimates assume, it read
942 rows against 584 for the global rule alone, and 1,002 when it also
trimmed a /24 (17 deleted). A run that trims a crowded /24 reads more
still: 1,300 rows for the first run on 128 dead rows in one /24 (100
deleted), 380 for the second (20 deleted) and 157 once 8 are left. A ranked
scan with a window function cost 965 rows at full occupancy, because D1
counts the rows a window reads again, so the statement uses none. The
expiry statement is unchanged at 194. The 14 host scans per run below
become 16.

| G1 read allowance with churn and refusals | Rows/day |
|---|---:|
| Cron host scans including the live count, up to 16 × 192 × 144 | 442,368 |
| Per run, up to 576 dead URLs for expiry plus 224 for cache scans, indexed lookups, documents and result rows | 115,200 |
| Hourly totals, two scans of about 800 sampled keys in each 24-hour window × 24 | 38,400 |
| 216 gets at one read and 3,072 refreshes at two | 6,360 |
| 1,728 replacement hosts × 32 and 288 replacement URLs × 40 | 66,816 |
| 1,000 combined refusals × 16 | 16,000 |
| Sampled counter lookups, rounded up | 1,000 |
| Approximate total | 686,144 |

Together with ADR-0012's 2.8 million G2 reads this leaves about 1.51
million of the shared five million, and about 1.40 million with one
crowded /24 refused all day in one data centre (1,513,856 − 115,200 =
1,398,656). Adding the 25,344 reads a day that whole runs read beyond their
scans (Residual risks) leaves 1,373,312. A stalled cron, concentrated
churn, outages, floods and operator queries can change these estimates.

### Before switching G1 on

G1 stays off in production until the owner decides to switch it on. Four
gates come first, in this order.

1. **A G2-only baseline.** A week of hourly account usage with G2 alone, and
   the CPU per schedule, recorded as the reserves in the
   [runbook](../operations.md#optional-g1-monitoring).
2. **The abuse drill on a test deployment.** Use an isolated Worker, route
   and disposable databases of their own. `scripts/deploy.sh` resolves the
   configured database names and deploys the configured Worker, so a run
   with production's names replaces production. A test deployment
   in the production account draws on G2's daily quota, so run it when the
   baseline shows room and watch the account's usage while it runs. Check each of
   these, and record the billed `rows_read` and `rows_written` beside the
   local figure given above. If one exceeds its allowance, recompute the
   estimates before the switch.
   - A global refusal: both pools full.
   - The prefix caps: a /24 at 2 hosts, and 3 URLs per submitting prefix.
   - A concentrated /24, before and after one cron run.
   - Admission, including a /24 that is full.
   - A lost race at the guard.
   - The eviction at full occupancy, with `EXPLAIN QUERY PLAN` run on the
     deployed D1.
   - The recycle case: 8 history rows with 2 failures or more in one /24,
     then one failing address in it. Its row goes in the same run, and the
     /24 still has at most 2 active slots.
   - Two `cron_g1` runs: their log timestamps show no overlap.
   - A missing counter row and its repair: `no_counter`, the row inserted at
     its cap, and the next G1 run recounting it down.

   Rehearse the switch-off and time it, from the redeploy without
   `GWC_G1_DATABASE_ID` to the G1 trigger being gone.
3. **The Gnutonium 2.3.0 test** under *Trying the prototype*.
4. **A soak.** It needs the deploy path settled first: the GitHub workflow
   deploys G2 only, so its next deploy disables a manual opt-in. Then run
   with G1 on for a week and watch:
   - the rate of `ip:race`;
   - any `no_counter`;
   - `rate_limiter_unavailable` naming `G1_GROUP_LIMITER`;
   - `evicted` per `cron_g1` run: the estimates assume 12. One run makes at
     most 16 new history rows (it dials 16 hosts), so evictions sustained
     above about 16 per run mean trimming or abuse, and 100 is the batch
     limit, which means saturation;
   - the duration and the start of each `cron_g1` run: none lasts near 10
     minutes, and no two overlap (Residual risks, stale verdict);
   - account reads against the estimate above.

### When to switch G1 off

For each daily quota, reserve the busiest hour measured in the baseline
week as a buffer for disabling G1. Record the measured reserves in the
runbook.

At each UTC hour, project account usage through midnight as usage since
00:00 UTC plus the last hour's usage times the hours remaining. If any
projection reaches its daily quota minus its measured reserve, omit
`GWC_G1_DATABASE_ID` and redeploy. Use actual account reads, writes and
requests for this decision. The sampled request counts help identify the
cause but cannot measure D1 usage.
