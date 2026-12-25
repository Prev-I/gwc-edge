#!/usr/bin/env bash
# End-to-end tests: start the Worker under `wrangler dev` with a fresh,
# isolated local D1, seed it, run the cron once, then run the Rust test
# client's integration tests (crates/gwc-testclient/tests) against it. A
# second Worker with no D1 binding (wrangler.no-d1.jsonc) exercises the
# degraded mode.
#
# The verifying cron reaches fake hubs and caches (the `fake_peer` binary)
# through TEST_DIAL, which maps a few test addresses to loopback ports and
# blocks every other target (ADR-0012).
#
# Usage: scripts/integration.sh      (needs mise tools on PATH)
# Env:   GWC_PORT       port for wrangler dev (default 18789); the degraded
#                       Worker uses the next port
#        GWC_FAKE_PORT  first of the fake peers' 17 ports (default GWC_PORT + 10)
set -euo pipefail

cd "$(dirname "$0")/.."
port="${GWC_PORT:-18789}"
base="http://127.0.0.1:$port/"
degraded_port=$((port + 1))
degraded_base="http://127.0.0.1:$degraded_port/"
fake_port="${GWC_FAKE_PORT:-$((port + 10))}"
# What the cron dials instead of each target. Every other hub and cache is
# blocked, which counts as a failed check.
test_dial="4.2.2.1=127.0.0.1:$fake_port"                  # a hub with room
test_dial+=",4.2.5.1=127.0.0.1:$((fake_port + 1))"       # a full hub, with X-Try-Hubs
test_dial+=",4.2.5.2=127.0.0.1:$((fake_port + 16))"      # a full hub with two fresh candidates
test_dial+=",4.2.6.1=127.0.0.1:$((fake_port + 2))"       # a leaf
test_dial+=",4.2.7.1=127.0.0.1:$((fake_port + 4))"       # nothing listening
test_dial+=",4.2.8.1=127.0.0.1:$((fake_port + 5))"       # never answers
test_dial+=",4.2.9.1=127.0.0.1:$((fake_port + 6))"       # closes mid-header
test_dial+=",4.8.1.1=127.0.0.1:$fake_port"               # G1 port change
test_dial+=",4.4.2.1=127.0.0.1:$fake_port"               # G1 last-slot return
test_dial+=",4.2.10.1=127.0.0.1:$fake_port"              # a dead seed that comes back
test_dial+=",4.3.9.1=127.0.0.1:$fake_port"               # G1 hubs whose verdict is stale
test_dial+=",4.3.9.2=127.0.0.1:$fake_port"               # and one that is not
# Caches that pong: dkac and ping.example.net are fetched (port 80), the
# other is pinged over a socket (port 6348); a redirect is not followed.
test_dial+=",dkac.trillinux.org=127.0.0.1:$((fake_port + 3))"
test_dial+=",ping.example.net=127.0.0.1:$((fake_port + 3))"
test_dial+=",sock.example.net=127.0.0.1:$((fake_port + 3))"
test_dial+=",redirect.example.net=127.0.0.1:$((fake_port + 7))"
# Caches that keep the connection open after replying: a full pong (over a
# socket and through fetch) and half a pong line.
test_dial+=",linger.example.net=127.0.0.1:$((fake_port + 9))"
test_dial+=",lingerfetch.example.net=127.0.0.1:$((fake_port + 9))"
test_dial+=",halfpong.example.net=127.0.0.1:$((fake_port + 10))"
# Verified caches the cron may advertise to (ADR-0021): two whose urlfile
# names a third cache and not this one, one fetched (port 80) and one over a
# socket; one that lists this cache; a Skulls; and one that holds its
# connection open after a reply with a Content-Length.
test_dial+=",unlisted.example.net=127.0.0.1:$((fake_port + 11))"
test_dial+=",unlisted-sock.example.net=127.0.0.1:$((fake_port + 11))"
test_dial+=",listing.example.net=127.0.0.1:$((fake_port + 12))"
test_dial+=",skulls.example.net=127.0.0.1:$((fake_port + 13))"
test_dial+=",unlisted-linger.example.net=127.0.0.1:$((fake_port + 14))"
# Verified caches whose urlfile names a third cache, with no Content-Length,
# that hold the connection open past the ping deadline: over a socket and
# through fetch. The read never ends whole, so they are never advertised to.
test_dial+=",keepopen-sock.example.net=127.0.0.1:$((fake_port + 15))"
test_dial+=",keepopen.example.net=127.0.0.1:$((fake_port + 15))"
# The advertised URL, passed explicitly so the tests do not depend on the
# value a deployer puts in wrangler.jsonc.
self_url="http://gwc.example.org/"
state_root="$(mktemp -d)"   # isolated D1 state: never touches .wrangler/state
state="$state_root"
# The degraded Worker's own state: rate-limiter counts would otherwise carry
# over between runs in .wrangler/state.
degraded_state="$(mktemp -d)"
log="$(mktemp)"
degraded_log="$(mktemp)"
pid=""
degraded_pid=""
fake_pid=""
g1_config=""
cleanup() {
  for p in "$pid" "$degraded_pid" "$fake_pid"; do
    [ -n "$p" ] && { kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; }
  done
  if [ -n "$g1_config" ]; then rm -f "$g1_config"; fi
  rm -rf "$log" "$degraded_log" "$state_root" "$degraded_state" "${seed_state:-}"
}
trap cleanup EXIT
curl_opts=(--silent --connect-timeout 2 --max-time 5)

fail() {
  echo "integration: $1" >&2
  echo "--- wrangler dev log ---" >&2
  cat "$log" >&2
  echo "--- degraded wrangler dev log ---" >&2
  cat "$degraded_log" >&2
  exit 1
}

for b in "$base" "$degraded_base"; do
  if curl "${curl_opts[@]}" -o /dev/null "$b"; then
    echo "$b is already in use; set GWC_PORT" >&2
    exit 1
  fi
done
for p in $(seq "$fake_port" $((fake_port + 16))); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    echo "port $p is already in use; set GWC_FAKE_PORT" >&2
    exit 1
  fi
done

# Compile the test client first: the seed timestamps below are relative to
# now, and the tests check ages, so nothing slow may run between seeding and
# testing except starting the Worker.
cargo test -p gwc-testclient --tests --no-run >/dev/null \
  || { echo "integration: test client does not compile" >&2; exit 1; }
cargo build -q -p gwc-testclient --bin fake_peer \
  || { echo "integration: fake_peer does not compile" >&2; exit 1; }
target/debug/fake_peer "$fake_port" >/dev/null 2>&1 &
fake_pid=$!

wrangler d1 migrations apply DB --local --persist-to "$state" >/dev/null

now="$(date +%s)"
wrangler d1 execute DB --local --persist-to "$state" --command "
  -- last_checked and failures keep the cron's queue away from the listed
  -- seeds for 90 minutes, so the tests never depend on how long they take.
  INSERT INTO hubs (ip, port, status, source, vendor, version, leaves, max_leaves, up_since, first_seen, last_seen, last_checked, failures) VALUES
    ('1.1.1.1', 6347, 'alive_full', 'update', NULL, NULL, NULL, NULL, NULL, $now, $((now - 30)), $now, 0),
    ('8.8.4.4', 6346, 'verified',   'update', 'RAZA', '2.7.10.6', 120, 300, $((now - 9000)), $((now - 9000)), $((now - 120)), $now, 0),
    ('9.9.9.9', 6346, 'unverified', 'update', NULL, NULL, NULL, NULL, NULL, $now, $now, NULL, 0),
    ('8.8.8.8', 6346, 'verified',   'update', NULL, NULL, NULL, NULL, NULL, $((now - 9000)), $((now - 8000)), $now, 0),
    ('9.9.9.10', 6346, 'dead',      'update', NULL, NULL, NULL, NULL, NULL, $((now - 90000)), $((now - 86000)), $((now - 60)), 3),
    ('4.2.10.1', 6346, 'dead',      'update', NULL, NULL, NULL, NULL, NULL, $((now - 90000)), $((now - 90000)), $((now - 700)), 1),
    ('4.2.11.1', 6346, 'dead',      'update', NULL, NULL, NULL, NULL, NULL, $((now - 300000)), $((now - 200000)), $((now - 200000)), 4);
  INSERT INTO caches (url, host, status, first_seen, last_verified) VALUES
    ('http://dkac.trillinux.org/dkac/dkac.php', 'dkac.trillinux.org', 'verified', $now, $((now - 600))),
    ('http://pending.example.org/', 'pending.example.org', 'pending', $now, NULL);
