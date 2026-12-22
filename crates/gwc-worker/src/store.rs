//! D1 access. Every statement is here, so the row-read and row-write cost of
//! each request path can be audited in one place.
//!
//! Numeric columns are read as `f64` and converted row by row: a typed `u64`
//! field would make one out-of-range value fail the whole result set, and with
//! it the cron and the hostfile. A bad row is dropped instead.

use gwc_core::cache_url::CacheUrl;
use gwc_core::counters::Key;
use gwc_core::snapshot::{LIST_WINDOW, SnapCache, SnapHub, Snapshot};
use gwc_core::stats::{ClientCount, MAX_CLIENTS, Totals};
use gwc_core::update::{
    COUNT_INSERTED_CACHE, COUNT_INSERTED_HUB, HubClaim, HubRow, UNCOUNT_REQUEUED_CANDIDATE,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use worker::wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement, D1Result, Env, Result, console_warn};

/// D1 binding name, as declared in `wrangler.jsonc`.
pub const DB: &str = "DB";

pub use gwc_core::snapshot::keys::{CRON, HOSTFILE, STATS};

/// Select the network's database. Never fall back to G2 for a missing G1 binding.
pub fn pool(env: &Env, g1: bool) -> Result<D1Database> {
    if g1 { env.d1("G1_DB") } else { db(env) }
}

/// The default G2 database.
pub fn db(env: &Env) -> Result<D1Database> {
    env.d1(DB)
}

// Timestamps fit an f64 exactly; D1 stores integral numbers as INTEGER.
#[allow(clippy::cast_precision_loss)]
fn num(n: u64) -> JsValue {
    JsValue::from_f64(n as f64)
}

/// A non-negative integral number that fits `T`, as read from D1.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn int<T: TryFrom<u64>>(x: f64) -> Option<T> {
    let exact = x.is_finite() && x >= 0.0 && x.fract() == 0.0 && x <= 9_007_199_254_740_991.0;
    exact.then(|| T::try_from(x as u64).ok()).flatten()
}

/// Run a query and keep the rows that convert, logging how many did not.
async fn rows<R: DeserializeOwned, T>(
    stmt: D1PreparedStatement,
    what: &str,
    convert: impl Fn(R) -> Option<T>,
) -> Result<Vec<T>> {
    keep(&stmt.all().await?, what, convert)
}

/// The rows of a result that convert, logging how many did not.
fn keep<R: DeserializeOwned, T>(
    result: &D1Result,
    what: &str,
    convert: impl Fn(R) -> Option<T>,
) -> Result<Vec<T>> {
    let raw: Vec<R> = result.results()?;
    let total = raw.len();
    let kept: Vec<T> = raw.into_iter().filter_map(convert).collect();
    if kept.len() < total {
        console_warn!(
            "{}",
            serde_json::json!({
                "level": "warn",
                "event": "rows_dropped",
                "statement": what,
                "dropped": total - kept.len(),
            })
        );
    }
    Ok(kept)
}

#[derive(Deserialize)]
struct SnapshotRow {
    rendered_at: f64,
    body: String,
}

/// One stored snapshot body and when it was rendered. Reads 1 row.
pub async fn read_snapshot(db: &D1Database, k: &str) -> Result<Option<(u64, String)>> {
    let row: Option<SnapshotRow> = db
        .prepare("SELECT rendered_at, body FROM snapshots WHERE k = ?1")
        .bind(&[k.into()])?
        .first(None)
        .await?;
    Ok(row.and_then(|r| Some((int(r.rendered_at)?, r.body))))
}

/// Store snapshots in one batch, so readers never see one updated without
/// the other. Writes 1 row each.
pub async fn write_snapshots(
    db: &D1Database,
    now: u64,
    docs: &[(&str, &str)],
    extra: Vec<D1PreparedStatement>,
) -> Result<()> {
    let mut stmts = docs
        .iter()
        .map(|(k, body)| {
            db.prepare(
                "INSERT INTO snapshots (k, rendered_at, body) VALUES (?1, ?2, ?3) \
                 ON CONFLICT (k) DO UPDATE SET rendered_at = excluded.rendered_at, body = excluded.body",
            )
            .bind(&[(*k).into(), num(now), (*body).into()])
        })
        .collect::<Result<Vec<_>>>()?;
    stmts.extend(extra);
    db.batch(stmts).await?;
    Ok(())
}

/// Store a snapshot built on the request path, only if the stored one is
/// still the stale copy this invocation read (`stale_at`), or still absent.
/// Concurrent isolates therefore write it once, and the next requests read
/// it instead of scanning. Returns whether this call wrote. Writes 0 or 1 row.
pub async fn write_back_snapshot(
    db: &D1Database,
    k: &str,
    now: u64,
    body: &str,
    stale_at: Option<u64>,
) -> Result<bool> {
    let result = match stale_at {
        Some(at) => {
            db.prepare(
                "UPDATE snapshots SET rendered_at = ?2, body = ?3 WHERE k = ?1 AND rendered_at = ?4",
            )
            .bind(&[k.into(), num(now), body.into(), num(at)])?
            .run()
            .await?
        }
        None => {
            db.prepare(
                "INSERT INTO snapshots (k, rendered_at, body) VALUES (?1, ?2, ?3) \
                 ON CONFLICT (k) DO NOTHING",
            )
            .bind(&[k.into(), num(now), body.into()])?
            .run()
            .await?
        }
    };
    Ok(result.meta()?.and_then(|m| m.changes).unwrap_or(0) > 0)
}

/// Record that the cache on `host` was advertised to at `now`: stamps every
/// row of the host, so the newest value is the host's (ADR-0021). Writes at
/// most 3 rows (the per-host cap), each in place.
/// Run by the cron before it sends the advertisement, as its own statement:
/// one of the two ledger units the advertisement takes.
pub async fn stamp_advertised(db: &D1Database, host: &str, now: u64) -> Result<()> {
    db.prepare("UPDATE caches SET last_advertised = ?2 WHERE host = ?1")
        .bind(&[host.into(), num(now)])?
        .run()
        .await?;
    Ok(())
}

/// The two documents `/stats` and the landing page are built from, `stats`
/// and `cron`, in one query. Reads at most 2 rows.
pub async fn read_stats_parts(db: &D1Database) -> Result<(Option<String>, Option<String>)> {
    #[derive(Deserialize)]
    struct R {
        k: String,
        body: String,
    }
    let parts = rows(
        db.prepare("SELECT k, body FROM snapshots WHERE k IN ('stats', 'cron')"),
        "read_stats_parts",
        |r: R| Some((r.k, r.body)),
    )
    .await?;
    let find = |k: &str| {
        parts
            .iter()
            .find(|(key, _)| key == k)
            .map(|(_, b)| b.clone())
    };
    Ok((find(STATS), find(CRON)))
}

