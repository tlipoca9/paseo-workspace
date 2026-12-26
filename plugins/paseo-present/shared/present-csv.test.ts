import assert from "node:assert/strict";
import test from "node:test";
import { visibleRows, parseTableContent, tableToCsv, tableToMarkdown } from "./present-csv.ts";

test("preserves an explicitly quoted empty final row and rejects characters after closing quotes", () => {
  assert.deepEqual(parseTableContent('Name\nAlice\n""\n').rows, [["Alice"], [""]]);
  assert.throws(() => parseTableContent('Name\n"abc"def'), /after closing quote/);
});

test("parses RFC 4180 CSV with quoted commas, escaped quotes, and multiline cells", () => {
  const csv = [
    'Tool,Pros,Notes',
    '"pi-fff","Fast, lightweight","Uses ""FFF"" index"',
    '"pi-lens","LSP\nDiagnostics","On-demand"',
    "",
  ].join("\r\n");

  const table = parseTableContent(csv, { format: "csv" });
  assert.deepEqual(table.columns, ["Tool", "Pros", "Notes"]);
  assert.equal(table.totalRows, 2);
  assert.equal(table.truncated, false);
  assert.deepEqual(table.rows, [
    ["pi-fff", "Fast, lightweight", 'Uses "FFF" index'],
    ["pi-lens", "LSP\nDiagnostics", "On-demand"],
  ]);

  const roundTrip = parseTableContent(tableToCsv(table), { format: "csv" });
  assert.deepEqual(roundTrip.rows, table.rows);
});

test("auto-detects TSV and JSON array-of-objects tables", () => {
  const tsv = "Name\tScore\nPi\t95\nOpenCode\t90\n";
  const parsedTsv = parseTableContent(tsv, { hintPath: "compare.tsv" });
  assert.deepEqual(parsedTsv.columns, ["Name", "Score"]);
  assert.deepEqual(parsedTsv.rows, [
    ["Pi", "95"],
    ["OpenCode", "90"],
  ]);

  const json = JSON.stringify([
    { name: "alpha", count: 1 },
    { name: "beta", extra: true },
  ]);
  const parsedJson = parseTableContent(json);
  assert.deepEqual(parsedJson.columns, ["name", "count", "extra"]);
  assert.deepEqual(parsedJson.rows, [
    ["alpha", "1", ""],
    ["beta", "", "true"],
  ]);
});

test("exports Markdown table with escaped pipes and line breaks", () => {
  const md = tableToMarkdown({
    columns: ["Col A", "Col | B"],
    rows: [["line1\nline2", "a|b"]],
  });
  assert.equal(
    md,
    "| Col A | Col \\| B |\n| --- | --- |\n| line1<br>line2 | a\\|b |",
  );
});

test("normalizes BOM and ragged rows, counts truncated rows and rejects malformed data", () => {
  const parsed = parseTableContent("\uFEFFa,\r1\r2,3\r\r", { maxRows: 1 });
  assert.deepEqual(parsed, { columns: ["a", "col_2"], rows: [["1", ""]], totalRows: 2, truncated: true });
  assert.throws(() => parseTableContent('a\n"open'), /Unclosed/);
  assert.throws(() => parseTableContent('{"bad":42}'), /JSON table/);
});

test("supports JSON matrices and explicit rows, filters and sorts without mutating input", () => {
  const table = parseTableContent('[["a","b"],["Ada",2.5],["adam",-3],["Ben",4]]');
  assert.deepEqual(parseTableContent(JSON.stringify(table)), table);
  assert.deepEqual(visibleRows(table.rows, "ADA", { index: 1, desc: false }), [["adam", "-3"], ["Ada", "2.5"]]);
  assert.equal(visibleRows(table.rows, "", { index: 1, desc: true })[0]?.[0], "Ben");
  assert.equal(table.rows[0]?.[0], "Ada");
});