" >/dev/null

# Wait until a freshly started wrangler answers /healthz with $2.
await_health() {
  local url=$1 want=$2 child=$3 code=000 deadline=$((SECONDS + 180))
  while ((SECONDS < deadline)); do
    code="$(curl "${curl_opts[@]}" -o /dev/null -w '%{http_code}' "${url}healthz" || true)"
    [ "$code" != 000 ] && break
    kill -0 "$child" 2>/dev/null || fail "wrangler dev ($url) exited early"
    sleep 1
  done
  [ "$code" = "$want" ] || fail "$url/healthz answered $code, expected $want"
  kill -0 "$child" 2>/dev/null || fail "$url answered, but not from the wrangler just started"
}

# Start the Worker in a fresh process, so its isolate remembers nothing.
# --test-scheduled exposes /cdn-cgi/local/scheduled, to run the cron on demand.
start_worker() {
  wrangler dev "$@" --port "$port" --ip 127.0.0.1 --persist-to "$state" --test-scheduled \
    --var "CANONICAL_URL:$self_url" --var "TEST_DIAL:$test_dial" --var "ADVERTISE:on" >>"$log" 2>&1 &
  pid=$!
  await_health "$base" 200 "$pid"
}

# Stop it and wait until the port is free, so the next start cannot be
# answered by a leftover process and its remembered state.
stop_worker() {
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  pid=""
  local deadline=$((SECONDS + 30))
  while curl "${curl_opts[@]}" -o /dev/null "${base}healthz"; do
    ((SECONDS < deadline)) || fail "port $port still answering after stop"
    sleep 1
  done
}

# The degraded Worker first: both Workers build into the same directory, so
# it finishes building before the main one starts, and the main one's later
# restart only reloads it (harmless: it holds no state). It has no D1 binding
# at all, so its /healthz is 503.
wrangler dev -c wrangler.no-d1.jsonc --port "$degraded_port" --ip 127.0.0.1 \
  --persist-to "$degraded_state" --var "CANONICAL_URL:$self_url" >>"$degraded_log" 2>&1 &
degraded_pid=$!
await_health "$degraded_base" 503 "$degraded_pid"

start_worker

# A stray G1 trigger on a G2-only deployment is visible and touches no pool.
g1_trigger="${base}cdn-cgi/local/scheduled?cron=5,15,25,35,45,55+*+*+*+*"
curl -fsS "$g1_trigger" >/dev/null
deadline=$((SECONDS + 5))
until grep -F '"kind":"cron_g1"' "$log" | grep -Fq '"event":"cron_misconfigured"'; do
  ((SECONDS < deadline)) || fail "misconfigured G1 trigger was silent"
  sleep 0.1
done

# Before the first cron run there are no numbers: the landing page says so
# and is not cached.
canonical_host="${self_url#http://}"
canonical_host="${canonical_host%/}"
for attempt in 1 2; do
  headers="$(curl "${curl_opts[@]}" -o /dev/null -D - -H "Host: $canonical_host" "$base")" \
    || fail "landing request failed"
  grep -qi '^x-gwc-cache: miss' <<<"$headers" \
    || fail "landing page before the first cron run was cached (attempt $attempt)"
done

# Before the first cron run there is no stored snapshot: the hostfile must
# come from the live fallback, which writes the snapshot back.
body="$(curl "${curl_opts[@]}" "${base}?get=1&hostfile=1&net=gnutella2&ping=1&client=RAZA2.7.10.6")" \
  || fail "hostfile request failed"
grep -q '^h|8.8.4.4:6346|' <<<"$body" || fail "no hosts from the live fallback before the first cron run"
health="$(curl "${curl_opts[@]}" "${base}healthz")" || fail "healthz request failed"
grep -q '"hostfile":' <<<"$health" || fail "live fallback did not write the snapshot back: $health"

curl "${curl_opts[@]}" "${base}cdn-cgi/local/scheduled?cron=*/10+*+*+*+*" >/dev/null || fail "cron trigger failed"
# /cdn-cgi/local/scheduled answers 200 whatever the cron did: prove it ran. Only the
# cron writes the stats and cron documents.
health="$(curl "${curl_opts[@]}" "${base}healthz")" || fail "healthz request failed"
grep -q '"stats":' <<<"$health" || fail "cron did not render stats: $health"
grep -q '"cron":"ok"' <<<"$health" || fail "cron heartbeat missing: $health"
grep -q '"test_dial":true' <<<"$health" || fail "healthz does not report TEST_DIAL: $health"
grep -q '"advertise":"on"' <<<"$health" || fail "healthz does not report ADVERTISE: $health"
kill -0 "$fake_pid" 2>/dev/null || fail "fake_peer is not running"
grep -q '"event":"cron_failed"' "$log" && fail "cron logged a failure"
grep -q '"verification_failed":true' "$log" && fail "the cron's verification failed"

# A fresh isolate, so the tests read the stored snapshot rather than the copy
# the live fallback left in memory.
stop_worker
# Seeded only now, so the first run above pinged the caches the read-path
# tests count: a cache that failed twice and is due again. Its next (blocked)
# ping deletes it, and the cron records it in dead_caches (ADR-0022,
# tests/verify.rs). Counted as an insert would count it. tests/write_path.rs
# counts stored caches against a baseline taken after verify.rs has consumed
# it, so run the binaries together.
wrangler d1 execute DB --local --persist-to "$state" --command "
  INSERT INTO caches (url, host, status, first_seen, last_checked, failures) VALUES
    ('http://gone.example.net/Gwc/', 'gone.example.net', 'failed', $((now - 9000)), $((now - 7200)), 2);
  UPDATE counts SET n = n + 1 WHERE k = 'caches';
  -- Verified caches for the advertisement (ADR-0021, tests/verify.rs). Just
  -- checked, so the cron leaves them alone until a test makes them due by
  -- ageing last_checked past 6 h: earlier tests' cron runs would otherwise
  -- ping, and advertise to, them first.
  INSERT INTO caches (url, host, status, first_seen, last_checked, last_verified, failures) VALUES
    ('http://unlisted.example.net/', 'unlisted.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://unlisted.example.net/other/', 'unlisted.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://unlisted-sock.example.net:6351/', 'unlisted-sock.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://unlisted-linger.example.net:6352/', 'unlisted-linger.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://listing.example.net/', 'listing.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://skulls.example.net/', 'skulls.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://keepopen-sock.example.net:6353/', 'keepopen-sock.example.net', 'verified', $((now - 9000)), $now, $now, 0),
    ('http://keepopen.example.net/', 'keepopen.example.net', 'verified', $((now - 9000)), $now, $now, 0);
  UPDATE counts SET n = n + 8 WHERE k = 'caches';
  -- Records the cron's expiry must delete (past 48 h) and keep (an hour left).
  INSERT INTO dead_caches (url, died) VALUES
    ('http://expired.example.net/', $((now - 172800 - 60))),
    ('http://fresh.example.net/', $((now - 172800 + 3600)));
" >/dev/null
start_worker

# The main Worker's restart rebuilt the shared build directory; make sure the
# degraded Worker has finished reloading before its tests run.
await_health "$degraded_base" 503 "$degraded_pid"

# One test thread: the log test counts lines, and the edge-cache tests rely
# on request order.
GWC_BASE_URL="$base" GWC_CANONICAL_URL="$self_url" GWC_SEED_AT="$now" GWC_STATE_DIR="$state" \
GWC_DEGRADED_URL="$degraded_base" GWC_LOG_FILE="$log" GWC_DEGRADED_LOG_FILE="$degraded_log" \
  cargo test -p gwc-testclient --tests -- --ignored --test-threads=1 \
  || fail "integration tests failed"