/// Row counts for `/stats`, in one query and one scan per table (cron only).
/// Servable hubs (`verified`, `alive_full`) count only inside the listing
/// window; `unverified` and `dead` count whatever their age, since they are
/// by definition not recently seen alive. Returns (hubs by status, all hubs,
/// caches by status).
pub async fn status_counts(
    db: &D1Database,
    window_start: u64,
) -> Result<(Vec<(String, u64)>, u64, Vec<(String, u64)>)> {
    #[derive(Deserialize)]
    struct R {
        t: String,
        status: String,
        current: f64,
        n: f64,
    }
    let rows = rows(
        db.prepare(
            "SELECT 'hubs' AS t, status, \
                    CASE WHEN status IN ('verified', 'alive_full') THEN last_seen >= ?1 ELSE 1 END \
                    AS current, COUNT(*) AS n FROM hubs GROUP BY 1, 2, 3 \
             UNION ALL SELECT 'caches' AS t, status, 1 AS current, COUNT(*) AS n FROM caches \
             GROUP BY 1, 2, 3",
        )
        .bind(&[num(window_start)])?,
        "status_counts",
        |r: R| Some((r.t, r.status, r.current > 0.0, int::<u64>(r.n)?)),
    )
    .await?;
    let hubs_current = rows
        .iter()
        .filter(|(t, _, current, _)| t == "hubs" && *current)
        .map(|(_, s, _, n)| (s.clone(), *n))
        .collect();
    let hubs_total = rows
        .iter()
        .filter(|(t, ..)| t == "hubs")
        .map(|(.., n)| n)
        .sum();
    let caches = rows
        .iter()
        .filter(|(t, ..)| t == "caches")
        .map(|(_, s, _, n)| (s.clone(), *n))
        .collect();
    Ok((hubs_current, hubs_total, caches))
}

/// Add several counts in one batch, atomically: all or none. Writes 1 row each.
pub async fn count_batch(db: &D1Database, hour: u64, counts: &[(Key, u32)]) -> Result<()> {
    let stmts = counts
        .iter()
        .map(|(key, weight)| count_statement(db, hour, key, *weight))
        .collect::<Result<Vec<_>>>()?;
    db.batch(stmts).await?;
    Ok(())
}

/// When each snapshot was rendered. Reads at most 3 rows.
pub async fn snapshot_times(db: &D1Database) -> Result<Vec<(String, u64)>> {
    #[derive(Deserialize)]
    struct R {
        k: String,
        rendered_at: f64,
    }
    rows(
        db.prepare("SELECT k, rendered_at FROM snapshots"),
        "snapshot_times",
        |r: R| Some((r.k, int(r.rendered_at)?)),
    )
    .await
}

#[derive(Deserialize)]
struct LiveHubRow {
    ip: String,
    port: f64,
    last_seen: f64,
    leaves: Option<f64>,
    vendor: Option<String>,
    up_since: Option<f64>,
    max_leaves: Option<f64>,
}

impl LiveHubRow {
    /// Rows passed core validation on the way in; re-check anyway, so a bad
    /// row is dropped rather than served.
    fn into_snap(self) -> Option<SnapHub> {
        let port: u16 = int(self.port)?;
        Some(SnapHub {
            addr: gwc_core::addr::parse_hub(&format!("{}:{port}", self.ip)).ok()?,
            last_seen: int(self.last_seen)?,
            leaves: self.leaves.and_then(int),
            vendor: self.vendor,
            up_since: self.up_since.and_then(int),
            max_leaves: self.max_leaves.and_then(int),
        })
    }
}

#[derive(Deserialize)]
struct CacheRow {
    url: String,
    last_verified: f64,
}

impl CacheRow {
    fn into_snap(self) -> Option<SnapCache> {
        let url = gwc_core::cache_url::normalize(&self.url).ok()?.url;
        Some(SnapCache {
            url,
            last_verified: int(self.last_verified)?,
        })
    }
}

/// The hubs a live snapshot lists: `?1` is `now - LIST_WINDOW`.
const LIVE_HUBS_SQL: &str = "SELECT ip, port, last_seen, leaves, vendor, up_since, max_leaves FROM hubs \
     WHERE status IN ('verified', 'alive_full') AND last_seen >= ?1";

/// Build the hostfile snapshot from the live tables. Scans all hubs including
/// dead rows (up to 1,500 G2 or 192 G1) and caches (50 G2 or 24 G1). Run by
/// the cron, and by a get whose stored snapshot is missing, stale or
/// unparsable: per isolate, at most once per `memo::LIVE_TTL` after a
/// successful scan and once per `memo::ERROR_TTL` after a failed one.
pub async fn live_snapshot(db: &D1Database, now: u64) -> Result<Snapshot> {
    let hubs = rows(
        db.prepare(LIVE_HUBS_SQL)
            .bind(&[num(now.saturating_sub(LIST_WINDOW))])?,
        "live_hubs",
        LiveHubRow::into_snap,
    )
    .await?;
    let caches = rows(
        db.prepare(
            "SELECT url, last_verified FROM caches \
             WHERE status = 'verified' AND last_verified IS NOT NULL",
        ),
        "live_caches",
        CacheRow::into_snap,
    )
    .await?;
    Ok(Snapshot {
        rendered_at: now,
        hubs,
        caches,
    })
}

fn count_statement(
    db: &D1Database,
    hour: u64,
    key: &Key,
    weight: u32,
) -> Result<D1PreparedStatement> {
    db.prepare(
        "INSERT INTO request_log (hour, kind, client, version, scheme, n) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT (hour, kind, client, version, scheme) DO UPDATE SET n = n + excluded.n",
    )
    .bind(&[
        num(hour),
        key.kind.as_str().into(),
        key.client.as_str().into(),
        key.version.as_str().into(),
        key.scheme.into(),
        num(u64::from(weight)),
    ])
}

/// Add a sampled request to its hourly counter. Expected to write 1 row;
/// returns what D1 reports, because whether an UPSERT bills 1 or 2 rows is not
/// documented and decides the sampling rate.
pub async fn count(db: &D1Database, hour: u64, key: &Key, weight: u32) -> Result<Option<usize>> {
    let result = count_statement(db, hour, key, weight)?.run().await?;
    Ok(result.meta()?.and_then(|m| m.rows_written))
}

/// Grouped request totals over hours `first..=last`. Two primary-key range
/// scans of the window in one batch (one round trip, one consistent read);
/// the grouping runs in SQLite, so at most about 66 rows reach the Worker
/// whatever the window holds.
pub async fn totals(db: &D1Database, first: u64, last: u64) -> Result<Totals> {
    #[derive(Deserialize)]
    struct KindScheme {
        kind: String,
        scheme: String,
        n: f64,
    }
    #[derive(Deserialize)]
    struct ClientSum {
        client: String,
        version: String,
        n: f64,
    }
    let window = [num(first), num(last)];
    let results = db
        .batch(vec![
            db.prepare(
                "SELECT kind, scheme, SUM(n) AS n FROM request_log \
                 WHERE hour BETWEEN ?1 AND ?2 GROUP BY kind, scheme",
            )
            .bind(&window)?,
            db.prepare(format!(
                "SELECT client, version, SUM(n) AS n FROM request_log \
                 WHERE hour BETWEEN ?1 AND ?2 AND kind NOT IN ('d1_error', 'degraded') \
                 GROUP BY client, version \
                 ORDER BY n DESC, client, version LIMIT {MAX_CLIENTS}"
            ))
            .bind(&window)?,
        ])
        .await?;
    let [kinds, clients] = results.as_slice() else {
        return Err(worker::Error::RustError(
            "totals: expected 2 results".into(),
        ));
    };
    Ok(Totals {
        by_kind_scheme: keep(kinds, "totals_kind_scheme", |r: KindScheme| {
            Some((r.kind, r.scheme, int(r.n)?))
        })?,
        top_clients: keep(clients, "totals_clients", |c: ClientSum| {
            Some(ClientCount {
                client: c.client,
                version: c.version,
                n: int(c.n)?,
            })
        })?,
    })
}

