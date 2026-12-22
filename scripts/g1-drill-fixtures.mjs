// The SQL fixtures of scripts/g1-drill.mjs, in one place, and the expectations
// computed from the same rows (so a case never compares the database with a
// copy typed twice).
//
// Rules every fixture keeps (hard constraint of the drill: no third party is
// contacted, not even by the instance's own cron):
//   - filler hosts live in 198.18.0.0/15 (benchmarking, unrouted);
//   - rows in the operator's /24 are never picked by the G1 cron, even when a
//     run is abandoned and they stay: active hosts there ("neighbours", often
//     an ISP's gateway) are `verified` with a last_checked fixed at 2100-01-01,
//     so they count for admission but the queue never reaches them, and a
//     last_seen three hours old, outside the snapshot's LIST_WINDOW, so no
//     hostfile lists them. The guarantee is finite (it ends in 2100); the end
//     scrub removes them anyway, and the start scrub of the next run does; History rows are `dead` with last_seen <=
//     last_checked. The test suite runs the cron's real queue statement and the
//     snapshot's real hub statement (both emitted from store.rs) over them, at
//     the real clock and at clocks years ahead, to prove it;
//   - cache URLs are `nx<N>` names under the instance's own host, which the
//     drill checks through the local resolver before anything is seeded, and
//     seeded caches are `verified` with a last_checked in the year 2100.
// A row the cron must dial (a pending filler, the recycle case's failing host)
// is always a filler.

export const MARK = "/* g1-drill */ ";
export const NOW = "CAST(strftime('%s','now') AS INTEGER)";
/** Ten years: a verified row checked this far ahead is never due. */
export const FAR = 10 * 365 * 86400;
/** 2100-01-01 UTC, absolute: the operator's neighbours are never due before it. */
export const FAR_ABS = 4102444800;
/** The fixtures name caches nx1 .. nx25 under the instance host. */
export const NX_COUNT = 25;
/** Outside the snapshot's two-hour LIST_WINDOW. */
const STALE_SEEN = -3 * 3600;

const lit = (s) => `'${String(s).replaceAll("'", "''")}'`;
const at = (off) => (off === null ? "NULL" : off >= 1e9 ? String(off) : `(${NOW} ${off < 0 ? "-" : "+"} ${Math.abs(off)})`);

/** A hubs row; offsets are seconds from the statement's "now", or an absolute time when 1e9 or more. */
export function hub(ip, o = {}) {
  return { ip, port: 6346, status: "verified", source: "update", first: -7200, seen: -60, checked: FAR, failures: 0, ...o };
}
/** An active filler (198.18.0.0/15). */
export const activeHub = (ip) => hub(ip);
/** An active host in the operator's /24: counts for admission, is never dialled nor listed. */
export const neighbour = (ip) => hub(ip, { seen: STALE_SEEN, checked: FAR_ABS });
export const pendingHub = (ip) => hub(ip, { status: "unverified", first: -30, seen: -30, checked: null });
export const historyHub = (ip, failures, checked, o = {}) =>
  hub(ip, { status: "dead", seen: -7200, checked, failures, ...o });

export function cache(host, zone, group, o = {}) {
  return { url: `http://${host}.${zone}/`, host: `${host}.${zone}`, group, ...o };
}

/** Octets 1..254 of a /24 without `exclude`, in order: `count` of them after skipping `skip`. */
export function octets(exclude, count, skip = 0) {
  const all = [];
  for (let i = 1; i <= 254; i++) if (!exclude.includes(i)) all.push(i);
  return all.slice(skip, skip + count);
}

const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

export function insertHubs(rows) {
  return chunks(rows, 50).map(
    (c) =>
      `${MARK}INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures) VALUES ` +
      c.map((r) => `(${lit(r.ip)},${r.port},${lit(r.status)},${lit(r.source)},${at(r.first)},${at(r.seen)},${at(r.checked)},${r.failures})`).join(","),
  );
}

export function insertCaches(rows) {
  return chunks(rows, 50).map(
    (c) =>
      `${MARK}INSERT INTO caches (url,host,status,submitted_by,first_seen,last_verified,last_checked,failures,source_group) VALUES ` +
      c.map((r) => `(${lit(r.url)},${lit(r.host)},'verified','GWCD',${at(-7200)},${at(-60)},${at(FAR_ABS)},0,${lit(r.group)})`).join(","),
  );
}

// What the cron's recount calls an active slot and a pending one: written out
// here, independently of the Worker (as scripts/integration.sh does).
const ACTIVE = "(status <> 'dead' OR last_seen > COALESCE(last_checked, 0))";
const PENDING = "(status = 'dead' OR (status = 'unverified' AND last_checked IS NULL))";

