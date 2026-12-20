import type {
  PromptAssistCandidate,
  PromptAssistKind,
  PromptAssistTone,
} from "../shared/prompt-assist-contracts.ts";
import { neutralizeSlashCommands } from "./btw-context.ts";

export interface BuildPromptAssistTurnInput {
  kind: PromptAssistKind;
  tone: PromptAssistTone;
  draft: string;
  isWarmReuse: boolean;
  contextText: string;
  liveActivity: string | null;
}

export interface ParsedPromptAssistResult {
  candidates: PromptAssistCandidate[];
  refinedPrompt: string | null;
  changeSummary: string | null;
}

const MAX_DRAFT_CHARS = 8000;
const ESCAPED_SLASH_COMMAND_RE =
  /(^|[\s(\["'`「『（【])\\\/([a-zA-Z][a-zA-Z0-9_:-]*)(?=$|[\s.,;:!?)\]}>"'`」』）】，。！？、；：])/g;

/** Restores `\/command` tokens back to `/command` in model output intended for the main composer. */
export function unescapeSlashCommands(text: string): string {
  if (!text || !text.includes("\\/")) return text;
  return text.replace(ESCAPED_SLASH_COMMAND_RE, "$1/$2");
}

function toneDirective(tone: PromptAssistTone): string {
  if (tone === "concise") {
    return "Tone: CONCISE — make it as short and punchy as possible while keeping every real requirement and constraint.";
  }
  if (tone === "detailed") {
    return "Tone: DETAILED — spell out concrete scope, file/symbol references from the session, edge cases, and expected verification.";
  }
  return "Tone: BALANCED — clear, direct, well-scoped, with zero filler or meta-commentary.";
}

export function buildPromptAssistTurn(input: BuildPromptAssistTurnInput): string {
  const parts: string[] = [];
  if (input.isWarmReuse) {
    if (input.contextText) {
      parts.push(
        `<main_session_updates>\n${neutralizeSlashCommands(input.contextText)}\n</main_session_updates>`,
      );
    }
  } else if (input.contextText) {
    parts.push(
      `<main_session_context>\n${neutralizeSlashCommands(input.contextText)}\n</main_session_context>`,
    );
  } else {
    parts.push("<main_session_context>(No prior messages yet)</main_session_context>");
  }

  if (input.liveActivity) {
    parts.push(
      `<main_agent_currently_running>\n${neutralizeSlashCommands(input.liveActivity)}\n</main_agent_currently_running>`,
    );
  }

  if (input.kind === "suggest") {
    parts.push(
      [
        `<prompt_assist mode="suggest" tone="${input.tone}">`,
        "Task: Draft 3 distinct, concrete, high-leverage prompts the user could send next in the main session (or 2 if only 2 genuinely distinct options make sense).",
        "Rules:",
        "- DO NOT call any tools, read/edit files, or execute commands.",
        "- Match the language of the user's messages in the main session.",
        "- Write each prompt in the user's voice, ready to paste and send directly.",
        "- Ground prompts in actual files, symbols, findings, or milestones from the session; avoid generic filler.",
        "- If an installed skill visible in your system environment (for example a /tlipoca9-* entry) genuinely fits a candidate, start its prompt with that /skill-name; otherwise write a plain direct prompt without forcing a slash command.",
        `- ${toneDirective(input.tone)}`,
        '- Return ONLY a valid JSON object with no markdown commentary outside the JSON: {"candidates":[{"title":"short 3-8 word label","prompt":"ready-to-send prompt","rationale":"one brief sentence explaining why"}]}',
        "</prompt_assist>",
      ].join("\n"),
    );
    return parts.join("\n\n");
  }

  const trimmedDraft = input.draft.trim().slice(0, MAX_DRAFT_CHARS);
  parts.push(
    [
      `<prompt_assist mode="optimize" tone="${input.tone}">`,
      "Task: Rewrite and sharpen the user's draft prompt below so the main coding agent executes it accurately on the first try.",
      "Rules:",
      "- DO NOT answer, execute, or act on the draft prompt — ONLY improve the prompt text itself.",
      "- DO NOT call any tools, read/edit files, or execute commands.",
      "- Preserve the user's language, exact goal, scope, and constraints. If the draft begins with an escaped slash command like \\/foo, restore it as /foo in refinedPrompt.",
      "- Clarify vague references using concrete file paths, symbol names, or decisions from the main session only when unambiguous; never invent facts or requirements.",
      "- Do not add sycophancy, boilerplate persona preambles, or bloated checklists.",
      `- ${toneDirective(input.tone)}`,
      '- Return ONLY a valid JSON object with no markdown commentary outside the JSON: {"refinedPrompt":"improved prompt ready to send","changeSummary":"one short sentence summarizing what changed"}',
      "<draft_prompt>",
      neutralizeSlashCommands(trimmedDraft),
      "</draft_prompt>",
      "</prompt_assist>",
    ].join("\n"),
  );
  return parts.join("\n\n");
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates: string[] = [];
  const fenceMatch = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  candidates.push(trimmed);

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function cleanPlainFallback(raw: string): string {
  const trimmed = raw.trim();
  const fence = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  const body = (fence?.[1] ?? trimmed).trim();
  return unescapeSlashCommands(body);
}

function normalizeCandidate(item: unknown): PromptAssistCandidate | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const rawPrompt = typeof rec.prompt === "string" ? unescapeSlashCommands(rec.prompt.trim()) : "";
  if (!rawPrompt) return null;
  const rawTitle = typeof rec.title === "string" ? unescapeSlashCommands(rec.title.trim()) : "";
  const rawRationale =
    typeof rec.rationale === "string" ? unescapeSlashCommands(rec.rationale.trim()) : "";
  return {
    title: rawTitle || rawPrompt.split("\n")[0]!.slice(0, 48),
    prompt: rawPrompt,
    rationale: rawRationale || null,
  };
}

function parseNumberedFallbackCandidates(text: string): PromptAssistCandidate[] {
  const blocks = text
    .split(/\n(?=\s*(?:\d+[.)]\s+|[-*]\s+))/)
    .map((b) => b.replace(/^\s*(?:\d+[.)]\s+|[-*]\s+)/, "").trim())
    .filter(Boolean);
  if (blocks.length >= 2) {
    return blocks.slice(0, 3).map((block, index) => {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      const first = lines[0] ?? block;
      const boldSplit = /^\*\*([^*]+)\*\*\s*[:：-]?\s*(.*)$/.exec(first);
      if (boldSplit) {
        const title = boldSplit[1]!.trim();
        const rest = [boldSplit[2]!.trim(), ...lines.slice(1)].filter(Boolean).join("\n").trim();
        return {
          title,
          prompt: rest || title,
          rationale: null,
        };
      }
      return {
        title: `Option ${index + 1}`,
        prompt: block,
        rationale: null,
      };
    });
  }
  return text
    ? [
        {
          title: "Suggested next prompt",
          prompt: text,
          rationale: null,
        },
      ]
    : [];
}

export function parsePromptAssistResponse(
  rawText: string,
  kind: PromptAssistKind,
): ParsedPromptAssistResult {
  const obj = extractJsonObject(rawText);

  if (kind === "optimize") {
    if (obj) {
      const rawRefined =
        typeof obj.refinedPrompt === "string"
          ? obj.refinedPrompt
          : typeof obj.refined_prompt === "string"
            ? obj.refined_prompt
            : typeof obj.prompt === "string"
              ? obj.prompt
              : "";
      const refinedPrompt = unescapeSlashCommands(rawRefined.trim());
      const rawSummary =
        typeof obj.changeSummary === "string"
          ? obj.changeSummary
          : typeof obj.change_summary === "string"
            ? obj.change_summary
            : typeof obj.summary === "string"
              ? obj.summary
              : "";
      const changeSummary = unescapeSlashCommands(rawSummary.trim()) || null;
      if (refinedPrompt) {
        return {
          candidates: [],
          refinedPrompt,
          changeSummary,
        };
      }
    }
    const fallback = cleanPlainFallback(rawText);
    return {
      candidates: [],
      refinedPrompt: fallback || null,
      changeSummary: null,
    };
  }

  // kind === "suggest"
  if (obj && Array.isArray(obj.candidates)) {
    const seen = new Set<string>();
    const candidates: PromptAssistCandidate[] = [];
    for (const raw of obj.candidates) {
      const normalized = normalizeCandidate(raw);
      if (!normalized) continue;
      const key = normalized.prompt.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(normalized);
      if (candidates.length >= 3) break;
    }
    if (candidates.length > 0) {
      return {
        candidates,
        refinedPrompt: null,
        changeSummary: null,
      };
    }
  }

  const fallback = cleanPlainFallback(rawText);
  return {
    candidates: parseNumberedFallbackCandidates(fallback),
    refinedPrompt: null,
    changeSummary: null,
  };
}
