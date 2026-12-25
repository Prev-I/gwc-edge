# ADR-0032: The landing page shows both networks when G1 is on

**Status:** accepted, 2026-12-23. Amends ADR-0008 (the landing page) and
ADR-0028 ("The landing page and `/healthz` still use the default database").

Note, 2026-12-25: a client's label is now its column. The two client tables
had one column of numbers, which stood under the heading "G1" of the table
above for both networks. They are rows of that table, each count under its
network. The decision is unchanged.

## Context
With G1 on, the page still called the service a Gnutella2 web cache and showed
only the G2 database's numbers. G1's hosts and clients appeared nowhere on it.

## Decision
- **With G1 on, the page names both networks** and shows a column for each:
  hosts, caches, total requests and health, and each network's last cron run.
- **The busiest clients are listed per network**, each with its label. One
  ranking for both would hide G1's clients below G2's far larger counts.
- **G1's numbers come from its own database**, in one more D1 read, made only
  after the G2 read succeeds. If it fails, the page keeps G2's numbers, says
  that G1's are unavailable, and is logged and counted as a degraded reply of
  G1.
- **A page with a gap is not cached**, as before. The G1 cron drops the cached
  page as the G2 cron does.
- **With G1 off the page is unchanged**, byte for byte apart from the version.
- `/healthz` still describes the default database only.

## Consequences
- A page view that misses the edge cache (300 s) costs two D1 reads instead of
  one while G1 is on.
- Until the G1 cron's first run, every view of the page is such a miss.