export const reset = () => [
  `${MARK}DELETE FROM hubs`,
  `${MARK}DELETE FROM caches`,
  `${MARK}DELETE FROM dead_caches`,
  `${MARK}INSERT OR IGNORE INTO counts (k,n) VALUES ('hubs_live',0),('hubs_unverified',0),('caches',0)`,
];
export const syncCounters = () => [
  `${MARK}UPDATE counts SET n=(SELECT count(*) FROM hubs WHERE ${ACTIVE}) WHERE k='hubs_live'`,
  `${MARK}UPDATE counts SET n=(SELECT count(*) FROM hubs WHERE ${ACTIVE} AND ${PENDING}) WHERE k='hubs_unverified'`,
  `${MARK}UPDATE counts SET n=(SELECT count(*) FROM caches) WHERE k='caches'`,
];

/** Statements that load a scenario into an empty G1 database and sync the counters. */
export const load = (s) => [...reset(), ...insertHubs(s.hubs), ...insertCaches(s.caches ?? []), ...syncCounters()];

/** Remove everything the operator's address put in the database, and re-sync. */
export const cleanOperator = (op, zone) => [
  `${MARK}DELETE FROM hubs WHERE ip >= ${lit(op.prefix)} AND ip < ${lit(op.prefix.slice(0, -1) + "/")}`,
  `${MARK}DELETE FROM caches WHERE host LIKE ${lit("nx%." + zone)}`,
  ...syncCounters(),
];

/**
 * The narrow last resort when a full scrub cannot be verified: the operator's
 * /24 and every pending row nobody has checked, which are the rows a cron run
 * would dial. `op` may be unknown (null): then only the pending rows.
 */
export const narrowDelete = (op) =>
  `${MARK}DELETE FROM hubs WHERE ${op ? `(ip >= ${lit(op.prefix)} AND ip < ${lit(op.prefix.slice(0, -1) + "/")}) OR ` : ""}(status = 'unverified' AND last_checked IS NULL)`;

/**
 * Read-backs after a measured update, one call: [0] the operator's host row
 * count, [1] the rows of the exact cache URL (`nx<k>`, or none), [2] the
 * counters, [3] the status of the operator's row.
 */
export const probe = (op, zone, nx = null) => [
  `${MARK}SELECT count(*) AS n FROM hubs WHERE ip = ${lit(op.ip)}`,
  nx === null ? `${MARK}SELECT 0 AS n` : `${MARK}SELECT count(*) AS n FROM caches WHERE url = ${lit(`http://nx${nx}.${zone}/`)}`,
  counts(),
  `${MARK}SELECT status FROM hubs WHERE ip = ${lit(op.ip)}`,
];

export const counts = () => `${MARK}SELECT group_concat(k || '=' || n, ' ') AS c FROM (SELECT * FROM counts ORDER BY k)`;
export const hubIps = (where) => `${MARK}SELECT ip, status, failures FROM hubs WHERE ${where} ORDER BY ip`;
export const cacheCount = (where = "1") => `${MARK}SELECT count(*) AS n FROM caches WHERE ${where}`;
/** The drill's own cache URLs: hosts nx<k> in the instance's zone. */
export const drillCaches = (zone) => `host LIKE ${lit("nx%." + zone)}`;
/** The plan the eviction statement must show on a /24's history: a range search of the primary key. Asserted locally and on the deployed D1 alike. */
export const EXPLAIN_RE = /SEARCH hubs USING PRIMARY KEY \(ip>\? AND ip<\?\)/;
export const hubCount = (where) => `${MARK}SELECT count(*) AS n FROM hubs WHERE ${where}`;
export const inPrefix = (prefix) => `ip >= ${lit(prefix)} AND ip < ${lit(prefix.slice(0, -1) + "/")}`;
export const historyOnly = "status = 'dead' AND last_seen <= COALESCE(last_checked, 0)";
export const activeOnly = ACTIVE;
export const pendingOnly = PENDING;

/** The real queue statement (store.rs) with its time parameter as SQL, to prove what the cron would pick. */
export const queueAsSql = (queue, now = NOW) => `${MARK}${queue.replaceAll("?1", `(${now})`)}`;

/** The snapshot's real hub statement, with `?1` (now - LIST_WINDOW) as SQL. */
export const liveHubsAsSql = (liveHubs, windowSeconds, now = NOW) => `${MARK}${liveHubs.replaceAll("?1", `(${now} - ${windowSeconds})`)}`;

