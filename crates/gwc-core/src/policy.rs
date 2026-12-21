//! Client policy: the vendor denylist and rate-limit keys.

use std::net::IpAddr;

use crate::query::Query;

/// Vendor codes denied by default. `CRUX` is CruxP2P, a known scam client.
pub const DEFAULT_DENYLIST: &[&str] = &["CRUX"];

/// Parse a comma-separated denylist (e.g. the `CLIENT_DENYLIST` variable):
/// entries are trimmed and uppercased, empty entries dropped.
#[must_use]
pub fn parse_denylist(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|v| v.trim().to_ascii_uppercase())
        .filter(|v| !v.is_empty())
        .collect()
}

/// Whether a vendor code is denied.
#[must_use]
pub fn is_denied(vendor: &str, denylist: &[String]) -> bool {
    denylist.iter().any(|d| d.eq_ignore_ascii_case(vendor))
}

/// What a request is rate-limited as. Hostfile and urlfile gets are limited
/// separately because Shareaza sends a urlfile get immediately after a
/// successful hostfile get to the same cache (`DiscoveryServices.cpp:1340-1352`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateKind {
    Hostfile,
    Urlfile,
    Update,
}

impl RateKind {
    /// The kind a parsed query counts as. A ping alone is not limited: it
    /// costs no D1 access.
    #[must_use]
    pub fn of(q: &Query) -> Option<RateKind> {
        if q.is_update() {
            Some(RateKind::Update)
        } else if q.hostfile {
            Some(RateKind::Hostfile)
        } else if q.urlfile {
            Some(RateKind::Urlfile)
        } else {
            None
        }
    }

    fn tag(self) -> &'static str {
        match self {
            RateKind::Hostfile => "h",
            RateKind::Urlfile => "u",
            RateKind::Update => "U",
        }
    }
}

/// What the rate limiter said about a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Allowed,
    Limited,
    /// The binding is missing or failed: the request is let through
    /// (fail-open), and its log line says so (`rate_limit: "unavailable"`).
    Unchecked,
}

impl Admission {
    /// The outcome of two limits that both apply to a request. One limit
    /// reached refuses it, whatever the other said. Otherwise one limit
    /// that could not be checked marks the request `Unchecked`, so the log
    /// line still says that a limit was missing.
    #[must_use]
    pub fn both(self, other: Self) -> Self {
        match (self, other) {
            (Self::Limited, _) | (_, Self::Limited) => Self::Limited,
            (Self::Unchecked, _) | (_, Self::Unchecked) => Self::Unchecked,
            (Self::Allowed, Self::Allowed) => Self::Allowed,
        }
    }
}

/// Source prefix used to limit G1 registrations. IPv4 groups end with a
/// dot so the prefix also matches canonical host strings at a /24 boundary.
/// IPv6 cache submitters share a /48. Invalid addresses share one bucket.
#[must_use]
pub fn registration_group(source: &str) -> String {
    match source.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
        Ok(IpAddr::V4(ip)) => {
            let [a, b, c, _] = ip.octets();
            format!("{a}.{b}.{c}.")
        }
        Ok(IpAddr::V6(ip)) => {
            let [a, b, c, ..] = ip.segments();
            format!("{a:x}:{b:x}:{c:x}::/48")
        }
        Err(_) => "unknown".into(),
    }
}

