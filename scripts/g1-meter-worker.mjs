// The meter entry of a test instance (GWC_INSTANCE=<name> GWC_METER=1
// scripts/deploy.sh; ADR-0028, gate 2). It wraps the unchanged Worker and logs
// one JSON line per D1 statement (scripts/g1-meter-wrap.mjs): the binding, the
// SQL text with its placeholders, and the rows D1 reported in the statement's
// own meta. One marker line per invocation says what ran. Nothing else: no bind
// values, no request data, no address, no header is honoured, no response is
// changed, nothing is remembered between invocations, Math.random is left alone.
// It is harmless if it is ever deployed by mistake, apart from the extra log
// lines. A D1 method it does not wrap throws instead of going unmetered.
import Worker from "../crates/gwc-worker/build/index.js";
import { emitLine, wrapEnv } from "./g1-meter-wrap.mjs";

export default {
  async fetch(request, env, ctx) {
    emitLine({ inv: "fetch" });
    return new Worker(ctx, wrapEnv(env)).fetch(request);
  },
  async scheduled(event, env, ctx) {
    emitLine({ inv: "scheduled", cron: event.cron });
    return new Worker(ctx, wrapEnv(env)).scheduled(event);
  },
};