# The seeding script, end to end, into a fresh local D1 that is already
# nearly full: 499 live hubs, and 2 caches on the host the fake cache offers
# (fake_peer, base + 8, offers 2 hubs and 2 caches there, plus entries to
# refuse). The caps in the SQL let exactly one of each in: the freshest hub,
# and the first cache the cron has not lately deleted. The first one offered
# is recorded in dead_caches, in another case (ADR-0022), so the second goes
# in.
seed_state="$(mktemp -d)"
seed_sql="$seed_state/seed.sql"
wrangler d1 migrations apply DB --local --persist-to "$seed_state" >/dev/null
wrangler d1 execute DB --local --persist-to "$seed_state" --command "
  INSERT INTO caches (url, host, status, first_seen) VALUES
    ('http://seeded.example.net/a/', 'seeded.example.net', 'pending', 1),
    ('http://seeded.example.net/b/', 'seeded.example.net', 'pending', 1);
  INSERT INTO dead_caches (url, died) VALUES ('HTTP://Seeded.Example.net/gwc/', $now);
  WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 498)
  INSERT INTO hubs (ip, port, status, source, first_seen, last_seen)
    SELECT '5.0.' || (i / 250) || '.' || (i % 250 + 1), 6346, 'verified', 'update', 1, 1 FROM n;" >/dev/null
GWC_SEED_FROM="http://127.0.0.1:$((fake_port + 8))/gwc/" GWC_CANONICAL_URL="$self_url" \
  scripts/seed.sh fetch "$seed_sql" >/dev/null || fail "seed.sh fetch failed"
scripts/seed.sh apply-local "$seed_sql" "$seed_state" >/dev/null || fail "seed.sh apply-local failed"
seeded="$(wrangler d1 execute DB --local --persist-to "$seed_state" --json --command "
  SELECT (SELECT group_concat(ip || ':' || port || ':' || status, ' ')
          FROM (SELECT * FROM hubs WHERE source = 'seed' ORDER BY ip)) AS seeded_hubs,
         (SELECT group_concat(url, ' ')
          FROM (SELECT * FROM caches WHERE first_seen > 1 ORDER BY url)) AS seeded_caches,
         (SELECT group_concat(k || '=' || n, ' ') FROM (SELECT * FROM counts ORDER BY k)) AS counts")"
for want in \
  '"seeded_hubs": "4.3.1.1:6346:unverified"' \
  '"seeded_caches": "http://seeded.example.net/other/"' \
  '"counts": "caches=3 hubs_live=500 hubs_unverified=0"'; do
  grep -qF "$want" <<<"$seeded" || fail "seed: expected $want in $seeded"
done

stop_worker
# Isolate the Cache API too. The first Worker's /stats can still be cached.
state="$state_root/classic"
g1_config="$(mktemp ./.gwc-test-XXXXXX.json)"
node scripts/render-config.mjs wrangler.jsonc "$g1_config" --canonical-url "$self_url" \
  --database-id 00000000-0000-0000-0000-000000000000 \
  --g1-database-id 00000000-0000-0000-0000-000000000001
for db in DB G1_DB; do
  wrangler d1 migrations apply "$db" --local --persist-to "$state" -c "$g1_config" >/dev/null
done
g1_sql() {
  wrangler d1 execute G1_DB --local --persist-to "$state" -c "$g1_config" --json --command "$1"
}
# More failed records than the active cap. One is ready to return.
now="$(date +%s)"
g1_sql "
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<128)
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
    SELECT '4.4.'||i||'.1',6346,'dead','update',1,$now-7200,$now-60,6 FROM n;
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
    VALUES ('4.2.10.1',6346,'dead','update',1,$now-7200,$now-3600,2);" >/dev/null
start_worker scripts/g1-test-worker.mjs -c "$g1_config"
g1_get="$base?net=gnutella&get=1&spec=2&ping=1&client=NIUM&version=2.3.0"
g1_register() {
  curl -fsS -H "CF-Connecting-IP: $1" \
    "$base?client=NIUM&version=2.3.0&ip=$1:6346$2" | grep -Fxq 'I|update|OK' || fail "G1 update $1"
}
# How many request lines in the Worker's log carry the update label $1. The
# Worker's output is asynchronous, so callers wait for the count to move.
g1_label_count() { grep -cF "\"update\":\"$1\"" "$log" || true; }
g2_label_count() { grep -F '"net":"gnutella2"' "$log" | grep -cF "\"update\":\"$1\"" || true; }
# The rate limiter counts in fixed windows of the wall clock (miniflare uses
# floor(now / period)), so a minute boundary inside a sequence of five
# updates resets the group allowance and the fifth passes. Start each such
# sequence with at least 20 s left in the current minute, and check with
# g1_same_window that it did not cross one: bash and the limiter read the same
# clock, and floor(ms / 60000) equals floor(floor(ms / 1000) / 60).
g1_wait_for_window() {
  local left=$((60 - $(date +%s) % 60))
  if ((left < 20)); then
    sleep "$((left + 1))"
  fi
  g1_window=$(($(date +%s) / 60))
}
g1_same_window() {
  [ "$(($(date +%s) / 60))" = "$g1_window" ] \
    || fail "$1: a rate-limit window rolled over during the sequence; rerun"
}
# One metered G1 update from its own address, as g1_cost, whose own request
# line must show the update label $1. A rate-limited or degraded request
# reads nothing and carries another label, so it cannot pass for it. Sets
# $headers to the cost headers.
g1_measure() {
  local label=$1 before deadline=$((SECONDS + 5))
  shift
  before="$(g1_label_count "$label")"
  headers="$(g1_cost "$@")"
  until [ "$(g1_label_count "$label")" -gt "$before" ]; do
    ((SECONDS < deadline)) || fail "G1 request never logged $label: $headers"
    sleep 0.1
  done
}
# Bound actual D1 reads and exclude post-response counters. Neither a
# rate-limited request (zero reads) nor a degraded update qualifies. $1 is
# the address, $2 what is full, $3 the label the request line must show.
g1_refusal() {
  g1_measure "$3" "$1" '&url=http://extra.example.net/'
  grep -Eiq '^X-Test-Reads: [1-9]$' <<<"$headers" && grep -Eiq '^X-Test-Writes: 0$' <<<"$headers" \
    || fail "G1 $2 refusal cost: $headers"
  echo "integration: $2 G1 refusal $(grep -i '^X-Test-Reads:' <<<"$headers")"
}
# What the cron's recount calls an active slot, and a pending one: written out
# here, independently of the Worker, for the tests that compare the counters
# with the table.
g1_active="(status <> 'dead' OR last_seen > COALESCE(last_checked, 0))"
g1_pending="(status = 'dead' OR (status = 'unverified' AND last_checked IS NULL))"
# The admission counters, as "caches=N hubs_live=N hubs_unverified=N".
g1_counts() {
  g1_sql "SELECT group_concat(k || '=' || n, ' ') AS c FROM (SELECT * FROM counts ORDER BY k)" |
    grep -o '"c": "[^"]*"' | cut -d'"' -f4
}
g1_expect_counts() {
  local got
  got="$(g1_counts)"
  [ "$got" = "$2" ] || fail "G1 counters $1: expected $2, got $got"
}
# One metered G1 update from $1 (its own address, so its own rate key) with
# the extra query $2 and any further curl arguments. Prints the cost headers.
g1_cost() {
  local ip=$1 query=$2
  shift 2
  curl -fsS -D - -o /dev/null -H 'X-Test-Meter: 1' -H "CF-Connecting-IP: $ip" "$@" \
    "$base?client=NIUM&ip=$ip:6346$query" | tr -d '\r'
}
g1_reads() { grep -i '^X-Test-Reads:' <<<"$1" | cut -d' ' -f2; }
g1_writes() { grep -i '^X-Test-Writes:' <<<"$1" | cut -d' ' -f2; }
# Wait for a fragment of an update line in the Worker's log (output is asynchronous).
await_log() {
  local deadline=$((SECONDS + 5))
  until grep -Fq "$1" "$log"; do
    ((SECONDS < deadline)) || fail "log never showed $1"
    sleep 0.1
  done
}
# Wait until the log holds at least $2 lines with the fragment $1.
await_count() {
  local deadline=$((SECONDS + 5))
  until [ "$(grep -cF "$1" "$log" || true)" -ge "$2" ]; do
    ((SECONDS < deadline)) || fail "log never showed $2 of $1"
    sleep 0.1
  done
}
# The next G1 cron run does what the headers say around its verdicts
# (scripts/g1-test-worker.mjs).
g1_arm_cron() { curl -fsS -o /dev/null -H 'X-Test-Arm-Cron: 1' "$@" "$base"; }
# The test entry point forces sampling. Exercise the real post-response write.
curl -fsS "$base?net=gnutella&get=1&urlfile=1&client=NIUM&version=2.3.0" >/dev/null
# Each accepted admission moves its counters by exactly one, in its own
# batch, before any cron run recounts them. A host raises hubs_live and
# hubs_unverified, a URL raises caches, and a host alone leaves caches be.
g1_expect_counts "before any registration" 'caches=0 hubs_live=0 hubs_unverified=0'
g1_register 4.2.2.1 '&net=gnutella&url=http://ping.example.net/Gwc'
g1_expect_counts "after one host and one URL" 'caches=1 hubs_live=1 hubs_unverified=1'
g1_register 4.2.5.1 '&net=&url=http://sock.example.net:6348/'
g1_expect_counts "after a second host and URL" 'caches=2 hubs_live=2 hubs_unverified=2'
g1_register 4.2.10.1 ''
g1_expect_counts "after a returning host alone" 'caches=2 hubs_live=3 hubs_unverified=3'
# A second submitter read before /Gwc was inserted. Its /gwc batch must
# lose the race without writing either the URL or the counter.
headers="$(curl -fsS -D - -o /dev/null -H 'X-Test-Meter: 1' -H 'CF-Connecting-IP: 4.7.4.1' \
  -H 'X-Test-Stale-Cache: http://ping.example.net/Gwc' \
  "$base?client=NIUM&url=http://ping.example.net/gwc" | tr -d '\r')"
