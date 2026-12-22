// Offline tests of the meter wrapper (scripts/g1-meter-wrap.mjs): the D1 binding
// wrapper the meter-only entry of a test instance runs, which logs the rows D1
// reports for each statement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emitLine, metered as meteredDb, wrapEnv } from "./g1-meter-wrap.mjs";

test("the meter wrapper returns D1's own results, logs each statement's meta, and logs a failed-meter line for a missing meta or a rejected call", async () => {
  const lines = [];
  const emit = (r) => lines.push(r);
  const res = (r, w, results = []) => ({ results, success: true, meta: { rows_read: r, rows_written: w } });
  class FakeD1 {}
  const stmts = [];
  const db = Object.assign(new FakeD1(), {
    prepare: (sql) => {
      const stmt = { sql, bound: null, bind(...a) { this.bound = a; return this; }, all: async () => stmt.out(), run: async () => stmt.out(), raw: async () => [], out: () => res(1, 0, [{ n: 5, c: 0, z: null }]) };
      stmts.push(stmt);
      return stmt;
    },
    batch: async (list) => list.map((q, i) => res(i + 1, i)),
  });
  const m = meteredDb(db, "G1_DB", emit);
  assert.equal(m.constructor, FakeD1, "the binding keeps its constructor: workers-rs checks the binding by it");
  // all/run: the result is D1's own object, the line carries its meta.
  const all = await m.prepare("SELECT 1 /* ?1 */").bind("secret").all();
  assert.deepEqual(all, res(1, 0, [{ n: 5, c: 0, z: null }]));
  assert.deepEqual(lines.pop(), { db: "G1_DB", sql: "SELECT 1 /* ?1 */", r: 1, w: 0 });
  assert.doesNotMatch(JSON.stringify(lines), /secret/, "no bind value is logged");
  await m.prepare("UPDATE x").run();
  assert.deepEqual(lines.pop(), { db: "G1_DB", sql: "UPDATE x", r: 1, w: 0 });
  // first(): with a column, without one, with no row, with a null value, with a column the row lacks.
  const q = m.prepare("S");
  const under = stmts.at(-1);
  assert.equal(await q.first("n"), 5);
  assert.equal(await q.first("c"), 0, "a zero is a value");
  assert.equal(await q.first("z"), null);
  assert.deepEqual(await q.first(), { n: 5, c: 0, z: null });
  await assert.rejects(q.first("missing"), /No such column: missing/, "like D1, not a silent null");
  assert.equal(lines.length, 5, "every first() logged its statement, the missing column's too");
  under.out = () => res(1, 0, []);
  assert.equal(await q.first("n"), null, "no row: null, as D1 gives");
  assert.equal(await q.first(), null);
  lines.length = 0;
  // batch: results in order, one line each, changes() reach the caller (it is in the meta).
  const qs = [m.prepare("A"), m.prepare("B"), m.prepare("C")];
  const out = await m.batch(qs);
  assert.deepEqual(out.map((r) => r.meta.rows_read), [1, 2, 3]);
  assert.deepEqual(lines, [{ db: "G1_DB", sql: "A", r: 1, w: 0 }, { db: "G1_DB", sql: "B", r: 2, w: 1 }, { db: "G1_DB", sql: "C", r: 3, w: 2 }]);
  lines.length = 0;
  // Missing meta: the result is returned unchanged, no TypeError, and the line says so.
  const odd = m.prepare("S");
  stmts.at(-1).out = () => ({ results: [{ n: 1 }], success: true });
  const r = await odd.all();
  assert.deepEqual(r, { results: [{ n: 1 }], success: true });
  assert.deepEqual(lines.pop(), { db: "G1_DB", sql: "S", bad: "meta" });
  assert.equal(await odd.first("n"), 1, "first() on a result without meta still answers");
  lines.length = 0;
  const frac = m.prepare("F");
  stmts.at(-1).out = () => ({ results: [], meta: { rows_read: 1.5, rows_written: 0 } });
  await frac.all();
  assert.deepEqual(lines.pop(), { db: "G1_DB", sql: "F", bad: "meta" });
  // A rejected call: a failed-meter line, the original error rethrown unchanged.
  const boom = new Error("D1_ERROR: boom");
  stmts.at(-1).out = () => { throw boom; };
  await assert.rejects(frac.all(), (e) => e === boom);
  await assert.rejects(frac.first("n"), (e) => e === boom);
  assert.deepEqual(lines.splice(-2), [{ db: "G1_DB", sql: "F", bad: "rejected" }, { db: "G1_DB", sql: "F", bad: "rejected" }]);
  lines.length = 0;
  db.batch = async () => { throw boom; };
  await assert.rejects(m.batch([m.prepare("A"), m.prepare("B")]), (e) => e === boom);
  assert.deepEqual(lines, [{ db: "G1_DB", sql: "A", bad: "rejected" }, { db: "G1_DB", sql: "B", bad: "rejected" }]);
  lines.length = 0;
  db.batch = async () => [res(1, 0)];
  assert.equal((await m.batch([m.prepare("A"), m.prepare("B")])).length, 1, "a batch of another length is returned as it is, and flagged");
  assert.deepEqual(lines, [{ db: "G1_DB", sql: "A", bad: "meta" }, { db: "G1_DB", sql: "B", bad: "meta" }]);
  // What the wrapper does not wrap throws instead of going unmetered.
  assert.throws(() => m.prepare("S").raw(), /not wrapped/);
  for (const k of ["exec", "dump", "withSession"]) assert.throws(() => m[k](), /not wrapped/);
  // The environment: only the two D1 bindings are wrapped; everything else is the Worker's own.
  const env = wrapEnv({ DB: db, G1_DB: db, OTHER: 7 }, emit);
  assert.equal(env.OTHER, 7);
  assert.notEqual(env.G1_DB, db);
  assert.equal(typeof emitLine, "function");
  // The meter lines the drill reads back are exactly these records.
  const logged = [];
  const log = console.log;
  console.log = (x) => logged.push(JSON.parse(x));
  try { emitLine({ db: "DB", sql: "s", r: 1, w: 0 }); } finally { console.log = log; }
  assert.deepEqual(logged, [{ meter: 1, db: "DB", sql: "s", r: 1, w: 0 }]);
});
