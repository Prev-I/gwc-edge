// The D1 wrapper of the meter entry (scripts/g1-meter-worker.mjs), apart from
// the Worker import so it can be tested. Each statement that completes logs
// {meter, db, sql, r, w}: the binding, the SQL text with its placeholders and
// the rows D1 reported in the statement's own meta. A statement that completes
// without usable meta, or that D1 rejects, logs {meter, db, sql, bad} instead,
// so the hour it belongs to can never be reconciled as complete. The result a
// caller gets is D1's own, unchanged, and a rejection is rethrown as it was.
// first() drops D1's meta, so it reads the same statement with all() and takes
// the first row the way D1 does, including its error for a missing column.
// Nothing is remembered between invocations and no bind value is logged.

/** The default sink: one JSON line per record on the Worker's log. */
export const emitLine = (rec) => console.log(JSON.stringify({ meter: 1, ...rec }));

const usable = (meta) => Number.isInteger(meta?.rows_read) && Number.isInteger(meta?.rows_written);

export function metered(db, name, emit = emitLine) {
  const bad = (sql, why) => emit({ db: name, sql, bad: why });
  const note = (sql, result) => {
    if (usable(result?.meta)) emit({ db: name, sql, r: result.meta.rows_read, w: result.meta.rows_written });
    else bad(sql, "meta");
    return result;
  };
  const guarded = async (sql, call) => {
    let result;
    try {
      result = await call();
    } catch (e) {
      bad(sql, "rejected");
      throw e;
    }
    return note(sql, result);
  };
  function wrap(stmt, sql) {
    return {
      stmt,
      sql,
      bind: (...args) => wrap(stmt.bind(...args), sql),
      first: async (column) => {
        const row = (await guarded(sql, () => stmt.all()))?.results?.[0];
        if (row === undefined || row === null) return null;
        if (!column) return row;
        if (!(column in row)) throw new Error(`D1_ERROR: No such column: ${column}`);
        return row[column] ?? null;
      },
      all: () => guarded(sql, () => stmt.all()),
      run: () => guarded(sql, () => stmt.run()),
      raw: () => {
        throw new Error("meter: raw() is not wrapped");
      },
    };
  }
  return {
    constructor: db.constructor,
    prepare: (sql) => wrap(db.prepare(sql), sql),
    batch: async (queries) => {
      let results;
      try {
        results = await db.batch(queries.map((q) => q.stmt));
      } catch (e) {
        for (const q of queries) bad(q.sql, "rejected");
        throw e;
      }
      if (!Array.isArray(results) || results.length !== queries.length) {
        for (const q of queries) bad(q.sql, "meta");
        return results;
      }
      return results.map((res, i) => note(queries[i].sql, res));
    },
    exec: () => {
      throw new Error("meter: exec() is not wrapped");
    },
    dump: () => {
      throw new Error("meter: dump() is not wrapped");
    },
    withSession: () => {
      throw new Error("meter: withSession() is not wrapped");
    },
  };
}

export function wrapEnv(env, emit = emitLine) {
  const out = { ...env };
  if (env.DB) out.DB = metered(env.DB, "DB", emit);
  if (env.G1_DB) out.G1_DB = metered(env.G1_DB, "G1_DB", emit);
  return out;
}