grep -Eiq '^X-Test-Writes: 0$' <<<"$headers" || fail "G1 case-variant duplicate: $headers"
g1_expect_counts "after a lost URL race" 'caches=2 hubs_live=3 hubs_unverified=3'
# 4.2.5.1 refuses the check as WireShare does, 4.2.5.2 with its role named.
# They share a /24, so a hostfile lists one: the table must hold both as full.
# This one registers as WireShare does, which bans a cache for good unless it
# reads an OK in capitals.
curl -fsS -H 'CF-Connecting-IP: 4.2.5.2' \
  "$base?update=1&ip=4.2.5.2%3A6346&ping=1&net=gnutella&client=WSHR&version=6.0.2&uptime=9&x_leaves=1&x_max=30" |
  grep -Fxq 'I|update|OK' || fail "G1 update as WireShare sends it"
g1_expect_counts "after a second full host" 'caches=2 hubs_live=4 hubs_unverified=4'
before="$(curl -fsS "$g1_get")"
[[ "$before" == 'I|pong|gwc-edge '*"|gnutella-gnutella2"$'\nU|'"$self_url|0" ]] || fail "G1 before verification: $before"

# An unrecognised trigger must not accidentally run either verifier.
scheduled="${base}cdn-cgi/local/scheduled"
curl -fsS "$scheduled?cron=1+*+*+*+*" >/dev/null
for suffix in stats 'stats?net=gnutella'; do
  [[ "$(curl -sS -o /dev/null -w '%{http_code}' "$base$suffix")" == 503 ]] || fail "unexpected run: $suffix"
done
# Wrangler delivers console output asynchronously.
deadline=$((SECONDS + 5))
until grep -q '"event":"unexpected_schedule"' "$log"; do
  ((SECONDS < deadline)) || fail "unknown schedule not logged"
  sleep 0.1
done
grep -Fq '"update":"url:race"' "$log" || fail "G1 case-variant insert did not race"
curl -fsS "$g1_trigger" >/dev/null
after="$(curl -fsS "$g1_get")"
for want in 'H|4.2.2.1:6346|' 'H|4.2.5.1:6346|' 'H|4.2.10.1:6346|' \
    'U|http://ping.example.net/Gwc|' 'U|http://sock.example.net:6348/|'; do
  grep -Fq "$want" <<<"$after" || fail "G1 verification: $after"
done
stats="$(curl -fsS "${base}stats?net=gnutella")"
for want in '"alive_full":2' '"dead":128' '"urlfile":8' '"other_net":0' '"advertise":"off"'; do
  grep -Fq "$want" <<<"$stats" || fail "G1 stats: $stats"
done
full="$(g1_sql "SELECT count(*) AS n FROM hubs WHERE status='alive_full' AND ip IN ('4.2.5.1','4.2.5.2')")"
grep -q '"n": 2' <<<"$full" || fail "G1 full hosts: $full"
# The pool fixtures below count on three hosts.
g1_sql "DELETE FROM hubs WHERE ip='4.2.5.2';
  UPDATE counts SET n=n-1 WHERE k='hubs_live';" >/dev/null
[[ "$(curl -sS -o /dev/null -w '%{http_code}' "${base}stats")" == 503 ]] || fail "G1 stats leaked into G2"
g2="$(curl -fsS "$base?get=1&net=gnutella2&client=RAZA")"
[[ "$g2" == "u|$self_url|0" ]] || fail "G1 data leaked into G2: $g2"
g2_counts="$(wrangler d1 execute DB --local --persist-to "$state" -c "$g1_config" --json \
  --command "SELECT count(*) AS leaked FROM request_log WHERE client='NIUM'")"
grep -q '"leaked": 0' <<<"$g2_counts" || fail "G1 samples leaked into G2"
for kind in cron_hub cron_cache hostfile update; do
  grep -F "\"kind\":\"$kind\"" "$log" | grep -F '"net":"gnutella"' >/dev/null || fail "no G1 $kind log"
done

# A retry cannot reset history. Four addresses in one /24 offer four
# domains. Only two hosts and three URLs fit, even with global room.
g1_register 4.4.1.1 ''
g1_wait_for_window
for i in {1..3}; do
  g1_register "4.3.2.$i" "&url=http://cache$i.example.net/"
done
g1_refusal 4.3.2.4 subnet 'ip:full url:full'
# The fifth update in one group is limited even from a fresh address: it reads
# nothing, which an admitted update never does. The response proves it; the
# log line follows when it is flushed.
limited="$(grep -F '"net":"gnutella"' "$log" | grep -cF '"outcome":"rate_limited"' || true)"
headers="$(g1_cost 4.3.2.5 '')"
g1_same_window "G1 group limiter"
[ "$(g1_reads "$headers")" = 0 ] && [ "$(g1_writes "$headers")" = 0 ] \
  || fail "G1 group limiter: the fifth update from one /24 was not refused: $headers"
deadline=$((SECONDS + 15))
until [ "$(grep -F '"net":"gnutella"' "$log" | grep -cF '"outcome":"rate_limited"' || true)" -gt "$limited" ]; do
  ((SECONDS < deadline)) || fail "G1 group limiter: no rate_limited line"
  sleep 0.1
done

caps="$(g1_sql "
  SELECT (SELECT count(*) FROM hubs WHERE status='unverified') AS pending,
         (SELECT count(*) FROM caches) AS caches,
         (SELECT failures FROM hubs WHERE ip='4.4.1.1' AND last_seen=$now-7200) AS history")"
for want in '"pending": 2' '"caches": 5' '"history": 6'; do
  grep -Fq "$want" <<<"$caps" || fail "G1 subnet caps and backoff: $caps"
done
for i in {1..20}; do
  g1_register "4.5.$i.1" "&url=http://other$i.example.net/"
done
caps="$(g1_sql "
  SELECT (SELECT count(*) FROM hubs WHERE status='unverified') AS pending,
         (SELECT count(*) FROM caches) AS caches")"
