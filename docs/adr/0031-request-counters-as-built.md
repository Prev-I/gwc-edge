# ADR-0031: Request counters as built: hourly rows, expected writes, no expiry

**Status:** accepted, 2026-12-21. Records behaviour in place since the
counters were built. Amends ADR-0004: `clients_seen` is never written, the
12,500 writes a day are an expectation and not a cap, and `request_log` rows
never expire.

## Context
ADR-0004 says that the cron derives `clients_seen` from `request_log`, and
that sampling allows at most 12,500 counter writes a day at the request
ceiling. `AGENTS.md` said that hourly aggregation bounds storage. The code
does none of these three things.

## Decision
This record describes the counters as they are built:
- **Hourly rows.** `request_log` has one row per hour, kind, client code,
  version and scheme (migration 0001). A counted request upserts its row with
  `n = n + 8` (`store::count`). The health kinds `d1_error` and `degraded`
  use the same table with exact counts, at most two rows per isolate per
  minute (ADR-0007). With G1 enabled, the G1 database keeps its own
  `request_log` (ADR-0028).
- **Sampling.** `gwc_core::counters::sampled` counts each request on its own
  with probability 1 in 8. For 100,000 counted requests the expected number
  of writes is 12,500, with a standard deviation of about 105. That is an
  expectation, not a cap.
- **Client totals.** The cron's hourly render sums `request_log` over the
  last 24 hours in SQL (`store::totals`), and `/stats` serves that document. Nothing reads or writes `clients_seen`. Migration
  0001 created it, and its comment still says the cron derives it.
- **No expiry.** Nothing deletes `request_log` rows. The table grows by the
  number of distinct keys seen each hour. Reads do not grow with the table's
  age: `store::totals` reads only the window's hours through the primary
  key.

## Consequences
- The write budget holds on average. A day at the request ceiling writes
  about 12,500 counter rows, and more than 13,000 would be very unlikely.
- `clients_seen` is dead schema. Removing it needs a new migration: the
  migrations are frozen (ADR-0015). No such migration is part of this record.
- `request_log` storage grows without limit. Expiring old hours would add a
  cron statement, which must fit the cron's ledger (ADR-0012), and row
  writes for every deleted row. That is a later decision.