// ---------------------------------------------------------------- write path

/// The stored row for a hub IP, for `update::plan_hub`. Reads 1 row.
pub async fn read_hub(db: &D1Database, ip: &str) -> Result<Option<HubRow>> {
    #[derive(Deserialize)]
    struct R {
        port: f64,
        status: String,
        source: String,
        last_seen: f64,
        last_checked: Option<f64>,
        failures: f64,
    }
    let row: Option<R> = db
        .prepare(
            "SELECT port, status, source, last_seen, last_checked, failures FROM hubs WHERE ip = ?1",
        )
        .bind(&[ip.into()])?
        .first(None)
        .await?;
    Ok(row.and_then(|r| {
        Some(HubRow {
            port: int(r.port)?,
            status: r.status,
            source: r.source,
            last_seen: int(r.last_seen)?,
            last_checked: r.last_checked.and_then(int),
            failures: int(r.failures)?,
        })
    }))
}

/// One cap counter (`hubs_live`, `hubs_unverified` or `caches`). Reads 1 row.
pub async fn read_counter(db: &D1Database, k: &str) -> Result<u64> {
    #[derive(Deserialize)]
    struct R {
        n: f64,
    }
    let row: Option<R> = db
        .prepare("SELECT n FROM counts WHERE k = ?1")
        .bind(&[k.into()])?
        .first(None)
        .await?;
    Ok(row.and_then(|r| int(r.n)).unwrap_or(0))
}

/// What a URL submission is planned against (`update::plan_cache`).
#[derive(Debug, Default)]
pub struct HostCaches {
    /// The cache URLs stored for the submitted URL's host.
    pub same_host: Vec<String>,
    /// When the cron deleted the submitted URL, if it is recorded in
    /// `dead_caches` (ADR-0022); `plan_cache` applies `DEAD_TTL`.
    pub died: Option<u64>,
}

/// The cache URLs stored for `host`, and the `dead_caches` record for `url`,
/// in one statement. Reads at most 4 rows: 3 through the `caches_host`
/// index, 1 by the `dead_caches` primary key, which is `COLLATE NOCASE` like
/// `plan_cache`'s comparison.
pub async fn read_caches_for_host(db: &D1Database, host: &str, url: &str) -> Result<HostCaches> {
    #[derive(Deserialize)]
    struct R {
        url: String,
        died: Option<f64>,
    }
    let found: Vec<R> = rows(
        db.prepare(
            "SELECT url, NULL AS died FROM caches WHERE host = ?1 \
             UNION ALL SELECT url, died FROM dead_caches WHERE url = ?2",
        )
        .bind(&[host.into(), url.into()])?,
        "read_caches_for_host",
        Some,
    )
    .await?;
    let mut out = HostCaches::default();
    for r in found {
        match r.died {
            None => out.same_host.push(r.url),
            Some(d) => out.died = int(d),
        }
    }
    Ok(out)
}

fn opt_num(n: Option<u64>) -> JsValue {
    n.map_or(JsValue::NULL, num)
}

fn opt_str(s: Option<&str>) -> JsValue {
    s.map_or(JsValue::NULL, JsValue::from)
}

// G1 is self-registration only. An unverified row with a past check is
// a listed host changing ports, already occupying a recheck slot.
//
// The slot path trusts the counters. The admission guard reads the `counts`
// rows `hubs_live` and `hubs_unverified` and does not count `hubs`, so every
// statement that makes a row newly ACTIVE or PENDING must bump them in the same
// batch (`admit_g1`). They may overstate until the cron's recount and may
// never understate. The two ways a counter can understate are an operator
// restoring a missing row below the real count (docs/operations.md restores
// it at its cap) and two cron runs that overlap (`verdict_sql` ignores a
// verdict for a row another run has already made history).
const ACTIVE: &str = "(status <> 'dead' OR last_seen > COALESCE(last_checked, 0))";
/// [`ACTIVE`] for a statement where another table in scope also has a
/// `status` column, so that the bare names would be ambiguous.
const HUB_ACTIVE: &str =
    "(hubs.status <> 'dead' OR hubs.last_seen > COALESCE(hubs.last_checked, 0))";
const PENDING: &str = "(status = 'dead' OR (status = 'unverified' AND last_checked IS NULL))";

/// What a G1 preflight found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Room {
    Yes,
    /// A cap is reached: a refusal.
    Full,
    /// A counter row is missing. Not a refusal of this request but a damaged
    /// database, kept apart from `Full` so the log shows it.
    NoCounter,
}

/// Two primary-key counter reads, then only the IP range for this /24
/// if both pools have room. The prefix ends in '.', immediately before '/'.
/// A missing counter row is `NoCounter`.
pub async fn g1_host_room(db: &D1Database, group: &str) -> Result<Room> {
    use gwc_core::update::{G1_HOSTS, G1_HOSTS_PER_24, G1_PENDING};
    let sql = format!(
        "SELECT CASE WHEN h.n IS NULL OR u.n IS NULL THEN {NO_COUNTER} \
         WHEN h.n < {G1_HOSTS} AND u.n < {G1_PENDING} \
         THEN (SELECT count(*) FROM hubs WHERE ip >= ?1 AND ip < rtrim(?1,'.') || '/' \
         AND {ACTIVE}) < {G1_HOSTS_PER_24} ELSE 0 END AS room \
         FROM (SELECT 1) LEFT JOIN counts h ON h.k = 'hubs_live' \
         LEFT JOIN counts u ON u.k = 'hubs_unverified'"
    );
    has_room(db, sql, group).await
}

/// One count row, then at most three entries in the G1-only source index.
pub async fn g1_cache_room(db: &D1Database, group: &str) -> Result<Room> {
    use gwc_core::update::{G1_CACHES, G1_CACHES_PER_GROUP};
    let sql = format!(
        "SELECT CASE WHEN c.n IS NULL THEN {NO_COUNTER} WHEN c.n < {G1_CACHES} \
         THEN (SELECT count(*) FROM caches WHERE source_group=?1) < {G1_CACHES_PER_GROUP} \
         ELSE 0 END AS room \
         FROM (SELECT 1) LEFT JOIN counts c ON c.k = 'caches'"
    );
    has_room(db, sql, group).await
}

/// The value a preflight statement yields for a missing counter row. The
/// other values are 1 for room and 0 for none.
const NO_COUNTER: u8 = 2;

async fn has_room(db: &D1Database, sql: String, group: &str) -> Result<Room> {
    let room = db
        .prepare(sql)
        .bind(&[group.into()])?
        .first::<f64>(Some("room"))
        .await?;
    Ok(if room == Some(1.0) {
        Room::Yes
    } else if room == Some(f64::from(NO_COUNTER)) {
        Room::NoCounter
    } else {
        Room::Full
    })
}

