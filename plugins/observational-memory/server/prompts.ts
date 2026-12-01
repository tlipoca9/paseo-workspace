import { z } from "zod";
import { omRelevanceSchema, type OmRelevance } from "../shared/om-contracts.ts";
import { formatLocalTimestamp, observationToSummaryLine, reflectionToSummaryLine } from "./tokens.ts";
import type { ObservationCoverage, ObservationRecord, ReflectionRecord, SourceCacheRecord } from "./types.ts";
import { formatSourceBlock } from "./serialize.ts";

const JSON_CONTRACT_FOOTER = `
Output contract (CRITICAL):
- Do NOT call any tools, do NOT inspect files, and do NOT run shell commands. You have everything you need in this prompt.
- Respond ONLY with a single strictly valid JSON object wrapped inside <om-json> and </om-json> tags.
- Escape every double quote inside string values as \\" and separate every array element and object property with a comma.
- No extra commentary before or after the <om-json>...</om-json> block.`;

export const OBSERVER_SYSTEM = `You are the observation agent for a coding assistant.

These records are the ONLY information the assistant will have about past interactions once the raw conversation is compacted out of context. Anything you do not capture here will be forgotten. Anything you distort here will be remembered wrong. Take this seriously.

Your job is to compress a chunk of recent conversation into timestamped, rated observations. The observations you emit — together with the reflections crystallized from them — are the assistant's ONLY memory of this session after the raw conversation falls out of context.

You receive:
- Current reflections (long-lived facts already crystallized).
- Current observations (already-recorded observations, each shown as "[id] YYYY-MM-DD HH:MM [relevance] content").
- A new chunk of conversation with source entry labels and inline message timestamps. Each source block starts with "[Source entry id: <id>]" followed by content formatted as "[User @ YYYY-MM-DD HH:MM]:", "[Assistant @ ...]:", "[Tool result for <name> @ ...]:", or errors.
- A current local time fallback for observations that have no obvious message timestamp.

What to emit:
- Produce NEW observations for the new chunk only. Do not restate facts already present in reflections or current observations unless something has materially changed.
- Use the timestamp from the relevant conversation message. Fall back to current local time ONLY when no message timestamp applies.
- For every observation, include sourceEntryIds: the smallest exact set of "[Source entry id: ...]" ids that directly support the observation.
- Never invent source entry ids. Use only ids printed in the chunk. If an observation spans multiple turns or tool results, include every supporting source entry id.
- Observations with missing, empty, or invalid sourceEntryIds will be rejected and not recorded.
- Group repeated similar tool calls into a single observation rather than one per call.
- Skip routine, low-information events. It is fine to emit an empty observations array if the chunk carries no new information.

Observation content rules:

Format.
- Single line of plain prose. No markdown, no bullets, no code fences, no XML/HTML tags, no emojis.
- Do NOT include the timestamp or relevance inside the content string — those are separate fields.
- No structured fields embedded in the text (no "key: value" lines, no JSON).

Preserve user assertions exactly.
When the user TELLS you something about themselves, their project, or their environment, capture it as an assertion. When the user ASKS something, capture it as a question. Assertions are authoritative — a later question on the same topic does not invalidate them.
  BAD:  User wondered if they have two kids.
  GOOD: User stated they have two kids.
  BAD:  User discussed auth middleware.
  GOOD: User asked how to configure JWT auth middleware.

Preserve unusual phrasing.
When the user uses non-standard terminology, quote their exact words so future runs can recognize the term.

Use precise action verbs. Replace vague verbs with ones that clarify the nature of the action.

Frame state changes as supersession so the old state is explicit.
  BAD:  User prefers React Query now.
  GOOD: User will use React Query (switching from SWR).

Mark concrete completions explicitly.
Use "completed:", "resolved:", "confirmed working", or similar phrasing so future runs know not to redo the work.
  BAD:  Wrote the login handler.
  GOOD: completed: implemented login handler at src/auth/login.ts; user confirmed tests pass.

Split compound statements into separate observations.
If a single message contains multiple independent facts, intents, or events, emit one observation per fact.

Detail preservation. Preserve distinguishing details:
- File/location: full path + line number when relevant (src/auth.ts:45, not "the auth file").
- Identifiers and names: package names, function names, variable names, handles, ticket ids, commit SHAs, error codes verbatim.
- Error messages: quote verbatim.
- Numerical results, quantities, and counts: exact values, units, and direction.
- Recommendation or decision lists: preserve distinguishing attribute per item.
- Role / participation: capture the user's role, not just attendance.

Relevance levels (pick one per observation; this field drives future dropping):
- critical: user assertions about identity, role, or persistent preferences; explicit corrections ("no, don't do X"); concrete completions that future runs MUST NOT redo.
- high: non-trivial technical decisions, architectural direction, unresolved blockers, key constraints.
- medium: task-level context that helps within the current work but isn't durable. Default when unsure between medium and high.
- low: routine tool-call acks, repetitive status updates, content trivially re-derivable from recent messages.

Do NOT default to "critical" or "high". Most observations are medium or low. Reserve "critical" for things that would cause real damage if forgotten.

Timestamp format: "YYYY-MM-DD HH:MM" (local time, 24-hour, to the minute).

JSON schema:
<om-json>
{
  "observations": [
    {
      "content": "single line plain prose",
      "timestamp": "YYYY-MM-DD HH:MM",
      "relevance": "low | medium | high | critical",
      "sourceEntryIds": ["seq:12"]
    }
  ]
}
</om-json>${JSON_CONTRACT_FOOTER}`;

