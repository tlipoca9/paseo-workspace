import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Entry, Snapshot } from "../shared/contracts.ts";
import { captureImages } from "./images.ts";

type Agent = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
type Page = Awaited<ReturnType<Agent["timeline"]["refetch"]>>;
type Item = Page["entries"][number]["item"];

function text(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

type Tool = Extract<Item, { type: "tool_call" }>["detail"];

function toolText(detail: Tool): [string, string] {
  switch (detail.type) {
    case "shell": {
      const input = [detail.cwd && `cwd: ${detail.cwd}`, detail.command].filter(Boolean).join("\n");
      const exit = detail.exitCode == null ? "" : `\nexit code: ${detail.exitCode}`;
      return [input, text(detail.output) + exit];
    }
    case "read": {
      const { filePath, offset, limit, content } = detail;
      return [text({ filePath, offset, limit }), text(content)];
    }
    case "write": return [detail.filePath, text(detail.content)];
    case "edit": {
      const { oldString, newString } = detail;
      return [detail.filePath, detail.unifiedDiff ?? text({ oldString, newString })];
    }
    case "unknown": return [text(detail.input), text(detail.output)];
    case "plain_text": return [detail.label || "", detail.text || ""];
    default: return ["", text(detail)];
  }
}

export function normalize(item: Item, id: string, timestamp: string): Entry {
  const base = { id, timestamp };
  switch (item.type) {
    case "user_message": return { ...base, kind: "user", text: item.text };
    case "assistant_message": return { ...base, kind: "assistant", text: item.text };
    case "reasoning": return { ...base, kind: "reasoning", text: item.text };
    case "tool_call": {
      const [input, result] = toolText(item.detail);
      const output = item.error == null ? result : `${result}\n${text(item.error)}`;
      return { ...base, kind: "tool", name: item.name, status: item.status, input, output };
    }
    case "error":
    case "notification": return { ...base, kind: "note", text: item.message };
    case "todo": {
      const lines = item.items.map(task => `- [${task.completed ? "x" : " "}] ${task.text}`);
      return { ...base, kind: "note", text: lines.join("\n") };
    }
    default: return { ...base, kind: "note", text: "```json\n" + text(item) + "\n```" };
  }
}

export async function capture(agent: Pick<Agent, "timeline">): Promise<Snapshot> {
  const options = { limit: 200, projection: "projected" } as const;
  let page = await agent.timeline.refetch({ ...options, direction: "tail" });
  const epoch = page.epoch;
  const title = [...(page.agent?.title || "会话分享")].slice(0, 200).join("");
  const provider = page.agent?.provider;
  const cwd = page.agent?.cwd;
  const entries = new Map<number, Entry>();
  const cursors = new Set<string>();
  let size = 0;
  for (;;) {
    if (page.error) throw new Error(page.error);
    if (page.epoch !== epoch || page.reset || page.staleCursor || page.gap)
      throw new Error("读取期间会话历史发生变化，请重新预览");
    for (const entry of page.entries) {
      if (entries.has(entry.seqStart)) continue;
      const item = normalize(entry.item, `${entry.seqStart}-${entry.seqEnd}`, entry.timestamp);
      const normalized = await captureImages(item, cwd);
      size += Buffer.byteLength(JSON.stringify(normalized));
      if (entries.size >= 10000 || size > 24 * 1024 * 1024)
        throw new Error(
          "会话超过预览上限（10000 条记录或 24 MiB，含图片），请分享较短的会话",
        );
      entries.set(entry.seqStart, normalized);
    }
    if (!page.hasOlder) break;
    const cursor = page.startCursor;
    const key = JSON.stringify(cursor);
    if (!cursor || cursors.has(key))
      throw new Error("会话历史分页未能继续，请重新预览");
    cursors.add(key);
    page = await agent.timeline.refetch({ ...options, direction: "before", cursor });
  }
  if (!entries.size) throw new Error("这个会话还没有可分享的记录");
  return {
    schemaVersion: 1,
    title,
    provider,
    entries: [...entries].sort(([a], [b]) => a - b).map(([, item]) => item),
  };
}
