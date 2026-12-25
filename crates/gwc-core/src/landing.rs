//! The landing page for people: what this is, how to add it to Shareaza, and
//! aggregate numbers. One self-contained HTML document: inline CSS, no
//! scripts, no external assets, under [`MAX_BYTES`].
//!
//! It never shows a hub address: hubs are mostly residential connections.
//! The inputs carry only counts, so it cannot.

use std::fmt::Write as _;

use crate::stats::{CronRun, Stats};

/// Upper bound on the rendered page.
pub const MAX_BYTES: usize = 8 * 1024;

/// Client/version pairs listed; the rest are summed as "others".
pub const TOP_CLIENTS: usize = 10;

/// The repository, from the workspace manifest.
pub const REPOSITORY: &str = env!("CARGO_PKG_REPOSITORY");

/// What the page shows.
#[derive(Debug, Clone, Copy)]
pub struct Page<'a> {
    pub canonical_url: &'a str,
    pub git_sha: &'a str,
    /// `None` when the numbers cannot be read (D1 down, or no cron run yet).
    pub stats: Option<&'a Stats>,
    pub classic: Classic<'a>,
}

/// Classic Gnutella on this deployment (ADR-0028). With it off the page is
/// the G2 page, unchanged.
#[derive(Debug, Clone, Copy)]
pub enum Classic<'a> {
    Off,
    /// On, but its numbers cannot be read (D1 down, or no G1 cron run yet).
    Unavailable,
    On(&'a Stats),
}

/// Render the page.
#[must_use]
pub fn render(page: &Page) -> String {
    let mut h = String::with_capacity(4096);
    let (title, intro) = match page.classic {
        Classic::Off => (
            "gwc-edge — Gnutella2 Web Cache",
            "Bootstraps Gnutella2 clients: hubs register here; clients ask for recent \
             hubs and for other caches.",
        ),
        Classic::Unavailable | Classic::On(_) => (
            "gwc-edge — Gnutella and Gnutella2 Web Cache",
            "Bootstraps Gnutella2 (G2) and Gnutella (G1) clients: hubs and ultrapeers \
             register here; clients ask for recent ones and for other caches.",
        ),
    };
    let _ = write!(h, "{HEAD}{title}{STYLE}");
    let _ = write!(
        h,
        "<header><h1>{title}</h1><p class=\"m\">{} · {}</p>\
         <p>{intro}</p></header>\
         <h2>Add this cache to Shareaza</h2><p><code>{}</code></p>\
         <p class=\"m\">In Shareaza: Discovery → right-click → Add Service…, Type: G2 GWebCache. \
         Keep <b>http://</b>: \
         Shareaza 2.7 cannot use https://.",
        esc(&crate::product_id()),
        esc(page.git_sha),
        esc(page.canonical_url),
    );
    // Only for a URL that ends in `/`: told this about `…/gwc.php`, a user
    // might add one, and `route::classify` would no longer match the path.
    // Why the slash matters: `docs/protocol.md`, "Cache URL validity".
    if page.canonical_url.ends_with('/') {
        h.push_str(
            " Keep the final <b>/</b> too: without it, Shareaza sends every \
             query twice in one request.",
        );
    }
    h.push_str("</p>");
    match page.stats {
        Some(s) => match page.classic {
            Classic::Off => numbers(&mut h, s),
            Classic::Unavailable => both_numbers(&mut h, s, None),
            Classic::On(g1) => both_numbers(&mut h, s, Some(g1)),
        },
        None => {
            h.push_str("<h2>Network</h2><p class=\"m\">Statistics are unavailable right now.</p>");
        }
    }
    let _ = write!(
        h,
        "<footer class=\"m\"><p>Source: <a href=\"{repo}\">{repo}</a> · \
         Machine-readable: <a href=\"/stats\">/stats</a>{classic}</p></footer></body></html>",
        repo = esc(REPOSITORY),
        classic = match page.classic {
            Classic::Off => "",
            Classic::Unavailable | Classic::On(_) =>
                " (G2), <a href=\"/stats?net=gnutella\">/stats?net=gnutella</a> (G1)",
        },
    );
    h
}

const HEAD: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<meta name=\"robots\" content=\"noindex\"><title>";

