#!/usr/bin/env bash
# Remove a test instance made by `GWC_INSTANCE=<name> scripts/deploy.sh`: its
# Worker, then its D1 databases (the G1 one included), each only if it exists,
# and only once the Worker is shown to be gone. A terminal asks for the name.
# The names come from render-config.mjs, the same rule deploy.sh uses. It
# refuses anything that is not a valid instance name: a valid
# one never resolves to production's names (render-config.mjs).
#
# Usage: scripts/teardown.sh <instance>
# Env:   WRANGLER_CI_OVERRIDE_NAME and CLOUDFLARE_ENV must be unset.
#        CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, as for deploy.sh
set -euo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: scripts/teardown.sh <instance>" >&2
  exit 2
fi
instance="$1"

cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib.sh
. scripts/lib.sh
names() { node scripts/render-config.mjs names wrangler.jsonc "$@"; }
refuse_name_override teardown || exit 2

worker="$(names worker "$instance")"
database="$(names database "$instance")"
g1_database="$(names g1Database "$instance")"
# Belt and braces: whatever the rule becomes, never touch production's names.
# Each lookup is its own assignment, so a failure stops the script.
prod_worker="$(names worker)"
prod_database="$(names database)"
prod_g1_database="$(names g1Database)"
for prod in "$prod_worker" "$prod_database" "$prod_g1_database"; do
  for mine in "$worker" "$database" "$g1_database"; do
    if [ "$mine" = "$prod" ]; then
      echo "teardown: refusing to delete production's $prod" >&2
      exit 1
    fi
  done
done
# Every call below names the committed template and passes an empty env file.
# The template is safe to name here: its only D1 binding is DB, database_name
# gwc-edge, with no database_id, so wrangler cannot map an instance's name to
# anything. Without -c, wrangler would discover a wrangler.json (read before
# wrangler.jsonc) in this directory or above, and a d1 name that file maps to
# another uuid would be deleted instead. --env-file stops wrangler from loading
# the repository's .env files (lib.sh).
wr=(-c wrangler.jsonc --env-file "$INSTANCE_ENV_FILE")

# The deploy lock of this instance (deploy.sh): a teardown never interleaves
# with a deploy of the same instance, and the reverse.
lock="wrangler.deploy-$instance.json.lock"
if ! mkdir "$lock" 2>/dev/null; then
  echo "teardown: a deploy or teardown of $instance is running, or died and left $lock behind" >&2
  exit 1
fi
trap 'rmdir "$lock" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Whether the Worker $1 exists: 0 gone (wrangler's "Worker does not exist",
# API code 10007, on its deployments), 1 exists, 2 cannot tell (no credentials,
# network, any other error). `deployments list` fails for an absent script and
# succeeds for a present one; only the first is treated as proof of absence.
worker_state() {
  local out rc=0
  out="$(wrangler deployments list --name "$1" --json "${wr[@]}" </dev/null 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then return 1; fi
  case "$out" in
    *"[code: 10007]"*) return 0 ;;
  esac
  printf '%s\n' "$out" >&2
  return 2
}

# Deleting is irreversible: ask once when a person is at the terminal.
if [ -t 0 ]; then
  printf 'teardown: delete Worker %s and D1 databases %s and %s? Type the instance name to confirm: ' \
    "$worker" "$database" "$g1_database" >&2
  read -r answer || answer=""
  [ "$answer" = "$instance" ] || { echo "teardown: not confirmed" >&2; exit 1; }
fi

# `wrangler delete` returns success when its own confirmation is declined, and
# when its dependency warning is (src/delete.ts), so its exit status proves
# nothing: the databases are deleted only after the Worker is shown to be gone.
# Wrangler's prompts take their non-interactive default, yes, with stdin from
# /dev/null (no flag exists to skip them; --force would also bypass the
# dependency check, so it is not used).
state=0
worker_state "$worker" || state=$?
case "$state" in
  0) echo "teardown: Worker $worker is already gone" ;;
  1)
    echo "teardown: deleting Worker $worker"
    wrangler delete "$worker" "${wr[@]}" </dev/null
    state=0
    worker_state "$worker" || state=$?
    if [ "$state" -ne 0 ]; then
      echo "teardown: Worker $worker is not shown to be gone; no database was deleted" >&2
      exit 1
    fi
    ;;
  *)
    echo "teardown: cannot tell whether Worker $worker exists; no database was deleted" >&2
    exit 1
    ;;
esac
for db in "$database" "$g1_database"; do
  id="$(d1_id "$db" "${wr[@]}")"
  if [ -n "$id" ]; then
    echo "teardown: deleting D1 database $db"
    wrangler d1 delete "$db" -y "${wr[@]}"
  else
    echo "teardown: no D1 database $db"
  fi
done
# The render holds the databases' real ids.
rm -f "wrangler.deploy-$instance.json"