/** What scrubbing leaves: nothing in either pool or the dead-cache record, and every counter at 0. */
export const emptiness = () =>
  `${MARK}SELECT (SELECT count(*) FROM hubs) AS hubs, (SELECT count(*) FROM caches) AS caches, (SELECT count(*) FROM dead_caches) AS dead, (SELECT count(*) FROM counts WHERE n <> 0) AS counted`;

// ---------------------------------------------------------------- scenarios

/** Both pools full: 64 active hosts of which 12 pending, 24 caches. The 12 are dialled by the cron: run it between two ticks. */
export function globalRefusal({ zone }) {
  const hubs = [];
  for (let i = 1; i <= 52; i++) hubs.push(activeHub(`198.18.${i}.1`));
  for (let i = 1; i <= 12; i++) hubs.push(pendingHub(`198.18.${100 + i}.1`));
  const caches = [];
  for (let k = 1; k <= 24; k++) caches.push(cache(`nx${k}`, zone, `198.18.${k}.`));
  return { hubs, caches, counters: "caches=24 hubs_live=64 hubs_unverified=12" };
}

/** The operator's /24 at its 2 hosts and 3 URLs for the operator's prefix. */
export function prefixCaps({ op, zone }) {
  const hubs = octets([op.octet], 2).map((o) => neighbour(`${op.prefix}${o}`));
  const caches = [1, 2, 3].map((k) => cache(`nx${k}`, zone, op.prefix));
  return { hubs, caches, counters: "caches=3 hubs_live=2 hubs_unverified=0" };
}

/** The /24-full half of the admission case: 2 active hosts, no URLs. */
export function slash24Full({ op }) {
  return { hubs: octets([op.octet], 2).map((o) => neighbour(`${op.prefix}${o}`)), counters: "caches=0 hubs_live=2 hubs_unverified=0" };
}

/** Two active hosts and 128 dead history rows in the operator's /24 (failures 1..128, checks scrambled). */
export function concentrated({ op }) {
  const act = octets([op.octet], 2);
  const hist = octets([op.octet, ...act], 128);
  const history = hist.map((o, i) => historyHub(`${op.prefix}${o}`, i + 1, -100 - (((i + 1) * 7) % 40)));
  return { hubs: [...act.map((o) => neighbour(`${op.prefix}${o}`)), ...history], history, counters: "caches=0 hubs_live=2 hubs_unverified=0" };
}

/** The eviction's ordering key, as the statement builds it: failures, then check, then address, as text. */
const key = (r) => `${String(r.failures).padStart(19, "0")}${String(r.checked + 2_000_000_000).padStart(19, "0")}${r.ip}`;
/** The `n` rows a /24 keeps: the most valuable by (failures, check, address) descending. */
export const topOf = (rows, n) => [...rows].sort((a, b) => (key(a) < key(b) ? 1 : -1)).slice(0, n).map((r) => r.ip).sort();

/** Full occupancy: 64 active hosts and 140 history rows in 140 /24s, 12 over the cap of 128. */
export function eviction() {
  const hubs = [];
  for (let i = 1; i <= 64; i++) hubs.push(activeHub(`198.18.${i}.1`));
  const history = [];
  for (let i = 1; i <= 140; i++) history.push(historyHub(`198.19.${i}.1`, 1 + Math.floor((i - 1) / 10), -200 - i));
  return { hubs: [...hubs, ...history], history, counters: "caches=0 hubs_live=64 hubs_unverified=0" };
}
/** Global overflow: the rows with the fewest failures, the oldest check first among equals. */
export const expectedEvictions = (history, cap = 128, limit = 100) =>
  [...history]
    .sort((a, b) => a.failures - b.failures || a.checked - b.checked)
    .slice(0, Math.min(limit, Math.max(0, history.length - cap)))
    .map((r) => r.ip)
    .sort();

export const RECYCLE_PREFIX = "198.18.200.";
export const RECYCLE_FAILING = `${RECYCLE_PREFIX}9`;
export const RECYCLE_ACTIVE = `${RECYCLE_PREFIX}100`;
/** 8 history rows with 3 failures in one /24, one active host, and one new host the cron will fail. */
export function recycle() {
  const history = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => historyHub(`${RECYCLE_PREFIX}${i}`, 3, -300));
  const hubs = [...history, activeHub(RECYCLE_ACTIVE), pendingHub(RECYCLE_FAILING)];
  return { hubs, history, counters: "caches=0 hubs_live=2 hubs_unverified=1" };
}

/** Three active fillers; the caller deletes counts.hubs_live. */
export function noCounter() {
  return { hubs: [1, 2, 3].map((i) => activeHub(`198.18.${i}.1`)), counters: "caches=0 hubs_live=3 hubs_unverified=0" };
}