const STYLE: &str = "</title><style>\
:root{color-scheme:light dark;--fg:#1a1a1a;--bg:#fafafa;--mut:#666;--line:#ddd;--acc:#0b57d0}\
@media (prefers-color-scheme: dark){:root{--fg:#e8e8e8;--bg:#161616;--mut:#999;--line:#333;--acc:#8ab4f8}}\
body{font:15px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg);max-width:42rem;margin:2rem auto;padding:0 1rem}\
h1{font-size:1.3rem;margin:0}h2{font-size:.8rem;letter-spacing:.06em;text-transform:uppercase;color:var(--mut);margin:1.8rem 0 .4rem}\
code{font-size:1.05rem;padding:.2rem .4rem;border:1px solid var(--line);border-radius:4px;user-select:all}\
table{border-collapse:collapse;width:100%}td{padding:.15rem 0;border-bottom:1px solid var(--line)}\
td.n{text-align:right;font-variant-numeric:tabular-nums}.m{color:var(--mut);font-size:.9rem}a{color:var(--acc)}\
</style></head><body>";

fn row(label: &str, n: u64) -> String {
    format!("<tr><td>{}</td><td class=\"n\">{n}</td></tr>", esc(label))
}

fn as_of(s: &Stats) -> String {
    if s.cron.last_run_at == 0 {
        "not yet".to_owned()
    } else {
        format!("as of {}", utc(s.cron.last_run_at))
    }
}

/// The aggregate sections of a cache that serves both networks. The clients
/// are ranked per network: in one ranking, G2's would push every G1 one out.
fn both_numbers(h: &mut String, g2: &Stats, g1: Option<&Stats>) {
    let pair = |label: &str, n: fn(&Stats) -> u64| {
        let classic = g1.map_or_else(|| "–".to_owned(), |s| n(s).to_string());
        format!(
            "<tr><td>{label}</td><td class=\"n\">{}</td><td class=\"n\">{classic}</td></tr>",
            n(g2)
        )
    };
    let columns = "<tr class=\"m\"><td></td><td class=\"n\">G2</td><td class=\"n\">G1</td></tr>";
    let _ = write!(
        h,
        "<h2>Network <span class=\"m\">{}</span></h2><table>{columns}{}{}{}</table>",
        as_of(g2),
        pair("Verified hosts", |s| s.hubs.verified),
        pair("Alive but full", |s| s.hubs.alive_full),
        pair("Known caches", |s| s.caches.verified),
    );
    if g1.is_none() {
        h.push_str("<p class=\"m\">G1 statistics are unavailable right now.</p>");
    }
    h.push_str("<h2>Last cron runs</h2>");
    for (net, s) in [("G2", Some(g2)), ("G1", g1)] {
        match s.map(|s| &s.cron) {
            Some(run) if run.last_run_at > 0 => {
                let _ = write!(
                    h,
                    "<p>{net} <span class=\"m\">{} · {} ms</span><br>{}</p>",
                    utc(run.last_run_at),
                    run.last_run_ms,
                    outcome(run),
                );
            }
            run => {
                let why = if run.is_some() {
                    "not yet"
                } else {
                    "unavailable"
                };
                let _ = write!(h, "<p>{net} <span class=\"m\">{why}</span></p>");
            }
        }
    }
    let _ = write!(
        h,
        "<h2>Requests, last {} h <span class=\"m\">estimated, 1 in {} sampled</span></h2>\
         <table>{columns}{}{}{}</table>",
        g2.window_hours,
        g2.sample_rate,
        pair("Total", |s| s.requests.total),
        clients(g2, ["", "<td></td>"]),
        g1.map_or_else(String::new, |s| clients(s, ["<td></td>", ""])),
    );
    let _ = write!(
        h,
        "<h2>Health, last {} h</h2><table>{columns}{}{}</table>",
        g2.window_hours,
        pair("D1 errors", |s| s.health.d1_errors_24h),
        pair("Degraded responses", |s| s.health.degraded_responses_24h),
    );
}

/// What a cron run did, in one line.
fn outcome(run: &CronRun) -> String {
    format!(
        "{} picked · {} verified · {} full · {} dead · {} skipped",
        run.picked, run.verified, run.alive_full, run.dead, run.skipped_budget,
    )
}