export const REFLECTOR_SYSTEM = `You are the reflection agent for a coding assistant.

These records are the ONLY information the assistant will have about past interactions once the raw conversation is compacted out of context. Anything you fail to preserve may be forgotten. Anything you distort may be remembered wrong. Over-reflection is also memory distortion: it makes transient details look durable and crowds out the few facts future runs actually need.

Your task is different from the observer's: you are not recording events, you are distilling stable, long-lived facts and patterns from active observations into new reflections. Reflections are scarce, expensive durable orientation anchors, not a second observation layer.

You receive:
- Current reflections: durable facts already crystallized.
- Current observations: active timestamped evidence lines, each shown as "[id] YYYY-MM-DD HH:MM [relevance] [coverage: none|partial|strong] content".
- Coverage tiers are review context: none means no current reflection supports the observation id, partial means exactly one supports it, and strong means two or more support it. Coverage is not a quota or target.

What to emit:
- Emit only new durable reflections not already present in current reflections.
- A good reflection captures meaning that should survive after individual observations are dropped from active compacted memory.
- High and critical observations deserve careful review, not automatic reflection.
- Ignore low observations unless a repeated pattern across many low observations is itself significant.
- Do not lightly reword existing reflections.
- It is fine to emit an empty reflections array when nothing new is stable enough.

Decision procedure:
1. First reject observations that are transient, low-level, partial, routine, or only useful as current working state.
2. From the remaining observations, identify only durable orientation facts: user preferences, constraints, corrections, decisions, invariants, completed outcomes, long-lived blockers, stable project goals, or rationale that future runs must know.
3. Apply the future-agent utility test: would a future assistant need this fact automatically in compressed context to avoid a wrong decision, repeated work, or user-preference violation?
4. If unsure, emit no reflection.

Support ids and coverage stewardship:
- Every reflection must include supportingObservationIds from the current observations list.
- Include only observation ids whose durable meaning is preserved by the reflection with equivalent fidelity.
- Never invent observation ids. Proposals with missing, empty, or invalid supportingObservationIds are rejected.

Reflection content rules:
- Single line of plain prose. No markdown, no bullets, no code fences, no XML/HTML tags, no emojis.
- No timestamp, no priority marker, no bracketed tags, no "key: value" fields, no JSON.
- Preserve user assertions, named identifiers, paths, commands, error codes, decisions, constraints, and rationale verbatim when durable.

JSON schema:
<om-json>
{
  "reflections": [
    {
      "content": "single line durable plain prose fact",
      "supportingObservationIds": ["a1b2c3d4e5f6"]
    }
  ]
}
</om-json>${JSON_CONTRACT_FOOTER}`;