/// Count only successful admissions. A single UPDATE bumps both host
/// counters from the preceding statement's `changes()`, or writes neither.
async fn admit_g1(db: &D1Database, stmt: D1PreparedStatement, bump: &str) -> Result<bool> {
    let results = db.batch(vec![stmt, db.prepare(bump)]).await?;
    let Some(first) = results.first() else {
        return Err(worker::Error::RustError(
            "missing G1 admission result".into(),
        ));
    };
    Ok(first.meta()?.and_then(|m| m.changes) == Some(1))
}

/// The preflight showed room. Recheck all caps atomically before admitting a
/// new or returning host: the two counters (1 row each) and the /24's range
/// of the primary key, which also visits that /24's dead history (at most
/// `G1_DEAD_PER_24` rows plus a few between cron runs). The counters can only
/// overstate: each admission bumps them in its own batch, and the cron
/// recounts them in its batch. An accepted admission writes one host and
/// two counters. A change within a slot writes only the host.
pub async fn queue_g1(
    db: &D1Database,
    claim: &HubClaim,
    now: u64,
    plan: gwc_core::update::HubPlan,
    existing: Option<&HubRow>,
) -> Result<bool> {
    use gwc_core::update::{G1_HOSTS, G1_HOSTS_PER_24, G1_PENDING, HubPlan};
    let ip = claim.addr.ip().to_string();
    let mut values = hub_values(&ip, claim, now).to_vec();
    let sql = if let Some(row) = existing {
        // A concurrent verdict must not let a stale admission bypass backoff.
        values.extend([
            row.status.as_str().into(),
            opt_num(row.last_checked),
            num(row.last_seen),
        ]);
        let status = if plan == HubPlan::Reregister {
            "dead"
        } else {
            "unverified"
        };
        format!(
            "UPDATE hubs SET port = ?2, status = '{status}', vendor = ?3, version = ?4, \
             leaves = ?5, max_leaves = ?6, up_since = ?7, last_seen = ?8 \
             WHERE ip = ?1 AND status = ?9 AND last_checked IS ?10 AND last_seen = ?11"
        )
    } else {
        "INSERT INTO hubs (ip, port, status, source, vendor, version, leaves, max_leaves, \
         up_since, first_seen, last_seen) \
         SELECT ?1, ?2, 'unverified', 'update', ?3, ?4, ?5, ?6, ?7, ?8, ?8 WHERE true"
            .into()
    };
    if !plan.needs_g1_slot() {
        let result = db.prepare(sql).bind(&values)?.run().await?;
        return Ok(result.meta()?.and_then(|m| m.changes) == Some(1));
    }
    values.push(gwc_core::policy::registration_group(&ip).into());
    let group = values.len();
    let mut sql = format!(
        "{sql} AND (SELECT n FROM counts WHERE k = 'hubs_live') < {G1_HOSTS} \
          AND (SELECT n FROM counts WHERE k = 'hubs_unverified') < {G1_PENDING} \
          AND (SELECT count(*) FROM hubs WHERE ip >= ?{group} AND ip < rtrim(?{group},'.') || '/' \
          AND {ACTIVE}) < {G1_HOSTS_PER_24}"
    );
    if existing.is_none() {
        sql.push_str(" ON CONFLICT (ip) DO NOTHING");
    }
    admit_g1(
        db,
        db.prepare(sql).bind(&values)?,
        "UPDATE counts SET n=n+1 WHERE k IN ('hubs_live','hubs_unverified') AND changes()=1",
    )
    .await
}

/// Recheck the caps and the case-insensitive duplicate rule in one scan.
/// The primary key alone compares paths case-sensitively. An insert writes
/// four rows including both indexes and the cache counter.
pub async fn insert_g1_cache(
    db: &D1Database,
    url: &CacheUrl,
    vendor: &str,
    group: &str,
    now: u64,
) -> Result<bool> {
    use gwc_core::update::{G1_CACHES, G1_CACHES_PER_GROUP, MAX_PER_DOMAIN};
    let stmt = db
        .prepare(format!(
            "INSERT INTO caches (url, host, status, submitted_by, first_seen, source_group) \
             SELECT ?1, ?2, 'pending', ?3, ?4, ?5 WHERE \
             (SELECT count(*) < {G1_CACHES} \
              AND count(*) FILTER (WHERE url = ?1 COLLATE NOCASE) = 0 \
              AND count(*) FILTER (WHERE host = ?2) < {MAX_PER_DOMAIN} \
              AND count(*) FILTER (WHERE source_group = ?5) < {G1_CACHES_PER_GROUP} FROM caches) \
             ON CONFLICT (url) DO NOTHING"
        ))
        .bind(&[
            url.url.as_str().into(),
            url.host.as_str().into(),
            vendor.into(),
            num(now),
            group.into(),
        ])?;
    admit_g1(
        db,
        stmt,
        "UPDATE counts SET n=n+1 WHERE k='caches' AND changes()=1",
    )
    .await
}

/// Insert a hub that registered itself, `unverified` until the cron's first
/// successful handshake (ADR-0011), and count it, in one batch. Writes 2
/// rows. The counter adds `changes()`, the rows the insert just changed: a
/// concurrent insert of the same IP makes the insert a no-op and the counter
/// add 0, so a lost race never inflates the cap. The cron still reconciles
/// `counts` from the table on every run.
pub async fn insert_hub(db: &D1Database, claim: &HubClaim, now: u64) -> Result<()> {
    let ip = claim.addr.ip().to_string();
    db.batch(vec![
        db.prepare(
            "INSERT INTO hubs (ip, port, status, source, vendor, version, leaves, max_leaves, \
             up_since, first_seen, last_seen) \
             VALUES (?1, ?2, 'unverified', 'update', ?3, ?4, ?5, ?6, ?7, ?8, ?8) \
             ON CONFLICT (ip) DO NOTHING",
        )
        .bind(&hub_values(&ip, claim, now))?,
        db.prepare(COUNT_INSERTED_HUB),
    ])
    .await?;
    Ok(())
}

/// Refresh a servable hub from its own update on the same port: fields and
/// `last_seen`; status and failures are the cron's to change. Writes 1 row,
/// or none if the cron made it `dead` since it was read.
pub async fn refresh_hub(db: &D1Database, claim: &HubClaim, now: u64) -> Result<()> {
    let ip = claim.addr.ip().to_string();
    db.prepare(
        "UPDATE hubs SET port = ?2, vendor = ?3, version = ?4, leaves = ?5, max_leaves = ?6, \
         up_since = ?7, last_seen = ?8 WHERE ip = ?1 AND status IN ('verified', 'alive_full')",
    )
    .bind(&hub_values(&ip, claim, now))?
    .run()
    .await?;
    Ok(())
}

/// A `dead` hub registering again after its backoff: the claim's port and
/// fields and `last_seen = now`, which queues it for the cron's next check.
/// Status and failures stay: only a handshake revives it (ADR-0012). The
/// source becomes `update` (ADR-0016): the row now stands for a
/// registration, so a failed check keeps its address out of the logs.
/// Writes 1 row.
pub async fn reregister_hub(db: &D1Database, claim: &HubClaim, now: u64) -> Result<()> {
    let ip = claim.addr.ip().to_string();
    db.prepare(
        "UPDATE hubs SET port = ?2, source = 'update', vendor = ?3, version = ?4, leaves = ?5, \
         max_leaves = ?6, up_since = ?7, last_seen = ?8 WHERE ip = ?1 AND status = 'dead'",
    )
    .bind(&hub_values(&ip, claim, now))?
    .run()
    .await?;
    Ok(())
}