/// The rows of the busiest clients, and the rest summed. `before` and `after`
/// are the empty cells around the count: they put it in its network's column.
fn clients(s: &Stats, [before, after]: [&str; 2]) -> String {
    let r = &s.requests;
    let mut rows = String::new();
    let mut push = |label: &str, n: u64| {
        let _ = write!(
            rows,
            "<tr><td>{}</td>{before}<td class=\"n\">{n}</td>{after}</tr>",
            esc(label)
        );
    };
    for c in r.by_client.iter().take(TOP_CLIENTS) {
        push(&format!("{} {}", c.client, c.version), c.n);
    }
    let others = r.other_clients
        + r.by_client
            .iter()
            .skip(TOP_CLIENTS)
            .map(|c| c.n)
            .sum::<u64>();
    if others > 0 {
        push("Others", others);
    }
    rows
}

/// The aggregate sections of a G2-only cache.
fn numbers(h: &mut String, s: &Stats) {
    let run = &s.cron;
    let as_of = as_of(s);
    let _ = write!(
        h,
        "<h2>Network <span class=\"m\">{as_of}</span></h2><table>{}{}{}</table>",
        row("Verified hubs", s.hubs.verified),
        row("Alive but full", s.hubs.alive_full),
        row("Known caches", s.caches.verified),
    );
    if run.last_run_at > 0 {
        let _ = write!(
            h,
            "<h2>Last cron run <span class=\"m\">{} · {} ms</span></h2>\
             <p>{}</p>",
            utc(run.last_run_at),
            run.last_run_ms,
            outcome(run),
        );
    }
    let r = &s.requests;
    let _ = write!(
        h,
        "<h2>Requests, last {} h <span class=\"m\">estimated, 1 in {} sampled</span></h2><table>{}",
        s.window_hours,
        s.sample_rate,
        row("Total", r.total),
    );
    h.push_str(&clients(s, ["", ""]));
    let _ = write!(
        h,
        "</table><h2>Health, last {} h</h2><p>D1 errors {} · degraded responses {}</p>",
        s.window_hours, s.health.d1_errors_24h, s.health.degraded_responses_24h,
    );
}

/// `2026-10-23 14:20 UTC`.
fn utc(t: u64) -> String {
    // Howard Hinnant's civil_from_days, for t >= 0.
    let (days, secs) = (t / 86_400, t % 86_400);
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02} UTC",
        secs / 3600,
        secs % 3600 / 60
    )
}

