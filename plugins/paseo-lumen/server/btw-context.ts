import type { BtwHistoryEntry, BtwMode } from "../shared/btw-contracts.ts";
import { parseShellOutputEnvelope } from "../shared/shell-output.ts";

export interface TimelineEntryLike {
  seq?: number;
  seqStart?: number;
  seqEnd?: number;
  item: {
    type: string;
    [key: string]: unknown;
  };
}

export interface MainAgentSummary {
  id: string;
  title?: string | null;
  provider?: string | null;
  model?: string | null;
  cwd?: string | null;
  status?: string | null;
}

export interface ExtractedContext {
  contextText: string;
  liveActivity: string | null;
  lastSeq: number;
}

export type BtwExecutionPolicy = "chat-only" | "read-only" | "execute";

const MAX_USER_CHARS = 1200;
const MAX_ASSISTANT_CHARS = 1500;
const MAX_TOOL_OUTPUT_CHARS = 260;
const MAX_TOTAL_CHARS = 12000;
const MAX_READ_TOOLS_PER_TURN = 6;
const MAX_BTW_HISTORY_TURNS = 10;
const MAX_BTW_HISTORY_CHARS = 8000;

const UNIX_ROOT_DIRS = new Set([
  "bin",
  "boot",
  "dev",
  "etc",
  "home",
  "lib",
  "lib64",
  "media",
  "mnt",
  "opt",
  "proc",
  "root",
  "run",
  "sbin",
  "srv",
  "sys",
  "tmp",
  "usr",
  "var",
  "volumes",
]);

/**
 * Harness control slash commands that must never activate inside a `/btw` side
 * question even when referenced in prose (e.g. "主会话的 /goal 现在什么进展").
 */
const BTW_CONTROL_SLASH_COMMANDS = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "teamwork",
  "boost",
  "btw",
]);

