# gwc-edge

**A Gnutella2 web cache that helps clients find their first peers.**

[![ci](https://github.com/gnutella2-community/gwc-edge/actions/workflows/ci.yml/badge.svg)](https://github.com/gnutella2-community/gwc-edge/actions/workflows/ci.yml)

Hubs are the peers that connect other clients to the Gnutella2 network. A
GWebCache is a small web service that keeps a list of recent hubs and of other
caches. A client asks it for addresses, then connects to the network directly:
searches and downloads never pass through the cache.

`gwc-edge` implements GWebCache v2 for Shareaza 2.7.x. It is written in Rust and
runs on the Cloudflare Workers Free plan, with a D1 database.

**Public cache:** [`http://gwc-edge.net/`](http://gwc-edge.net/)

## Use it

In Shareaza, press **F9** to open Discovery. If `http://gwc-edge.net/` is already
listed, you are done: the
[Prev-I fork](https://github.com/Prev-I/Shareaza) has included it since 2.7.11.2.

Otherwise, right-click and choose **Add Service…**, change **Type** from
*G1 GWebCache* to **G2 GWebCache**, and enter `http://gwc-edge.net/`. Keep your
other services: a client should know more than one.

Keep the `http://` and the final `/`. Shareaza 2.7 cannot use `https://` here
([why](docs/adr/0014-plain-http-on-a-custom-domain.md)).

## Why it exists

When this project started, in October 2026, Gnutella2 had about 35 hubs. Of the 14
G2 web caches in Shareaza 2.7.10.6's default list, only one still answered.

## What it does

- **Checks hubs before listing them.** It connects to each registered hub over
  TCP first, and schedules another check 90 minutes later.
- **Finds more on its own.** It follows the hubs that other hubs suggest
  (`X-Try-Hubs`), and checks other caches before listing them.
- **Follows what Shareaza really does** where that differs from the published
  specifications. The [protocol notes](docs/protocol.md) explain each
  difference, with citations.
- **Keeps answering when its database is unavailable.** Replies may then hold
  fewer hubs, or none.
- **Is built for the free plan:** snapshots, sampled counters and rate limits
  keep its usage low.
- **Shows its own state:** a landing page, `/stats` (JSON) and `/healthz`.

Classic Gnutella (G1) support is experimental and off by default
([ADR-0028](docs/adr/0028-classic-gnutella.md)). It was contributed by
[Rick Carlino](https://github.com/RickCarlino).

## How it is made

I started gwc-edge to try Rust on something used for real. AI coding agents wrote
most of the code, and I have read only small parts of it. Without AI I could not
have built it.

Changes go through pull requests, and a separate AI agent reviews them. On every
pull request, CI runs the tests, requires 90% line coverage of the protocol core
and replays the saved fuzzing inputs.

The [protocol notes](docs/protocol.md), the [design decisions](docs/adr/) and the
[field tests with a real Shareaza](docs/field-test-plan.md), including what did
not pass, are there for you to judge.

## Run your own

You can deploy a cache from a fork of this repository, with GitHub Actions and no
local toolchain, or from your own computer. You need a Cloudflare account and a
domain on it, preferably one used for nothing else: some settings Shareaza needs
apply to the whole domain.

The [deployment guide](docs/deploying.md) has every step, and how to get your
cache listed.

## Contributing

Bug reports, observations from other clients, and reviews by people who know Rust
or Gnutella2 are welcome:
[open an issue](https://github.com/gnutella2-community/gwc-edge/issues). Report a
security problem privately, as [SECURITY.md](SECURITY.md) says.

| Document | What it covers |
|---|---|
| [Deployment guide](docs/deploying.md) | Your own cache, from a fork or by hand |
| [Development](docs/development.md) | Tools, tests, fuzzing |
| [Protocol](docs/protocol.md) | The protocol as Shareaza speaks it |
| [Operations](docs/operations.md) | Logs, `/stats`, `/healthz`, failure modes |
| [Field tests](docs/field-test-plan.md) | Real clients, and a week of observation |
| [Design decisions](docs/adr/) | One record each |

## License

MIT, see [LICENSE](LICENSE). The specifications copied in `docs/spec/` are under
the GNU Free Documentation License 1.1: see [their README](docs/spec/README.md).
