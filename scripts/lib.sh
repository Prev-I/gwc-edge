# Shared by scripts/deploy.sh and scripts/seed.sh (sourced, not run).

# The D1 database name declared in wrangler.jsonc.
d1_name() {
  local name
  name="$(grep -o '"database_name": "[^"]*"' wrangler.jsonc | head -1 | cut -d'"' -f4 || true)"
  [ -n "$name" ] || { echo "no database_name in wrangler.jsonc" >&2; return 1; }
  echo "$name"
}

# The id of the remote D1 database named $1, or nothing if there is none.
# Any further arguments go to wrangler (deploy.sh passes -c <instance file>).
d1_id() {
  local name="$1"
  shift
  wrangler d1 list --json "$@" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const db = JSON.parse(s).find((d) => d.name === process.argv[1]);
      if (db) process.stdout.write(db.uuid);
    });' "$name"
}

# A test instance's wrangler calls load no .env file of the repository: wrangler
# replaces its default files (.env, .env.local, and .env.<name> with --env) by
# the ones named with --env-file (src/index.ts, `args["env-file"] ??
# getDefaultEnvFiles`), and /dev/null is an empty one. The process environment
# still reaches wrangler, which is what refuse_name_override checks.
INSTANCE_ENV_FILE=/dev/null

# Refuse to go on when something could point wrangler at another Worker than the
# one rendered or named (a test instance must never reach production). Wrangler
# replaces the Worker name with WRANGLER_CI_OVERRIDE_NAME and derives an
# environment-suffixed one from CLOUDFLARE_ENV, each from the environment (set,
# even empty; Windows reads it without regard to case). Both are refused. The
# .env scan below is a diagnostic only: every instance call passes
# --env-file $INSTANCE_ENV_FILE, so no .env file is read, and a grep that fails
# counts as a refusal, never as a pass.
# Run from the repository root.
refuse_name_override() {
  local v up f rc
  for v in $(compgen -e); do
    up="$(printf '%s' "$v" | tr '[:lower:]' '[:upper:]')"
    case "$up" in
      WRANGLER_CI_OVERRIDE_NAME | CLOUDFLARE_ENV)
        echo "$1: $v is set; unset it for a test instance" >&2
        return 1
        ;;
    esac
  done
  for f in .env .env.* .dev.vars .dev.vars.*; do
    [ -f "$f" ] || continue
    rc=0
    grep -qiE 'WRANGLER_CI_OVERRIDE_NAME|CLOUDFLARE_ENV' "$f" || rc=$?
    if [ "$rc" -eq 0 ]; then
      echo "$1: $f mentions WRANGLER_CI_OVERRIDE_NAME or CLOUDFLARE_ENV; remove it for a test instance" >&2
      return 1
    elif [ "$rc" -ne 1 ]; then
      echo "$1: could not read $f" >&2
      return 1
    fi
  done
}
