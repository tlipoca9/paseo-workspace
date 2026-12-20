import assert from "node:assert/strict";
import test from "node:test";
import { validateReadOnlySql, wrapWithLimit } from "./sql-guard.ts";

test("allows standard read-only statements and strips trailing semicolon", () => {
  const select = validateReadOnlySql("  SELECT 1 AS a, ';' AS semi;  ");
  assert.equal(select.kind, "query");
  assert.equal(select.sql, "SELECT 1 AS a, ';' AS semi");
  assert.equal(wrapWithLimit(select, 10), "SELECT * FROM (SELECT 1 AS a, ';' AS semi) AS _paseo_q LIMIT 11");

  const cte = validateReadOnlySql("WITH x AS (SELECT 1 AS n) SELECT * FROM x");
  assert.equal(cte.kind, "query");
  assert.equal(cte.leadingKeyword, "WITH");

  const fromFirst = validateReadOnlySql("FROM logs SELECT count(*)");
  assert.equal(fromFirst.kind, "query");

  const describe = validateReadOnlySql("DESCRIBE logs;");
  assert.equal(describe.kind, "meta");
  assert.equal(wrapWithLimit(describe, 10), "DESCRIBE logs");

  const summarize = validateReadOnlySql("SUMMARIZE logs");
  assert.equal(summarize.kind, "meta");

  const show = validateReadOnlySql("SHOW TABLES");
  assert.equal(show.kind, "meta");
});

test("allows harmless column/property names matching SQL keywords", () => {
  const res = validateReadOnlySql("SELECT copy, t.delete, t.update, t.set AS set_val FROM events t WHERE action = 'delete; drop'");
  assert.equal(res.kind, "query");
});

test("normalizes EXPLAIN to FORMAT JSON and rejects non-readonly inner statements", () => {
  const ex1 = validateReadOnlySql("EXPLAIN SELECT 1");
  assert.equal(ex1.kind, "explain");
  assert.equal(ex1.sql, "EXPLAIN (FORMAT JSON) SELECT 1");

  const ex2 = validateReadOnlySql("EXPLAIN ANALYZE SELECT 1");
  assert.equal(ex2.kind, "explain");
  assert.equal(ex2.sql, "EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1");

  const ex3 = validateReadOnlySql("EXPLAIN (ANALYZE) SELECT 1");
  assert.equal(ex3.sql, "EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1");

  assert.throws(() => validateReadOnlySql("EXPLAIN DELETE FROM logs"), /Forbidden SQL statement keyword/);
  assert.throws(() => validateReadOnlySql("EXPLAIN ANALYZE COPY logs TO '/tmp/x'"), /Forbidden SQL statement keyword/);
});

test("rejects multi-statement SQL, mutating statements, and DuckDB dot-commands", () => {
  assert.throws(() => validateReadOnlySql("SELECT 1; SELECT 2"), /Multiple SQL statements/);
  assert.throws(() => validateReadOnlySql("SELECT 1; DROP TABLE x"), /Multiple SQL statements/);

  for (const forbidden of [
    "COPY logs TO '/tmp/out.csv'",
    "ATTACH '/tmp/other.db' AS other",
    "INSTALL httpfs",
    "LOAD httpfs",
    "SET enable_external_access = true",
    "PRAGMA database_list",
    "CREATE TABLE evil (a INT)",
    "DROP TABLE logs",
    "DELETE FROM logs",
    "INSERT INTO logs VALUES (1)",
    "UPDATE logs SET a = 1",
    "EXPORT DATABASE '/tmp/out'",
    "CALL duckdb_settings()",
  ]) {
    assert.throws(() => validateReadOnlySql(forbidden), /Only read-only SQL statements are allowed/, forbidden);
  }

  assert.throws(() => validateReadOnlySql(".shell id"), /dot-commands/i);
  assert.throws(() => validateReadOnlySql("SELECT 1\n.output /tmp/pwn"), /dot-commands/i);
});

test("handles comments and dollar-quoted strings without false positives", () => {
  const res = validateReadOnlySql(`
    /* outer /* nested ; comment */ */
    -- line comment with ; and .shell
    SELECT $$hello; .shell; world$$ AS msg
  `);
  assert.equal(res.kind, "query");
});
