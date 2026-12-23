# Architecture decision records

One file per decision, numbered in the order they were taken. A decision is
changed by a new record that supersedes the old one, never by editing it.
The only edits an accepted record takes are its status line, cross-references
to records that amend or supersede it, and dated notes correcting a fact; its
decision text stays as it is.

A record may first be *proposed* in a pull request. Until it is accepted or
rejected it is not a decision, and may be revised. Its status line then changes
once, to *accepted* or *rejected*, along with its row below. It keeps its
number either way, and from then on the rule above applies.

Older records refer to deployment instructions in the README. Those
instructions are now in the [deployment guide](../deploying.md).

| ADR | Decision |
|---|---|
| [0001](0001-d1-for-all-state.md) | D1, not KV, holds all state |
| [0002](0002-shareaza-is-the-oracle.md) | Shareaza is the protocol oracle; no reply may cost the cache its place (amended by 0028) |
| [0003](0003-hostfile-from-a-cron-rendered-snapshot.md) | Gets are served from a cron-rendered snapshot |
| [0004](0004-sampled-request-counters.md) | Request counters are sampled, 1 in 8 (amended by 0031) |
| [0005](0005-rate-limiting-binding.md) | Rate limiting uses the Workers Rate Limiting binding |
| [0006](0006-capacity-caps-and-who-may-enter.md) | Capacity caps, and what may enter `hubs` (amended by 0011, 0012 and 0028) |
| [0007](0007-degraded-mode.md) | Degraded mode: the protocol minimum, no further D1 access (amended by 0030) |
| [0008](0008-landing-page-and-non-protocol-routes.md) | Landing page, robots, methods, alias hosts (amended by 0024 and 0032) |
| [0009](0009-one-log-line-per-request.md) | One structured log line per request |
| [0010](0010-the-write-path.md) | The write path: what an update stores (partly superseded by 0011) |
| [0011](0011-hubs-are-listed-after-a-handshake.md) | Hubs are listed only after a handshake; coalescing on time; diversity cap (partly supersedes 0010; amends 0006; amended by 0012) |
| [0012](0012-the-verifying-cron.md) | The verifying cron: queue, budget, `dead` rows, `X-Try-Hubs`, cache pings, test seam (amends 0006 and 0011; amended by 0016, 0019, 0021, 0022, 0023 and 0028) |
| [0013](0013-verification-runs-in-the-cron.md) | Hubs and caches are verified by the cron, not inline |
| [0014](0014-plain-http-on-a-custom-domain.md) | Plain HTTP, on one Custom Domain; the zone settings Shareaza needs |
| [0015](0015-deployment-and-frozen-migrations.md) | Deployment renders its config; migrations are frozen from v0.1.0 (amended by 0018, 0021 and 0029) |
| [0016](0016-operator-seeding.md) | Operator seeding from another cache; a re-registering hub becomes source `update` (amends 0012; amended by 0027) |
| [0017](0017-cache-url-names-and-dns-rebinding.md) | Cache URL names that cannot be public are refused; DNS rebinding toward clients remains |
| [0018](0018-deploys-require-green-ci.md) | Every run of the deploy workflow, manual ones included, requires green CI on the exact commit; `scripts/deploy.sh` run by hand has no gate (amends 0015; amended by 0025 and 0029) |
| [0019](0019-sockets-that-cannot-close.md) | A socket whose connect never settles cannot be closed early; leaks are measured, and expected after timeouts (amends 0012; amended by 0020) |
| [0020](0020-leaked-slots-come-back.md) | A leaked socket's slot comes back when its close completes; the run waits up to 15 s for one (amends 0019) |
| [0021](0021-advertise-to-verified-caches.md) | Behind a deployment flag that is off by default, the cron advertises this cache to verified caches whose urlfile reply shows it missing, at most once in 30 days per host, never to Skulls (amends 0012, 0015 and 0023) |
| [0022](0022-failed-caches-are-remembered.md) | A cache deleted after failed pings is remembered for 48 h, and its resubmissions and seeds are declined (amends 0012) |
| [0023](0023-the-cache-ping-carries-a-get.md) | The cache ping carries a urlfile get, so caches that answer a bare ping in GWC1 form can be verified (amends 0012; amended by 0021) |
| [0024](0024-support-is-answered.md) | `support=1` is answered with `i\|support\|gnutella2`, so Sharelin keeps this cache (amends 0008; amended by 0028) |
| [0025](0025-a-manual-ci-run-on-main-counts.md) | A CI run started by hand on main counts for the deploy gate, so a fork can deploy (amends 0018; amended by 0029) |
| [0026](0026-start-up-dominates-cpu-time.md) | Start-up dominates the Worker's CPU time; a 22 % smaller module (request URL split without `url`) did not measurably lower it; the module keeps a byte budget (qualifies the 10 ms budget) |
| [0027](0027-seeding-from-the-known-caches.md) | Without a named source, seeding asks the known caches in order and adds them all before the source's own list (amends 0016) |
| [0028](0028-classic-gnutella.md) | Opt-in HTTP Gnutella support with a separate database and schedule, released switched off (amends 0002, 0006, 0012 and 0024; amended by 0032) |
| [0029](0029-production-deploys-from-release-tags.md) | Production deploys only from immutable release tags with green CI, not on every merge (amends 0015, 0018 and 0025) |
| [0030](0030-snapshot-write-back-does-not-degrade.md) | A failed snapshot write-back is logged and counted as a D1 error, but does not degrade the reply (amends 0007) |
| [0031](0031-request-counters-as-built.md) | Request counters as built: hourly `request_log` rows, about 12,500 expected writes per 100,000 requests, `clients_seen` unused, no expiry (amends 0004) |
| [0032](0032-the-landing-page-shows-both-networks.md) | With G1 on, the landing page shows both networks side by side (amends 0008 and 0028) |
