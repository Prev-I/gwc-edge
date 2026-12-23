# Field test plan

How to prove that a deployed `gwc-edge` works for real Shareaza clients and
hubs, and how to bring it into the G2 network. Stage 1 was first run against
production on 2026-10-25; the table at the end records what each stage found.

Each stage has:
- what to do;
- what to watch;
- what counts as passing.

Record the results in the table at the end. Stop at the first stage that
fails, and use `docs/operations.md` to find out why.

## Before you start

- [ ] **The cache is deployed** ([Deploying](deploying.md#deploying)), and
  `scripts/smoke.sh --prod <canonical URL>` passes.
- [ ] **`/healthz`** shows `"status":"ok"`, `"cron":"ok"` and
  `"test_dial":false`.
  - After the very first deploy, the cron trigger can take a while to start:
    on 2026-10-25 the first run came 17 minutes after the deploy.
  - Until then `/healthz` reports `"cron":"never_run"` (`"pending"` if
    nothing has been requested yet) and `/stats` answers 503. Wait for the
    first run before stage 1.
- [ ] **The `prod-smoke` workflow** is green, if you deploy from GitHub.
- [ ] **Workers Logs are open:** Workers & Pages → gwc-edge → Observability.
  Also open the `/stats` page.
- [ ] **A Windows machine or VM with Shareaza 2.7.10.2 or a Prev-I fork
  release.**
  - The official 2.7.10.2 is what most of the G2 network runs, and sends
    `client=RAZA`.
  - The `docs/ORACLE.md` of github.com/Prev-I/Shareaza covers running
    2.7.10.2 and the fork's current release (2.7.11.x) under Wine on Linux.
    WSL2 is untested there.
  - The fork's builds send `client=RAZI`, not `RAZA`. Stages 2 and 3 were run
    with its 2.7.11.1 and 2.7.11.2. The same document lists the security
    flaws its audit found in code added after 2.7.10.2, and the fork releases
    that fix them. Stage 3 keeps the client running as a public hub for hours:
    stay with it.
  - For stage 3 you also need:
    - a public IPv4 address, not behind carrier-grade NAT;
    - one TCP port forwarded to it (Shareaza's default is 6346).
- [ ] **A backup of Shareaza's `Discovery.dat`** (in Shareaza's data folder),
  so you can restore the client's own cache list afterwards.

Throughout, `http://gwc.example.org/` stands for your canonical URL.

## Stage 1: seed the cache

A new cache knows no hubs. Seed it once, then let the cron verify what came
in. Without `GWC_SEED_FROM`, the seed asks the known caches
(`gwc_core::seed::KNOWN_CACHES`, ADR-0027) in order, `dkac` first, until one
offers a hub. (When this plan was written, `dkac` was the one other G2 cache
known to be alive.)

```bash
GWC_CANONICAL_URL=http://gwc.example.org/ scripts/seed.sh fetch seed.sql
less seed.sql                       # review: one INSERT per hub and cache
scripts/seed.sh apply seed.sql      # stores exactly that file
```

`apply` writes to the deployed D1, so wrangler must be authenticated on the
machine that runs it:
- either `wrangler login`;
- or `CLOUDFLARE_API_TOKEN` (with D1 Edit) and `CLOUDFLARE_ACCOUNT_ID` in the
  environment.

The deploy workflow's token lives only in GitHub and cannot be used here.
A `seed.sql` at the repository root is git-ignored.

The script:
- **Asks the source once each** for its G2 hostfile and urlfile, in
  `fetch`. The source is `GWC_SEED_FROM`, or else the first known cache that
  offers a hub. `fetch` fails and writes nothing if no source offers a hub.
  An error page or a refusal therefore cannot pass for a seed.
- **Keeps what this cache's own rules accept:**
  - public IPv4 hubs on port 1024 or above, at most 100;
  - canonical `http://` caches, at most 3 per host, never this cache. The
    source itself is one of them. Without `GWC_SEED_FROM`, every known cache
    comes first, so the per-host cap keeps them ahead of the source's own
    list;
  - no cache the cron deleted after failed pings in the 48 hours before
    `fetch` ran (ADR-0022). The bound is fixed when `fetch` writes the file,
    so a file applied later errs towards skipping.
- **Stores them for verification only.** Hubs go in as `unverified` (source
  `seed`) and caches as `pending`. Nothing is served before the cron has
  checked it.
  - Seeds share the cron's queue with new registrations. A full seed of 100
    hubs takes about an hour of runs, during which a hub registering itself
    may wait longer than usual.
  - `apply` stores the file with a D1 query, not an import, so the running
    cache is not interrupted. If `apply` reports an error, nothing was
    stored: fix the cause and run it again on the same file.

A read-only dry run on 2026-10-24 found 11 hubs and 20 caches. The
production fetch on 2026-10-25 got the same counts and wrote 11 hub and 19
cache inserts.

**Watch**, over the next three cron runs (30 minutes):
- the `cron` log line: `picked` near 11 at first, then `verified`,
  `alive_full` and `dead`;
- one `cron_hub` line per hub, with `class: "new"`;
- one `cron_cache` line per cache pinged, 2 a run;
- a `cron_leaks` line after any run that completes with leaked sockets;
- on `/stats`, `hubs.served`.

`/stats` also carries the last run's `cron` figures, most fields of the `cron`
log line (see `docs/operations.md`), so the counters can be followed without
the logs.

**Passing:**
- at least one seeded hub is `verified` or `alive_full`;
- a G2 hostfile get lists it:

  ```bash
  curl -s -A 'Shareaza 2.7.10.6' -H 'Accept:' -H 'Accept-Encoding:' \
    'http://gwc.example.org/?get=1&hostfile=1&net=gnutella2&ping=1&client=GWCEsmoke'
  ```

  `GWCEsmoke` is the client code `smoke.sh --prod` sends, so these requests
  are not counted as a real client's.

- the `cron` line shows `verification_failed: false` and `subrequests` at
  most 45;
- **leaked sockets only where expected** (ADR-0019):
  - `leaked_sockets` is at most the run's `cron_hub` lines with `result:
    "timeout"`, plus its `caches_failed`;
  - `skipped_budget` is above 0 only when `leaked_sockets` reached 5 or
    `subrequests` reached 45.

## Stage 2: Shareaza as a leaf

This checks that a client which knows only this cache can bootstrap from it.

The menu paths below are those of Shareaza 2.7's windowed mode. In the
tabbed mode most of these windows are under **View → Advanced** instead.
Menu names may differ slightly between builds.

1. **Close Shareaza.** Back up `Discovery.dat` if you have not yet.
2. **Start Shareaza with G2 only:** turn off Gnutella, eDonkey and the
   others in the network settings.
3. **Make this cache the only one.** Open the Discovery window (F9, or
   View → Discovery). Remove the other GWebCaches, and the UDP host caches
   too (UKHL entries), which also hand out hubs.
4. **Add this cache.** Right-click in the Discovery window and choose
   **Add Service…**. Set **Type** to **G2 GWebCache**, then enter the
   canonical URL exactly, including any final `/`.
   - **The dialog does not check the URL** (`docs/protocol.md`, "Cache URL
     validity"). Without the final `/`, Shareaza on Windows sends every
     query twice in one request.
   - **The dialog starts on *G1 GWebCache*.** Left there, the cache is
     flagged G1 only (`docs/protocol.md`, "Failures and removal"). With
     G1 off since step 2, Shareaza would then never ask it.
   - *G1/G2 GWebCache* also works: with G1 off, only G2 queries are sent.
     A `gwc:` link adds the cache that way (`docs/protocol.md`, "Failures
     and removal").
5. **Empty the host cache** (View → Host Cache, then clear it), so that
   Shareaza has to ask a cache for hubs.
6. **Check the list again.** Just before connecting, make sure the Discovery
   window still lists only this cache. Shareaza may restore its default
   services when its list gets short.
7. **Connect.**

**Watch:**
- **Workers Logs:** within a minute, a `hostfile` line, then a `urlfile`
  line right after it. Shareaza sends the urlfile query only while it knows
  fewer than 10 caches. Both lines should have `client: "RAZA"` (`"RAZI"`
  for the Prev-I fork), the Shareaza version, `outcome: "ok"`, and for
  the hostfile `hosts_sent` above 0.
- **Shareaza's Discovery window:** this cache's access count goes up, and its
  failure count stays at 0. Two failures in a row remove a cache from
  Shareaza's list, entirely.
- **Shareaza's System window** (View → System): it reports the cache's reply
  and then connects to the hubs it listed.

**Passing:**
- **A hub from this cache.** Shareaza connects to at least one G2 hub, and
  that hub's address is among those in this cache's hostfile reply. Run the
  `curl` from stage 1 and compare.
- **No failure** for this cache in the Discovery window after two queries.
  Shareaza waits at least 30 minutes between queries to the same cache, so
  check again after half an hour.

**If it fails:**
- the access count rises, but so does the failure count;
- no log line appears at all.

Run `scripts/smoke.sh --prod`. It names a redirect, a challenge, compression
or a missing reason phrase. Then check the [zone settings](deploying.md#3-zone-settings) (ADR-0014).

## Stage 3: Shareaza as a hub

This checks the write path and the verifying cron with a real hub: the
project's definition of done, outside the test suite.

1. **Make Shareaza a hub.** In the G2 settings, set it to hub mode, with the
   forwarded port as its listening port.
2. **Keep this cache among its working caches.** Shareaza sends updates only
   to caches it has used successfully, with at least one access and no
   failures (`docs/protocol.md`, "When Shareaza talks to a cache").
   - Stage 2's urlfile reply also taught Shareaza the caches this one lists,
     and any of them that works can receive the update instead.
   - The first update may therefore go elsewhere for a few hours. Removing
     the other caches from the Discovery window again shortens that.
3. **Leave it running.** Shareaza registers a hub only once it has been a
   stable hub for 2 hours with at least 4 neighbours, and then at most once
   an hour (`docs/protocol.md`, "When Shareaza talks to a cache").

**Watch:**
- **The update:** an `update` log line with `ip:inserted`. A
  `url:inserted`/`url:known` part appears too if Shareaza submitted a cache.
  If you see `ip:source_mismatch`, the address Shareaza reports is not the
  one it connects from (NAT, or IPv6), so the cache stores nothing.
- **The check, within 10 to 20 minutes:** a `cron_hub` line with `class: "new"`,
  `result: "200"` (or `"503"` when the hub is full) and `now: "verified"`
  (or `"alive_full"`).
- **The listing:** a hostfile get now lists the hub. On `/stats`,
  `hubs.verified` (or `alive_full`) went up by one.

**Passing:**
- the hub is listed within 20 minutes of its first update, or within about
  an hour if a full seed was applied just before;
- it stays listed while it keeps running. It is re-checked every 90
  minutes, and its updates refresh it hourly.

**If it fails:**
- a `cron_hub` line with `result: "timeout"` or `"unreachable"` means the
  port is not reachable from the internet: check the forwarding;
- `503` with `Shielded leaf node` or `Need an Ultrapeer` means Shareaza was
  not in hub mode;
- `GWC_TRACE=1` (a Worker variable, set briefly) logs each reply's headers.

## Stage 4: announce the cache

Ask `dkac` to list this cache:

```bash
curl -s -G -A 'gwc-edge' 'http://dkac.trillinux.org/dkac/dkac.php' \
  --data 'update=1&net=gnutella2&client=TEST' \
  --data-urlencode 'version=gwc-edge (announce)' \
  --data-urlencode 'url=http://gwc.example.org/'
```

**Do this once.** Caches limit how often one address may update them. If
the reply is not an `OK`, wait an hour before trying again.

**Watch:**
- **dkac's verification ping:** soon afterwards, a `ping` request line in
  this cache's logs whose `client` is neither `RAZA` nor `RAZI`. The logs
  never carry the requester's address, so the client code is how dkac's
  request shows.
- **dkac's listing:** later, this cache in dkac's urlfile:

  ```bash
  curl -s 'http://dkac.trillinux.org/dkac/dkac.php?get=1&urlfile=1&net=gnutella2&client=TEST&version=gwc-edge'
  ```

**Passing:** dkac lists the canonical URL. From then on, Shareaza clients
that use dkac learn this cache too, and `hostfile` and `urlfile` requests
from other addresses start to appear in the logs.

## Stage 5: a week in the network

Leave the cache running for a week. Then look at the following:

| What | Where | Healthy |
|---|---|---|
| Uptime as Shareaza sees it | `prod-smoke` workflow, `/healthz` | green every day; `status: ok`, `cron: ok` |
| Hubs listed | `/stats` `hubs.served` | close to the G2 network's hub count (about 35, http://crawler.doxu.org/) |
| `dead` rows | `/stats` `hubs.dead` | stable or slowly varying; not climbing towards 1,000 |
| Requests | `/stats` `requests` | mostly hostfile and urlfile gets from G2 client software listed in `docs/operations.md`, "Client codes seen in the field" (not the caches, crawler or smoke-test rows there; `client` `GWCE`, `version` `smoke`, is `smoke.sh --prod` or the stage 1 `curl`); `limited` and `denied` small |
| D1 health | `/stats` `health` | `d1_errors_24h` and `degraded_responses_24h` at 0 |
| D1 budget | Cloudflare dashboard → D1 → gwc-edge → Metrics | rows written well under 100,000 a day (expected about 5,000); rows read under 5 million |
| Cron cost | `cron`, `cron_hub` and `cron_leaks` log lines | `ms` under 120,000 (it includes `slot_wait_ms`, the waits for leaked sockets' slots, ADR-0020; the final wait for leaked sockets comes after it, in `cron_leaks` `waited_ms`); `subrequests` at most 45 (the cron's own ledger of sockets, fetches and D1 statements, `gwc_core::verify::Ledger`, not Cloudflare's count, so it cannot show whether Cloudflare counts sockets as subrequests); `leaked_sockets` only as stage 1 allows (ADR-0019); `skipped_budget` above 0 only with `subrequests` at 45 or `slot_wait_ms` of at least 15,000 (ADR-0020 tightens stage 1's rule: a leaked socket's slot comes back once its close succeeds) |
| CPU | Workers & Pages → gwc-edge → Metrics | CPU time per invocation well under 10 ms, cron included (not met by the production instance, and accepted: ADR-0026 says why, and what would reopen it) |
| Logs | Workers Logs | no `cron_failed`, `internal_error` or unexpected `d1_error` lines |

**Passing:**
- every row above is healthy for the whole week;
- the `prod-smoke` workflow opened no issue.

Then propose the cache for a Shareaza default list ([Getting
listed](deploying.md#getting-listed)): one line, `2 http://gwc.example.org/`,
in the list's Gnutella2 block.

## Afterwards

**Restore Shareaza's own cache list** (the backed-up `Discovery.dat`) on the
test machine, so that it does not keep relying on one cache.

**Do not take a cache down casually.** Clients that know it drop it after
two failed requests, and they do not add it back on their own. To pause it,
keep it answering: a deploy that serves no hubs still keeps its place.

## Results

| Stage | Date | Result | Notes (counts, anomalies, links to logs) |
|---|---|---|---|
| 1. Seed | 2026-10-25 | Passed (under ADR-0019's criterion) | 11 hubs and 19 caches seeded from dkac (counted in the seed file; the caches match `/stats`). Cron runs at 20:50, 21:00 and 21:10 UTC: `picked` 11, 16, 15; `verified` 5, 0, 7; `alive_full` 4, 1, 5; `dead` 2, 5, 3; `deleted` 0, 5, 3; `candidates_added` 19, 2, 15; `subrequests` 37, 42, 41; `verification_failed` false throughout. After the first run a G2 hostfile get listed 9 hubs; after the third `hubs.served` was 22. Caches: 4 verified, 2 failed, 13 pending. **Initially not passing** (the first criterion): `leaked_sockets` was 1, then 5, then 0. With 5 leaked, the second run left 10 hubs for later (`skipped_budget` 10). Every other criterion held. Cause found (ADR-0019): a socket whose connection never opened cannot be closed early. The 21:30 and 21:40 runs, the first logged per hub, meet the new criterion: 5 leaked sockets for 5 timeouts, with 2 hubs skipped once all 5 slots had leaked; then 2 for 2, none skipped. The earlier runs were not logged per hub. **Confirmed** over the runs at 22:20, 22:30 and 22:40 UTC, with `cron_leaks`: `leaked_sockets` 1, 3, 0 for 1, 3, 0 timeouts (plus 2, 1, 0 failed pings); `skipped_budget` 0 throughout; `subrequests` 35, 33, 24; `hubs.served` 24, 23, 23; every leaked socket closed during the wait, its connection open 19,280 to 19,507 ms from the connect call (ADR-0020). |
| 2. Leaf | 2026-11-09 | Passed (hub match inferred) | The Prev-I fork's Shareaza 2.7.11.1 on Windows 10 x64 (`client: "RAZI"`, `version: "2.7.11.1"`, user agent `iShareaza 2.7.11.1`), G2 only, this cache the only service in the Discovery window, host cache emptied. 11:13:41 UTC: a G2 `hostfile` get, `outcome: "ok"`, `hosts_sent` 20, `snapshot: "stored"`. Shareaza then connected to hubs; with this cache its only source of hubs, they came from that reply, though the addresses were not compared. The `urlfile` get that should follow was not captured: the `wrangler tail` session ended one second later. The Discovery window afterwards listed other caches, which points to it but does not prove it, since Shareaza can also restore its default services. 12:29:19 UTC, a second query asked by hand: `hostfile`, `ok`, `hosts_sent` 20, and no `urlfile`, consistent with Shareaza now knowing at least 10 caches. The owner then read this entry as at least 2 accesses and 0 failures. **Anomaly:** both requests arrived with the whole query twice (`/?get=1&hostfile=1&…&getuptime=1?get=1&hostfile=1&…&getuptime=1`). The cache had been added by hand as `http://gwc.example.org`, without the trailing `/`, which the Add Service dialog accepts unchecked. Re-added with the slash, the same client sent the query once (12:30:01 UTC, `ok`, `hosts_sent` 20), and the re-added entry started over (its first query: 1 access, 0 failures); the old entry's counts were lost with it. Harmless for gets, since each parameter's first value wins; a doubled update would have glued part of the hub's address to the version, fixed by pull request #22 before stage 3 (`docs/protocol.md`, "Cache URL validity"). |
| 3. Hub | 2026-11-09 | Passed (listed from `X-Try-Hubs` before its first update) | The Prev-I fork's Shareaza 2.7.11.2 (`previ.7`) on Windows 10 x64, G2 hub mode from about 19:25 UTC, port forwarded, 6 hub connections and about 40 neighbours. A first attempt with 2.7.11.1 (`previ.6`), in hub mode from 13:59 UTC, sent no update here in 4 hours, most likely because Shareaza held other caches it had used: an update goes to one of them at random (`CDiscoveryServices::GetRandomWebCache`). For the second attempt this cache was the only G2 cache with accesses. Shareaza restores its default caches whenever its list falls below its minimums, among them 5 G2 services (`CDiscoveryServices::EnoughServices`), so they cannot be removed for good, but a cache with no accesses cannot receive an update (`docs/protocol.md`, "When Shareaza talks to a cache"). **The hub was listed before it updated** (inferred; those cron runs were not tailed): the 20:00:16 UTC run stored it as an `X-Try-Hubs` candidate offered by a hub it checked (`source: try_hubs`, `first_seen` 20:00:16), and a later run's handshake verified it. **Its updates:** 21:23:40 UTC, about 2 hours after it entered hub mode, `client: "RAZI"`, `version: "2.7.11.2"`, `outcome: "ok"`, `update: "ip:refreshed"`, which confirms the listing: only a `verified` or `alive_full` row on the same port is refreshed. 22:23:41, an hour later, the same. The stored version is `2.7.11.2`: the cache URL had its final `/`, so the query was not doubled. **It stayed listed:** a cron re-check at 21:40:17 kept it `verified` with 0 failures. At 04:58 UTC on 2026-11-10 it was still `verified`, with 0 failures, its latest re-check at 03:50:16, its latest update at 04:23:52, and 102 of 300 leaves. The insert-then-verify path (`ip:inserted`, then a `cron_hub` line with class `new`) was not exercised with this hub. In the same window a third-party Shareaza 2.7.10.2 hub registered itself (`ip:inserted url:inserted`, 21:49:27), and the only `new` check in the window timed out, and that row became `dead`. |
| 4. Announce | 2026-11-10 | Passed (listed without an announcement) | No announcement was sent: before announcing, dkac's urlfile (05:06:52 UTC) already listed the canonical URL, with its final `/` and an age of 33,826 s, so dkac had added or last checked it by about 19:43 UTC on 2026-11-09 (what dkac's age measures is not documented). Who submitted it is not known. A Shareaza hub's update carries a cache picked at random from those it has used (`docs/protocol.md`, "Requests Shareaza sends"); the owner's own `previ.6` hub, in hub mode from 13:59 UTC with other caches it had used, is one possible source for dkac. dkac's verification ping was not observed: no tail ran then, and the sampled counters (1 in 8) recorded none, though they also missed the cache pings the tail saw at 14:00. **Other caches had found this one at about 14:00 UTC on 2026-11-09:** Beacon Cache II (`client: "TEST"`, `version: "BCII"`) sent a ping and a hostfile get, and a Skulls (`client: "SKLL"`, `version: "0.3.6"`) a ping. dkac pongs as `DKAC/Enticing-Enumon`, so neither was dkac. **Requests from other clients began by 14:02 UTC on 2026-11-09,** with a Shareaza 2.7.10.2 hostfile get at 14:02:08. Sampled counters, 14:00 UTC on 2026-11-09 to 04:59 UTC on 2026-11-10 (estimates, 1 in 8): hostfile gets from `RAZA` 2.7.10.2 (272), `SHLN` 0.2.0 (88), `GNUC` 1.1.1.6 (40), `RAZA` 3.0.0.0 (16) and `DOXU` 1.2 (8); updates from a `RAZI` 2.7.10.3 hub (8), which the cron verified. |
| 5. One week | 2026-11-10 to 2026-11-17 | Not passed (hubs listed, CPU; requests not mostly `RAZA`/`RAZI` from 2026-11-14); cron cost and logs held where checked; the other rows held. Closed 2026-11-18 with the three exceptions accepted by the owner, and cron cost and logs taken as held on the runs and logs checked | Checked once a day, usually at about 20:37 UTC (day 0 on the morning of 2026-11-10, and 2026-11-10's check run late, on the morning of 2026-11-11), except 2026-11-12 (missed). 0.4.1 ran until 07:54 UTC on 2026-11-14, then 0.5.0 (ADR-0024). Where `/healthz` and `/stats` could not be reached from the observer's network (a corporate resolver and web filter), the same figures were read from D1's snapshots; `prod-smoke`, which runs from GitHub, was the uptime record. **Uptime:** `prod-smoke` green on all 9 days from 2026-11-09, no issue opened; `/healthz` `status: ok` with `cron: ok` whenever reached. **Hubs listed (fails):** `hubs.served` 29 on day 0, then 19, 19, 22 to 25, 21, 18, 21, 21: below the plan's figure of about 35 all week (the network's hub count was not re-measured during the stage). **`dead` rows:** 70 on day 0, between 53 and 85 since, 59 at the end. **Requests (fails as worded):** sampled estimates per UTC day, about 1,000 under 0.4.1 (896 to 1,152) and about 1,790 from 2026-11-14 (1,376 to 2,328; the first day partly 0.4.1, the last day partial). Almost all hostfile gets. Up to 2026-11-13 they were mostly `RAZA` 2.7.10.2. Over 2026-11-14 to 2026-11-17 `SHLN` 0.2.0 and `GNUC` 1.1.1.6 together sent more than every `RAZA` and `RAZI` client combined (averages about 114 and 76 a day before, 566 and 384 after; on 2026-11-15's check `RAZA` still led), so the criterion's original "mostly `RAZA` or `RAZI`" no longer held; both are known G2 clients (`docs/operations.md`). Hourly counts show both rising hours before the 0.5.0 deploy, so the `support` line is not shown to be the cause. `limited`: one sampled request (an estimated 8; `SHLN`, 2026-11-12); `denied` and `error`: none. New codes include `ENVY` 4.0 and `RAZA` 2.2.3.0 (`docs/operations.md`) and a `GCII` 8.2.18.10 ping, identified on 2026-11-27 as a G1-G2 WebCache instance verifying this one (`docs/operations.md`). **D1 health:** `d1_errors_24h` and `degraded_responses_24h` 0 at every check. **D1 budget:** 1,480 to 1,940 rows written and 148,000 to 196,000 read per 24 h, well under 100,000 written and 5 million read. **Cron cost** (10 runs checked, the last before each check, of about 1,000; run time known for 8): 0.7 to 35.5 s, `subrequests` 26 to 42, `skipped_budget` 0, `verification_failed` false, `leaked_sockets` 0 to 5 (not matched against timeouts). The other runs were not checked: the dashboard's wall time gives percentiles over all invocations (P99 32 s, P999 60 s), not the slowest cron runs, so it cannot show that every run stayed under 120 s. **CPU (fails):** over the dashboard's last 7 days (to 2026-11-18), P50 11.5 ms, P90 31 ms, P99 61 ms, P999 92 ms per invocation, and 0 errors in about 14,920 invocations. By event type, requests (`fetch`) ran at about 15 to 30 ms at P75 and up to about 60 ms at P99, and the cron (`scheduled`) at about 20 to 110 ms. Not yet explained: requests served from the snapshot were expected to cost far less. **Logs** (searched 2026-11-18, retention not confirmed and possibly shorter than the week): no `cron_failed`, `internal_error` or `d1_error` lines. **Caches:** 14 verified on day 0, 15 from day 1, 14 after one was deleted for failed pings on 2026-11-16 and remembered (ADR-0022). **A real hub moving:** the owner's Shareaza hub (the Prev-I fork, `previ.7` to `previ.9`) changed its home address several times; each time it changed at home, its own update registered the new address, the cron verified it (up to 300 of 300 leaves), and the old row went `dead` after two failed checks. While the laptop running it was on a network that admits no inbound connections, its updates were accepted and its checks failed, as they should. **Closed:** *hubs listed*, a judgement: the cache lists only hubs its own checks have reached within the listing window, and the network's count was not re-measured, so the shortfall is not shown to be a fault; the figure stays under watch; *CPU*, because a fresh isolate's start-up appears to dominate requests' CPU time and a smaller module did not measurably lower it, and no invocation, cron included, ended `exceededCpu` (ADR-0026, which says what would reopen it); *requests*, because `SHLN` and `GNUC` are known G2 clients, so the Requests criterion above now reads "G2 client software listed in `docs/operations.md`" instead of `RAZA` or `RAZI`; *cron cost and logs*, taken as held on the runs and logs checked. (Noted 2026-12-15.) No proposal for a Shareaza default list was needed afterwards: the Prev-I fork's list ([Getting listed](deploying.md#getting-listed)) had carried the cache since its 2.7.11.2 release. |
