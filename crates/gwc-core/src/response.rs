//! GWebCache v2 response lines, and the rules for which lines a request gets.
//!
//! Every rule here exists because of how Shareaza parses a response; the
//! citations are to `DiscoveryServices.cpp` at ansani/Shareaza@f24b0ce. Two
//! facts drive most of them:
//!
//! - Shareaza removes a cache after two consecutive failures
//!   (`Settings.cpp:344` `FailureLimit` = 2, enforced at `:2414`). Removal
//!   deletes the whole entry, G1 and G2 alike (`:2153-2156`).
//! - A failure is any reply it does not recognise as success, and the bar for
//!   success is narrow (see [`get_reply`] and [`update_reply`]).
//!
//! The tests judge every reply through `shareaza_model`, a test-only model of
//! Shareaza's two parsers, so they pin Shareaza's verdict, not just our output.

use std::net::SocketAddrV4;

use crate::cache_url::{CacheUrl, is_portable};
use crate::query::{Net, Query};

/// The G2 network named by the support line (ADR-0024), even with G1 enabled.
/// Sharelin bans a cache whose reply lacks exactly `i|support|gnutella2`.
pub const NETWORK: &str = "gnutella2";

/// Networks advertised in the pong, joined by `-`. Shareaza fails a G2 query
/// whose pong does not list `gnutella2` (`:1652-1667`).
pub const NETWORKS: &str = NETWORK;

/// Seconds advertised in `i|update|period|`. Shareaza keeps it per cache
/// (`:1927-1934`) and defaults it to `Discovery.DefaultUpdate`, one hour
/// (`Settings.cpp:343`, `:2139`). Each hub is also gated globally to one
/// update per `DefaultUpdate` (`:863`), so a smaller value would only raise
/// this cache's share of updates; the default asks for nothing unusual.
pub const UPDATE_PERIOD: u32 = 3600;

/// Ages are clamped to one year, as Shareaza does (`:1487`).
pub const MAX_AGE: u64 = 60 * 60 * 24 * 365;

/// One hub in a hostfile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostEntry {
    pub addr: SocketAddrV4,
    /// Seconds since the hub was last seen alive.
    pub age: u64,
    pub leaves: Option<u32>,
    pub vendor: Option<String>,
    /// Seconds the hub has been up.
    pub uptime: Option<u32>,
    pub max_leaves: Option<u32>,
}

/// One cache in a urlfile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlEntry {
    pub url: String,
    /// Seconds since the cache was last verified.
    pub age: u64,
}

/// Why an update is refused, rendered as `i|update|WARNING|<reason>`.
///
/// Shareaza counts any update reply without `OK` as a failure (`:1898`,
/// `:1942`). Updates we merely decline to store (a NAT address, a low port, a
/// third-party cache URL we do not keep, a G1 update from a dual-mode hub)
/// therefore get `OK` like any other; a refusal is reserved for clients we
/// want to drop us.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The client's vendor code is denylisted.
    ClientNotSupported,
}

impl Refusal {
    /// Reason text. Must never contain `OK`, `error`, `early` or `bad url`: the
    /// first reads as success (`:1898`), the next two as failures
    /// (`:1905-1918`), and the last removes the cache on a get (`:1695-1705`).
    #[must_use]
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::ClientNotSupported => "client not supported",
        }
    }
}

/// A response line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    /// `i|pong|gwc-edge <version>|gnutella2`
    Pong,
    /// A requested G1 pong advertises both supported networks.
    ClassicPong,
    /// The additional G1 support line on an enabled G1 request.
    ClassicSupport,
    /// `i|support|gnutella2`: the answer to `support=1` (ADR-0024).
    Support,
    /// `h|<ip>:<port>|<age>[|<cluster>|<leaves>|<vendor>|<uptime>|<leaf limit>]`
    Host(HostEntry),
    /// `u|<url>|<age>`
    Url(UrlEntry),
    /// `i|update|period|<seconds>`
    UpdatePeriod(u32),
    /// `i|update|OK`
    UpdateOk,
    /// `i|update|WARNING|<reason>`
    UpdateWarning(Refusal),
    /// `i|error|<reason>`
    Error(&'static str),
}