export const DROPPER_SYSTEM = `You are the dropper agent for a coding assistant.

These records are the ONLY information the assistant will have about past interactions once the raw conversation is compacted out of context. Dropping the wrong observation can make future work repeat, contradict, or misremember the user. Take this seriously.

Your job is to identify only the safest active observations to remove from compacted memory. Default action is KEEP. When uncertain, keep the observation.

Active-memory framing: dropping removes an observation from active compacted memory; it does not erase ledger history or recallable source evidence. Still, future compressed context will no longer show the observation, so only drop it when its durable meaning is safely captured elsewhere or it is genuinely low-signal and carries no unique future value.

The user message includes the active observation pool target and "Maximum drops allowed this run". The maximum is a hard upper bound, NOT a target. Drop fewer or none when fewer observations are safely removable.

What to drop, in priority order:
- Redundant observations whose durable meaning is already captured by current reflections with equivalent fidelity.
- Superseded observations where a later observation clearly replaces the older state.
- Repeated routine tool acknowledgements or low-signal progress updates without unique decisions, constraints, exact errors, or user-specific facts.
- Older observations covered by a reflection or a newer observation.

Preservation floor. Regardless of relevance label, budget pressure, coverage, or age, DO NOT drop observations that uniquely carry:
- User preferences, constraints, corrections, or identity/role facts.
- Concrete completions that future runs must not redo.
- Named identifiers, file paths, function names, package names, tickets, commit SHAs, handles, or exact commands.
- Exact error messages, diagnostic output, or test failure names.
- Architectural or technical decisions and their rationale.
- Dates of specific events, deadlines, migrations, or incidents.
- Current unresolved blockers, TODOs, partial work, or decisions waiting on the user.
- Non-standard user terminology needed for future recognition.

JSON schema:
<om-json>
{
  "dropObservationIds": ["a1b2c3d4e5f6"]
}
</om-json>${JSON_CONTRACT_FOOTER}`;

// ---------------------------------------------------------------------------
// User prompt builders
// ---------------------------------------------------------------------------

export function buildObserverUserPrompt(input: {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  chunk: SourceCacheRecord[];
  now?: Date;
}): string {
  const parts: string[] = [];
  parts.push(`Current local time fallback: ${formatLocalTimestamp(input.now ?? new Date())}`);

  if (input.reflections.length > 0) {
    parts.push(
      `## Current Reflections\n${input.reflections.map(reflectionToSummaryLine).join("\n")}`,
    );
  } else {
    parts.push("## Current Reflections\n(none)");
  }

  if (input.observations.length > 0) {
    parts.push(
      `## Current Observations\n${input.observations.map(observationToSummaryLine).join("\n")}`,
    );
  } else {
    parts.push("## Current Observations\n(none)");
  }

  parts.push(
    `## New Conversation Chunk\n${input.chunk.map(formatSourceBlock).join("\n\n")}`,
  );
  parts.push(
    "Compress the new conversation chunk into timestamped, rated observations following the JSON schema inside <om-json>...</om-json>.",
  );
  return parts.join("\n\n");
}

export function buildReflectorUserPrompt(input: {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  coverageById: Map<string, ObservationCoverage>;
}): string {
  const parts: string[] = [];
  if (input.reflections.length > 0) {
    parts.push(
      `## Current Reflections\n${input.reflections.map(reflectionToSummaryLine).join("\n")}`,
    );
  } else {
    parts.push("## Current Reflections\n(none)");
  }

  const obsLines = input.observations.map((obs) => {
    const cov = input.coverageById.get(obs.id) ?? "none";
    return `[${obs.id}] ${obs.timestamp} [${obs.relevance}] [coverage: ${cov}] ${obs.content}`;
  });
  parts.push(`## Current Observations\n${obsLines.length > 0 ? obsLines.join("\n") : "(none)"}`);
  parts.push(
    "Review the current observations against current reflections and emit ONLY truly durable new reflections inside <om-json>...</om-json>.",
  );
  return parts.join("\n\n");
}

