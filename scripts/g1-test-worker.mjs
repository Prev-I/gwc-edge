// Only the isolated G1 phase of integration.sh uses this entry point.
import Worker from "../crates/gwc-worker/build/index.js";

// Force the normal sampled write so we can check its destination reliably.
Math.random = () => 0;

// Measure the actual statements used by an update. D1's first() drops
// metadata, so read the same result with all() and take its first row.
// `staleRoom` models a competing admission between the preflight and its
// guarded write: the preflights read the state from before it and report
// room. The guards run against the real state.
function metered(db, cost, staleCache, staleRoom) {
  function count(result) {
    cost.read += result.meta.rows_read;
    cost.written += result.meta.rows_written;
    return result;
  }
  function wrap(stmt) {
    return {
      stmt,
      bind: (...args) => wrap(stmt.bind(...args)),
      first: async (column) => {
        const row = count(await stmt.all()).results[0];
        if (staleRoom && column === "room") return 1;
        return (column ? row?.[column] : row) ?? null;
      },
      all: async () => {
        const result = count(await stmt.all());
        // Model a competing insert between the URL lookup and admission.
        // Only the lookup sees the old state. The batch runs against real D1.
        if (staleCache) result.results = result.results.filter((row) => row.url !== staleCache);
        return result;
      },
      run: async () => count(await stmt.run()),
    };
  }
  return {
    constructor: db.constructor,
    // The post-response sample has its own cost budget.
    prepare: (sql) => sql.startsWith("INSERT INTO request_log") ? db.prepare(sql) : wrap(db.prepare(sql)),
    batch: async (queries) => (await db.batch(queries.map((q) => q.stmt))).map(count),
  };
}

export default {
  async fetch(request, env, ctx) {
    if (!request.headers.has("X-Test-Meter")) return new Worker(ctx, env).fetch(request);
    const cost = { read: 0, written: 0 };
    const stale = request.headers.get("X-Test-Stale-Cache");
    const staleRoom = request.headers.has("X-Test-Stale-Room");
    const bindings = { ...env, G1_DB: metered(env.G1_DB, cost, stale, staleRoom) };
    const response = await new Worker(ctx, bindings).fetch(request);
    response.headers.set("X-Test-Reads", cost.read);
    response.headers.set("X-Test-Writes", cost.written);
    return response;
  },
  scheduled(event, env, ctx) {
    return new Worker(ctx, env).scheduled(event);
  },
};
