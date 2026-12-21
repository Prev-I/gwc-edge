# ADR-0028: Opt-in Gnutella hosts over HTTP

**Status:** proposed for [#50](https://github.com/Prev-I/gwc-edge/issues/50).
Would amend ADR-0002, ADR-0006, ADR-0012 and ADR-0024. No UDP, GWC1 output or redirects.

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
/24 trimming, so a run can evict a few rows more than the final state
needs. A /24 that holds 128 dead rows takes two runs to reach 8. Only the
cron creates dead rows, and each run trims in the same batch, so between
runs a /24 holds at most 8 dead rows and its 2 active hosts. That bounds
the range scan of a refusal (Admission and concurrency).

Allow 24 URLs, at most three per cache hostname and three per submitting
IPv4 /24 or IPv6 /48 across hostnames. Migration 0004 stores only a prefix
until deletion. Migration 0005 indexes non-null prefixes, so G2 rows
have no entries in that index.

The G1 update limiter allows one attempt per minute per address (IPv6
/64) and four per minute per registration group (/24 or /48). Four lets
one group fill its three URL slots and retry once. The group is checked
unless the address was limited, so one noisy address cannot drain it. A
failed address binding does not skip it: the two results combine as
limited if either is, otherwise unchecked if either is. Limits are
approximate, local to a data centre and fail open if a binding is
unavailable. The warning for an unavailable binding names each binding
once per isolate, so a missing `G1_GROUP_LIMITER` is not hidden by another
binding's warning.

### Admission and concurrency

In `G1_DB`, `hubs_live` counts active slots including reservations,
`hubs_unverified` counts initial and returning slots, and `caches` counts
all URLs. Check these before looking up the submitting prefix. A full pool
or group refuses the registration without scanning either table. Host
prefixes use a primary-key range from `a.b.c.` inclusive to `a.b.c/`
exclusive. Cache prefixes use the partial index. A missing counter row is
neither room nor a full pool: the update reports `no_counter`, writes
nothing and does not degrade the request, so a damaged database shows in
the log under its own label.

When there is room, the admission statement rechecks the caps. For a host
it reads the two counter rows by primary key and the /24's range, not
the `hubs` table. The counters can only overstate. Every admission bumps
them in its own batch, and the cron recounts them in its batch, so a
counter is never lower than the rows it counts between cron runs. The
batch is one transaction, which keeps the recheck atomic. For a URL it
scans the at most 24 `caches` rows, comparing URLs case-insensitively so
two concurrent submissions differing only in path case share one slot.
Only a successful change increments the applicable
counters in the same batch, guarded by `changes() = 1`. A concurrent
admission or verdict can win after the first read. Log that as `race`,
separately from a `full` refusal. The snapshot batch reconciles all three
counts every run. Between a failed verification and reconciliation a
freed slot can briefly look occupied.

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
hosts there. Once the cron has trimmed the /24 that is at most 8 dead rows
plus 2 active hosts. The same script measured **45 reads** for a host
refused in a /24 holding 40 dead rows before the cron ran and **13** after
one run kept 8 of them, with the two counters and the host lookup included.
Before the per-/24 allowance all 128 records could share the prefix, and a
refusal read about 130. A /24 of 128 dead rows takes two runs to trim
(100 rows at most per run). At four attempts per minute in one data
centre, sustained all day, a crowded /24 costs 5,760 × 13 = 74,880 reads
per day, and one more such /24 in another data centre costs the same
again. A global refusal skips this range entirely.

A successful host admission now reads the two counters and the /24's range
twice (preflight and guard), plus the host lookup and the counter update
that follows. In local D1 it measured **13 reads** with 63 active hosts and
128 dispersed dead records (201 before the guard read the counters), and
**29 reads** in a /24 at its allowance of one active host and 8 dead rows.
Each row of the /24 is read twice, so a few rows not yet trimmed add 2 each:
the estimate allows 32. A lost race at the guard measured 8 when the
counters are full and 29 to 31 inside a /24 at its limits (2 active, 8
dead), against 200 when the guard scanned `hubs`. A URL still scans up
to 24 `caches` rows in its guard: allow 40 per URL (24 plus 16). The
estimates assume 12 host and two URL replacements per run, with no
additional lost races.

The eviction statement now also ranks the history of each /24 every run.
In local D1 at full occupancy (64 active hosts, 128 dead hosts in 128
/24s) it reads **517 rows**, against 194 for the global overflow alone.
The extra 323 is the grouping scan that finds /24s over their allowance.
A run that trims a crowded /24 reads more: 1,300 rows for the first run
on 128 dead rows in one /24 (100 deleted), 380 for the second (20
deleted) and 157 once 8 are left. A ranked scan with a window function
cost 965 rows at full occupancy, because D1 counts the rows a window
reads again, so the statement uses none. The expiry statement is unchanged
at 194. The 14 host scans per run below become 16.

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
million of the shared five million, and about 1.44 million with one
crowded /24 refused all day in one data centre. A stalled cron,
concentrated churn, outages, floods and operator queries can change these
estimates.

### When to switch G1 off

Before enabling G1, measure a week of hourly account usage with G2 alone,
check CPU per schedule and repeat the refusal test on a test deployment.
For each daily quota, reserve the busiest hour measured during that week
as a buffer for disabling G1. Record the measured reserves in the runbook.

At each UTC hour, project account usage through midnight as usage since
00:00 UTC plus the last hour's usage times the hours remaining. If any
projection reaches its daily quota minus its measured reserve, omit
`GWC_G1_DATABASE_ID` and redeploy. Use actual account reads, writes and
requests for this decision. The sampled request counts help identify the
cause but cannot measure D1 usage.