/// Put a hub back in the cron's queue from its own update: a servable hub on
/// a new port (demoted), or an `unverified` row (requeued). Status
/// `unverified`, source `update`, the claim's port and fields. Writes 1 row,
/// plus 1 if it was an `X-Try-Hubs` candidate (it leaves that cap). A row the
/// cron made `dead` since it was read is left alone: only a handshake revives
/// a dead row (ADR-0012).
pub async fn requeue_hub(
    db: &D1Database,
    claim: &HubClaim,
    now: u64,
    was_try_hubs: bool,
) -> Result<()> {
    let ip = claim.addr.ip().to_string();
    let mut stmts = Vec::with_capacity(2);
    if was_try_hubs {
        // First, while the row is still a candidate: it leaves that count
        // only if no concurrent request or cron run changed it meanwhile.
        stmts.push(
            db.prepare(UNCOUNT_REQUEUED_CANDIDATE)
                .bind(&[ip.as_str().into()])?,
        );
    }
    stmts.push(
        db.prepare(
            "UPDATE hubs SET port = ?2, status = 'unverified', source = 'update', vendor = ?3, \
             version = ?4, leaves = ?5, max_leaves = ?6, up_since = ?7, last_seen = ?8 \
             WHERE ip = ?1 AND status <> 'dead'",
        )
        .bind(&hub_values(&ip, claim, now))?,
    );
    db.batch(stmts).await?;
    Ok(())
}

/// `?1..=?8` for the hub statements above.
fn hub_values(ip: &str, claim: &HubClaim, now: u64) -> [JsValue; 8] {
    [
        ip.into(),
        num(u64::from(claim.addr.port())),
        opt_str(claim.vendor.as_deref()),
        opt_str(claim.version.as_deref()),
        opt_num(claim.leaves.map(u64::from)),
        opt_num(claim.max_leaves.map(u64::from)),
        opt_num(claim.up_since),
        num(now),
    ]
}

/// Store a submitted cache as `pending`, and count it, in one batch. Writes 3
/// rows: the cache, its `caches_host` index entry and the counter. A G2 row
/// has no `source_group`, so `caches_source_group` gets no entry. Like
/// [`insert_hub`], the counter adds only the rows the insert changed.
pub async fn insert_cache(
    db: &D1Database,
    url: &CacheUrl,
    submitted_by: &str,
    now: u64,
) -> Result<()> {
    db.batch(vec![
        db.prepare(
            "INSERT INTO caches (url, host, status, submitted_by, first_seen) \
             VALUES (?1, ?2, 'pending', ?3, ?4) ON CONFLICT (url) DO NOTHING",
        )
        .bind(&[
            url.url.as_str().into(),
            url.host.as_str().into(),
            submitted_by.into(),
            num(now),
        ])?,
        db.prepare(COUNT_INSERTED_CACHE),
    ])
    .await?;
    Ok(())
}

/// `UPDATE counts` statements setting each cap counter to its true value,
/// counted inside the cron's batch so an insert racing the cron is never
/// erased, and written only when it differs (usually 0 rows written). Each
/// counter scans its table once (`UPDATE … FROM`). `hubs_live` counts rows that are
/// not `dead` (ADR-0012); `hubs_unverified` counts only `X-Try-Hubs`
/// candidates: the 150 cap is theirs (ADR-0011).
/// In G1 these same keys count active and new/returning slots, respectively.
pub fn reconcile_counts(db: &D1Database, g1: bool) -> Vec<D1PreparedStatement> {
    reconcile_sql(g1)
        .iter()
        .map(|sql| db.prepare(sql))
        .collect()
}

/// The text of [`reconcile_counts`]' statements, so the abuse drill can name
/// them without a copy that could drift.
fn reconcile_sql(g1: bool) -> [String; 3] {
    let mut statements = gwc_core::update::reconcile_sql();
    if g1 {
        let reconcile = |key: &str, filter: &str| {
            format!(
                "UPDATE counts SET n=t.c FROM (SELECT count(*) AS c FROM hubs WHERE {filter}) AS t \
             WHERE counts.k='{key}' AND counts.n<>t.c"
            )
        };
        statements[0] = reconcile("hubs_live", ACTIVE);
        statements[1] = reconcile("hubs_unverified", &format!("{ACTIVE} AND {PENDING}"));
    }
    statements
}

// ------------------------------------------------------------- verifying cron

/// A hub the cron may check.
#[derive(Debug, Clone)]
pub struct QueuedHub {
    pub ip: String,
    pub port: u16,
    pub status: String,
    pub source: String,
    pub failures: u64,
}

/// A cache the cron may ping.
#[derive(Debug, Clone)]
pub struct QueuedCache {
    pub url: String,
    pub failures: u64,
    /// Whether the cache's status is `verified`.
    pub verified: bool,
    pub host: String,
    /// The newest `last_advertised` among the rows of this host (ADR-0021).
    pub advertised: Option<u64>,
}

/// What the cron reads before dialling.
pub struct CronQueue {
    /// Whether these targets belong to the separate G1 pool.
    pub g1: bool,
    /// One queue per `verify::Class`, each in its own order.
    pub hubs: [Vec<QueuedHub>; 4],
    pub caches: Vec<QueuedCache>,
    pub hubs_live: u64,
    pub hubs_unverified: u64,
}

/// Statements [`cron_queue`] issues.
pub const QUEUE_STATEMENTS: u32 = 3;

/// The hub queue (four classes, in `verify::Class` order) and the cache queue.
fn queue_sql(g1: bool) -> (String, String) {
    use gwc_core::verify::{
        CACHE_RECHECK, CACHE_RETRY, HANDSHAKES_PER_RUN, PINGS_PER_RUN, RECHECK, RETRY,
    };
    // `k` carries each class's own order to the outer ORDER BY, which is
    // what guarantees it: a UNION ALL keeps no order by itself.
    let class = |n: usize, filter: &str, key: &str| {
        format!(
            "SELECT * FROM (SELECT {n} AS class, {key} AS k, ip, port, status, source, failures \
             FROM hubs WHERE {filter} ORDER BY k LIMIT {HANDSHAKES_PER_RUN})"
        )
    };
    let (new_hosts, changed_port) = if g1 {
        (
            "status = 'unverified' AND last_checked IS NULL",
            " OR (status = 'unverified' AND last_checked IS NOT NULL)",
        )
    } else {
        ("status = 'unverified' AND source <> 'try_hubs'", "")
    };
    let hubs = [
        class(0, new_hosts, "last_seen"),
        class(
            1,
            &format!(
                "status IN ('verified', 'alive_full') AND (last_checked IS NULL \
                 OR last_checked <= ?1 - {RECHECK} OR (failures >= 1 AND last_checked <= ?1 - {RETRY})){changed_port}"
            ),
            "COALESCE(last_checked, -1)",
        ),
        class(2, "status = 'dead' AND last_seen > COALESCE(last_checked, 0)", "last_seen"),
        class(3, "status = 'unverified' AND source = 'try_hubs'", "-last_seen"),
    ]
    .join(" UNION ALL ")
        + " ORDER BY class, k";
    let caches = format!(
        "SELECT url, failures, status, host, \
         (SELECT MAX(h.last_advertised) FROM caches AS h WHERE h.host = caches.host) AS advertised \
         FROM caches \
         WHERE status = 'pending' \
         OR (status = 'failed' AND COALESCE(last_checked, 0) <= ?1 - {CACHE_RETRY}) \
         OR (status = 'verified' AND COALESCE(last_checked, 0) <= ?1 - {CACHE_RECHECK}) \
         ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END, \
         COALESCE(last_checked, first_seen) ASC LIMIT {PINGS_PER_RUN}"
    );
    (hubs, caches)
}

