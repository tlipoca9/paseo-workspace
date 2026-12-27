import assert from "node:assert/strict";
import test from "node:test";
import { parseShellOutputEnvelope } from "./shell-output.ts";

test("parseShellOutputEnvelope strips standard Antigravity shell wrapper and extracts duration/exitCode", () => {
  const raw = [
    "Created At: 2026-11-28T02:00:54+08:00",
    "Completed At: 2026-11-28T02:00:58+08:00",
    "Command exited with code 0.",
    "",
    "Command output:",
    "hello world",
  ].join("\n");

  const parsed = parseShellOutputEnvelope(raw);
  assert.equal(parsed.output, "hello world");
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.durationMs, 4000);
  assert.equal(parsed.truncatedFilePath, undefined);
});

test("parseShellOutputEnvelope handles empty output and No output from the command", () => {
  const emptyMarker = [
    "Created At: 2026-11-28T02:00:54+08:00",
    "Completed At: 2026-11-28T02:00:58+08:00",
    "Command exited with code 0.",
    "Command output:",
  ].join("\n");
  assert.deepEqual(parseShellOutputEnvelope(emptyMarker), {
    output: undefined,
    exitCode: 0,
    durationMs: 4000,
    truncatedFilePath: undefined,
  });

  const noOutput = [
    "Created At: 2026-11-28T02:10:23+08:00",
    "Completed At: 2026-11-28T02:10:24+08:00",
    "Command exited with code 0.",
    "",
    "No output from the command.",
  ].join("\n");
  assert.deepEqual(parseShellOutputEnvelope(noOutput), {
    output: undefined,
    exitCode: 0,
    durationMs: 1000,
    truncatedFilePath: undefined,
  });
});

test("parseShellOutputEnvelope handles duplicated timestamps and exit-code-only headers", () => {
  const duplicated = [
    "Created At: 2026-11-27T02:39:59+08:00",
    "Completed At: 2026-11-27T02:40:00+08:00",
    "Created At: 2026-11-27T02:39:59+08:00",
    "Completed At: 2026-11-27T02:40:00+08:00",
    "Command exited with code 0.",
    "",
    "Command output:",
    "feat/precache",
  ].join("\n");
  assert.deepEqual(parseShellOutputEnvelope(duplicated), {
    output: "feat/precache",
    exitCode: 0,
    durationMs: 1000,
    truncatedFilePath: undefined,
  });

  const exitOnly = "Command exited with code 7.\n\nCommand output:\ntest";
  assert.deepEqual(parseShellOutputEnvelope(exitOnly), {
    output: "test",
    exitCode: 7,
    durationMs: undefined,
    truncatedFilePath: undefined,
  });
});

test("parseShellOutputEnvelope unwraps truncated output header and extracts full output path", () => {
  const truncated = [
    "The tool's output was truncated due to being too long. You can find the full output in a file at file:///Users/dev/.gemini/antigravity-cli/brain/abc/output.txt.",
    "",
    "Here is a preview with the middle of the output truncated:",
    "Created At: 2026-11-28T02:09:22+08:00",
    "Completed At: 2026-11-28T02:09:25+08:00",
    "Command exited with code 0.",
    "",
    "Command output:",
    "line 1",
    "<truncated 5058 of 14948 bytes from the middle of the output>",
    "line 99",
  ].join("\n");

  const parsed = parseShellOutputEnvelope(truncated);
  assert.equal(
    parsed.truncatedFilePath,
    "/Users/dev/.gemini/antigravity-cli/brain/abc/output.txt",
  );
  assert.equal(parsed.durationMs, 3000);
  assert.equal(parsed.exitCode, 0);
  assert.equal(
    parsed.output,
    "line 1\n<truncated 5058 of 14948 bytes from the middle of the output>\nline 99",
  );
});

test("parseShellOutputEnvelope leaves plain shell output from other providers untouched", () => {
  const plain = "M client/model.ts\nA client/shell-output.ts\n";
  assert.deepEqual(parseShellOutputEnvelope(plain), { output: plain });
});

test("parseShellOutputEnvelope unwraps Duration header format from newer Antigravity CLI", () => {
  const raw = [
    "Duration: 6m34s",
    "Command exited with code 0.",
    "",
    "Command output:",
    "=== 0. Check active rossi procs ===",
    "ok",
  ].join("\n");
  assert.deepEqual(parseShellOutputEnvelope(raw), {
    output: "=== 0. Check active rossi procs ===\nok",
    exitCode: 0,
    durationMs: (6 * 60 + 34) * 1000,
    truncatedFilePath: undefined,
  });

  const subsec = "Duration: 450ms\nCommand exited with code 2.\n\nCommand output:\nboom";
  assert.deepEqual(parseShellOutputEnvelope(subsec), {
    output: "boom",
    exitCode: 2,
    durationMs: 450,
    truncatedFilePath: undefined,
  });

  const hours = "Duration: 1h2m3s\nCommand exited with code 0.\n\nNo output from the command.";
  assert.deepEqual(parseShellOutputEnvelope(hours), {
    output: undefined,
    exitCode: 0,
    durationMs: 3723_000,
    truncatedFilePath: undefined,
  });
});
