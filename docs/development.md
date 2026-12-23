# Development guide

## Development

Every tool is pinned in `mise.toml`, including one dated nightly that is used
only for fuzzing:

```bash
mise install
cargo test --workspace
wrangler d1 migrations apply DB --local
wrangler dev                         # http://127.0.0.1:8787/healthz
scripts/smoke.sh                     # build, start, check /healthz and the --prod checks
scripts/integration.sh               # seeded end-to-end tests, a Shareaza-shaped client and fake peers
scripts/fuzz.sh 60                   # fuzz each parser for 60 s (cargo fuzz, nightly)
```

`AGENTS.md` lists the rules that are not obvious from the code:
- the D1 budget;
- one log line per request;
- migrations are frozen from v0.1.0 on.