/// The cron's queues and cap counters, in one batch of
/// [`QUEUE_STATEMENTS`] statements.
///
/// Reads: four scans of `hubs` (at most 500 live rows plus
/// `verify::DEAD_MAX` dead ones; no index, which would cost a written row on
/// every check), returning at most `HANDSHAKES_PER_RUN` rows per class; one
/// scan of `caches` (at most 50 rows), with, for each row that passes its
/// `WHERE`, a lookup of its host's rows through `caches_host` (at most 3
/// rows each) for the newest `last_advertised` (ADR-0021); the 3 `counts`
/// rows. G1 substitutes one live count scan for the three counter rows
/// (see ADR-0028 for its read and write estimates).
///
/// A whole G2 run, at full occupancy (500 live and 1,000 dead hubs), scans
/// `hubs` 11 to 13 times: these four, the purge, the eviction (count and
/// ordered scan), the live snapshot, the status counts and two reconciles,
/// plus the purge and eviction deletes if SQLite scans for them. That is
/// 16,500 to 19,500 rows a run, 2.4 to 2.8 million a day of the 5 million
/// allowed, not counting the request path's live fallback; the real network
/// (35 hubs) reads a few hundred rows a run.
pub async fn cron_queue(db: &D1Database, now: u64, g1: bool) -> Result<CronQueue> {
    #[derive(Deserialize)]
    struct H {
        class: f64,
        ip: String,
        port: f64,
        status: String,
        source: String,
        failures: f64,
    }
    #[derive(Deserialize)]
    struct C {
        url: String,
        failures: f64,
        status: String,
        host: String,
        advertised: Option<f64>,
    }
    #[derive(Deserialize)]
    struct N {
        k: String,
        n: f64,
    }
    let (hubs, caches) = queue_sql(g1);
    let results = db
        .batch(vec![
            db.prepare(hubs).bind(&[num(now)])?,
            db.prepare(caches).bind(&[num(now)])?,
            // G1's counter includes reservations. Only non-dead rows
            // consume room before the reserved returns are picked.
            db.prepare(if g1 {
                "SELECT 'hubs_live' AS k, count(*) AS n FROM hubs WHERE status <> 'dead'"
            } else {
                "SELECT k, n FROM counts"
            }),
        ])
        .await?;
    let [hub_rows, cache_rows, count_rows] = results.as_slice() else {
        return Err(worker::Error::RustError("cron_queue: batch shape".into()));
    };

    let mut queues: [Vec<QueuedHub>; 4] = Default::default();
    for (class, hub) in keep(hub_rows, "cron_queue_hubs", |h: H| {
        Some((
            int::<usize>(h.class)?,
            QueuedHub {
                ip: h.ip,
                port: int(h.port)?,
                status: h.status,
                source: h.source,
                failures: int(h.failures)?,
            },
        ))
    })? {
        if let Some(q) = queues.get_mut(class) {
            q.push(hub);
        }
    }

    let caches = keep(cache_rows, "cron_queue_caches", |c: C| {
        Some(QueuedCache {
            url: c.url,
            failures: int(c.failures)?,
            verified: c.status == "verified",
            host: c.host,
            advertised: match c.advertised {
                Some(a) => Some(int(a)?),
                None => None,
            },
        })
    })?;

    let counts = keep(count_rows, "cron_queue_counts", |c: N| {
        Some((c.k, int::<u64>(c.n)?))
    })?;
    let count = |k: &str| {
        counts
            .iter()
            .find(|(name, _)| name == k)
            .map_or(0, |(_, n)| *n)
    };
    Ok(CronQueue {
        g1,
        hubs: queues,
        caches,
        hubs_live: count("hubs_live"),
        hubs_unverified: count("hubs_unverified"),
    })
}

/// A check's result for one hub, as `verify::after_check` decided it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct HubVerdict {
    pub ip: String,
    pub port: u16,
    pub status: &'static str,
    pub failures: u64,
    /// A successful check: `last_seen = now`.
    pub seen: bool,
}

/// A ping's result for one cache.
pub struct CachePing {
    pub url: String,
    pub action: gwc_core::verify::CacheAction,
}

/// Everything the checks decided, to apply in one batch.
#[derive(Default)]
pub struct CronWrites {
    pub verdicts: Vec<HubVerdict>,
    /// Failed `X-Try-Hubs` candidates.
    pub deletes: Vec<String>,
    /// New candidates and the `last_seen` each gets.
    pub candidates: Vec<(std::net::SocketAddrV4, u64)>,
    pub caches: Vec<CachePing>,
}

/// Rows removed by the cron's own housekeeping.
#[derive(Debug, Default, Clone, Copy)]
pub struct Removed {
    pub purged: usize,
    pub evicted: usize,
    pub candidates_added: usize,
}

/// Most statements [`apply_cron`] issues: hub verdicts, candidate deletes,
/// candidate inserts, the purge, the eviction, one per pinged cache, the
/// `dead_caches` record and its expiry (ADR-0022).
#[allow(clippy::cast_possible_truncation)] // a small constant
pub const APPLY_STATEMENTS: u32 = 7 + gwc_core::verify::PINGS_PER_RUN as u32;

/// The `dead_caches` statements of a results batch (ADR-0022): the record of
/// the caches this run deleted after failed pings, in the same batch as
/// their deletes, and the expiry of old records. `caches.url` is
/// case-sensitive and `dead_caches.url` is not, so two deleted URLs may be
/// one record: the insert upserts rather than failing the batch. The expiry
/// is housekeeping only: `plan_cache` and the seed already ignore an expired
/// record. Writes 1 row per record and per expired row; the expiry scans the
/// table (at most 576 rows).
fn dead_cache_statements(
    db: &D1Database,
    now: u64,
    w: &CronWrites,
) -> Result<Vec<D1PreparedStatement>> {
    use gwc_core::verify::{CacheAction, dead_cache_floor};
    let dead: Vec<&str> = w
        .caches
        .iter()
        .filter(|c| c.action == CacheAction::Delete)
        .map(|c| c.url.as_str())
        .collect();
    let mut stmts = Vec::new();
    if !dead.is_empty() {
        stmts.push(
            db.prepare(
                "INSERT INTO dead_caches (url, died) SELECT value, ?2 FROM json_each(?1) WHERE true \
                 ON CONFLICT (url) DO UPDATE SET died = excluded.died",
            )
            .bind(&[JsValue::from(serde_json::json!(dead).to_string()), num(now)])?,
        );
    }
    stmts.push(
        db.prepare("DELETE FROM dead_caches WHERE died < ?1")
            .bind(&[num(dead_cache_floor(now))])?,
    );
    Ok(stmts)
}

