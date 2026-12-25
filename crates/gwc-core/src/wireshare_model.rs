//! Test-only model of how `WireShare` reads a cache's reply on classic
//! Gnutella, so tests can assert its verdict rather than the shape of our
//! output.
//!
//! It mirrors `parseResponse` in `TcpBootstrapImpl.java:294-402` of
//! `https://git.code.sf.net/p/wireshare/code` at 49c61f0. `WireShare` compares
//! the first field in capitals only, and a ban is permanent: it is kept in its
//! settings (`:404-454`). It models a complete `200` reply: a failed request,
//! or a 4xx or 5xx status, first puts the cache on probation. `hosts` and `caches` are
//! what it reads, before its own filters.

use std::net::SocketAddrV4;

/// What the request asked, as far as the verdict depends on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Request {
    /// `get=1` or `ping=1`.
    Read,
    /// `update=1`.
    Update,
}

/// What `WireShare` takes from one `200` reply.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Verdict {
    /// It never asks this cache again.
    pub banned: bool,
    pub hosts: Vec<SocketAddrV4>,
    pub caches: Vec<String>,
}

pub fn read(body: &str, request: Request) -> Verdict {
    let mut v = Verdict::default();
    let mut updated = false;
    // Java's `readLine` also ends a line at a lone `\r`, and its `split` drops
    // empty fields at the end.
    let body = body.replace("\r\n", "\n");
    for line in body.split(['\r', '\n']).take_while(|l| !l.is_empty()) {
        let separator = if line.contains(',') { ',' } else { '|' };
        let words: Vec<&str> = line
            .trim()
            .trim_end_matches(separator)
            .split(separator)
            .collect();
        let word = |i: usize| words.get(i).copied().unwrap_or_default();
        match word(0) {
            w if w.starts_with('<') => {
                v.banned = true;
                break;
            }
            "H" => v.hosts.extend(word(1).parse::<SocketAddrV4>()),
            "U" => v.caches.push(word(1).to_owned()),
            "I" => match word(1) {
                "update" => updated |= word(2) == "OK",
                "pong" => {
                    v.banned |= words.len() > 3 && !word(3).split('-').any(|n| n == "gnutella");
                }
                "NO-HOSTS" => v.banned = true,
                w if w.eq_ignore_ascii_case("warning") => {
                    v.banned |= word(2).to_ascii_lowercase().starts_with("invalid host");
                }
                _ => {}
            },
            "OK" => updated |= request == Request::Update,
            w if w.starts_with("ERROR:") => {
                v.banned |= w.to_ascii_lowercase().contains("network not supported");
            }
            // A bare address is a host; anything else is a malformed line.
            w => v.hosts.extend(w.parse::<SocketAddrV4>()),
        }
    }
    v.banned |= request == Request::Update && !updated;
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    // The model itself must agree with the source on the cases that matter.

    #[test]
    fn lines_in_lowercase_are_not_read() {
        let v = read("h|8.8.4.4:6346|1\nu|http://a.example/|0\n", Request::Read);
        assert_eq!(v, Verdict::default());
        assert!(read("i|update|OK\n", Request::Update).banned);
    }

    #[test]
    fn a_reply_in_capitals_is_read() {
        let v = read(
            "I|pong|x|gnutella2-gnutella\nH|8.8.4.4:6346|1\nU|http://a.example/|0\n",
            Request::Read,
        );
        assert_eq!(v.hosts, ["8.8.4.4:6346".parse().unwrap()]);
        assert_eq!(v.caches, ["http://a.example/"]);
        assert!(!v.banned);
        assert!(!read("I|update|period|3600\nI|update|OK\n", Request::Update).banned);
        assert!(!read("OK\n", Request::Update).banned);
        assert!(
            !read("I|pong|x|\n", Request::Read).banned,
            "names no network"
        );
    }

    #[test]
    fn what_gets_a_cache_banned() {
        for body in [
            "I|NO-HOSTS\n",
            "I|pong|x|gnutella2\n",
            "I|pong|x|gnutella2|gnutella\n", // Cachechu's list: only its first is read
            "I|update|OK\rI|NO-HOSTS\r",
            "I|WARNING|Invalid host\n",
            "ERROR: Network not supported\n",
            "<html>\n",
        ] {
            assert!(read(body, Request::Read).banned, "{body}");
        }
        assert!(read("I|update|WARNING|Rejected IP\n", Request::Update).banned);
    }
}
