#!/usr/bin/env bash
# Deploy gwc-edge to Cloudflare (ADR-0015). Used by the deploy workflow and by
# hand (docs/deploying.md). The committed wrangler.jsonc stays a template;
# this renders wrangler.deploy.json (wrangler.deploy-<instance>.json for a test
# instance) with the D1 database id, the canonical URL
# and its Custom Domain route, then:
#   1. finds the D1 database by name, or creates it;
#   2. applies the migrations, before the code that needs them goes live;
#   3. deploys;
#   4. checks the result as Shareaza sees it (scripts/smoke.sh --prod).
#
# Usage: GWC_CANONICAL_URL=http://gwc.example.org/ scripts/deploy.sh
#        GWC_CANONICAL_URL=... scripts/deploy.sh --dry-run   (render and bundle only)
# Any other argument is refused, so a mistyped --dry-run never deploys.
# Env:   GWC_CANONICAL_URL      required: the URL clients will store
#        GWC_G1_DATABASE_ID    optional: distinct, pre-created G1 database
#                               enables G1 and its schedule (ADR-0028)
#        GWC_INSTANCE          optional: deploy a test instance beside production,
#                               with a Worker, D1 databases and rate-limit
#                               namespaces of its own (docs/operations.md, "Test
#                               deployment"). Never advertises; the canonical
#                               host must start with <instance>. CI never sets it.
#                               Set but empty is an error, not production
#        GWC_PRODUCTION_URL    required with GWC_INSTANCE: production's canonical
#                               URL, from the environment (never committed); the
#                               instance's host may not equal its host or share
#                               its first label. Set without GWC_INSTANCE it is
#                               refused (a drill shell must not deploy production).
#                               WRANGLER_CI_OVERRIDE_NAME and CLOUDFLARE_ENV are
#                               refused too, and every instance wrangler call
#                               passes --env-file /dev/null, so no .env is read
#        GWC_ADVERTISE         optional: on lets the cron advertise this cache
#                               to verified caches (ADR-0021); default off
#        CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
#                               in CI; locally, `wrangler login` works too
#        GWC_METER=1            test instance only (refused without GWC_INSTANCE, and
#                               any other value): deploys scripts/g1-meter-worker.mjs
#                               as the entry around the same wasm, so the Worker logs
#                               the rows D1 reports for each statement (the abuse
#                               drill, docs/operations.md). The render is unchanged
#        GWC_SKIP_SMOKE=1       skip step 4
set -euo pipefail

dry_run=0
case "$#:${1:-}" in
  0:) ;;
  1:--dry-run) dry_run=1 ;;
  *) echo "usage: GWC_CANONICAL_URL=<url> scripts/deploy.sh [--dry-run]" >&2; exit 2 ;;
esac

cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib.sh
. scripts/lib.sh
canonical="${GWC_CANONICAL_URL:?set GWC_CANONICAL_URL to the public http:// URL of the cache}"

# A test instance is never production by accident. Everything here runs before
# the first wrangler call.
instance=""
if [ -n "${GWC_INSTANCE+x}" ]; then
  if [ -z "$GWC_INSTANCE" ]; then
    echo "deploy: GWC_INSTANCE is set but empty; unset it to deploy production" >&2
    exit 2
  fi
  instance="$GWC_INSTANCE"
  : "${GWC_PRODUCTION_URL:?a test instance needs GWC_PRODUCTION_URL (the canonical URL of production) to stay off its host}"
  refuse_name_override deploy || exit 2
elif [ -n "${GWC_PRODUCTION_URL+x}" ]; then
  echo "deploy: GWC_PRODUCTION_URL is set without GWC_INSTANCE; this would deploy production" >&2
  exit 2
fi
# The meter entry is for a test instance and is a fixed flag, never a path.
meter=()
if [ -n "${GWC_METER+x}" ]; then
  if [ -z "$instance" ]; then
    echo "deploy: GWC_METER is set without GWC_INSTANCE; the meter entry is for a test instance only" >&2
    exit 2
  fi
  if [ "$GWC_METER" != 1 ]; then
    echo "deploy: GWC_METER must be 1 (or unset)" >&2
    exit 2
  fi
  meter=(scripts/g1-meter-worker.mjs)
fi
# Validate the name before it builds any path (the render file, the lock).
if [ -n "$instance" ]; then
  node scripts/render-config.mjs names wrangler.jsonc database "$instance" >/dev/null || exit 2
fi
# A test instance renders to a file of its own, so it never replaces (or reads)
# production's wrangler.deploy.json, and every wrangler call of its run names it.
out="wrangler.deploy.json"
cfg=()   # the -c and --env-file arguments of d1 list and d1 create
envf=()  # --env-file alone, for the calls that already pass -c "$out"
if [ -n "$instance" ]; then
  out="wrangler.deploy-$instance.json"
  envf=(--env-file "$INSTANCE_ENV_FILE")
  cfg=(-c "$out" "${envf[@]}")
fi

# One run at a time per target, from the first render to the end: two runs for
# the same render file would feed each other's placeholders to wrangler. mkdir
# is atomic and portable. The lock is removed on exit (a killed run that left
# it behind: remove the directory by hand once no deploy is running).
lock="$out.lock"
template=""
check=""
cleanup() {
  [ -z "$check" ] || rm -f "$check"
  if [ -n "$template" ]; then
    cmp -s "$template" wrangler.jsonc || cp "$template" wrangler.jsonc
    rm -f "$template"
  fi
  rmdir "$lock" 2>/dev/null || true
}
if ! mkdir "$lock" 2>/dev/null; then
  echo "deploy: another deploy of this target is running, or died and left $lock behind" >&2
  exit 1
