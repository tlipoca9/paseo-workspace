import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parseDuckDbJsonStreams, runDataQuery } from "./engine.ts";

test("parseDuckDbJsonStreams parses consecutive JSON arrays including empty arrays", () => {
  const parsed = parseDuckDbJsonStreams('[]\n[{"a":1,"b":"[not] \\"array\\""}]\n[{"c":2}]\n');
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], []);
  assert.deepEqual(parsed[1], [{ a: 1, b: '[not] "array"' }]);
  assert.deepEqual(parsed[2], [{ c: 2 }]);
});

test("end-to-end DuckDB exploration, formats, cross-source JOIN, batching, fallback, and sandboxing", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-data-query-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // 1. JSONL (including polymorphic content field)
  const eventsPath = path.join(dir, "events.jsonl");
  await writeFile(
    eventsPath,
    [
      JSON.stringify({ id: 1, user_id: 10, level: "info", content: "started", ms: 12 }),
      JSON.stringify({ id: 2, user_id: 20, level: "error", content: [{ type: "text", text: "boom" }], ms: 85 }),
      JSON.stringify({ id: 3, user_id: 10, level: "error", content: "timeout", ms: 42 }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 2. Second JSONL for glob test
  const events2Path = path.join(dir, "events-2.jsonl");
  await writeFile(
    events2Path,
    JSON.stringify({ id: 4, user_id: 20, level: "info", content: "recovered", ms: 9 }) + "\n",
    "utf8",
  );

  // 3. CSV
  const scoresPath = path.join(dir, "scores.csv");
  await writeFile(scoresPath, "user_id,team,score\n10,core,95\n20,infra,88\n", "utf8");

  // 4. YAML (multi-doc)
  const yamlPath = path.join(dir, "services.yaml");
  await writeFile(
    yamlPath,
    "name: api\nport: 8080\n---\nname: worker\nport: 9090\n",
    "utf8",
  );

  // 5. SQLite database in WAL mode
  const dbPath = path.join(dir, "app.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT);");
  db.exec("INSERT INTO users VALUES (10, 'Alice', 'staff'), (20, 'Bob', 'principal');");
  db.close();

  // 6. Corrupt / dirty JSONL to test automatic raw-lines fallback
  const dirtyJsonlPath = path.join(dir, "dirty.jsonl");
  await writeFile(
    dirtyJsonlPath,
    '{"ok":true,"tag":"a"}\nNOT VALID JSON LINE\n{"ok":false,"tag":"b"}\n',
    "utf8",
  );

  // 7. Antigravity wrapper output.txt containing JSONL
  const wrappedPath = path.join(dir, "output.txt");
  await writeFile(
    wrappedPath,
    [
      "Created At: 2026-12-19T00:00:00Z",
      "Command exited with code 0.",
      "Command output:",
      '{"k":"alpha","v":1}',
      '{"k":"beta","v":2}',
    ].join("\n") + "\n",
    "utf8",
  );

  await t.test("explore mode describes file views and attached SQLite DBs", async () => {
    const res = await runDataQuery({
      cwd: dir,
      sources: {
        events: "events.jsonl",
        app: "app.db",
      },
    });
    assert.equal(res.ok, true, res.text);
    assert.equal(res.mode, "explore");
    assert.match(res.text, /### events \[jsonl: events\.jsonl \| 3 rows\]/);
    assert.match(res.text, /### app \[sqlite DB: app\.db \| 1 table\]/);
    assert.match(res.text, /`app\.users`/);
  });

  await t.test("joins SQLite WAL table, globbed JSONL files, and CSV in one query", async () => {
    const res = await runDataQuery({
      cwd: dir,
      sources: {
        events: "events*.jsonl",
        scores: "scores.csv",
        app: "app.db",
      },
      sql: `
        SELECT u.name, s.team, count(*) AS event_cnt, sum(e.ms) AS total_ms
        FROM events e
        JOIN app.users u ON u.id = e.user_id
        JOIN scores s ON s.user_id = e.user_id
        GROUP BY 1, 2
        ORDER BY total_ms DESC
      `,
      format: "json",
    });
    assert.equal(res.ok, true, res.text);
    const rows = JSON.parse(res.text) as Array<Record<string, unknown>>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.name, "Bob");
    assert.equal(rows[0]!.team, "infra");
    assert.equal(rows[0]!.event_cnt, 2);
    // DuckDB sum(BIGINT) returns HUGEINT, serialized as string in -json mode
    assert.equal(Number(rows[0]!.total_ms), 94);
    assert.equal(rows[1]!.name, "Alice");
    assert.equal(Number(rows[1]!.total_ms), 54);
  });

  await t.test("queries multi-doc YAML and stripped Antigravity wrapper", async () => {
    const res = await runDataQuery({
      cwd: dir,
      sources: {
        svc: "services.yaml",
        out: "output.txt",
      },
      queries: [
        { name: "yaml", sql: "SELECT name, port FROM svc ORDER BY port" },
        { name: "wrapped", sql: "SELECT k, v FROM out ORDER BY v" },
      ],
    });
    assert.equal(res.ok, true, res.text);
    assert.equal(res.mode, "batch");
    assert.match(res.text, /=== \[yaml\] ===/);
    assert.match(res.text, /name,port\napi,8080\nworker,9090/);
    assert.match(res.text, /=== \[wrapped\] ===/);
    assert.match(res.text, /k,v\nalpha,1\nbeta,2/);
    assert.match(res.text, /Stripped command-output wrapper/);
  });

  await t.test("automatically falls back to raw lines on corrupt JSONL", async () => {
    const res = await runDataQuery({
      cwd: dir,
      sources: { dirty: "dirty.jsonl" },
      sql: "SELECT line_no, try_cast(raw AS JSON)->>'$.tag' AS tag FROM dirty ORDER BY line_no",
      format: "json",
    });
    assert.equal(res.ok, true, res.text);
    assert.match(res.text, /fell back to raw text lines/i);
    assert.match(res.text, /"tag": "a"/);
    assert.match(res.text, /"tag": null/);
    assert.match(res.text, /"tag": "b"/);
  });

  await t.test("appends actual schema hint on Binder Error", async () => {
    const res = await runDataQuery({
      cwd: dir,
      sources: { scores: "scores.csv" },
      sql: "SELECT nonexistent_col FROM scores",
    });
    assert.equal(res.ok, false);
    assert.match(res.text, /Binder Error/i);
    assert.match(res.text, /Available schema:/);
    assert.match(res.text, /user_id/);
    assert.match(res.text, /team/);
  });

  await t.test("enforces limit and engine-level external file sandboxing", async () => {
    const limited = await runDataQuery({
      cwd: dir,
      sources: { events: "events.jsonl" },
      sql: "SELECT id FROM events ORDER BY id",
      limit: 2,
    });
    assert.equal(limited.ok, true, limited.text);
    assert.match(limited.text, /more rows available beyond limit=2/);

    const escaped = await runDataQuery({
      cwd: dir,
      sources: { scores: "scores.csv" },
      sql: "SELECT * FROM read_text('/etc/hosts')",
    });
    assert.equal(escaped.ok, false);
    assert.match(escaped.text, /Permission Error|file system operations are disabled/i);
  });

  await t.test("supports EXPLAIN, plain text logs, pure SQL, and maxBytes cap", async () => {
    const logPath = path.join(dir, "app.log");
    await writeFile(logPath, "INFO boot\n\nERROR disk full\n", "utf8");

    const logRes = await runDataQuery({
      cwd: dir,
      sources: { log: "app.log" },
      sql: "SELECT line_no, line FROM log ORDER BY line_no",
      format: "json",
    });
    assert.equal(logRes.ok, true, logRes.text);
    const logRows = JSON.parse(logRes.text) as Array<{ line_no: number; line: string }>;
    assert.deepEqual(logRows, [
      { line_no: 1, line: "INFO boot" },
      { line_no: 2, line: "" },
      { line_no: 3, line: "ERROR disk full" },
    ]);

    const explainRes = await runDataQuery({
      cwd: dir,
      sources: { scores: "scores.csv" },
      sql: "EXPLAIN SELECT * FROM scores",
    });
    assert.equal(explainRes.ok, true, explainRes.text);
    assert.match(explainRes.text, /READ_CSV|PROJECTION/i);

    const pureRes = await runDataQuery({
      cwd: dir,
      sql: "SELECT 40 + 2 AS answer",
      format: "json",
    });
    assert.equal(pureRes.ok, true, pureRes.text);
    assert.deepEqual(JSON.parse(pureRes.text), [{ answer: 42 }]);

    const cappedRes = await runDataQuery({
      cwd: dir,
      sql: "SELECT range AS i, repeat('x', 80) AS pad FROM range(100)",
      maxBytes: 512,
    });
    assert.equal(cappedRes.ok, true, cappedRes.text);
    assert.ok(Buffer.byteLength(cappedRes.text, "utf8") <= 512);
    assert.match(cappedRes.text, /truncated at 512B budget/);
  });

  await t.test("queries globbed pretty-printed JSON files without OOM or false raw fallback", async () => {
    for (let i = 0; i < 10; i++) {
      await writeFile(
        path.join(dir, `pkg-${i}.json`),
        JSON.stringify({ name: `pkg-${i}`, version: "1.0.0", deps: { a: "1", [`b${i}`]: "2" } }, null, 2),
        "utf8",
      );
    }

    const okRes = await runDataQuery({
      cwd: dir,
      sources: { pkgs: "pkg-*.json" },
      sql: "SELECT name, version FROM pkgs ORDER BY name",
      format: "json",
    });
    assert.equal(okRes.ok, true, okRes.text);
    assert.equal(okRes.warnings.length, 0);
    const rows = JSON.parse(okRes.text) as Array<{ name: string; version: string }>;
    assert.equal(rows.length, 10);
    assert.equal(rows[0]!.name, "pkg-0");

    // A Binder Error on a valid JSON source must report the real Binder Error + structured schema,
    // NOT degrade the source into (line_no, raw).
    const badFnRes = await runDataQuery({
      cwd: dir,
      sources: { pkgs: "pkg-*.json" },
      sql: "SELECT map_keys(deps) FROM pkgs",
    });
    assert.equal(badFnRes.ok, false);
    assert.equal(badFnRes.warnings.length, 0);
    assert.match(badFnRes.text, /Binder Error/i);
    assert.match(badFnRes.text, /Available schema:/);
    assert.match(badFnRes.text, /deps:STRUCT/);
    assert.doesNotMatch(badFnRes.text, /line_no:BIGINT/);
  });

  await t.test("defaults to RFC-4180 CSV, supports TSV/table, and exports full results to outputPath", async () => {
    const csvRes = await runDataQuery({
      cwd: dir,
      sql: `SELECT 'a,b' AS col1, 'say "hi"' AS col2, NULL AS col3`,
    });
    assert.equal(csvRes.ok, true, csvRes.text);
    assert.equal(csvRes.text, 'col1,col2,col3\n"a,b","say ""hi""",');

    const tsvRes = await runDataQuery({
      cwd: dir,
      sql: `SELECT 'a\tb' AS col1, 'line1\nline2' AS col2`,
      format: "tsv",
    });
    assert.equal(tsvRes.ok, true, tsvRes.text);
    assert.equal(tsvRes.text, "col1\tcol2\na\\tb\tline1\\nline2");

    const tableRes = await runDataQuery({
      cwd: dir,
      sources: { scores: "scores.csv" },
      sql: "SELECT user_id, team FROM scores ORDER BY user_id",
      format: "table",
    });
    assert.equal(tableRes.ok, true, tableRes.text);
    assert.match(tableRes.text, /\| 10 \| core \|/);

    // outputPath writes full unclipped rows (beyond inline 50-row default & 200-char cell cap)
    const exportRel = "exports/big.csv";
    const exportRes = await runDataQuery({
      cwd: dir,
      sql: "SELECT range AS idx, repeat('z', 260) AS payload FROM range(120)",
      outputPath: exportRel,
    });
    assert.equal(exportRes.ok, true, exportRes.text);
    assert.equal(exportRes.writtenRows, 120);
    assert.equal(exportRes.outputPath, path.join(dir, exportRel));
    assert.match(exportRes.text, /Wrote 120 rows \(csv,/);
    assert.match(exportRes.text, /Preview \(first 5 rows\):/);

    const exportedContent = await readFile(path.join(dir, exportRel), "utf8");
    const exportedLines = exportedContent.trimEnd().split("\n");
    assert.equal(exportedLines.length, 121);
    assert.equal(exportedLines[0], "idx,payload");
    assert.equal(exportedLines[1], `0,${"z".repeat(260)}`);

    // Rejects outputPath in batch mode
    const badBatch = await runDataQuery({
      cwd: dir,
      queries: [{ name: "q1", sql: "SELECT 1 AS x" }],
      outputPath: "exports/bad.csv",
    });
    assert.equal(badBatch.ok, false);
    assert.match(badBatch.text, /outputPath.*single-query/i);
  });
});