impl Line {
    /// The line without its terminator.
    #[must_use]
    pub fn render(&self) -> String {
        match self {
            Line::ClassicPong => format!("i|pong|{}|gnutella-gnutella2", crate::product_id()),
            Line::Pong => format!("i|pong|{}|{NETWORKS}", crate::product_id()),
            Line::ClassicSupport => "i|support|gnutella".into(),
            Line::Support => format!("i|support|{NETWORK}"),
            Line::Host(h) => h.render(),
            Line::Url(u) => format!("u|{}|{}", u.url, u.age.min(MAX_AGE)),
            Line::UpdatePeriod(secs) => format!("i|update|period|{secs}"),
            Line::UpdateOk => "i|update|OK".into(),
            Line::UpdateWarning(w) => format!("i|update|WARNING|{}", w.reason()),
            Line::Error(reason) => format!("i|error|{reason}"),
        }
    }
}

/// Upper bound (exclusive) for leaf counts Shareaza accepts (`:1498`, `:1539`).
const LEAF_LIMIT: u32 = 2048;

impl HostEntry {
    /// Every optional field is emitted only if Shareaza would accept it: one
    /// out-of-range field fails the whole response (`:1491-1546`).
    fn render(&self) -> String {
        let year = u32::try_from(MAX_AGE).unwrap_or(u32::MAX);
        let leaves = |n: Option<u32>| n.filter(|&n| n < LEAF_LIMIT).map(|n| n.to_string());
        let fields = [
            String::new(), // cluster: Shareaza asks getclusters=0 and skips it (:1490)
            leaves(self.leaves).unwrap_or_default(),
            self.vendor
                .as_deref()
                .filter(|v| is_quotable_vendor(v))
                .unwrap_or_default()
                .to_owned(),
            self.uptime
                .filter(|&u| u > 60 && u < year)
                .map(|u| u.to_string())
                .unwrap_or_default(),
            leaves(self.max_leaves).unwrap_or_default(),
        ];
        let used = fields
            .iter()
            .rposition(|f| !f.is_empty())
            .map_or(0, |i| i + 1);
        let mut line = format!("h|{}|{}", self.addr, self.age.min(MAX_AGE));
        for f in &fields[..used] {
            line.push('|');
            line.push_str(f);
        }
        line
    }
}

/// Four ASCII alphanumerics, and not one Shareaza blocks: a blocked vendor
/// aborts the response (`:1509-1514`, `Security.cpp:1313-1321` blocks "foxy").
fn is_quotable_vendor(v: &str) -> bool {
    v.len() == 4 && v.bytes().all(|b| b.is_ascii_alphanumeric()) && !v.eq_ignore_ascii_case("foxy")
}

/// Render a full body: every line terminated by `\n`, including the last.
#[must_use]
pub fn render(lines: &[Line]) -> String {
    let mut body = String::new();
    for line in lines {
        body.push_str(&line.render());
        body.push('\n');
    }
    body
}

/// A rendered body with each line's first letter in capitals, for the queries
/// that [`Query::capital_codes`] names. The GWC2 specification writes `I`, `U`
/// and `H`, and `WireShare` reads no other case: to it an update answered in
/// lowercase has no `OK`, and it bans the cache for good
/// (`TcpBootstrapImpl.java:294-454`). G2 replies stay in lowercase.
#[must_use]
pub fn capital_codes(body: String) -> String {
    let mut bytes = body.into_bytes();
    let mut line_start = true;
    for b in &mut bytes {
        if line_start {
            b.make_ascii_uppercase();
        }
        line_start = *b == b'\n';
    }
    // Changing the case of ASCII letters keeps the text valid.
    String::from_utf8(bytes).unwrap_or_default()
}

