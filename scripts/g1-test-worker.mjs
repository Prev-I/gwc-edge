// Only the isolated G1 phase of integration.sh uses this entry point. It meters
// both databases, so the same phase can price a G2 refusal.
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
    batch: async (queries) => {
      // Raw statements (the request log's) are not metered.
      const results = await db.batch(queries.map((q) => q.stmt ?? q));
      return results.map((result, i) => (queries[i].stmt ? count(result) : result));
    },
  };
}

// What the next G1 cron run does around its verdicts, set by a request with
// `X-Test-Arm-Cron` and used once, by the run whose batch holds the verdicts.
//   rivalFails: another run, which read the same hubs, has already failed
//               this host when the verdicts arrive (`dead`, two failures,
//               checked now), so the run's own verdict for it is stale.
//   hold:       the verdicts are not applied, so what the run read as due
//               keeps its state through the history statements that follow.
let armed = null;

function armedCron(db) {
  const isVerdicts = (q) => q.sql.startsWith("UPDATE hubs SET status = j.status");
  function wrap(stmt, sql) {
    return {
      stmt,
      sql,
      bind: (...args) => wrap(stmt.bind(...args), sql),
      first: (...args) => stmt.first(...args),
      all: () => stmt.all(),
      run: () => stmt.run(),
    };
  }
  return {
    constructor: db.constructor,
    prepare: (sql) => wrap(db.prepare(sql), sql),
    batch: async (queries) => {
      const plan = armed;
      if (!plan || !queries.some(isVerdicts)) return db.batch(queries.map((q) => q.stmt));
      armed = null;
      if (plan.rivalFails) {
        await db
          .prepare("UPDATE hubs SET status = 'dead', failures = 2, last_checked = ? WHERE ip = ?")
          .bind(Math.floor(Date.now() / 1000), plan.rivalFails)
          .run();
      }
      // A statement that changes nothing keeps the result indexes the cron reads.
      return db.batch(queries.map((q) => (plan.hold && isVerdicts(q) ? db.prepare("SELECT 1") : q.stmt)));
    },
  };
}

export default {
  async fetch(request, env, ctx) {
    const h = request.headers;
    if (h.has("X-Test-Arm-Cron")) {
      armed = { rivalFails: h.get("X-Test-Rival-Fails"), hold: h.has("X-Test-Hold-Verdicts") };
      return new Response(null, { status: 204 });
    }
    // The named bindings are missing for this request, as if their service failed.
    let bindings = env;
    if (h.has("X-Test-No-Binding")) {
      bindings = { ...env };
      for (const name of h.get("X-Test-No-Binding").split(",")) delete bindings[name];
    }
    if (!h.has("X-Test-Meter")) return new Worker(ctx, bindings).fetch(request);
    const cost = { read: 0, written: 0 };
    const stale = h.get("X-Test-Stale-Cache");
    const staleRoom = h.has("X-Test-Stale-Room");
    // G2 updates in this phase are metered too, by the same wrapper: a G1 request never reads DB.
    // A binding the request removed stays removed.
    bindings = { ...bindings };
    if (bindings.DB) bindings.DB = metered(bindings.DB, cost, null, false);
    if (bindings.G1_DB) bindings.G1_DB = metered(bindings.G1_DB, cost, stale, staleRoom);
    const response = await new Worker(ctx, bindings).fetch(request);
    response.headers.set("X-Test-Reads", cost.read);
    response.headers.set("X-Test-Writes", cost.written);
    return response;
  },
  scheduled(event, env, ctx) {
    const bindings = env.G1_DB ? { ...env, G1_DB: armedCron(env.G1_DB) } : env;
    return new Worker(ctx, bindings).scheduled(event);
  },
};