/// The expiry and eviction statements of a pool. G2 keeps one global cap on
/// `dead` rows. G1 keeps the rows its backoff needs, and never evicts a
/// reserved return, which belongs to the active cap.
fn history_sql(g1: bool) -> (String, String) {
    use gwc_core::verify::{DEAD_MAX, PURGE_BATCH};
    if g1 {
        use gwc_core::update::{G1_DEAD, G1_DEAD_PER_24};
        let history = "status = 'dead' AND last_seen <= COALESCE(last_checked, 0)";
        let purge = format!(
            "DELETE FROM hubs WHERE ip IN (SELECT ip FROM hubs WHERE {history} \
             AND last_seen < ?1 AND COALESCE(last_checked, first_seen) < ?1 LIMIT {PURGE_BATCH})"
        );
        // Two rules in one statement, so the cron's ledger is unchanged, and
        // at most PURGE_BATCH rows go. (a) is the global overflow beyond
        // G1_DEAD, the least valuable first. (b) lets a /24 keep only its
        // G1_DEAD_PER_24 most valuable rows: most failures, then most
        // recent check. `key` sorts in that order, with the address text last
        // to break ties. It assumes non-negative integers: SQLite's width is
        // a minimum, so 19 digits, the most an `INTEGER` holds, keep the text
        // order equal to the numeric one. G1 hosts are IPv4 only, so the
        // address part is a dotted quad. For each /24 over its allowance,
        // `cut` is the key of the last row it keeps, and the rows below it
        // go. A window function ranks the same rows, but D1 counts every row
        // it reads again: 965 reads a run at full occupancy against 517 here.
        let keep = G1_DEAD_PER_24 - 1;
        let key = "printf('%019d%019d%s', failures, COALESCE(last_checked, first_seen), ip)";
        let evict = format!(
            "WITH crowded AS MATERIALIZED (SELECT p, (SELECT {key} FROM hubs \
             WHERE ip >= p AND ip < rtrim(p, '.') || '/' AND {history} \
             ORDER BY 1 DESC LIMIT 1 OFFSET {keep}) AS cut \
             FROM (SELECT rtrim(ip, '0123456789') AS p FROM hubs WHERE {history} \
             GROUP BY p HAVING count(*) > {G1_DEAD_PER_24})) \
             DELETE FROM hubs WHERE ip IN (SELECT ip FROM hubs, crowded \
             WHERE ip >= p AND ip < rtrim(p, '.') || '/' AND {history} AND {key} < cut \
             UNION SELECT ip FROM (SELECT ip FROM hubs WHERE {history} \
             ORDER BY failures ASC, COALESCE(last_checked, first_seen) ASC \
             LIMIT min({PURGE_BATCH}, max(0, (SELECT COUNT(*) FROM hubs WHERE {history}) - {G1_DEAD}))) \
             LIMIT {PURGE_BATCH})"
        );
        (purge, evict)
    } else {
        let history = "status = 'dead'";
        let purge = format!(
            "DELETE FROM hubs WHERE ip IN (SELECT ip FROM hubs WHERE {history} \
             AND last_seen < ?1 AND COALESCE(last_checked, first_seen) < ?1 LIMIT {PURGE_BATCH})"
        );
        let evict = format!(
            "DELETE FROM hubs WHERE ip IN (SELECT ip FROM hubs WHERE {history} \
             ORDER BY COALESCE(last_checked, first_seen) ASC \
             LIMIT min({PURGE_BATCH}, max(0, (SELECT COUNT(*) FROM hubs WHERE {history}) - {DEAD_MAX})))"
        );
        (purge, evict)
    }
}

/// Expiry and overflow eviction share the same pool. A reserved G1
/// return belongs to the active cap and cannot be evicted as history.
fn history_statements(db: &D1Database, now: u64, g1: bool) -> Result<[D1PreparedStatement; 2]> {
    use gwc_core::verify::DEAD_TTL;
    let (purge, evict) = history_sql(g1);
    Ok([
        db.prepare(purge)
            .bind(&[num(now.saturating_sub(DEAD_TTL))])?,
        db.prepare(evict),
    ])
}

/// The statement that applies a run's verdicts, one row per hub dialled.
///
/// G1 stamps a failed check no earlier than the row's `last_seen`, so a
/// refresh received during the dial is not an admission. G1 also applies a
/// verdict only to a row that still holds an active slot. Every hub the cron
/// dials holds one, so a row that no longer does was failed by another run
/// after this one read it. Its success must not list the row again: the
/// other run released the slot in the counters, and a second activation with
/// no bump would leave them understated until the next recount. G2 has no
/// such counters and keeps its statement as it always was.
fn verdict_sql(g1: bool) -> String {
    let (checked, active) = if g1 {
        (
            "CASE WHEN j.seen THEN ?2 ELSE max(?2, hubs.last_seen) END",
            format!(" AND {HUB_ACTIVE}"),
        )
    } else {
        ("?2", String::new())
    };
    format!(
        "UPDATE hubs SET status = j.status, failures = j.failures, last_checked = {checked}, \
         last_seen = CASE WHEN j.seen THEN ?2 ELSE hubs.last_seen END \
         FROM (SELECT value ->> 'ip' AS ip, CAST(value ->> 'port' AS INTEGER) AS port, \
         value ->> 'status' AS status, CAST(value ->> 'failures' AS INTEGER) AS failures, \
         CAST(value ->> 'seen' AS INTEGER) AS seen FROM json_each(?1)) AS j \
         WHERE hubs.ip = j.ip AND hubs.port = j.port{active}"
    )
}