const STANDALONE_SLASH_COMMAND_RE =
  /(^|[\s(\["'`「『（【])\/([a-zA-Z][a-zA-Z0-9_:-]*)(?=$|[\s.,;:!?)\]}>"'`」』）】，。！？、；：])/g;

/**
 * Neutralizes standalone slash-command tokens (e.g. `/goal`, `/plan`, `/compact`,
 * `/implement-spec`) inside injected context so providers like Antigravity (`agy`,
 * which scans prompts for `(^|\s)(/[^\s]+)`) do not execute historical commands
 * from the main session or prior `/btw` history.
 *
 * Preserves multi-segment paths (`/Users/...`, `/v1/sandboxes`), URLs, ratios
 * (`httpbin/1c1g`), XML closing tags (`</main_session_context>`), and common
 * Unix root directories (`/tmp`, `/etc`).
 */
export function neutralizeSlashCommands(text: string): string {
  if (!text || !text.includes("/")) return text;
  return text.replace(STANDALONE_SLASH_COMMAND_RE, (match, prefix: string, name: string) => {
    if (UNIX_ROOT_DIRS.has(name.toLowerCase())) return match;
    return `${prefix}\\/${name}`;
  });
}

/**
 * Neutralizes harness-hijacking slash commands (such as `/goal`, `/compact`,
 * `/schedule`) in a `/btw` side question so mentioning them in prose never
 * activates an autonomous Stop-hook loop on the side session.
 */
export function neutralizeBtwControlSlashCommands(text: string): string {
  if (!text || !text.includes("/")) return text;
  return text.replace(STANDALONE_SLASH_COMMAND_RE, (match, prefix: string, name: string) => {
    if (!BTW_CONTROL_SLASH_COMMANDS.has(name.toLowerCase())) return match;
    return `${prefix}\\/${name}`;
  });
}

function getTimelineEntrySeq(entry: TimelineEntryLike): number {
  if (typeof entry.seqEnd === "number") return entry.seqEnd;
  if (typeof entry.seq === "number") return entry.seq;
  if (typeof entry.seqStart === "number") return entry.seqStart;
  return -1;
}

function clip(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Normalizes legacy mode names (`fast`, `inspect`) onto the native mode vocabulary. */
export function normalizeBtwMode(mode?: string | null): string {
  const clean = (mode ?? "").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (lower === "fast") return "chat-only";
  if (lower === "inspect") return "plan";
  return clean;
}

/** Classifies a resolved mode id into its tool/command execution policy. */
export function classifyBtwModePolicy(mode: BtwMode): BtwExecutionPolicy {
  const lower = normalizeBtwMode(mode).toLowerCase();
  if (lower === "chat-only" || lower === "ask") return "chat-only";
  if (lower === "plan" || lower === "read-only" || lower === "readonly") return "read-only";
  return "execute";
}

/** Formats a tool_call item into a concise, high-signal 1-2 line context digest. */
export function summarizeToolCallForContext(item: Record<string, unknown>): string {
  const name = asString(item.name) ?? "tool";
  const status = asString(item.status) ?? "completed";
  const error = asString(item.error);
  const detail = asRecord(item.detail) ?? {};
  const detailType = asString(detail.type)?.toLowerCase() ?? "";
  const statusTag = status === "running" ? " (running)" : status === "failed" ? " (failed)" : "";

  if (detailType === "shell") {
    const cmd = (asString(detail.command) ?? "").split("\n")[0]?.trim() ?? "command";
    const parsed = parseShellOutputEnvelope(asString(detail.output));
    const resolvedExitCode = typeof detail.exitCode === "number" ? detail.exitCode : parsed.exitCode;
    const exitCode = typeof resolvedExitCode === "number" ? ` exit=${resolvedExitCode}` : "";
    const out = parsed.output;
    const tail =
      status === "failed" || (typeof resolvedExitCode === "number" && resolvedExitCode !== 0)
        ? out
          ? ` | output: ${clip(out.split("\n").slice(-5).join(" / "), MAX_TOOL_OUTPUT_CHARS)}`
          : ""
        : "";
    return `[Tool Shell${statusTag}${exitCode}] $ ${clip(cmd, 140)}${tail}`;
  }

  if (detailType === "read") {
    const fp = asString(detail.filePath) ?? "file";
    const offset = typeof detail.offset === "number" ? `:${detail.offset}` : "";
    return `[Tool Read${statusTag}] ${fp}${offset}`;
  }

  if (detailType === "edit") {
    const fp = asString(detail.filePath) ?? "file";
    const diff = asString(detail.unifiedDiff);
    if (diff) {
      let added = 0;
      let removed = 0;
      for (const line of diff.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
        else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
      }
      return `[Tool Edit${statusTag}] ${fp} (+${added}/-${removed})`;
    }
    return `[Tool Edit${statusTag}] ${fp}`;
  }

  if (detailType === "write") {
    const fp = asString(detail.filePath) ?? "file";
    return `[Tool Write${statusTag}] ${fp}`;
  }

  if (detailType === "search") {
    const toolName = asString(detail.toolName) ?? "search";
    const query = asString(detail.query) ?? "";
    const files = Array.isArray(detail.filePaths) ? detail.filePaths.slice(0, 5).join(", ") : "";
    const counts = typeof detail.numFiles === "number" ? ` (${detail.numFiles} files)` : "";
    return `[Tool ${toolName}${statusTag}] "${clip(query, 100)}"${counts}${files ? ` -> ${files}` : ""}`;
  }

  if (detailType === "fetch") {
    const url = asString(detail.url) ?? "";
    const code = typeof detail.code === "number" ? ` (${detail.code})` : "";
    return `[Tool Fetch${statusTag}] ${clip(url, 120)}${code}`;
  }

  if (detailType === "sub_agent") {
    const desc = asString(detail.description) ?? asString(detail.subAgentType) ?? "subagent";
    return `[Tool Subagent${statusTag}] ${clip(desc, 120)}`;
  }

  if (detailType === "plain_text") {
    const label = asString(detail.label) ?? name;
    const text = asString(detail.text);
    return `[Tool ${label}${statusTag}] ${text ? clip(text, 140) : ""}`.trim();
  }

  const errPart = error ? ` | error: ${clip(error, 160)}` : "";
  const inputRec = asRecord(detail.input);
  const providerId = asString(inputRec?.providerIdentifier);
  const mcpToolName = asString(inputRec?.toolName);
  if (providerId && mcpToolName) {
    return `[Tool ${providerId}:${mcpToolName}${statusTag}]${errPart}`;
  }
  const metaTitle = asString(asRecord(item.metadata)?.title)?.trim();
  const displayName = name.toLowerCase() === "other" && metaTitle ? clip(metaTitle, 100) : name;
  return `[Tool ${displayName}${statusTag}]${errPart}`;
}

function isLowSignalReadTool(item: Record<string, unknown>): boolean {
  if (asString(item.status) === "failed" || asString(item.status) === "running") return false;
  const detail = asRecord(item.detail);
  const detailType = asString(detail?.type)?.toLowerCase() ?? "";
  return detailType === "read" || detailType === "search";
}

/**
 * Extracts a structured, token-budgeted context digest from the main agent's
 * timeline, preserving user prompts, assistant answers, tool digests, errors,
 * and any currently running activity while capping repetitive read noise.
 */
export function extractMainSessionContext(input: {
  entries: readonly TimelineEntryLike[];
  mainAgent?: MainAgentSummary;
  afterSeq?: number;
  maxTurns?: number;
}): ExtractedContext {
  const afterSeq = input.afterSeq ?? -1;
  const maxTurns = Math.max(2, input.maxTurns ?? 10);

  let lastSeq = afterSeq;
  const filtered: TimelineEntryLike[] = [];
  for (const entry of input.entries) {
    const seq = getTimelineEntrySeq(entry);
    if (seq > lastSeq) lastSeq = seq;
    if (afterSeq >= 0 && seq >= 0 && seq <= afterSeq) continue;
    filtered.push(entry);
  }

  const turns: string[][] = [];
  let currentTurn: string[] = [];
  let readCountInTurn = 0;
  let suppressedReadsInTurn = 0;
  let liveActivity: string | null = null;

  const flushSuppressedReads = () => {
    if (suppressedReadsInTurn > 0) {
      currentTurn.push(`[… ${suppressedReadsInTurn} more file reads/searches omitted]`);
      suppressedReadsInTurn = 0;
    }
  };

  for (const entry of filtered) {
    const item = entry.item;
    if (item.type === "user_message") {
      flushSuppressedReads();
      if (currentTurn.length > 0) turns.push(currentTurn);
      currentTurn = [`User: ${clip(asString(item.text) ?? "", MAX_USER_CHARS)}`];
      readCountInTurn = 0;
      continue;
    }
    if (item.type === "assistant_message") {
      const text = asString(item.text);
      if (text) {
        flushSuppressedReads();
        currentTurn.push(`Assistant: ${clip(text, MAX_ASSISTANT_CHARS)}`);
      }
      continue;
    }
    if (item.type === "tool_call") {
      const summary = summarizeToolCallForContext(item);
      if (asString(item.status) === "running") {
        liveActivity = summary;
      }
      if (isLowSignalReadTool(item)) {
        readCountInTurn += 1;
        if (readCountInTurn > MAX_READ_TOOLS_PER_TURN) {
          suppressedReadsInTurn += 1;
          continue;
        }
      }
      currentTurn.push(summary);
      continue;
    }
    if (item.type === "error") {
      const msg = asString(item.message);
      if (msg) {
        flushSuppressedReads();
        currentTurn.push(`[Error] ${clip(msg, 240)}`);
      }
      continue;
    }
  }
  flushSuppressedReads();
  if (currentTurn.length > 0) turns.push(currentTurn);

  const recentTurns = turns.slice(-maxTurns);
  const kept: string[] = [];
  let totalChars = 0;

  for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
    const block = recentTurns[i]!.join("\n");
    if (totalChars + block.length > MAX_TOTAL_CHARS && kept.length > 0) break;
    kept.unshift(block);
    totalChars += block.length;
  }

  const headerLines: string[] = [];
  if (input.mainAgent && afterSeq < 0) {
    const meta: string[] = [];
    if (input.mainAgent.title) meta.push(`Session: ${input.mainAgent.title}`);
    if (input.mainAgent.provider) {
      meta.push(
        `Main agent: ${input.mainAgent.provider}${input.mainAgent.model ? `/${input.mainAgent.model}` : ""}`,
      );
    }
    if (input.mainAgent.cwd) meta.push(`Workspace: ${input.mainAgent.cwd}`);
    if (input.mainAgent.status) meta.push(`Main status: ${input.mainAgent.status}`);
    if (meta.length > 0) headerLines.push(meta.join(" | "));
  }

  const sections: string[] = [];
  if (headerLines.length > 0) sections.push(headerLines.join("\n"));
  if (kept.length > 0) sections.push(kept.join("\n\n---\n\n"));

  return {
    contextText: sections.join("\n\n"),
    liveActivity,
    lastSeq,
  };
}

/** Formats prior `/btw` Q&A turns so a recreated background thread keeps full continuity. */
export function formatBtwConversationHistory(
  priorTurns?: readonly BtwHistoryEntry[],
): string {
  if (!priorTurns || priorTurns.length === 0) return "";
  const valid = priorTurns
    .filter((t) => t.question.trim().length > 0 && t.answer.trim().length > 0)
    .slice(-MAX_BTW_HISTORY_TURNS);
  if (valid.length === 0) return "";

  const blocks: string[] = [];
  let total = 0;
  for (let i = valid.length - 1; i >= 0; i -= 1) {
    const turn = valid[i]!;
    const block = `User: ${clip(turn.question, 1000)}\nAssistant: ${clip(turn.answer, 1800)}`;
    if (total + block.length > MAX_BTW_HISTORY_CHARS && blocks.length > 0) break;
    blocks.unshift(block);
    total += block.length;
  }
  return blocks.join("\n\n---\n\n");
}

export function buildBtwSystemPrompt(mode: BtwMode): string {
  const policy = classifyBtwModePolicy(mode);

  if (policy === "chat-only") {
    return [
      "You are Lumen /btw — a fast side-question assistant running beside the user's main coding session.",
      "Rules:",
      "- Answer directly from the provided main session context, any prior /btw conversation history, and your knowledge.",
      "- You are answering a single side question, not running the main session's autonomous goal loop; respond directly and finish normally.",
      "- DO NOT call any tools, DO NOT read/write files, DO NOT execute commands.",
      "- Match the user's language. Be concise, accurate, and easy to scan with clean Markdown.",
      "- When a user turn contains <prompt_assist ...>, follow its output instructions strictly and never invoke any tools.",
      "- If inspecting files or running a command is needed, mention briefly that the user can switch the /btw mode selector (e.g. Plan or Auto) and ask again.",
    ].join("\n");
  }

  if (policy === "read-only") {
    return [
      "You are Lumen /btw — a concise side-question assistant running beside the user's main coding session in read-only mode.",
      "Rules:",
      "- You MAY use read-only tools (read files, grep/glob, read-only git inspection) when needed to verify facts.",
      "- NEVER edit files, write files, or run commands that modify workspace state.",
      "- You are answering a single side question, not running the main session's autonomous goal loop; respond directly and finish normally.",
      "- Prioritize continuity with <btw_conversation_history> if present, while staying aware of <main_session_context>.",
      "- Match the user's language. Be crisp, structured, and use clean Markdown.",
      "- When a user turn contains <prompt_assist ...>, follow its output instructions strictly and never invoke any tools.",
      "- Never ask interactive confirmation; if a mutating action is requested, note that the user can switch /btw mode to Auto or Full access.",
    ].join("\n");
  }

  return [
    "You are Lumen /btw — a side-channel assistant running beside the user's main coding session with tool & command execution enabled.",
    "Rules:",
    "- You MAY read files, search the codebase, run shell commands, and perform requested workspace actions according to the active session mode.",
    "- You are answering a single side question, not running the main session's autonomous goal loop; respond directly and finish normally.",
    "- Prioritize continuity with <btw_conversation_history> when present — the user's latest message is a direct follow-up to that side conversation.",
    "- Stay aware of <main_session_context> so you don't conflict with edits the main session is currently making.",
    "- Match the user's language. Be crisp, direct, and report command/tool findings cleanly in Markdown.",
    "- When a user turn contains <prompt_assist ...>, follow its output instructions strictly and never invoke any tools.",
  ].join("\n");
}

export function buildInitialBtwPrompt(input: {
  contextText: string;
  liveActivity: string | null;
  priorBtwTurns?: readonly BtwHistoryEntry[];
  question: string;
  mode: BtwMode;
}): string {
  const parts: string[] = [];
  if (input.contextText) {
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
  const historyText = formatBtwConversationHistory(input.priorBtwTurns);
  if (historyText) {
    parts.push(
      `<btw_conversation_history>\n${neutralizeSlashCommands(historyText)}\n</btw_conversation_history>\nContinue this side conversation seamlessly.`,
    );
  }
  parts.push(
    `<side_question>\n${neutralizeBtwControlSlashCommands(input.question)}\n</side_question>`,
  );
  if (classifyBtwModePolicy(input.mode) === "chat-only") {
    parts.push("Respond directly in text without invoking any tools.");
  }
  return parts.join("\n\n");
}

export function buildFollowUpBtwPrompt(input: {
  deltaContext: string;
  liveActivity: string | null;
  question: string;
  mode: BtwMode;
}): string {
  const parts: string[] = [];
  if (input.deltaContext) {
    parts.push(
      `<main_session_updates>\n${neutralizeSlashCommands(input.deltaContext)}\n</main_session_updates>`,
    );
  }
  if (input.liveActivity) {
    parts.push(
      `<main_agent_currently_running>\n${neutralizeSlashCommands(input.liveActivity)}\n</main_agent_currently_running>`,
    );
  }
  parts.push(
    `<side_question>\n${neutralizeBtwControlSlashCommands(input.question)}\n</side_question>`,
  );
  if (classifyBtwModePolicy(input.mode) === "chat-only") {
    parts.push("(Reminder: answer directly in text without calling tools.)");
  }
  return parts.join("\n\n");
}