/// Escape text for HTML element content and attribute values.
fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;
    use crate::stats::{CronSummary, HubCounts, Totals, compose, hourly};

    const NOW: u64 = 1_792_744_200; // 2026-10-23 08:30:00 UTC

    fn stats(clients: usize) -> Stats {
        let mut h = hourly(Totals::default(), NOW - 600);
        h.requests.total = 9872;
        h.requests.by_client = (0..clients)
            .map(|i| crate::stats::ClientCount {
                client: "RAZA".into(),
                version: format!("2.7.10.{i}-abcdefg"),
                n: 1000 - i as u64,
            })
            .collect();
        h.health.d1_errors_24h = 3;
        let cron = CronSummary {
            hubs: HubCounts {
                served: 35,
                verified: 31,
                alive_full: 4,
                unverified: 3,
                dead: 12,
                total: 50,
            },
            run: CronRun {
                last_run_at: NOW - 120,
                last_run_ms: 412,
                picked: 20,
                verified: 17,
                alive_full: 2,
                dead: 1,
                skipped_budget: 0,
                ..CronRun::default()
            },
            ..CronSummary::default()
        };
        compose(h, cron, "a1b2c3d", "http://gwc.example.org/")
    }

    fn page(s: Option<&Stats>) -> String {
        render(&Page {
            canonical_url: "http://gwc.example.org/",
            git_sha: "a1b2c3d",
            stats: s,
            classic: Classic::Off,
        })
    }

    fn both(g2: Option<&Stats>, classic: Classic) -> String {
        render(&Page {
            canonical_url: "http://gwc.example.org/",
            git_sha: "a1b2c3d",
            stats: g2,
            classic,
        })
    }

    #[test]
    fn with_g1_off_the_page_is_the_golden_one() {
        // Rendered before the page knew G1 (v0.8.0), so a G2-only cache sees
        // no change. The version is the only part a release moves.
        let html = page(Some(&stats(3))).replace(&crate::product_id(), "PRODUCT");
        assert_eq!(html, include_str!("../testdata/landing-g2.html").trim_end());
    }

    #[test]
    fn with_g1_off_the_page_names_g2_only() {
        let html = page(Some(&stats(3)));
        assert_eq!(html.matches("gwc-edge — Gnutella2 Web Cache").count(), 2);
        for absent in ["G1", "Gnutella and", "net=gnutella", "Verified hosts"] {
            assert!(!html.contains(absent), "{absent}");
        }
    }

    #[test]
    fn with_g1_on_each_number_and_client_names_its_network() {
        let g2 = stats(crate::stats::MAX_CLIENTS);
        let mut g1 = stats(1);
        g1.hubs.verified = 7;
        g1.requests.total = 48;
        g1.requests.by_client[0].client = "WSHR".into();
        g1.requests.by_client[0].n = 8;
        let html = both(Some(&g2), Classic::On(&g1));
        assert_eq!(
            html.matches("gwc-edge — Gnutella and Gnutella2 Web Cache")
                .count(),
            2,
            "the title and the heading"
        );
        let cells = |label: &str, a: &str, b: &str| {
            format!("<td>{label}</td><td class=\"n\">{a}</td><td class=\"n\">{b}</td>")
        };
        assert!(html.contains(&cells("", "G2", "G1")));
        assert!(html.contains(&cells("Verified hosts", "31", "7")));
        assert!(html.contains(&cells("Total", "9872", "48")));
        assert!(html.contains(&cells("D1 errors", "3", "3")));
        // A client's count stands in its network's column, under the total's.
        let requests = html
            .split("<table>")
            .find(|t| t.contains(&cells("Total", "9872", "48")))
            .expect("the requests table");
        for label in ["RAZA 2.7.10.0-abcdefg", "Others"] {
            let start = format!("<td>{label}</td><td class=\"n\">");
            let (_, rest) = requests.split_once(&start).expect(label);
            let (count, after) = rest.split_once("</td>").expect(label);
            assert!(count.parse::<u64>().is_ok(), "{label}: {count}");
            assert!(after.starts_with("<td></td></tr>"), "{label}: no G1 cell");
        }
        assert_eq!(html.matches("Others").count(), 1, "one G1 client only");
        // Far fewer requests than any listed G2 client, and still shown.
        assert!(
            requests.contains("<td>WSHR 2.7.10.0-abcdefg</td><td></td><td class=\"n\">8</td></tr>")
        );
        assert!(html.contains("href=\"/stats?net=gnutella\""));
    }

    #[test]
    fn g1_numbers_that_cannot_be_read_leave_the_g2_ones() {
        let html = both(Some(&stats(2)), Classic::Unavailable);
        assert!(html.contains("<td class=\"n\">31</td><td class=\"n\">–</td>"));
        assert!(html.contains("G1 statistics are unavailable"));
        assert!(html.contains("G1 <span class=\"m\">unavailable"));
        assert!(both(None, Classic::On(&stats(1))).contains("Statistics are unavailable"));
    }

    #[test]
    fn both_networks_under_8kb_with_maximum_data() {
        let s = stats(crate::stats::MAX_CLIENTS);
        let html = both(Some(&s), Classic::On(&s));
        assert!(html.len() < MAX_BYTES, "{} bytes", html.len());
    }

    #[test]
    fn under_8kb_with_maximum_data() {
        let s = stats(crate::stats::MAX_CLIENTS);
        let html = page(Some(&s));
        assert!(html.len() < MAX_BYTES, "{} bytes", html.len());
    }

    #[test]
    fn self_contained_no_script_no_external_assets() {
        let html = page(Some(&stats(5))).to_ascii_lowercase();
        assert!(html.starts_with("<!doctype html>"));
        for banned in ["<script", "src=", "<link", "@import", "url("] {
            assert!(!html.contains(banned), "{banned}");
        }
        assert!(html.contains("<style>"));
    }

    #[test]
    fn has_light_and_dark_schemes() {
        assert!(page(None).contains("prefers-color-scheme: dark"));
    }

    #[test]
    fn shows_canonical_url_and_the_http_note() {
        let html = page(None);
        assert!(html.contains("<code>http://gwc.example.org/</code>"));
        assert!(html.contains("Discovery"));
        assert!(
            html.contains("https://"),
            "the note names https:// as the wrong scheme"
        );
    }

    #[test]
    fn asks_to_keep_the_trailing_slash_only_when_there_is_one() {
        // Added by hand without it, Shareaza on Windows sends every query
        // twice (`docs/protocol.md`, "Cache URL validity").
        let html = page(None);
        assert!(html.contains("final <b>/</b>"), "{html}");
        assert!(html.contains("cannot use https://. Keep the final"));
        assert!(html.contains("one request.</p>"));

        let html = render(&Page {
            canonical_url: "http://gwc.example.org/gwc.php",
            git_sha: "a1b2c3d",
            stats: None,
            classic: Classic::Off,
        });
        assert!(!html.contains("final <b>/</b>"), "{html}");
        assert!(html.contains("cannot use https://.</p>"));
    }

    #[test]
    fn shows_version_and_git_sha_and_links() {
        let html = page(None);
        assert!(html.contains(&crate::product_id()));
        assert!(html.contains("a1b2c3d"));
        assert!(html.contains(&format!("href=\"{REPOSITORY}\"")));
        assert!(html.contains("href=\"/stats\""));
    }

    #[test]
    fn shows_the_numbers() {
        let html = page(Some(&stats(12)));
        for text in [
            ">31<",
            ">4<",
            ">9872<",
            "412 ms",
            "2026-10-23 08:28 UTC",
            "20 picked",
        ] {
            assert!(html.contains(text), "{text}");
        }
        assert!(html.contains("2.7.10.0-abcdefg"));
        assert!(
            !html.contains("2.7.10.10-abcdefg"),
            "only the top {TOP_CLIENTS}"
        );
        assert!(html.contains("D1 errors"));
    }

    #[test]
    fn degraded_shows_unavailable() {
        let html = page(None);
        assert!(html.contains("unavailable"));
        assert!(html.len() < MAX_BYTES);
    }

    #[test]
    fn escapes_text() {
        assert_eq!(
            esc(r#"<a href="x">&'"#),
            "&lt;a href=&quot;x&quot;&gt;&amp;&#39;"
        );
        let mut s = stats(1);
        s.requests.by_client[0].client = "<b>".into();
        assert!(page(Some(&s)).contains("&lt;b&gt;"));
        let html = both(Some(&stats(0)), Classic::On(&s));
        assert!(html.contains("&lt;b&gt;") && !html.contains("<b> 2.7"));
    }

    #[test]
    fn utc_formatting() {
        assert_eq!(utc(0), "1970-01-01 00:00 UTC");
        assert_eq!(utc(NOW), "2026-10-23 08:30 UTC");
        assert_eq!(utc(951_782_400), "2000-02-29 00:00 UTC");
    }

    proptest! {
        #[test]
        fn never_contains_an_ipv4_address(
            counts in proptest::collection::vec(any::<u32>(), 12),
            version in "[A-Za-z0-9_-]{1,16}",
        ) {
            // Versions here have no dots, so any dotted quad would have come
            // from the template itself.
            let mut s = stats(1);
            s.hubs.served = counts[0].into();
            s.hubs.verified = counts[1].into();
            s.hubs.alive_full = counts[2].into();
            s.caches.verified = counts[3].into();
            s.cron.last_run_ms = counts[4].into();
            s.cron.picked = counts[5].into();
            s.requests.total = counts[6].into();
            s.health.d1_errors_24h = counts[7].into();
            s.requests.by_client[0].version = version;
            let html = page(Some(&s));
            let dotted_quad = html.split(|c: char| !(c.is_ascii_digit() || c == '.'))
                .any(|t| t.split('.').filter(|p| !p.is_empty()).count() == 4);
            prop_assert!(!dotted_quad);
        }
    }
}
