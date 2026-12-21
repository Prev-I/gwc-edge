# ADR-0030: A failed snapshot write-back does not degrade the reply

**Status:** accepted, 2026-12-21. Records behaviour in place since degraded
mode was built (2026-10-24). Amends ADR-0007: its first failure rule has one
exception, the snapshot write-back.

## Context
ADR-0007 says that the first failed D1 call in a request makes the reply
degraded and skips every later D1 call in that request.

One call on the request path has been handled differently from the start.
When the stored hostfile snapshot is missing, stale or unparsable, a get
builds a snapshot from a live read of `hubs` and `caches` (ADR-0003). It then
writes it back over a missing or stale row, so that the next requests read
one row instead of scanning; a fresh row this build cannot parse is left
alone (`gwc::load_hostfile`, `store::write_back_snapshot`). The reply is
built from the live read and does not depend on the write.

`AGENTS.md` and the code describe this exception. ADR-0007 did not.

## Decision
- The write-back runs through `Probe::try_run`, not `Probe::run`. It is the
  only request-path call that does.
- A failed write-back is logged at error level by statement name
  (`write_back_snapshot`) and counted as a D1 error, like any failed call.
- It does not mark the request as failed. The get serves the live snapshot,
  and its log line has `snapshot: live` and `outcome: ok`.
- `try_run` is skipped when an earlier call in the request failed. On the
  current path it runs only after the snapshot read and the live scan
  succeeded.

## Consequences
- **Health counters.** A failed write-back adds 1 to
  `health.d1_errors_24h` and nothing to `health.degraded_responses_24h`.
- **Memo lifetime.** The isolate keeps the live copy for `memo::LIVE_TTL`
  (600 s), not `memo::ERROR_TTL` (60 s). Replies served from it are not
  degraded. ADR-0007's one-minute rule applies to copies made after a
  `Probe::run` call failed.
- **Post-response writes.** The request is not degraded, so `finish` still
  schedules the sampled request counter and the health flush after the
  response. They can fail the same way. They log their own failures
  (ADR-0007), and a failed health flush gives its counts back to the
  isolate.
- **Repeated scans.** The stored row stays stale, so other isolates keep
  scanning, each at most once per `memo::LIVE_TTL`, until a write-back or a
  cron run succeeds.
