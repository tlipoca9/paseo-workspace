export interface ParsedShellOutput {
  output?: string;
  exitCode?: number;
  durationMs?: number;
  truncatedFilePath?: string;
}

const CREATED_AT_RE = /^Created At:[ \t]*(\d{4}-\d{2}-\d{2}T[^\n]+)(?:\n|$)/;
const COMPLETED_AT_RE = /^Completed At:[ \t]*(\d{4}-\d{2}-\d{2}T[^\n]+)(?:\n|$)/;
const DURATION_RE = /^Duration:[ \t]*([^\n]+)(?:\n|$)/;
const TRUNCATED_HEADER_RE =
  /^The tool's output was truncated due to being too long\. You can find the full output in a file at (?:file:\/\/)?([^\s\n]+)(?:\n+Here is a preview[^\n]*:\n?)?/;
const EXIT_CODE_RE = /^Command exited with code (-?\d+)\.?(?:\n+|$)/;
const COMMAND_OUTPUT_RE = /^Command output:[ \t]*(?:\n|$)/;
const NO_OUTPUT_RE = /^No output from the command\.?\s*$/;

function parseDurationHeader(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let totalMs = 0;
  let consumed = 0;
  const partRe = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)(?![a-z])/gi;
  for (const match of trimmed.matchAll(partRe)) {
    const value = Number(match[1]);
    if (!Number.isFinite(value)) return undefined;
    const unit = match[2]!.toLowerCase();
    const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
    totalMs += value * mult;
    consumed += match[0].length;
  }
  const leftover = trimmed.replace(partRe, "").trim();
  if (consumed === 0 || leftover.length > 0) return undefined;
  return Math.round(totalMs);
}

/**
 * Unwraps Antigravity `run_command` metadata envelopes (`Created At`, `Completed At`,
 * `Duration`, `Command exited with code N.`, `Command output:`, `No output from the command.`,
 * and long-output truncation headers) into structured fields and clean stdout/stderr.
 * Plain shell outputs from other providers pass through unchanged.
 */
export function parseShellOutputEnvelope(rawOutput?: string): ParsedShellOutput {
  if (!rawOutput) return {};

  let text = rawOutput.replace(/\r\n/g, "\n");
  let matchedEnvelope = false;
  let createdMs: number | undefined;
  let completedMs: number | undefined;
  let explicitDurationMs: number | undefined;
  let exitCode: number | undefined;
  let truncatedFilePath: string | undefined;

  const consumeTimestamps = () => {
    while (true) {
      const createdMatch = CREATED_AT_RE.exec(text);
      if (createdMatch) {
        matchedEnvelope = true;
        const parsed = Date.parse(createdMatch[1]!);
        if (Number.isFinite(parsed)) {
          createdMs = createdMs === undefined ? parsed : Math.min(createdMs, parsed);
        }
        text = text.slice(createdMatch[0].length);
        continue;
      }
      const completedMatch = COMPLETED_AT_RE.exec(text);
      if (completedMatch) {
        matchedEnvelope = true;
        const parsed = Date.parse(completedMatch[1]!);
        if (Number.isFinite(parsed)) {
          completedMs = completedMs === undefined ? parsed : Math.max(completedMs, parsed);
        }
        text = text.slice(completedMatch[0].length);
        continue;
      }
      const durationMatch = DURATION_RE.exec(text);
      if (durationMatch) {
        const parsed = parseDurationHeader(durationMatch[1]!);
        if (parsed !== undefined) {
          matchedEnvelope = true;
          explicitDurationMs = parsed;
          text = text.slice(durationMatch[0].length);
          continue;
        }
      }
      break;
    }
  };

  consumeTimestamps();

  const truncMatch = TRUNCATED_HEADER_RE.exec(text);
  if (truncMatch) {
    matchedEnvelope = true;
    truncatedFilePath = truncMatch[1]?.replace(/\.$/, "") || undefined;
    text = text.slice(truncMatch[0].length);
    consumeTimestamps();
  }

  const exitMatch = EXIT_CODE_RE.exec(text);
  if (exitMatch) {
    matchedEnvelope = true;
    exitCode = Number(exitMatch[1]);
    text = text.slice(exitMatch[0].length);
  }

  if (!matchedEnvelope) {
    // Only treat bare `Command output:` / `No output from the command.` when clearly an envelope.
    if (NO_OUTPUT_RE.test(text)) {
      return { output: undefined };
    }
    return { output: rawOutput };
  }

  let output: string | undefined;
  const outputMarker = COMMAND_OUTPUT_RE.exec(text);
  if (outputMarker) {
    const body = text.slice(outputMarker[0].length);
    output = body.trim().length > 0 ? body : undefined;
  } else if (NO_OUTPUT_RE.test(text)) {
    output = undefined;
  } else {
    output = text.trim().length > 0 ? text : undefined;
  }

  const durationMs =
    createdMs !== undefined && completedMs !== undefined && completedMs >= createdMs
      ? completedMs - createdMs
      : explicitDurationMs;

  return {
    output,
    exitCode,
    durationMs,
    truncatedFilePath,
  };
}