g1_refusal 4.7.3.1 pending 'ip:full url:full'
grep -q '"pending": 12' <<<"$caps" && grep -q '"caches": 24' <<<"$caps" || fail "G1 caps: $caps"

# A listed host changing port uses its recheck slot even with 12 pending.
# Use a different listed address to avoid the first registration's rate key.
g1_sql "UPDATE hubs SET ip='4.8.1.1', last_seen=$now-3600 WHERE ip='4.2.2.1'" >/dev/null
curl -fsS -H "CF-Connecting-IP: 4.8.1.1" "$base?ip=4.8.1.1:6500&client=NIUM" >/dev/null
caps="$(g1_sql "SELECT port FROM hubs WHERE ip='4.8.1.1' AND status='unverified'")"
grep -q '"port": 6500' <<<"$caps" || fail "old port still listed: $caps"

# Simulate a host refreshing during its second failed recheck with a
# last_seen later than the run start. Reconcile a pool of 63 active hosts.
g1_sql "
  UPDATE hubs SET status='verified', last_checked=$now WHERE status='unverified' AND last_checked IS NULL;
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<49)
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked)
    SELECT '4.6.'||i||'.1',6346,'verified','update',1,$now,$now FROM n;
  UPDATE hubs SET failures=1 WHERE ip='4.4.100.1';
  UPDATE hubs SET last_seen=$now+3600, last_checked=$now-7200, failures=1 WHERE ip='4.6.1.1';
  UPDATE hubs SET last_checked=$now-3600, failures=2 WHERE ip IN ('4.4.2.1','4.4.3.1');" >/dev/null
curl -fsS "$g1_trigger" >/dev/null
caps="$(g1_sql "SELECT count(*) AS protected,
  (SELECT port FROM hubs WHERE ip='4.8.1.1' AND status='verified') AS rechecked FROM hubs WHERE ip='4.6.1.1'
  AND status='dead' AND last_seen<=last_checked AND failures=2")"
grep -q '"rechecked": 6500' <<<"$caps" || fail "new port never rechecked: $caps"
grep -q '"protected": 1' <<<"$caps" || fail "failed check bypassed backoff: $caps"

# A returning host reserves the last slot. It must survive a real cron run.
g1_register 4.4.2.1 ''
g1_register 4.4.3.1 ''
caps="$(g1_sql "
  SELECT count(*) AS active, max(ip='4.4.2.1' AND failures=2) AS returning_host
  FROM hubs WHERE status<>'dead' OR last_seen>last_checked")"
grep -q '"active": 64' <<<"$caps" && grep -q '"returning_host": 1' <<<"$caps" || fail "G1 last slot: $caps"
curl -fsS "$g1_trigger" >/dev/null
caps="$(g1_sql "SELECT count(*) AS promoted FROM hubs WHERE ip='4.4.2.1' AND status='verified' AND failures=0")"
grep -q '"promoted": 1' <<<"$caps" || fail "reserved host missed its check: $caps"

# Both pools full, with 128 unreserved dead rows as well. A combined
# refusal must use indexed lookups and leave all admission counts alone.
g1_sql "INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
  VALUES ('4.9.1.1',6346,'dead','update',1,$now-60,$now,1)" >/dev/null
caps="$(g1_sql "SELECT count(*) AS hosts, (SELECT count(*) FROM caches) AS urls,
  (SELECT n FROM counts WHERE k='hubs_live') AS active FROM hubs")"
for want in '"hosts": 192' '"urls": 24' '"active": 64'; do
  grep -Fq "$want" <<<"$caps" || fail "G1 full fixture: $caps"
done
g1_refusal 4.7.1.1 full 'ip:full url:full'

# Simulate a lost race: another admission took the last place after this
# request's preflights read room. X-Test-Stale-Room makes them report room.
# The guards read the real counters (64 hosts, 24 URLs) and refuse both
# parts, writing nothing and incrementing nothing. The host guard reads the
# two counters, not the hubs table: a handful of rows, where scanning it
# cost 192.
# Each measured request must reach its guard: its own line shows the label,
# and it reads at least the preflight's two counters and the host lookup.
g1_measure 'ip:race' 4.7.5.1 '' -H 'X-Test-Stale-Room: 1'
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 lost host race wrote: $headers"
[ "$(g1_reads "$headers")" -ge 3 ] || fail "G1 lost host race never read the counters: $headers"
[ "$(g1_reads "$headers")" -le 10 ] || fail "G1 lost host race read too much: $headers"
echo "integration: lost host race at the guard $(grep -i '^X-Test-Reads:' <<<"$headers")"
g1_measure 'ip:race url:race' 4.7.2.1 '&url=http://race.example.net/' -H 'X-Test-Stale-Room: 1'
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 lost race wrote: $headers"
g1_expect_counts "after a lost race" 'caches=24 hubs_live=64 hubs_unverified=0'

# Saturate rechecks so two of three returns are picked. The third holds
# the oldest check and must survive both expiry and overflow eviction.
g1_sql "
  UPDATE hubs SET last_checked=$now-7200 WHERE ip LIKE '4.6.%' AND status='verified';
  UPDATE hubs SET status='dead', last_checked=1, last_seen=2, failures=1 WHERE ip='4.6.49.1';
  UPDATE hubs SET status='dead', last_seen=1, last_checked=0, failures=1 WHERE ip IN ('4.6.48.1','4.6.47.1');" >/dev/null
curl -fsS "$g1_trigger" >/dev/null
caps="$(g1_sql "SELECT count(*) AS history, (SELECT count(*) FROM hubs WHERE ip='4.6.49.1'
  AND last_seen>last_checked) AS reserved FROM hubs WHERE status='dead' AND last_seen<=last_checked")"
grep -q '"history": 128' <<<"$caps" && grep -q '"reserved": 1' <<<"$caps" || fail "G1 eviction: $caps"

# Eviction removes the right rows. Keep only the failed-host history, so that
# no recheck adds to it: after the previous test it holds 128 rows, the cap.
g1_sql "DELETE FROM hubs WHERE status<>'dead' OR last_seen>COALESCE(last_checked,0)" >/dev/null
# Global overflow: with room for one more row than the cap, two rows share
# the fewest failures. The one checked longest ago goes, the other stays,
# and so does every row with more failures.
g1_sql "
  DELETE FROM hubs WHERE ip='4.4.60.1';
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures) VALUES
    ('4.60.1.1',6346,'dead','update',1,$now-7200,$now-300,0),
    ('4.60.2.1',6346,'dead','update',1,$now-7200,$now-200,0);" >/dev/null
caps="$(g1_sql "SELECT count(*) AS history FROM hubs")"
grep -Fq '"history": 129' <<<"$caps" || fail "G1 overflow fixture: $caps"
curl -fsS "$g1_trigger" >/dev/null
caps="$(g1_sql "SELECT count(*) AS history,
  (SELECT count(*) FROM hubs WHERE ip='4.60.1.1') AS older,
  (SELECT count(*) FROM hubs WHERE ip='4.60.2.1') AS newer,
  (SELECT count(*) FROM hubs WHERE failures>0) AS others FROM hubs")"
for want in '"history": 128' '"older": 0' '"newer": 1' '"others": 127'; do
  grep -Fq "$want" <<<"$caps" || fail "G1 overflow evicted the wrong row: $caps"
done

# History concentrated in one /24 (4.50.1.x): two active hosts, a reserved
# return and 39 dead rows. The dead rows rank by failures first: 4.50.1.10 to
# 4.50.1.47 have 10 to 47, and their checks do not follow the failures (the
# check is scrambled with a stride of 7 over 40 seconds), so ranking by
# recency would keep other rows. 4.50.1.140 has the failures of 4.50.1.40 and
# a more recent check, and a smaller address: only the check decides between
# the two. The reserved return (dead, seen after its last check, no failures)
# is not history and survives the trimming; the run holds back its verdicts,
# so the dial it receives cannot make it history first. Before the cron a
# refusal reads the whole /24. One run keeps the 8 best rows of that /24
# only, and a refusal then reads a bounded number of rows. Four requests
# come from this /24, within its group limit of four a minute.
g1_sql "
  WITH RECURSIVE n(i) AS (SELECT 41 UNION ALL SELECT i+1 FROM n WHERE i<90)
  DELETE FROM hubs WHERE ip IN (SELECT '4.4.'||i||'.1' FROM n);
  WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<47)
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
    SELECT '4.50.1.'||i,6346,'dead','update',1,$now-7200,$now-100-((i*7)%40),i FROM n;
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures) VALUES
    ('4.50.1.140',6346,'dead','update',1,$now-7200,$now-50,40),
    ('4.50.1.250',6346,'dead','update',1,$now-10,$now-7200,0);
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked) VALUES
    ('4.50.1.1',6346,'verified','update',1,$now,$now),
    ('4.50.1.2',6346,'verified','update',1,$now,$now);" >/dev/null