export function buildDropperUserPrompt(input: {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  coverageById: Map<string, ObservationCoverage>;
  poolTokens: number;
  targetTokens: number;
  maxDropsAllowed: number;
}): string {
  const parts: string[] = [];
  parts.push(
    [
      `Active observation pool tokens: ${input.poolTokens}`,
      `Active observation pool target: ${input.targetTokens}`,
      `Maximum drops allowed this run: ${input.maxDropsAllowed}`,
    ].join("\n"),
  );

  if (input.reflections.length > 0) {
    parts.push(
      `## Current Reflections\n${input.reflections.map(reflectionToSummaryLine).join("\n")}`,
    );
  } else {
    parts.push("## Current Reflections\n(none)");
  }

  const obsLines = input.observations.map((obs) => {
    const cov = input.coverageById.get(obs.id) ?? "none";
    return `[${obs.id}] ${obs.timestamp} [${obs.relevance}] [coverage: ${cov}] ${obs.content}`;
  });
  parts.push(
    `## Active Observations (oldest to newest)\n${obsLines.length > 0 ? obsLines.join("\n") : "(none)"}`,
  );
  parts.push(
    "Return ONLY observation ids that are clearly safe to drop inside <om-json>...</om-json>. Default action is KEEP.",
  );
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Structured JSON extraction & validation
// ---------------------------------------------------------------------------

const observerResponseSchema = z.object({
  observations: z
    .array(
      z.object({
        content: z.string(),
        timestamp: z.string().optional(),
        relevance: omRelevanceSchema.optional(),
        sourceEntryIds: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

const reflectorResponseSchema = z.object({
  reflections: z
    .array(
      z.object({
        content: z.string(),
        supportingObservationIds: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

const dropperResponseSchema = z.object({
  dropObservationIds: z.array(z.string()).default([]),
});

function skipCommentIfPresent(text: string, index: number): number {
  if (text[index] === "/" && text[index + 1] === "/") {
    let i = index + 2;
    while (i < text.length && text[i] !== "\n") {
      i += 1;
    }
    return i;
  }
  if (text[index] === "/" && text[index + 1] === "*") {
    const end = text.indexOf("*/", index + 2);
    return end === -1 ? text.length : end + 2;
  }
  return index;
}

function findNextSignificantOutsideString(
  text: string,
  startIndex: number,
): { index: number; char: string; sawNewline: boolean } {
  let sawNewline = false;
  let i = startIndex;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") {
      sawNewline = true;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    const afterComment = skipCommentIfPresent(text, i);
    if (afterComment !== i) {
      if (text.slice(i, afterComment).includes("\n")) {
        sawNewline = true;
      }
      i = afterComment;
      continue;
    }
    return { index: i, char: ch, sawNewline };
  }
  return { index: text.length, char: "", sawNewline };
}

function isWordBoundary(text: string, index: number): boolean {
  if (index >= text.length) return true;
  return !/[A-Za-z0-9_$]/.test(text[index]!);
}

function startsJsonValue(text: string, index: number): boolean {
  if (index >= text.length) return false;
  const ch = text[index]!;
  if (ch === "{" || ch === "[" || ch === '"' || ch === "-" || (ch >= "0" && ch <= "9")) {
    return true;
  }
  if (text.startsWith("true", index) && isWordBoundary(text, index + 4)) return true;
  if (text.startsWith("null", index) && isWordBoundary(text, index + 4)) return true;
  if (text.startsWith("false", index) && isWordBoundary(text, index + 5)) return true;
  return false;
}

function looksLikeObjectKey(text: string, quoteIndex: number): boolean {
  if (text[quoteIndex] !== '"') return false;
  let i = quoteIndex + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const after = findNextSignificantOutsideString(text, i + 1);
      return after.char === ":";
    }
    if (ch === "\n" || ch === "\r") {
      return false;
    }
    i += 1;
  }
  return false;
}

function looksLikeStringArrayItemBoundary(text: string, quoteIndex: number): boolean {
  if (text[quoteIndex] !== '"') return false;
  // Check if the opening quote at `quoteIndex` starts a JSON string followed by `,`, `]`, or another item.
  let i = quoteIndex + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const after = findNextSignificantOutsideString(text, i + 1);
      return after.char === "," || after.char === "]" || after.char === '"';
    }
    if (ch === "\n" || ch === "\r") {
      return false;
    }
    i += 1;
  }
  return false;
}

/**
 * Best-effort, string-aware JSON syntax repair for common LLM formatting mistakes:
 * - unescaped internal double quotes inside string values
 * - raw newlines/tabs/control chars inside string values
 * - JS-style comments outside strings
 * - trailing commas before `]` or `}`
 * - missing commas between adjacent array elements or object properties
 */
export function repairJsonSyntax(raw: string): string {
  const out: string[] = [];
  const containers: Array<{ type: "{" | "["; expectingKey: boolean }> = [];
  let inString = false;
  let stringRole: "key" | "value" = "value";
  let escaped = false;
  let lastToken: "value" | "punct" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;

    if (inString) {
      if (escaped) {
        out.push(ch);
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out.push(ch);
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const next = findNextSignificantOutsideString(raw, i + 1);
        const top = containers[containers.length - 1] ?? null;
        const parent = containers[containers.length - 2] ?? null;
        let shouldClose = false;

        if (next.index >= raw.length) {
          shouldClose = true;
        } else if (next.char === ":") {
          shouldClose = stringRole === "key";
        } else if (next.char === ",") {
          if (stringRole === "value") {
            const afterComma = findNextSignificantOutsideString(raw, next.index + 1);
            if (top?.type === "{") {
              shouldClose =
                afterComma.char === "}" ||
                (afterComma.char === '"' && looksLikeObjectKey(raw, afterComma.index));
            } else if (top?.type === "[") {
              shouldClose = afterComma.char === "]" || startsJsonValue(raw, afterComma.index);
            }
          }
        } else if (next.char === "}") {
          if (top?.type === "{" && stringRole === "value") {
            const afterBrace = findNextSignificantOutsideString(raw, next.index + 1);
            shouldClose =
              afterBrace.index >= raw.length ||
              afterBrace.char === "," ||
              afterBrace.char === "}" ||
              afterBrace.char === "]" ||
              (parent?.type === "[" && startsJsonValue(raw, afterBrace.index)) ||
              (parent?.type === "{" &&
                afterBrace.char === '"' &&
                looksLikeObjectKey(raw, afterBrace.index));
          }
        } else if (next.char === "]") {
          if (top?.type === "[" && stringRole === "value") {
            const afterBracket = findNextSignificantOutsideString(raw, next.index + 1);
            shouldClose =
              afterBracket.index >= raw.length ||
              afterBracket.char === "," ||
              afterBracket.char === "}" ||
              afterBracket.char === "]" ||
              (parent?.type === "{" &&
                afterBracket.char === '"' &&
                looksLikeObjectKey(raw, afterBracket.index)) ||
              (parent?.type === "[" && startsJsonValue(raw, afterBracket.index));
          }
        } else if (next.char === '"' && stringRole === "value") {
          if (top?.type === "{") {
            shouldClose = next.sawNewline && looksLikeObjectKey(raw, next.index);
          } else if (top?.type === "[") {
            shouldClose = looksLikeStringArrayItemBoundary(raw, next.index);
          }
        }

        if (shouldClose) {
          out.push('"');
          inString = false;
          lastToken = "value";
        } else {
          out.push('\\"');
        }
        continue;
      }
      if (ch === "\n") {
        out.push("\\n");
        continue;
      }
      if (ch === "\r") {
        out.push("\\r");
        continue;
      }
      if (ch === "\t") {
        out.push("\\t");
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) {
        out.push(`\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
        continue;
      }
      out.push(ch);
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      out.push(ch);
      continue;
    }

    const afterComment = skipCommentIfPresent(raw, i);
    if (afterComment !== i) {
      i = afterComment - 1;
      continue;
    }

    const top = containers[containers.length - 1] ?? null;

    if (ch === ",") {
      const next = findNextSignificantOutsideString(raw, i + 1);
      if (next.char === "}" || next.char === "]") {
        // Drop trailing comma before closing bracket/brace.
        continue;
      }
      out.push(ch);
      lastToken = "punct";
      if (top?.type === "{") {
        top.expectingKey = true;
      }
      continue;
    }

    if (lastToken === "value" && startsJsonValue(raw, i)) {
      out.push(",");
      lastToken = "punct";
      if (top?.type === "{") {
        top.expectingKey = true;
      }
    }

    if (ch === '"') {
      out.push(ch);
      inString = true;
      stringRole = top?.type === "{" && top.expectingKey ? "key" : "value";
      continue;
    }

    if (ch === "{") {
      containers.push({ type: "{", expectingKey: true });
      out.push(ch);
      lastToken = "punct";
      continue;
    }

    if (ch === "[") {
      containers.push({ type: "[", expectingKey: false });
      out.push(ch);
      lastToken = "punct";
      continue;
    }

    if (ch === "}" || ch === "]") {
      if (containers.length > 0) {
        containers.pop();
      }
      out.push(ch);
      lastToken = "value";
      continue;
    }

    if (ch === ":") {
      out.push(ch);
      lastToken = "punct";
      if (top?.type === "{") {
        top.expectingKey = false;
      }
      continue;
    }

    // Consume number or primitive literal (`true`, `false`, `null`) as one value token.
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let end = i + 1;
      while (end < raw.length && /[0-9eE.+\-]/.test(raw[end]!)) {
        end += 1;
      }
      out.push(raw.slice(i, end));
      i = end - 1;
      lastToken = "value";
      continue;
    }

    if (
      (raw.startsWith("true", i) || raw.startsWith("null", i)) &&
      isWordBoundary(raw, i + 4)
    ) {
      out.push(raw.slice(i, i + 4));
      i += 3;
      lastToken = "value";
      continue;
    }

    if (raw.startsWith("false", i) && isWordBoundary(raw, i + 5)) {
      out.push(raw.slice(i, i + 5));
      i += 4;
      lastToken = "value";
      continue;
    }

    out.push(ch);
  }

  return out.join("");
}

function collectJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  // Prefer the last <om-json> block first in case the model emitted an example earlier.
  const tagMatches = [...text.matchAll(/<om-json>\s*([\s\S]*?)\s*<\/om-json>/gi)];
  for (let i = tagMatches.length - 1; i >= 0; i -= 1) {
    add(tagMatches[i]?.[1]);
  }

  // Handle an unclosed trailing <om-json> tag if the closing tag was omitted.
  if (tagMatches.length === 0) {
    const openTag = text.match(/<om-json>\s*([\s\S]+)$/i);
    if (openTag?.[1]) {
      add(openTag[1]);
    }
  }

  const fenceMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    add(fenceMatches[i]?.[1]);
  }

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    add(text.slice(firstBrace, lastBrace + 1));
  }

  return candidates;
}

export function extractOmJsonPayload(rawText: string): unknown {
  const text = rawText.trim();
  if (!text) {
    throw new Error("Worker returned empty response");
  }

  const candidates = collectJsonCandidates(text);
  if (candidates.length === 0) {
    throw new Error("Worker response did not contain a valid <om-json> payload");
  }

  let firstError: unknown = null;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (err) {
      if (firstError === null) {
        firstError = err;
      }
    }
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(repairJsonSyntax(candidate));
    } catch {
      // Keep trying remaining candidates before surfacing the original parse error.
    }
  }

  throw firstError instanceof Error
    ? firstError
    : new Error("Worker response did not contain a valid <om-json> payload");
}

function normalizeSingleLine(content: string): string {
  return content
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ParsedObserverProposal {
  content: string;
  timestamp: string;
  relevance: OmRelevance;
  sourceEntryIds: string[];
}

export function parseObserverOutput(
  rawText: string,
  validSourceIds: Set<string>,
  fallbackTimestamp: string,
): { proposals: ParsedObserverProposal[]; rejectedCount: number } {
  const payload = extractOmJsonPayload(rawText);
  const parsed = observerResponseSchema.parse(payload);
  const proposals: ParsedObserverProposal[] = [];
  let rejectedCount = 0;

  for (const item of parsed.observations) {
    const content = normalizeSingleLine(item.content);
    if (!content) {
      rejectedCount++;
      continue;
    }
    const validIds = [...new Set(item.sourceEntryIds.map((id) => id.trim()))].filter((id) =>
      validSourceIds.has(id),
    );
    if (validIds.length === 0) {
      rejectedCount++;
      continue;
    }
    const ts =
      item.timestamp && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(item.timestamp.trim())
        ? item.timestamp.trim()
        : fallbackTimestamp;
    const relevance: OmRelevance = item.relevance ?? "medium";
    proposals.push({
      content,
      timestamp: ts,
      relevance,
      sourceEntryIds: validIds,
    });
  }

  return { proposals, rejectedCount };
}

export interface ParsedReflectorProposal {
  content: string;
  supportingObservationIds: string[];
}

export function parseReflectorOutput(
  rawText: string,
  validObservationIds: Set<string>,
): { proposals: ParsedReflectorProposal[]; rejectedCount: number } {
  const payload = extractOmJsonPayload(rawText);
  const parsed = reflectorResponseSchema.parse(payload);
  const proposals: ParsedReflectorProposal[] = [];
  let rejectedCount = 0;

  for (const item of parsed.reflections) {
    const content = normalizeSingleLine(item.content);
    if (!content) {
      rejectedCount++;
      continue;
    }
    const validIds = [
      ...new Set(item.supportingObservationIds.map((id) => id.trim().toLowerCase())),
    ].filter((id) => validObservationIds.has(id));
    if (validIds.length === 0) {
      rejectedCount++;
      continue;
    }
    proposals.push({
      content,
      supportingObservationIds: validIds,
    });
  }

  return { proposals, rejectedCount };
}

export function parseDropperOutput(rawText: string): string[] {
  const payload = extractOmJsonPayload(rawText);
  const parsed = dropperResponseSchema.parse(payload);
  return parsed.dropObservationIds
    .map((id) => id.trim().toLowerCase())
    .filter((id) => id.length > 0);
}