/// Lines for a get (and/or ping) from a client that is not denylisted.
/// Denylisted clients get an empty body, which Shareaza counts as a failure
/// (`:1794-1802`) and, after two, drops this cache: the intended outcome.
///
/// - Every hostfile or urlfile request ends with `u|<self_url>|0`. Shareaza
///   counts a `u|` line as success when the URL is already in its list
///   (`:138-140`, `:1573-1578`), and the cache it queried always is. Without
///   it an empty hostfile would get this cache removed after two queries.
/// - Unsupported networks get only self on a get. An empty reply would
///   lose the G2 entry too, since removal deletes the whole entry.
/// - Send a requested pong on served networks and for a lone ping anywhere.
/// - `support=1` adds `i|support|gnutella2` after the pong, on any network.
/// - A rate-limited get is answered by calling this with no hosts and no
///   caches: Shareaza still counts it a success, and no D1 row is read.
/// - `self_url` is not repeated if it is also among `caches`.
/// - A G1 list leaves out caches whose URL some readers refuse
///   ([`is_portable`]). `self_url` always stays.
#[must_use]
pub fn get_reply(
    q: &Query,
    hosts: &[HostEntry],
    caches: &[UrlEntry],
    self_url: &CacheUrl,
) -> Vec<Line> {
    let g2 = q.net == Net::Gnutella2;
    let files = q.hostfile || q.urlfile;
    let mut lines = Vec::new();
    // Shareaza rejects a pong on G1 (:1641-1646) and never asks for one
    // there (:1427-1431). Gnutonium and verifying caches explicitly do.
    if q.ping && q.net == Net::Gnutella {
        lines.push(Line::ClassicPong);
    } else if q.ping && (g2 || !files) {
        lines.push(Line::Pong);
    }
    // What this cache serves, on any network, as Skulls answers it. Shareaza
    // never asks, and would ignore the line (ADR-0024).
    if q.support {
        lines.push(Line::Support);
        if q.net == Net::Gnutella {
            lines.push(Line::ClassicSupport);
        }
    }
    if q.net.served() && q.hostfile {
        lines.extend(hosts.iter().cloned().map(Line::Host));
    }
    if q.net.served() && q.urlfile {
        lines.extend(
            caches
                .iter()
                .filter(|c| !c.url.eq_ignore_ascii_case(&self_url.url))
                .filter(|c| g2 || is_portable(&c.url))
                .cloned()
                .map(Line::Url),
        );
    }
    if files {
        lines.push(Line::Url(UrlEntry {
            url: self_url.url.clone(),
            age: 0,
        }));
    }
    lines
}