total="$(g1_sql "SELECT count(*) AS n FROM hubs" | grep -o '"n": [0-9]*' | cut -d' ' -f2)"
g1_measure 'ip:full' 4.50.1.200 ''
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 concentrated refusal wrote: $headers"
[ "$(g1_reads "$headers")" -ge 40 ] || fail "G1 concentrated fixture is not read in full: $headers"
echo "integration: concentrated /24 refusal before the cron $(grep -i '^X-Test-Reads:' <<<"$headers")"
g1_arm_cron -H 'X-Test-Hold-Verdicts: 1'
curl -fsS "$g1_trigger" >/dev/null
kept="$(g1_sql "SELECT group_concat(ip) AS kept FROM (SELECT ip FROM hubs WHERE ip LIKE '4.50.1.%'
  AND status='dead' AND last_seen<=last_checked ORDER BY failures)" | grep -o '"kept": "[^"]*"' | cut -d'"' -f4)"
want="4.50.1.140,$(printf '4.50.1.%s,' $(seq 41 47))"
[ "$kept" = "${want%,}" ] || fail "G1 per-/24 history kept $kept"
caps="$(g1_sql "SELECT count(*) AS total, (SELECT count(*) FROM hubs WHERE ip LIKE '4.50.1.%'
  AND status<>'dead') AS active, (SELECT count(*) FROM hubs WHERE ip='4.50.1.250' AND status='dead'
  AND last_seen>last_checked AND failures=0) AS reserved FROM hubs")"
grep -Fq '"active": 2' <<<"$caps" && grep -Fq '"reserved": 1' <<<"$caps" \
  && grep -Fq "\"total\": $((total - 31))" <<<"$caps" \
  || fail "G1 per-/24 eviction touched other rows: $caps (was $total)"
# 8 dead rows and 3 active hosts are left in the range, and the two counters.
g1_measure 'ip:full' 4.50.1.201 ''
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 bounded refusal wrote: $headers"
[ "$(g1_reads "$headers")" -ge 12 ] || fail "G1 bounded refusal did not read the /24: $headers"
[ "$(g1_reads "$headers")" -le 16 ] || fail "G1 concentrated refusal still reads too much: $headers"
echo "integration: concentrated /24 refusal after the cron $(grep -i '^X-Test-Reads:' <<<"$headers")"
# At the guard too: both range scans together stay bounded, and both visit
# the 11 rows of the range.
g1_measure 'ip:race' 4.50.1.202 '' -H 'X-Test-Stale-Room: 1'
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 lost race in a /24 wrote: $headers"
[ "$(g1_reads "$headers")" -ge 22 ] || fail "G1 lost race in a /24 did not scan it twice: $headers"
[ "$(g1_reads "$headers")" -le 40 ] || fail "G1 lost race in a /24 reads too much: $headers"
echo "integration: concentrated /24 refusal at the guard $(grep -i '^X-Test-Reads:' <<<"$headers")"
# An update that also carries a URL the full pool refuses adds the URL's own
# reads to the host's: here one, the caches counter, since the host is new
# and the pool is full. The ADR's crowded-/24 estimate allows 7 for the URL,
# its worst path. It is the fourth update from
# this /24, the last the group's four a minute allow.
g1_measure 'ip:full url:full' 4.50.1.203 '&url=http://combined.example.net/'
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 combined refusal in a /24 wrote: $headers"
[ "$(g1_reads "$headers")" -ge 15 ] || fail "G1 combined refusal in a /24 read too little: $headers"
[ "$(g1_reads "$headers")" -le 22 ] || fail "G1 combined refusal in a /24 reads too much: $headers"
echo "integration: concentrated /24 combined host and URL refusal $(grep -i '^X-Test-Reads:' <<<"$headers")"

# Both rules in one run. One /24 holds 12 dead rows whose failure counts
# straddle ten and eleven digits (9,999,999,995 to 10,000,000,006: sorted as
# ten-digit text, the wrong four would go), and 119 rows lie elsewhere: 131
# in all, three over the cap of 128. The three over are the three without
# failures. The /24 gives up its four lowest. Seven rows go, and a second run
# finds nothing more.
g1_sql "
  DELETE FROM hubs;
  WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<11)
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
    SELECT '4.51.1.'||(i+10),6346,'dead','update',1,$now-7200,$now-100,9999999995+i FROM n;
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<116)
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
    SELECT '4.52.'||i||'.1',6346,'dead','update',1,$now-7200,$now-60,3 FROM n;
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures) VALUES
    ('4.53.1.1',6346,'dead','update',1,$now-7200,$now-400,0),
    ('4.53.2.1',6346,'dead','update',1,$now-7200,$now-390,0),
    ('4.53.3.1',6346,'dead','update',1,$now-7200,$now-380,0);" >/dev/null
caps="$(g1_sql "SELECT count(*) AS history FROM hubs")"
grep -Fq '"history": 131' <<<"$caps" || fail "G1 both-rules fixture: $caps"
for run in 1 2; do
  curl -fsS "$g1_trigger" >/dev/null
  caps="$(g1_sql "SELECT count(*) AS total,
    (SELECT group_concat(ip) FROM (SELECT ip FROM hubs WHERE ip LIKE '4.51.1.%' ORDER BY failures)) AS kept,
    (SELECT count(*) FROM hubs WHERE ip LIKE '4.52.%') AS others,
    (SELECT count(*) FROM hubs WHERE ip LIKE '4.53.%') AS lowest FROM hubs")"
  for want in '"total": 124' "\"kept\": \"$(printf '4.51.1.%s,' $(seq 14 21) | sed 's/,$//')\"" \
      '"others": 116' '"lowest": 0'; do
    grep -Fq "$want" <<<"$caps" || fail "G1 both rules, run $run: expected $want in $caps"
  done
done

# A verdict that arrives after another run has failed the host. Two new hosts
# are due for their first check and both pass it. While this run's verdicts
# are on their way, another run fails 4.3.9.1 (dead, two failures). Its stale
# success must not list the row again; 4.3.9.2, which nobody touched, is listed.
g1_sql "
  DELETE FROM hubs;
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen) VALUES
    ('4.3.9.1',6346,'unverified','update',$now,$now),
    ('4.3.9.2',6346,'unverified','update',$now,$now);" >/dev/null
g1_arm_cron -H 'X-Test-Rival-Fails: 4.3.9.1'
curl -fsS "$g1_trigger" >/dev/null
caps="$(g1_sql "SELECT (SELECT status||':'||failures FROM hubs WHERE ip='4.3.9.1') AS stale,
  (SELECT status||':'||failures FROM hubs WHERE ip='4.3.9.2') AS control")"
grep -Fq '"stale": "dead:2"' <<<"$caps" && grep -Fq '"control": "verified:0"' <<<"$caps" \
  || fail "G1 stale verdict: $caps"

# The group limit holds when the address limiter fails. UPDATE_LIMITER is
# missing for these requests, as if its service were down, and the group
# limiter works: four updates from different addresses of one /24 pass
# unchecked, and the fifth meets the group limit before any D1 read.
no_update_limiter=(-H 'X-Test-No-Binding: UPDATE_LIMITER')
g1_wait_for_window
for i in 1 2 3 4; do
  headers="$(g1_cost "4.90.1.$i" '' "${no_update_limiter[@]}")"
  [ "$(g1_reads "$headers")" -ge 1 ] || fail "G1 update $i without its address limiter was not admitted: $headers"
