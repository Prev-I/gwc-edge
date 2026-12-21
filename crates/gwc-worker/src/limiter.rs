//! Rate limiting with the Workers Rate Limiting binding (ADR-0005): no D1
//! writes, approximate and per data centre, fail-open.
//!
//! Only requests that cost D1 are limited: hostfile and urlfile
//! gets (keyed separately, since Shareaza sends both back to back) and
//! updates. Over the limit, a get is answered without data and an update is
//! answered `OK` without being processed: never a reply Shareaza counts as a
//! failure (ADR-0002).

use std::cell::RefCell;

use gwc_core::policy::{Admission, RateKind, rate_key};
use worker::{Env, console_warn};

thread_local! {
    /// The bindings this isolate has already warned about. One flag per
    /// binding, so a missing one is named even after another has warned.
    static WARNED: RefCell<Vec<&'static str>> = const { RefCell::new(Vec::new()) };
}

/// Gets per source and kind: 2 per 60 s (the binding's periods are 10 or 60 s).
pub const GET_LIMITER: &str = "GET_LIMITER";

/// Updates per source: 1 per 60 s. The brief's "1 per 10 minutes" is longer
/// than the binding allows; writes are coalesced to one per hub per 30 minutes
/// anyway (`gwc_core::update::COALESCE`).
pub const UPDATE_LIMITER: &str = "UPDATE_LIMITER";

/// G1 updates per registration group (a /24 or /48): 4 per 60 s.
pub const G1_GROUP_LIMITER: &str = "G1_GROUP_LIMITER";

/// Whether this request may proceed. Fail-open per binding: a missing or
/// failing binding does not refuse, it is skipped. A request that no limiter
/// could check is allowed. On G1 an update meets two bindings, so one that
/// works can still refuse it (the group's limit with the address limiter
/// down, or the address's with the group limiter down). A request let
/// through unchecked is marked in its own log line, and the first one per
/// binding in an isolate also logs one warning naming that binding: not one
/// per request, which would double the log volume. Neither carries the error
/// text, since the key the binding was called with holds the address.
pub async fn admit(env: &Env, source: &str, kind: RateKind, g1: bool) -> Admission {
    let binding = match kind {
        RateKind::Update => UPDATE_LIMITER,
        RateKind::Hostfile | RateKind::Urlfile => GET_LIMITER,
    };
    let mut key = rate_key(source, kind);
    if g1 {
        key.insert_str(0, "g1|");
    }
    let result = check(env, binding, key).await;
    // G1 adds four updates per minute across a /24 or /48. A source that
    // reached its own limit is not counted against the group, so one noisy
    // address cannot drain it. A source whose limiter failed still is: a
    // failed binding must not remove both limits.
    if g1 && kind == RateKind::Update && result != Admission::Limited {
        let group = check(
            env,
            G1_GROUP_LIMITER,
            gwc_core::policy::registration_group(source),
        )
        .await;
        return result.both(group);
    }
    result
}

async fn check(env: &Env, binding: &'static str, key: String) -> Admission {
    let outcome = match env.rate_limiter(binding) {
        Ok(limiter) => limiter.limit(key).await,
        Err(e) => Err(e),
    };
    if let Ok(o) = outcome {
        return if o.success {
            Admission::Allowed
        } else {
            Admission::Limited
        };
    }
    let first = WARNED.with_borrow_mut(|warned| {
        let first = !warned.contains(&binding);
        if first {
            warned.push(binding);
        }
        first
    });
    if first {
        console_warn!(
            "{}",
            serde_json::json!({"level": "warn", "event": "rate_limiter_unavailable", "binding": binding})
        );
    }
    Admission::Unchecked
}