/// Rate-limit key for a source address. IPv6 sources are grouped by /64, the
/// smallest block one subscriber is normally given, so rotating addresses
/// within it does not multiply the allowance. An unparsable source shares one
/// key, so it cannot bypass the limit.
#[must_use]
pub fn rate_key(source: &str, kind: RateKind) -> String {
    let who = match source.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.to_string(),
        Ok(IpAddr::V6(v6)) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                v4.to_string()
            } else {
                let s = v6.segments();
                format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
            }
        }
        Err(_) => "unknown".to_owned(),
    };
    format!("{}|{who}", kind.tag())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::query::parse;

    #[test]
    fn two_limits_combine_so_that_a_failed_binding_never_hides_a_reached_one() {
        use Admission::{Allowed, Limited, Unchecked};
        // (address limit, group limit, result), written out in full: a
        // limit reached always wins, an unchecked one marks the request next.
        let table = [
            (Allowed, Allowed, Allowed),
            (Allowed, Limited, Limited),
            (Allowed, Unchecked, Unchecked),
            (Limited, Allowed, Limited),
            (Limited, Limited, Limited),
            (Limited, Unchecked, Limited),
            (Unchecked, Allowed, Unchecked),
            (Unchecked, Limited, Limited),
            (Unchecked, Unchecked, Unchecked),
        ];
        for (address, group, want) in table {
            assert_eq!(address.both(group), want, "{address:?} with {group:?}");
        }
    }

    #[test]
    fn registration_group_never_keeps_the_full_source_address() {
        assert_eq!(registration_group("4.2.2.1"), "4.2.2.");
        assert_eq!(registration_group("::ffff:4.2.2.5"), "4.2.2.");
        assert_ne!(
            registration_group("4.2.2.1"),
            registration_group("4.2.20.1")
        );
        assert_eq!(registration_group("2600::1"), registration_group("2600::2"));
        assert_eq!(
            registration_group("2600::1"),
            registration_group("2600:0:0:1::1")
        );
        assert_eq!(registration_group("2600::1"), "2600:0:0::/48");
        assert_ne!(
            registration_group("2600::1"),
            registration_group("2600:0:1::1")
        );
        assert_eq!(registration_group(""), "unknown");
    }

    #[test]
    fn default_denylist_has_crux() {
        let list = parse_denylist(&DEFAULT_DENYLIST.join(","));
        assert!(is_denied("CRUX", &list));
        assert!(is_denied("crux", &list));
        assert!(!is_denied("RAZA", &list));
    }

    #[test]
    fn denylist_parsing_trims_and_uppercases() {
        assert_eq!(parse_denylist(" crux, foxy ,,"), ["CRUX", "FOXY"]);
        assert_eq!(parse_denylist(""), Vec::<String>::new());
    }

    #[test]
    fn rate_kind_of_each_query_shape() {
        let kind = |q: &str| RateKind::of(&parse(q).unwrap());
        assert_eq!(
            kind("get=1&hostfile=1&ping=1&client=RAZA"),
            Some(RateKind::Hostfile)
        );
        assert_eq!(
            kind("get=1&urlfile=1&ping=1&client=RAZA"),
            Some(RateKind::Urlfile)
        );
        assert_eq!(
            kind("ip=8.8.4.4:6346&update=1&client=RAZA"),
            Some(RateKind::Update)
        );
        assert_eq!(kind("ping=1&client=RAZA"), None);
        assert_eq!(
            kind("support=1&client=SHLN"),
            None,
            "a lone support reads no D1"
        );
    }

    #[test]
    fn hostfile_then_urlfile_from_one_client_use_different_keys() {
        assert_ne!(
            rate_key("8.8.4.4", RateKind::Hostfile),
            rate_key("8.8.4.4", RateKind::Urlfile)
        );
    }

    #[test]
    fn ipv6_is_grouped_by_64() {
        let a = rate_key("2001:db8:1:2:aaaa::1", RateKind::Hostfile);
        let b = rate_key("2001:db8:1:2:bbbb::2", RateKind::Hostfile);
        let c = rate_key("2001:db8:1:3::1", RateKind::Hostfile);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a, "h|2001:db8:1:2::/64");
    }

    #[test]
    fn mapped_ipv4_and_garbage() {
        assert_eq!(rate_key("::ffff:8.8.4.4", RateKind::Update), "U|8.8.4.4");
        assert_eq!(rate_key("not an ip", RateKind::Update), "U|unknown");
    }
}