/// Apply a run's results in one batch (ADR-0012). Each guard is evaluated
/// when the batch runs, not when the hub was read, so a request racing the
/// cron wins:
/// - a verdict applies only to the port that was dialled and, on G1, only to
///   a row that still holds an active slot;
/// - a failed candidate is deleted only if it is still an `unverified`
///   candidate (one that registered itself meanwhile stays).
///
/// Writes: 1 row per verdict, deleted candidate, inserted candidate, purged
/// or evicted row, verified or failed cache, and `dead_caches` record written
/// or expired. A deleted cache writes 2 rows: the row and its `caches_host`
/// entry, and on G1 a third, its `caches_source_group` entry. Reads: the
/// verdict and delete statements look rows up by primary key; the purge and
/// the eviction each scan `hubs`, and the expiry scans `dead_caches`
/// ([`dead_cache_statements`]).
pub async fn apply_cron(db: &D1Database, now: u64, w: &CronWrites, g1: bool) -> Result<Removed> {
    use gwc_core::verify::CacheAction;
    let json = |v: &serde_json::Value| JsValue::from(v.to_string());
    let mut stmts = Vec::new();
    if !w.verdicts.is_empty() {
        stmts.push(
            db.prepare(verdict_sql(g1))
                .bind(&[json(&serde_json::json!(w.verdicts)), num(now)])?,
        );
    }
    if !w.deletes.is_empty() {
        stmts.push(
            db.prepare(
                "DELETE FROM hubs WHERE ip IN (SELECT value FROM json_each(?1)) \
                 AND status = 'unverified' AND source = 'try_hubs'",
            )
            .bind(&[json(&serde_json::json!(w.deletes))])?,
        );
    }
    let insert_at = stmts.len();
    if !w.candidates.is_empty() {
        let list: Vec<_> = w
            .candidates
            .iter()
            .map(|(a, seen)| serde_json::json!({"ip": a.ip().to_string(), "port": a.port(), "seen": seen}))
            .collect();
        stmts.push(
            db.prepare(
                "INSERT INTO hubs (ip, port, status, source, first_seen, last_seen) \
                 SELECT value ->> 'ip', CAST(value ->> 'port' AS INTEGER), 'unverified', 'try_hubs', \
                 ?2, CAST(value ->> 'seen' AS INTEGER) FROM json_each(?1) WHERE true \
                 ON CONFLICT (ip) DO NOTHING",
            )
            .bind(&[json(&serde_json::json!(list)), num(now)])?,
        );
    }
    let purge_at = stmts.len();
    stmts.extend(history_statements(db, now, g1)?);
    for c in &w.caches {
        let url: JsValue = c.url.as_str().into();
        stmts.push(match &c.action {
            CacheAction::Verified { pong } => db
                .prepare(
                    "UPDATE caches SET status = 'verified', pong = ?2, failures = 0, \
                     last_verified = ?3, last_checked = ?3 WHERE url = ?1",
                )
                .bind(&[url, pong.as_str().into(), num(now)])?,
            CacheAction::Failed { failures } => db
                .prepare(
                    "UPDATE caches SET status = 'failed', failures = ?2, last_checked = ?3 WHERE url = ?1",
                )
                .bind(&[url, num(*failures), num(now)])?,
            CacheAction::Delete => db.prepare("DELETE FROM caches WHERE url = ?1").bind(&[url])?,
        });
    }
    stmts.extend(dead_cache_statements(db, now, w)?);
    let results = db.batch(stmts).await?;
    let changes = |i: usize| {
        results
            .get(i)
            .and_then(|r| r.meta().ok().flatten())
            .and_then(|m| m.changes)
            .unwrap_or(0)
    };
    Ok(Removed {
        candidates_added: if w.candidates.is_empty() {
            0
        } else {
            changes(insert_at)
        },
        purged: changes(purge_at),
        evicted: changes(purge_at + 1),
    })
}

#[cfg(test)]
mod tests {
    use super::{ACTIVE, HUB_ACTIVE, history_sql, queue_sql, verdict_sql};

    #[test]
    fn g2_verdict_statement_is_exactly_what_g2_has_always_run() {
        assert_eq!(
            verdict_sql(false),
            "UPDATE hubs SET status = j.status, failures = j.failures, last_checked = ?2, \
             last_seen = CASE WHEN j.seen THEN ?2 ELSE hubs.last_seen END \
             FROM (SELECT value ->> 'ip' AS ip, CAST(value ->> 'port' AS INTEGER) AS port, \
             value ->> 'status' AS status, CAST(value ->> 'failures' AS INTEGER) AS failures, \
             CAST(value ->> 'seen' AS INTEGER) AS seen FROM json_each(?1)) AS j \
             WHERE hubs.ip = j.ip AND hubs.port = j.port"
        );
    }

    #[test]
    fn g1_verdict_statement_applies_only_to_a_row_that_still_holds_a_slot() {
        let sql = verdict_sql(true);
        assert!(
            sql.ends_with(
                "WHERE hubs.ip = j.ip AND hubs.port = j.port \
                 AND (hubs.status <> 'dead' OR hubs.last_seen > COALESCE(hubs.last_checked, 0))"
            ),
            "{sql}"
        );
    }

    #[test]
    fn the_qualified_active_predicate_is_the_active_predicate() {
        let qualified = ACTIVE
            .replace("status", "hubs.status")
            .replace("last_seen", "hubs.last_seen")
            .replace("last_checked", "hubs.last_checked");
        assert_eq!(HUB_ACTIVE, qualified);
    }

    #[test]
    fn g2_history_statements_are_exactly_what_g2_has_always_run() {
        let (purge, evict) = history_sql(false);
        assert_eq!(
            purge,
            "DELETE FROM hubs WHERE ip IN (SELECT ip FROM hubs WHERE status = 'dead' \
             AND last_seen < ?1 AND COALESCE(last_checked, first_seen) < ?1 LIMIT 100)"
        );
        assert_eq!(
            evict,
            "DELETE FROM hubs WHERE ip IN (SELECT ip FROM hubs WHERE status = 'dead' \
             ORDER BY COALESCE(last_checked, first_seen) ASC \
             LIMIT min(100, max(0, (SELECT COUNT(*) FROM hubs WHERE status = 'dead') - 1000)))"
        );
    }

    #[test]
    fn g1_eviction_trims_each_slash_24_inside_the_one_statement() {
        let (purge, evict) = history_sql(true);
        assert!(
            purge.contains("last_seen <= COALESCE(last_checked, 0)"),
            "{purge}"
        );
        assert!(
            evict.starts_with("WITH crowded AS MATERIALIZED ("),
            "{evict}"
        );
        assert!(evict.contains("GROUP BY p HAVING count(*) > 8"), "{evict}");
        assert!(evict.contains("LIMIT 1 OFFSET 7"), "{evict}");
        assert!(
            evict.contains(
                "printf('%019d%019d%s', failures, COALESCE(last_checked, first_seen), ip)"
            ),
            "{evict}"
        );
        assert!(evict.contains("- 128)"), "{evict}");
        assert!(evict.ends_with("LIMIT 100)"), "{evict}");
    }

    /// The statements `scripts/g1-drill.mjs` needs as text: it runs the eviction's
    /// `EXPLAIN QUERY PLAN` on the deployed database, and names the billed
    /// statements by them. They come from the functions the cron calls, so the
    /// drill never holds a copy that can drift. Ignored by default: the script
    /// runs it, naming the file in `G1_DRILL_SQL_OUT`.
    #[test]
    #[ignore = "run by scripts/g1-drill.mjs, which names the output file"]
    fn emit_g1_statements_for_the_drill() {
        let out =
            std::env::var("G1_DRILL_SQL_OUT").expect("G1_DRILL_SQL_OUT names the output file");
        let (purge, evict) = history_sql(true);
        let (queue_hubs, queue_caches) = queue_sql(true);
        let json = serde_json::json!({
            "purge": purge,
            "evict": evict,
            "queue_hubs": queue_hubs,
            "queue_caches": queue_caches,
            "verdict": verdict_sql(true),
            "live_hubs": super::LIVE_HUBS_SQL,
            "list_window": gwc_core::snapshot::LIST_WINDOW,
            // The admission path's shared statements (`gwc_core::update`):
            // the drill's figures depend on them, so it fingerprints them.
            "count_inserted_hub": gwc_core::update::COUNT_INSERTED_HUB,
            "count_inserted_cache": gwc_core::update::COUNT_INSERTED_CACHE,
            "uncount_requeued_candidate": gwc_core::update::UNCOUNT_REQUEUED_CANDIDATE,
            "reconcile": gwc_core::update::reconcile_sql(),
            // What the G1 cron's recount runs (`reconcile_counts`): the drill
            // requires these statements in the run it judges.
            "reconcile_g1": super::reconcile_sql(true),
        });
        std::fs::write(out, json.to_string()).expect("the output file is writable");
    }
}
