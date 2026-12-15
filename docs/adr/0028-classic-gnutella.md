# ADR-0028: Opt-in Gnutella hosts over HTTP

**Status:** proposed for [#50](https://github.com/Prev-I/gwc-edge/issues/50).
Would amend ADR-0002, ADR-0006, ADR-0012 and ADR-0024. No UDP, GWC1 output or redirects.

## Isolation

Give G1 its own D1 binding (`G1_DB`) with the same migrations. Use separate
rate keys and hostfile memory. The same IP can register on both networks.
Only `G1=on` enables G1, including missing and empty `net`. Turning it off
restores the self-only reply and stops G1 writes and checks. Request counts
stay in the original database under `other_net`. The public dashboard and
health check still describe G2.

Run the same verifier five minutes after each G2 run, in a separate scheduled
invocation with its own ledger (16 handshakes, 2 pings, same 45-unit ceiling).
Keep the 90-minute recheck, 10-minute retry and two-hour listing window.
Use the [G1 handshake and cache ping](../protocol.md#optional-gnutella-prototype-adr-0028).
Ignore peer hints and disable advertising for G1. Only self-registrations
enter its host queue.

Allow 32 host rows including at most 8 unverified ones, and 8 cache URLs.
Keep at most 8 dead hosts after each run to leave room for new
registrations. Count dead hosts against the total so a returning host never
needs an extra slot. The small tables allow admission checks in the write
statement, even when two registrations race. No G2 cap or queue changes.

## Trying the prototype

Run `GWC_PORT=28789 scripts/integration.sh` for the local test with fake
peers. The deployment script opts in only when `GWC_G1_DATABASE_ID` names a
separate, pre-created `gwc-edge-g1` database. It renders the binding,
`G1=on` and the second schedule, and applies the same migrations to both.
Omit the variable to disable it. The GitHub workflow remains G2-only.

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

For the full pool estimate, use 32 hosts refreshing every 30 minutes
(including the 8 unverified ones) plus 216 gets. Budget every check slot
on every run even though verified caches are checked only every six hours.

| G1 rows written | Per day |
|---|---:|
| 32 hosts × 48 refreshes | 1,536 |
| 16 handshake results × 144 | 2,304 |
| 2 cache ping results × 144 | 288 |
| 3 documents and 3 counter reconciles × 144 | 864 |
| Sampled requests (1,536 + 216) / 8 | 219 |
| Total | 5,211 |

Replacing 8 hosts and 2 caches every run adds about 4,212 writes/day.
Each host costs 2 (delete and insert), each cache 6 (both changes including
the host index, plus the dead-cache record and expiry). That is 28 × 144
plus 180 sampled requests. With ADR-0012's 30,000 G2 estimate that leaves
about 60,000 of 100,000 writes/day. These estimates exclude outages and
request floods. Both databases share the account quota. Measure actual
writes, reads and CPU before enabling publicly.