done
await_count '"rate_limit":"unavailable"' 4
limited="$(grep -F '"net":"gnutella"' "$log" | grep -cF '"outcome":"rate_limited"' || true)"
headers="$(g1_cost 4.90.1.5 '' "${no_update_limiter[@]}")"
g1_same_window "G1 group limit without the address limiter"
[ "$(g1_reads "$headers")" = 0 ] && [ "$(g1_writes "$headers")" = 0 ] \
  || fail "G1 update past the group limit was not refused: $headers"
deadline=$((SECONDS + 15))
until [ "$(grep -F '"net":"gnutella"' "$log" | grep -cF '"outcome":"rate_limited"' || true)" -gt "$limited" ]; do
  ((SECONDS < deadline)) || fail "G1 group limit did not hold without the address limiter"
  sleep 0.1
done
# Each failing binding is named once. With both missing a request is
# unchecked, and G1_GROUP_LIMITER is named though another binding warned first.
for i in 1 2; do
  headers="$(g1_cost "4.90.2.$i" '' -H 'X-Test-No-Binding: UPDATE_LIMITER,G1_GROUP_LIMITER')"
  [ "$(g1_reads "$headers")" -ge 1 ] || fail "G1 update $i without either limiter was not admitted: $headers"
done
await_count '"rate_limit":"unavailable"' 6
await_count '"binding":"G1_GROUP_LIMITER"' 1
warned="$(grep -F '"event":"rate_limiter_unavailable"' "$log")"
for binding in UPDATE_LIMITER G1_GROUP_LIMITER; do
  [ "$(grep -cF "\"binding\":\"$binding\"" <<<"$warned" || true)" = 1 ] \
    || fail "$binding should be named once: $warned"
done

# A missing counter row is a damaged database, not a full pool: its own
# label, no write, and the request does not degrade.
g1_sql "DELETE FROM counts WHERE k IN ('hubs_unverified','caches')" >/dev/null
g1_register 4.70.1.1 '&url=http://nocounter.example.net/'
await_log 'ip:no_counter url:no_counter'
caps="$(g1_sql "SELECT (SELECT count(*) FROM hubs WHERE ip='4.70.1.1') AS host,
  (SELECT count(*) FROM caches WHERE host='nocounter.example.net') AS url")"
grep -Fq '"host": 0' <<<"$caps" && grep -Fq '"url": 0' <<<"$caps" || fail "G1 missing counter wrote: $caps"
# The runbook's repair (docs/operations.md): put the rows back at their caps,
# 12 pending hosts and 24 caches, never at zero. The real pool is smaller, so
# the counters overstate and the guard must refuse until a run recounts them.
# Free two cache slots first, so the caches half overstates too.
g1_sql "DELETE FROM caches WHERE url IN (SELECT url FROM caches ORDER BY url LIMIT 2)" >/dev/null
[ "$(g1_sql "SELECT count(*) AS n FROM caches" | grep -o '"n": [0-9]*' | cut -d' ' -f2)" -lt 24 ] \
  || fail "G1 repair fixture: the caches pool should be below its cap"
g1_sql "INSERT INTO counts (k, n) VALUES ('hubs_unverified', 12), ('caches', 24)" >/dev/null
live="$(g1_counts | sed -n 's/.*hubs_live=\([0-9]*\).*/\1/p')"
[ -n "$live" ] && [ "$live" -lt 64 ] || fail "G1 repair fixture: hubs_live should be below its cap: $(g1_counts)"
repaired="caches=24 hubs_live=$live hubs_unverified=12"
g1_expect_counts "after the repair" "$repaired"
# The preflight refuses while they overstate...
g1_refusal 4.71.1.1 'overstated counters' 'ip:full url:full'
g1_expect_counts "after a refusal at the overstated counters" "$repaired"
# ...and so does the guard when a stale preflight reports room. Only the
# pending counter can refuse here: the pool is below its live cap, and the
# /24 is empty, so dropping the `hubs_unverified` predicate from the guard
# makes this admission succeed.
g1_measure 'ip:race' 4.72.1.1 '' -H 'X-Test-Stale-Room: 1'
[ "$(g1_writes "$headers")" = 0 ] || fail "G1 lost race at the pending cap wrote: $headers"
[ "$(g1_reads "$headers")" -ge 3 ] || fail "G1 lost race at the pending cap never read: $headers"
g1_expect_counts "after a lost race at the pending cap" "$repaired"
# The next G1 run recounts the rows down to the truth.
curl -fsS "$g1_trigger" >/dev/null
truth="$(g1_sql "SELECT 'caches=' || (SELECT count(*) FROM caches)
  || ' hubs_live=' || (SELECT count(*) FROM hubs WHERE $g1_active)
  || ' hubs_unverified=' || (SELECT count(*) FROM hubs WHERE $g1_active AND $g1_pending) AS c" |
  grep -o '"c": "[^"]*"' | cut -d'"' -f4)"
case "$truth" in caches=24\ *) fail "G1 repair fixture: caches was not recounted: $truth" ;; esac
case "$truth" in *hubs_unverified=12) fail "G1 repair fixture: hubs_unverified was not recounted: $truth" ;; esac
g1_expect_counts "after the run that recounts them" "$truth"
# Admission works again once the counters are true.
before="$(g1_label_count ip:inserted)"
g1_register 4.73.1.1 ''
deadline=$((SECONDS + 15))
until [ "$(g1_label_count ip:inserted)" -gt "$before" ]; do
  ((SECONDS < deadline)) || fail "G1 admission after the recount was not inserted"
  sleep 0.1
done
if grep -F '"net":"gnutella"' "$log" | grep -F '"outcome":"degraded"' >/dev/null; then
  fail "degraded G1 request"
fi
# The G2 caps, through the same Worker and the same metering (issue #63). The
# G2 database of this phase is empty but for its counters, so each fixture is
# written here: the caps and the figures below come from the docs, not from
# this run. The caps are 500 live hubs, 150 unverified candidates and 50
# caches (ADR-0011; gwc_core::update). A refused hub update reads the hub row
# (`store::read_hub`, 1 row) and the hubs_live counter (`read_counter`, 1 row)
# and writes nothing; a refused cache reads at most 4 rows (`read_caches_for_host`)
# and the caches counter (1 row) and writes nothing.
g2_sql() {
  wrangler d1 execute DB --local --persist-to "$state" -c "$g1_config" --json --command "$1"
}
# "caches=N hubs_live=N hubs_unverified=N" of the G2 counters.
g2_counts() {
  g2_sql "SELECT group_concat(k || '=' || n, ' ') AS c FROM (SELECT * FROM counts ORDER BY k)" |
    grep -o '"c": "[^"]*"' | cut -d'"' -f4
}
# One metered G2 update from its own address $1 (the hub's own, as Shareaza
# sends it) with the extra query $2, which must make the request log the
# update label $3. Sets $headers to the cost headers.
g2_measure() {
  local ip=$1 query=$2 label=$3 before deadline=$((SECONDS + 5))
  before="$(g2_label_count "$label")"
  headers="$(curl -fsS -D - -o /dev/null -H 'X-Test-Meter: 1' -H "CF-Connecting-IP: $ip" \
    "$base?update=1&net=gnutella2&client=RAZA2.7.10.6$query" | tr -d '\r')"
  until [ "$(g2_label_count "$label")" -gt "$before" ]; do
    ((SECONDS < deadline)) || fail "G2 request never logged $label: $headers"
    sleep 0.1
  done
}
g2_hub() { g2_measure "$1" "&ip=$1:6346&x.leaves=5&uptime=7300&x.max=300" "$2"; }
g2_now="$(date +%s)"

# Hub cap. 499 live hubs leave room for exactly one more.
g2_sql "
  WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<498)
  INSERT INTO hubs (ip,port,status,source,first_seen,last_seen,last_checked,failures)
    SELECT '5.'||(i/250)||'.'||(i%250)||'.1',6346,'verified','update',1,$g2_now,$g2_now,0 FROM n;
  UPDATE counts SET n=(SELECT count(*) FROM hubs WHERE status<>'dead') WHERE k='hubs_live';" >/dev/null