/// Lines for an update.
///
/// `Ok(())` covers everything a legitimate client can send: stored, merged,
/// rate-limited and declined updates alike are `i|update|OK`, preceded by the
/// update period. The period comes before the `OK`, because Shareaza stops reading
/// at the first line containing `OK` (`:1898-1904`).
///
/// On G1 a requested pong comes first. Gnutonium asks for one when it
/// announces itself, and a reply alone marks a cache verified only when it
/// names the network, as the pong does (`policy.ts`, `acceptResponse`).
#[must_use]
pub fn update_reply(q: &Query, outcome: Result<(), Refusal>) -> Vec<Line> {
    if let Err(r) = outcome {
        return vec![Line::UpdateWarning(r)];
    }
    let mut lines = Vec::new();
    if q.ping && q.net == Net::Gnutella {
        lines.push(Line::ClassicPong);
    }
    lines.extend([Line::UpdatePeriod(UPDATE_PERIOD), Line::UpdateOk]);
    lines
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use proptest::prelude::*;

    use super::*;
    use crate::cache_url::normalize;
    use crate::query::parse;
    use crate::shareaza_model::{self as shareaza, Outcome};
    use crate::wireshare_model as wireshare;

    fn self_url() -> CacheUrl {
        normalize("http://gwc.example.org/").unwrap()
    }

    fn host(age: u64) -> HostEntry {
        HostEntry {
            addr: SocketAddrV4::new(Ipv4Addr::new(8, 8, 4, 4), 6346),
            age,
            leaves: None,
            vendor: None,
            uptime: None,
            max_leaves: None,
        }
    }

    fn cache(url: &str, age: u64) -> UrlEntry {
        UrlEntry {
            url: url.into(),
            age,
        }
    }

    fn rendered(lines: &[Line]) -> Vec<String> {
        lines.iter().map(Line::render).collect()
    }

    /// Shareaza's verdict on our reply to `query`.
    fn verdict(query: &str, hosts: &[HostEntry], caches: &[UrlEntry]) -> Outcome {
        let q = parse(query).unwrap();
        let body = render(&get_reply(&q, hosts, caches, &self_url()));
        shareaza::get(&body, q.net == Net::Gnutella2, &[&self_url().url])
    }

    const G2_HOSTS: &str = "get=1&hostfile=1&net=gnutella2&ping=1&pv=4&client=RAZA2.7.10.6";
    const G2_URLS: &str = "get=1&urlfile=1&net=gnutella2&ping=1&pv=4&client=RAZA2.7.10.6";
    const G1_HOSTS: &str = "get=1&hostfile=1&net=gnutella&client=RAZA&version=2.7.10.6";
    const G1_URLS: &str = "get=1&urlfile=1&net=gnutella&client=RAZA&version=2.7.10.6";

    // --- Shareaza's verdict on every kind of get reply ------------------------

    #[test]
    fn g2_hostfile_with_hubs_succeeds() {
        assert_eq!(
            verdict(G2_HOSTS, &[host(10), host(20)], &[]),
            Outcome::Success
        );
    }

    #[test]
    fn g2_hostfile_without_hubs_still_succeeds() {
        // Decision B: without the self u| line this would be a failure.
        assert_eq!(verdict(G2_HOSTS, &[], &[]), Outcome::Success);
    }

    #[test]
    fn g2_urlfile_succeeds() {
        let caches = [cache("http://dkac.trillinux.org/dkac/dkac.php", 60)];
        assert_eq!(verdict(G2_URLS, &[], &caches), Outcome::Success);
        assert_eq!(verdict(G2_URLS, &[], &[]), Outcome::Success);
    }

    #[test]
    fn g1_gets_succeed_without_g1_data() {
        // Removal would delete the G2 entry too (:2153-2156), so G1 gets are
        // kept successful with the self line alone.
        assert_eq!(verdict(G1_HOSTS, &[host(1)], &[]), Outcome::Success);
        assert_eq!(verdict(G1_URLS, &[], &[]), Outcome::Success);
        let q = parse(G1_HOSTS).unwrap();
        assert_eq!(
            rendered(&get_reply(&q, &[host(1)], &[], &self_url())),
            ["u|http://gwc.example.org/|0"]
        );
    }

    #[test]
    fn rate_limited_get_succeeds_without_data() {
        // A rate-limited get is answered with no hosts and no caches.
        assert_eq!(verdict(G2_HOSTS, &[], &[]), Outcome::Success);
        assert_eq!(verdict(G2_URLS, &[], &[]), Outcome::Success);
    }

    #[test]
    fn self_line_only_helps_if_it_is_the_address_the_client_stored() {
        // An alias (another host, scheme or port) is not "known" (:369-392),
        // and with a full cache list a new URL is refused (:258-268).
        let q = parse(G2_HOSTS).unwrap();
        let body = render(&get_reply(&q, &[], &[], &self_url()));
        assert_eq!(
            shareaza::get(&body, true, &["http://gwc-edge.example.workers.dev/"]),
            Outcome::Failure
        );
    }

    #[test]
    fn denylisted_empty_body_fails() {
        assert_eq!(shareaza::get("", true, &[]), Outcome::Failure);
    }

    proptest! {
        #[test]
        fn any_host_data_yields_a_successful_reply(
            ages in proptest::collection::vec(any::<u64>(), 0..30),
            leaves in proptest::option::of(any::<u32>()),
            max_leaves in proptest::option::of(any::<u32>()),
            uptime in proptest::option::of(any::<u32>()),
            vendor in proptest::option::of("[ -~]{0,6}"),
        ) {
            let hosts: Vec<HostEntry> = ages
                .iter()
                .map(|&age| HostEntry {
                    leaves,
                    max_leaves,
                    uptime,
                    vendor: vendor.clone(),
                    ..host(age)
                })
                .collect();
            prop_assert_eq!(verdict(G2_HOSTS, &hosts, &[]), Outcome::Success);
        }
    }

    // --- line formats -----------------------------------------------------------

    #[test]
    fn pong_line() {
        assert_eq!(
            Line::Pong.render(),
            format!("i|pong|gwc-edge {}|gnutella2", env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn minimal_host_line() {
        assert_eq!(Line::Host(host(42)).render(), "h|8.8.4.4:6346|42");
    }

    #[test]
    fn extended_host_line_follows_shareaza_field_order() {
        // "h|Host:Port|Age|Cluster|CurrentLeaves|VendorCode|Uptime|LeafLimit" (:1474)
        let h = HostEntry {
            leaves: Some(120),
            vendor: Some("RAZA".into()),
            uptime: Some(7300),
            max_leaves: Some(300),
            ..host(42)
        };
        assert_eq!(
            Line::Host(h).render(),
            "h|8.8.4.4:6346|42||120|RAZA|7300|300"
        );
    }

    #[test]
    fn trailing_unknown_fields_are_omitted() {
        let h = HostEntry {
            leaves: Some(5),
            ..host(1)
        };
        assert_eq!(Line::Host(h).render(), "h|8.8.4.4:6346|1||5");
    }

    #[test]
    fn out_of_range_host_fields_are_left_empty() {
        // Shareaza fails the *whole* response on one bad field: leaves and
        // leaf limit must be 0..2048 (:1498, :1539), uptime 61..1 year
        // (:1524), and a blocked vendor aborts it (:1509-1514).
        let h = HostEntry {
            leaves: Some(2048),
            vendor: Some("FOXY".into()),
            uptime: Some(60),
            max_leaves: Some(5000),
            ..host(7)
        };
        assert_eq!(Line::Host(h).render(), "h|8.8.4.4:6346|7");
    }

    #[test]
    fn vendor_must_be_four_alphanumerics() {
        for bad in ["RAZ", "RAZAX", "RA|A", "RA A", "foxy"] {
            let h = HostEntry {
                vendor: Some(bad.into()),
                ..host(1)
            };
            assert_eq!(Line::Host(h).render(), "h|8.8.4.4:6346|1", "{bad:?}");
        }
    }

    #[test]
    fn uptime_bounds_are_exclusive() {
        let render = |uptime| {
            Line::Host(HostEntry {
                uptime: Some(uptime),
                ..host(1)
            })
            .render()
        };
        assert_eq!(render(61), "h|8.8.4.4:6346|1||||61");
        assert_eq!(render(60), "h|8.8.4.4:6346|1");
        let year = u32::try_from(MAX_AGE).unwrap();
        assert_eq!(
            render(year - 1),
            format!("h|8.8.4.4:6346|1||||{}", year - 1)
        );
        assert_eq!(render(year), "h|8.8.4.4:6346|1");
    }

    #[test]
    fn age_is_clamped_to_a_year() {
        assert_eq!(
            Line::Host(host(u64::MAX)).render(),
            format!("h|8.8.4.4:6346|{MAX_AGE}")
        );
    }

    #[test]
    fn url_line() {
        let u = cache("http://dkac.trillinux.org/dkac/dkac.php", 300);
        assert_eq!(
            Line::Url(u).render(),
            "u|http://dkac.trillinux.org/dkac/dkac.php|300"
        );
    }

    #[test]
    fn update_and_error_lines() {
        assert_eq!(Line::UpdateOk.render(), "i|update|OK");
        assert_eq!(Line::UpdatePeriod(3600).render(), "i|update|period|3600");
        assert_eq!(
            Line::UpdateWarning(Refusal::ClientNotSupported).render(),
            "i|update|WARNING|client not supported"
        );
        assert_eq!(Line::Error("no command").render(), "i|error|no command");
    }

    #[test]
    fn body_is_lf_terminated_including_the_last_line() {
        // Shareaza splits on \r or \n and trims (:1455-1459); plain LF is
        // what the live dkac cache sends.
        let body = render(&[Line::Pong, Line::UpdateOk]);
        assert_eq!(body, format!("{}\ni|update|OK\n", Line::Pong.render()));
        assert!(!body.contains('\r'));
        assert_eq!(render(&[]), "");
    }

    // --- which lines a get receives ---------------------------------------------

    #[test]
    fn shareaza_hostfile_get_gets_pong_hosts_then_self() {
        let q = parse(G2_HOSTS).unwrap();
        let lines = get_reply(&q, &[host(10), host(20)], &[], &self_url());
        assert_eq!(
            rendered(&lines),
            [
                Line::Pong.render(),
                "h|8.8.4.4:6346|10".into(),
                "h|8.8.4.4:6346|20".into(),
                "u|http://gwc.example.org/|0".into(),
            ]
        );
    }

    #[test]
    fn urlfile_get_lists_caches_and_self_once() {
        let q = parse(G2_URLS).unwrap();
        let caches = [
            cache("http://dkac.trillinux.org/dkac/dkac.php", 60),
            cache("HTTP://GWC.EXAMPLE.ORG/", 0),
        ];
        let lines = get_reply(&q, &[host(1)], &caches, &self_url());
        assert_eq!(
            rendered(&lines),
            [
                Line::Pong.render(),
                "u|http://dkac.trillinux.org/dkac/dkac.php|60".into(),
                "u|http://gwc.example.org/|0".into(),
            ],
            "no hosts on a urlfile request, and self listed once"
        );
    }

    #[test]
    fn hosts_come_before_caches_when_both_are_asked() {
        let q = parse("get=1&hostfile=1&urlfile=1&net=gnutella2&client=TEST").unwrap();
        let caches = [cache("http://other.example.net/gwc/", 5)];
        let lines = get_reply(&q, &[host(1)], &caches, &self_url());
        assert_eq!(
            rendered(&lines),
            [
                "h|8.8.4.4:6346|1".to_string(),
                "u|http://other.example.net/gwc/|5".into(),
                "u|http://gwc.example.org/|0".into(),
            ]
        );
    }

    #[test]
    fn no_pong_unless_asked_on_g2() {
        let q = parse("get=1&hostfile=1&net=gnutella2&client=RAZA").unwrap();
        assert!(!get_reply(&q, &[host(1)], &[], &self_url()).contains(&Line::Pong));
        let g1_ping = parse("get=1&hostfile=1&ping=1&net=gnutella&client=RAZA").unwrap();
        assert!(!get_reply(&g1_ping, &[], &[], &self_url()).contains(&Line::Pong));
    }

    #[test]
    fn ping_without_get_gets_a_pong_on_any_network() {
        // Never an empty body for an allowed client (addendum A2). Shareaza
        // never sends a G1 ping, and a G1 *get* still gets no pong.
        let q = parse("ping=1&net=gnutella&client=TEST&version=0.1").unwrap();
        assert_eq!(get_reply(&q, &[host(1)], &[], &self_url()), [Line::Pong]);
    }

    #[test]
    fn a_get_without_net_is_answered_as_gnutella() {
        // GWC2 makes Gnutella the default network, so a client that names
        // none gets no G2 hubs and no pong, which a Shareaza-style G1 parser
        // would reject (`:1641-1646`): only this cache's own line.
        let q = parse("get=1&hostfile=1&urlfile=1&ping=1&client=RAZA&version=2.4").unwrap();
        let caches = [cache("http://other.example.net/gwc/", 5)];
        let lines = get_reply(&q, &[host(1)], &caches, &self_url());
        assert_eq!(
            rendered(&lines),
            ["u|http://gwc.example.org/|0".to_string()]
        );
        assert_eq!(
            shareaza::get(&render(&lines), false, &[&self_url().url]),
            Outcome::Success,
            "a G1 parser accepts it"
        );
    }

    // --- support=1: Skulls' extension, which Sharelin requires ----------------

    /// Sharelin's only request to a cache, the same from 0.2.0
    /// (`src/discovery.cpp:113`) to trunk (`src/g2net/discovery.cpp:120`): it
    /// bans a cache whose reply has no `i|support|gnutella2` line.
    const SHARELIN: &str = "net=gnutella2&support=1&get=1&client=SHLN&version=0.2.5";

    #[test]
    fn support_line_renders() {
        assert_eq!(Line::Support.render(), "i|support|gnutella2");
    }

    #[test]
    fn sharelin_get_carries_the_support_line() {
        let q = parse(SHARELIN).unwrap();
        let caches = [cache("http://other.example.net/gwc/", 5)];
        assert_eq!(
            rendered(&get_reply(&q, &[host(10)], &caches, &self_url())),
            [
                "i|support|gnutella2",
                "h|8.8.4.4:6346|10",
                "u|http://other.example.net/gwc/|5",
                "u|http://gwc.example.org/|0",
            ]
        );
    }

    #[test]
    fn support_line_follows_the_pong() {
        let q = parse("ping=1&support=1&get=1&hostfile=1&net=gnutella2&client=TEST").unwrap();
        let lines = get_reply(&q, &[], &[], &self_url());
        assert_eq!(lines[..2], [Line::Pong, Line::Support]);
    }

    #[test]
    fn support_is_answered_on_any_network() {
        // It says what this cache serves, whatever the query's network (as
        // Skulls does): a G1 get gets it beside the self line.
        let q = parse("support=1&get=1&hostfile=1&net=gnutella&client=TEST").unwrap();
        assert_eq!(
            rendered(&get_reply(&q, &[host(1)], &[], &self_url())),
            ["i|support|gnutella2", "u|http://gwc.example.org/|0"]
        );
    }

    #[test]
    fn lone_support_is_just_the_support_line() {
        let q = parse("support=1&client=SHLN&version=0.2.5").unwrap();
        assert_eq!(get_reply(&q, &[host(1)], &[], &self_url()), [Line::Support]);
    }

    #[test]
    fn no_support_line_unless_asked() {
        for query in [
            G2_HOSTS,
            G2_URLS,
            "support=0&get=1&net=gnutella2&client=TEST",
        ] {
            let q = parse(query).unwrap();
            assert!(
                !get_reply(&q, &[host(1)], &[], &self_url()).contains(&Line::Support),
                "{query}"
            );
        }
    }

    #[test]
    fn shareaza_ignores_the_support_line() {
        // Shareaza never sends support=1 (`DS:1417` is commented out), and has
        // no case for `i|support|` (`DS:1631-1749`): the line changes nothing.
        // With no hosts and no caches (the rate-limited shape), the reply is the
        // support line and the self line: still a success.
        let q = parse(SHARELIN).unwrap();
        let body = render(&get_reply(&q, &[], &[], &self_url()));
        assert_eq!(body, "i|support|gnutella2\nu|http://gwc.example.org/|0\n");
        assert_eq!(
            shareaza::get(&body, true, &[&self_url().url]),
            Outcome::Success
        );
    }

    #[test]
    fn plain_ping_is_just_a_pong() {
        let q = parse("ping=1&client=TEST&version=0.1").unwrap();
        assert_eq!(get_reply(&q, &[host(1)], &[], &self_url()), [Line::Pong]);
    }

    // --- which lines an update receives -----------------------------------------

    #[test]
    fn accepted_update_succeeds_with_period_first() {
        let q = parse("ip=8.8.4.4:6346&ping=1&net=gnutella2&client=RAZA").unwrap();
        let lines = update_reply(&q, Ok(()));
        assert_eq!(lines, [Line::UpdatePeriod(UPDATE_PERIOD), Line::UpdateOk]);
        assert_eq!(shareaza::update(&render(&lines)), Outcome::Success);
    }

    #[test]
    fn update_period_never_shortens_shareaza_default() {
        // Discovery.DefaultUpdate is 60*60 (Settings.cpp:343).
        const { assert!(UPDATE_PERIOD >= 3600) };
    }

    #[test]
    fn refused_update_fails_but_never_removes() {
        let q = parse("ip=8.8.4.4:6346&client=CRUX").unwrap();
        let body = render(&update_reply(&q, Err(Refusal::ClientNotSupported)));
        assert_eq!(shareaza::update(&body), Outcome::Failure, "{body}");
        // The same reason must not remove us if it ever reached a get parser.
        assert_ne!(shareaza::get(&body, true, &[]), Outcome::Removed, "{body}");
        assert!(!body.contains("OK"));
    }

    #[test]
    fn classic_get_is_opt_in_and_compatible_with_shareaza() {
        let me = self_url();
        let reply = |raw: &str, enabled| {
            let q = crate::query::parse(raw).unwrap().with_g1(enabled);
            let caches = [cache("http://other.example.org/", 10)];
            render(&get_reply(&q, &[host(1)], &caches, &me))
        };
        let nium = "net=gnutella&get=1&spec=2&ping=1&client=NIUM&version=2.3.0";
        let body = reply(nium, true);
        assert_eq!(
            body,
            format!(
                "i|pong|{}|gnutella-gnutella2\nh|8.8.4.4:6346|1\nu|http://other.example.org/|10\nu|http://gwc.example.org/|0\n",
                crate::product_id()
            )
        );
        // Another enabled cache must accept our answer to its own probe.
        let probe = reply(&crate::ping::classic_query(), true);
        assert_eq!(
            crate::ping::Reader::body(200)
                .for_g1(true)
                .close(probe.as_bytes()),
            Some(crate::product_id())
        );
        // DS:1641-1646 would reject this, but DS:1427-1431 never asks for it.
        assert_eq!(shareaza::get(&body, false, &[&me.url]), Outcome::Failure);
        for net in ["", "&net=", "&net=GnUtElLa"] {
            let query = format!("get=1&hostfile=1&client=RAZA&version=2.7.10.6{net}");
            assert_eq!(
                shareaza::get(&reply(&query, true), false, &[&me.url]),
                Outcome::Success
            );
            assert_eq!(
                reply(&query, true),
                "h|8.8.4.4:6346|1\nu|http://gwc.example.org/|0\n"
            );
        }
        assert_eq!(reply(nium, false), "u|http://gwc.example.org/|0\n");
        for net in ["gnutella2", "other"] {
            let query = format!("get=1&ping=1&support=1&client=RAZA&net={net}");
            assert_eq!(reply(&query, true), reply(&query, false));
        }
        assert_eq!(
            reply("support=1&client=NIUM", true),
            "i|support|gnutella2\ni|support|gnutella\n"
        );
        assert!(reply("ping=1&client=NIUM", true).ends_with("|gnutella-gnutella2\n"));
    }
    /// A reply as the Worker sends it, with G1 on or off.
    fn sent(raw: &str, g1: bool, hosts: &[HostEntry], caches: &[UrlEntry]) -> String {
        let q = parse(raw).unwrap().with_g1(g1);
        let body = render(&if q.is_update() {
            update_reply(&q, Ok(()))
        } else {
            get_reply(&q, hosts, caches, &self_url())
        });
        if q.capital_codes() {
            capital_codes(body)
        } else {
            body
        }
    }

    /// The identity `WireShare` puts in each request, and its three updates
    /// (`TcpBootstrapImpl.java:112-248`).
    const WSHR: &str = "net=gnutella&client=WSHR&version=6.0.2";
    fn wireshare_updates() -> [String; 3] {
        ["", "&ping=1", "&url=http%3A%2F%2Fa.example%2F"].map(|extra| {
            format!("update=1&ip=8.8.4.4%3A6346{extra}&{WSHR}&uptime=9&x_leaves=1&x_max=30")
        })
    }

    #[test]
    fn wireshare_reads_every_classic_reply() {
        let caches = [cache("http://other.example.org/", 10)];
        let get = format!("get=1&{WSHR}");
        let got = wireshare::read(
            &sent(&get, true, &[host(1)], &caches),
            wireshare::Request::Read,
        );
        assert_eq!(got.hosts, [host(1).addr]);
        assert_eq!(
            got.caches,
            ["http://other.example.org/", "http://gwc.example.org/"]
        );
        assert!(!got.banned);
        for raw in [
            get, // rate-limited: no hosts and no caches
            format!("ping=1&{WSHR}"),
            format!("support=1&get=1&{WSHR}"),
        ] {
            let got = wireshare::read(&sent(&raw, true, &[], &[]), wireshare::Request::Read);
            assert!(!got.banned, "{raw}");
        }
        for raw in wireshare_updates() {
            let got = wireshare::read(&sent(&raw, true, &[], &[]), wireshare::Request::Update);
            assert!(!got.banned, "{raw}");
        }
    }

    #[test]
    fn wireshare_does_not_ban_a_cache_with_g1_off() {
        for raw in wireshare_updates() {
            let got = wireshare::read(&sent(&raw, false, &[], &[]), wireshare::Request::Update);
            assert!(!got.banned, "{raw}");
        }
        for raw in [format!("ping=1&{WSHR}"), format!("get=1&{WSHR}")] {
            let got = wireshare::read(&sent(&raw, false, &[], &[]), wireshare::Request::Read);
            assert!(!got.banned, "{raw}");
        }
    }

    #[test]
    fn capital_codes_change_nothing_else() {
        let get = "get=1&hostfile=1&urlfile=1&client=RAZA&version=2.7.10.6";
        let body = sent(get, true, &[host(1)], &[]);
        assert_eq!(body, "H|8.8.4.4:6346|1\nU|http://gwc.example.org/|0\n");
        assert_eq!(capital_codes(String::new()), "");
        // Shareaza and another gwc-edge read them as they read lowercase.
        assert_eq!(
            shareaza::get(&body, false, &[&self_url().url]),
            Outcome::Success
        );
        for g1 in [true, false] {
            let update = sent("ip=8.8.4.4:6346&client=RAZA", g1, &[], &[]);
            assert_eq!(update, "I|update|period|3600\nI|update|OK\n");
            assert_eq!(shareaza::update(&update), Outcome::Success);
        }
        assert_eq!(
            crate::ping::Reader::body(200)
                .for_g1(true)
                .close(sent(&crate::ping::classic_query(), true, &[], &[]).as_bytes()),
            Some(crate::product_id())
        );
        // G2 replies, and other gets with G1 off, stay in lowercase.
        for (raw, g1) in [
            ("ip=8.8.4.4:6346&ping=1&net=gnutella2&client=RAZA", true),
            (G2_HOSTS, true),
            (G1_HOSTS, false),
        ] {
            let body = sent(raw, g1, &[], &[]);
            assert!(!body.contains("I|") && !body.contains("U|"), "{raw}");
        }
    }

    #[test]
    fn a_classic_update_gets_the_pong_it_asks_for() {
        let nium = "update=1&ip=8.8.4.4:6346&net=gnutella&ping=1&client=NIUM";
        let body = sent(nium, true, &[], &[]);
        assert_eq!(
            body,
            format!(
                "I|pong|{}|gnutella-gnutella2\nI|update|period|3600\nI|update|OK\n",
                crate::product_id()
            )
        );
        assert_eq!(shareaza::update(&body), Outcome::Success);
        assert!(!sent(nium, false, &[], &[]).contains("pong"));
        let g2 = nium.replace("net=gnutella", "net=gnutella2");
        assert_eq!(
            sent(&g2, true, &[], &[]),
            "i|update|period|3600\ni|update|OK\n"
        );
    }

    #[test]
    fn a_classic_list_leaves_out_urls_some_readers_refuse() {
        let caches = [
            cache("http://8.8.4.4/gwc.php", 1),
            cache("http://a.example.org/x,y", 1),
        ];
        let urls = |net: &str| {
            let raw = format!("get=1&urlfile=1&client=TEST&net={net}");
            sent(&raw, true, &[], &caches).lines().count()
        };
        assert_eq!(urls("gnutella"), 1, "only this cache");
        assert_eq!(urls("gnutella2"), 3);
    }
}
