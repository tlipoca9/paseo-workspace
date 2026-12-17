import { closeSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const MAX_TRACKED_TRANSCRIPTS = 200;
const READ_CHUNK_BYTES = 256 * 1024;
const OM_TAG_MARKER = "<observational-memory>";

interface TranscriptScanState {
  offset: number;
  remainder: string;
  checkpointCount: number;
  hasOmAfterLastCheckpoint: boolean;
  lastContextTokens: number | null;
  initialized: boolean;
}

export interface AgyTranscriptScanResult {
  newCheckpoints: number;
  checkpointCount: number;
  hasUninjectedCheckpoint: boolean;
  lastContextTokens: number | null;
  initialScan: boolean;
}

export interface AgyTranscriptTracker {
  inspect(transcriptPath: string | null | undefined): AgyTranscriptScanResult;
  clear(): void;
}

const EMPTY_SCAN_RESULT: AgyTranscriptScanResult = Object.freeze({
  newCheckpoints: 0,
  checkpointCount: 0,
  hasUninjectedCheckpoint: false,
  lastContextTokens: null,
  initialScan: false,
});

function readFiniteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function processLine(
  line: string,
  state: TranscriptScanState,
): { sawCheckpoint: boolean } {
  if (
    !line.includes('"CHECKPOINT"') &&
    !line.includes('"PLANNER_RESPONSE"') &&
    !line.includes(OM_TAG_MARKER)
  ) {
    return { sawCheckpoint: false };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(line);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { sawCheckpoint: false };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { sawCheckpoint: false };
  }

  const stepType = parsed.type;
  if (stepType === "CHECKPOINT") {
    state.checkpointCount += 1;
    state.hasOmAfterLastCheckpoint = false;
    return { sawCheckpoint: true };
  }

  if (
    (stepType === "SYSTEM_MESSAGE" || stepType === "USER_INPUT") &&
    typeof parsed.content === "string" &&
    parsed.content.includes(OM_TAG_MARKER)
  ) {
    state.hasOmAfterLastCheckpoint = true;
    return { sawCheckpoint: false };
  }

  if (stepType === "PLANNER_RESPONSE") {
    const ctx =
      readFiniteNonNegative(parsed.input_tokens) +
      readFiniteNonNegative(parsed.cache_read_tokens);
    if (ctx > 0) {
      state.lastContextTokens = ctx;
    }
  }

  return { sawCheckpoint: false };
}

/**
 * Incrementally scans Antigravity's `transcript.jsonl` to detect built-in `CHECKPOINT`
 * compactions and track live context usage without re-reading earlier bytes.
 */
export function createAgyTranscriptTracker(): AgyTranscriptTracker {
  const states = new Map<string, TranscriptScanState>();

  function touchState(filePath: string): TranscriptScanState {
    const existing = states.get(filePath);
    if (existing) {
      states.delete(filePath);
      states.set(filePath, existing);
      return existing;
    }
    if (states.size >= MAX_TRACKED_TRANSCRIPTS) {
      const oldestKey = states.keys().next().value;
      if (oldestKey !== undefined) {
        states.delete(oldestKey);
      }
    }
    const created: TranscriptScanState = {
      offset: 0,
      remainder: "",
      checkpointCount: 0,
      hasOmAfterLastCheckpoint: false,
      lastContextTokens: null,
      initialized: false,
    };
    states.set(filePath, created);
    return created;
  }

  return {
    inspect(transcriptPath: string | null | undefined): AgyTranscriptScanResult {
      const trimmed = typeof transcriptPath === "string" ? transcriptPath.trim() : "";
      if (!trimmed) return EMPTY_SCAN_RESULT;

      let fileSize: number;
      try {
        const stat = statSync(trimmed);
        if (!stat.isFile()) return EMPTY_SCAN_RESULT;
        fileSize = stat.size;
      } catch {
        return EMPTY_SCAN_RESULT;
      }

      const state = touchState(trimmed);
      if (fileSize < state.offset) {
        // File was truncated or recreated.
        state.offset = 0;
        state.remainder = "";
        state.checkpointCount = 0;
        state.hasOmAfterLastCheckpoint = false;
        state.lastContextTokens = null;
        state.initialized = false;
      }

      const wasInitialized = state.initialized;
      let newCheckpoints = 0;

      if (fileSize > state.offset) {
        let fd: number | null = null;
        try {
          fd = openSync(trimmed, "r");
          const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, fileSize - state.offset));
          const decoder = new StringDecoder("utf8");
          let cursor = state.offset;
          let carry = state.remainder;

          while (cursor < fileSize) {
            const want = Math.min(buf.length, fileSize - cursor);
            const bytesRead = readSync(fd, buf, 0, want, cursor);
            if (bytesRead <= 0) break;
            cursor += bytesRead;

            const text = carry + decoder.write(buf.subarray(0, bytesRead));
            const lines = text.split("\n");
            carry = lines.pop() ?? "";
            for (const line of lines) {
              if (!line) continue;
              if (processLine(line, state).sawCheckpoint) {
                newCheckpoints += 1;
              }
            }
          }

          carry += decoder.end();
          state.offset = cursor;
          state.remainder = carry;
        } catch {
          return EMPTY_SCAN_RESULT;
        } finally {
          if (fd !== null) {
            try {
              closeSync(fd);
            } catch {
              // Ignore close errors.
            }
          }
        }
      }

      state.initialized = true;
      const initialScan = !wasInitialized;

      return {
        newCheckpoints: initialScan ? 0 : newCheckpoints,
        checkpointCount: state.checkpointCount,
        hasUninjectedCheckpoint:
          state.checkpointCount > 0 && !state.hasOmAfterLastCheckpoint,
        lastContextTokens: state.lastContextTokens,
        initialScan,
      };
    },

    clear(): void {
      states.clear();
    },
  };
}