fi
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Every name comes from render-config.mjs, the one place the rule lives.
names() { node scripts/render-config.mjs names wrangler.jsonc "$1" ${instance:+"$instance"}; }
name="$(names database)"
g1_name="$(names g1Database)"

# Never reuse an earlier render (a dry run's placeholder id, say). $1 and $2 are
# the ids of the D1 database and, when G1 is on, of the G1 one; $3 is where to
# write (default $out).
render() {
  local dest="${3:-$out}"
  rm -f "$dest"
  local args=(wrangler.jsonc "$dest" --canonical-url "$canonical" --database-id "$1"
    --advertise "${GWC_ADVERTISE:-off}")
  if [ -n "${GWC_G1_DATABASE_ID:-}" ]; then args+=(--g1-database-id "$2"); fi
  if [ -n "$instance" ]; then args+=(--instance "$instance" --production-url "$GWC_PRODUCTION_URL"); fi
  node scripts/render-config.mjs "${args[@]}"
  [ -s "$dest" ] || { echo "deploy: $dest was not rendered" >&2; exit 1; }
}
placeholder_db=00000000-0000-0000-0000-000000000000
placeholder_g1=00000000-0000-0000-0000-000000000001

if ((dry_run)); then
  render "$placeholder_db" "$placeholder_g1"
  wrangler deploy ${meter[@]+"${meter[@]}"} --dry-run -c "$out" ${envf[@]+"${envf[@]}"} --outdir target/wrangler-dist
  echo "deploy: dry run ok ($out)"
  exit 0
fi

# Validate every input (names, host, advertise, production URL) before anything
# remote: a render that fails here costs nothing, one that failed after
# `d1 create` would leave a database behind. Production's render file is not
# touched until its database id is known. An instance's own file is rendered
# now because its d1 calls name it with -c, and it belongs to this locked run.
if [ -n "$instance" ]; then
  render "$placeholder_db" "$placeholder_g1"
else
  check="$(mktemp)"
  render "$placeholder_db" "$placeholder_g1" "$check"
  rm -f "$check"
fi

# Check the optional binding before creating or migrating either database.
if [ -n "${GWC_G1_DATABASE_ID:-}" ]; then
  g1_id="$(d1_id "$g1_name" ${cfg[@]+"${cfg[@]}"})"
  if [ "$g1_id" != "$GWC_G1_DATABASE_ID" ]; then
    echo "deploy: GWC_G1_DATABASE_ID must identify $g1_name" >&2
    exit 1
  fi
fi

# 1. The database, by name: created on the first deploy only.
id="$(d1_id "$name" ${cfg[@]+"${cfg[@]}"})"
if [ -z "$id" ]; then
  echo "deploy: creating D1 database $name"
  create=("$name")
  if [ -n "$instance" ]; then
    # -c with --update-config=false: wrangler never touches wrangler.jsonc.
    create+=(-c "$out" --update-config=false "${envf[@]}")
  else
    # wrangler may offer to write the new id into wrangler.jsonc, which must
    # stay a template (ADR-0015): put it back as it was, whatever happens
    # (cleanup does, on every exit path).
    template="$(mktemp)"
    cp wrangler.jsonc "$template"
  fi
  wrangler d1 create "${create[@]}" >/dev/null </dev/null
  id="$(d1_id "$name" ${cfg[@]+"${cfg[@]}"})"
fi
[ -n "$id" ] || { echo "deploy: no D1 database $name" >&2; exit 1; }
render "$id" "${GWC_G1_DATABASE_ID:-}"

# 2. Migrations first: a new build may read a column the old schema lacks.
wrangler d1 migrations apply DB --remote -c "$out" ${envf[@]+"${envf[@]}"}
if [ -n "${GWC_G1_DATABASE_ID:-}" ]; then
  wrangler d1 migrations apply G1_DB --remote -c "$out" ${envf[@]+"${envf[@]}"}
fi

# 3. The Worker, its cron trigger and its Custom Domain.
wrangler deploy ${meter[@]+"${meter[@]}"} -c "$out" ${envf[@]+"${envf[@]}"}

# 4. As Shareaza sees it. A fresh Custom Domain can take a minute to answer.
# Until the cron's first run (within 10 minutes of the first deploy, however
# many attempts that took), /healthz reports it as never run: accepted here.
# The daily prod-smoke check stays strict and catches a cron that never runs.
if [ "${GWC_SKIP_SMOKE:-}" != 1 ]; then
  for attempt in 1 2 3 4 5 6; do
    rc=0
    SMOKE_ALLOW_NO_CRON=1 scripts/smoke.sh --prod "$canonical" || rc=$?
    ((rc == 0)) && exit 0
    ((rc == 2)) && exit 2   # a usage error: retrying cannot help
    ((attempt < 6)) || break
    echo "deploy: smoke attempt $attempt failed; retrying in 20 s" >&2
    sleep 20
  done
  echo "deploy: deployed, but the production checks fail (docs/deploying.md, \"Zone settings\")" >&2
  exit 1
fi