[ "$(g2_counts)" = 'caches=0 hubs_live=499 hubs_unverified=0' ] || fail "G2 hub fixture: $(g2_counts)"
g2_hub 6.1.1.1 ip:inserted
[ "$(g2_counts)" = 'caches=0 hubs_live=500 hubs_unverified=0' ] || fail "G2 hub 500: $(g2_counts)"
g2_hub 6.2.2.2 ip:full
rows="$(g2_sql "SELECT count(*) AS n FROM hubs WHERE status<>'dead'" | grep -o '"n": [0-9]*')"
[ "$rows" = '"n": 500' ] || fail "G2 hub cap: the table holds $rows"
[ "$(g2_sql "SELECT count(*) AS n FROM hubs WHERE ip='6.2.2.2'" | grep -o '"n": [0-9]*')" = '"n": 0' ] \
  || fail "G2 hub cap: the refused hub was stored"
[ "$(g2_counts)" = 'caches=0 hubs_live=500 hubs_unverified=0' ] || fail "G2 hub cap moved the counters: $(g2_counts)"
[ "$(g1_writes "$headers")" = 0 ] || fail "G2 hub refusal wrote: $headers"
[ "$(g1_reads "$headers")" -ge 1 ] && [ "$(g1_reads "$headers")" -le 2 ] \
  || fail "G2 hub refusal reads outside its two primary-key lookups: $headers"
echo "integration: hub G2 refusal $(grep -i '^X-Test-Reads:' <<<"$headers")"

# Cache cap. 49 stored caches leave room for one more.
g2_sql "
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<49)
  INSERT INTO caches (url,host,status,first_seen,last_checked,last_verified)
    SELECT 'http://fill'||i||'.example.net/','fill'||i||'.example.net','verified',1,$g2_now,$g2_now FROM n;
  UPDATE counts SET n=(SELECT count(*) FROM caches) WHERE k='caches';" >/dev/null
[ "$(g2_counts)" = 'caches=49 hubs_live=500 hubs_unverified=0' ] || fail "G2 cache fixture: $(g2_counts)"
g2_measure 6.3.3.3 '&url=http://last.example.net/' url:inserted
[ "$(g2_counts)" = 'caches=50 hubs_live=500 hubs_unverified=0' ] || fail "G2 cache 50: $(g2_counts)"
g2_measure 6.4.4.4 '&url=http://over.example.net/' url:full
[ "$(g2_sql "SELECT count(*) AS n FROM caches" | grep -o '"n": [0-9]*')" = '"n": 50' ] \
  || fail "G2 cache cap: the table does not hold 50"
[ "$(g2_sql "SELECT count(*) AS n FROM caches WHERE host='over.example.net'" | grep -o '"n": [0-9]*')" = '"n": 0' ] \
  || fail "G2 cache cap: the refused URL was stored"
[ "$(g2_counts)" = 'caches=50 hubs_live=500 hubs_unverified=0' ] || fail "G2 cache cap moved the counters: $(g2_counts)"
[ "$(g1_writes "$headers")" = 0 ] || fail "G2 cache refusal wrote: $headers"
[ "$(g1_reads "$headers")" -ge 1 ] && [ "$(g1_reads "$headers")" -le 5 ] \
  || fail "G2 cache refusal reads more than its lookups: $headers"
echo "integration: cache G2 refusal $(grep -i '^X-Test-Reads:' <<<"$headers")"

# Unverified cap. The only hub due is 4.2.5.2, which the cron finds full and
# which offers two fresh candidates, 4.2.3.1 (newer) and 4.2.3.3 (fake_peer).
# The run takes what the counter leaves of 150: with 150 candidates counted it
# takes none, with 149 it takes the newer one only. The cron recounts the
# counters from the table, so each run starts from the hub row and the figures
# written here.
g2_run_cron() { curl "${curl_opts[@]}" -o /dev/null "${base}cdn-cgi/local/scheduled?cron=*/10+*+*+*+*" || fail "G2 cron trigger failed"; }
g2_hub_row() { g2_sql "SELECT count(*) AS n FROM hubs WHERE ip='$1' AND $2" | grep -o '"n": [0-9]*'; }
# The offering hub as the first run finds it, and the counter at $1 unverified.
g2_offerer() {
  g2_sql "
    DELETE FROM hubs;
    INSERT INTO hubs (ip,port,status,source,first_seen,last_seen) VALUES ('4.2.5.2',6346,'unverified','update',1,$g2_now);
    UPDATE counts SET n=1 WHERE k='hubs_live';
    UPDATE counts SET n=$1 WHERE k='hubs_unverified';" >/dev/null
}
g2_offerer 150
g2_run_cron
[ "$(g2_hub_row 4.2.5.2 "status='alive_full'")" = '"n": 1' ] || fail "G2 cron never handshook the full hub"
[ "$(g2_sql "SELECT count(*) AS n FROM hubs WHERE ip LIKE '4.2.3.%'" | grep -o '"n": [0-9]*')" = '"n": 0' ] \
  || fail "G2 cron admitted a candidate past 150 unverified"
g2_offerer 149
g2_run_cron
[ "$(g2_hub_row 4.2.5.2 "status='alive_full'")" = '"n": 1' ] || fail "G2 cron never handshook the full hub at 149"
[ "$(g2_sql "SELECT count(*) AS n FROM hubs WHERE ip LIKE '4.2.3.%'" | grep -o '"n": [0-9]*')" = '"n": 1' ] \
  || fail "G2 cron did not admit exactly one candidate at 149 unverified"
[ "$(g2_hub_row 4.2.3.1 "status='unverified' AND source='try_hubs'")" = '"n": 1' ] \
  || fail "G2 cron admitted the older candidate, not the newer one"
# The reconcile counts what the table holds: 4.2.5.2 is live and not
# unverified, the one candidate is both.
[ "$(g2_counts)" = 'caches=50 hubs_live=2 hubs_unverified=1' ] || fail "G2 cron counters after the cap: $(g2_counts)"

# Both networks have run: the landing page shows a number for each. A G1 run
# drops the cached page as a G2 run does.
landing_page() { curl "${curl_opts[@]}" -H "Host: $canonical_host" "$base"; }
caches_row='<td>Known caches</td><td class="n">[0-9]+</td><td class="n">'
page="$(landing_page)"
grep -Fq '<h1>gwc-edge — Gnutella and Gnutella2 Web Cache</h1>' <<<"$page" || fail "landing with G1 on: $page"
grep -Eq "${caches_row}[0-9]+</td>" <<<"$page" || fail "landing lacks a number for each network: $page"
grep -Eq '<td>NIUM[^<]*</td><td></td><td class="n">[0-9]+</td>' <<<"$page" || fail "landing lacks the G1 client: $page"
landing_cache() { curl "${curl_opts[@]}" -o /dev/null -D - -H "Host: $canonical_host" "$base" | tr -d '\r' | grep -i '^X-GWC-Cache:'; }
[[ "$(landing_cache)" == *hit ]] || fail "a complete landing page was not cached"
curl -fsS "$g1_trigger" >/dev/null
[[ "$(landing_cache)" == *miss ]] || fail "a G1 run left the old landing page cached"

# Break only this disposable database and check the failed run's log kind.
g1_sql "ALTER TABLE snapshots RENAME TO unavailable" >/dev/null
# The G2 cron drops the cached page. G1's numbers are gone, G2's stay.
g2_run_cron
page="$(landing_page)"
grep -Eq "${caches_row}–</td>" <<<"$page" || fail "landing with the G1 database broken: $page"
# A page with a gap is never cached.
[[ "$(landing_cache)" == *miss ]] || fail "landing with the G1 database broken was cached"
curl -fsS "$g1_trigger" >/dev/null
deadline=$((SECONDS + 5))
until grep -F '"kind":"cron_g1"' "$log" | grep -F '"event":"cron_failed"' >/dev/null; do
  ((SECONDS < deadline)) || fail "failed G1 run missing from cron_g1"
  sleep 0.1
done
echo "integration: ok"
