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

export function normalize(item: Item, id: string, timestamp: string): Entry {
  const base = { id, timestamp };
  switch (item.type) {
    case "user_message":
      return { ...base, kind: "user", text: item.text };
    case "assistant_message":
      return { ...base, kind: "assistant", text: item.text };
    case "reasoning":
      return { ...base, kind: "reasoning", text: item.text };
    case "tool_call": {
      const detail = item.detail;
      let input = "";
      let output = "";
      switch (detail.type) {
        case "shell":
          input = [detail.cwd && `cwd: ${detail.cwd}`, detail.command]
            .filter(Boolean)
            .join("\n");
          output = text(detail.output);
          if (detail.exitCode != null)
            output += `\nexit code: ${detail.exitCode}`;
          break;
        case "read":
          input = text({
            filePath: detail.filePath,
            offset: detail.offset,
            limit: detail.limit,
          });
          output = text(detail.content);
          break;
        case "write":
          input = detail.filePath;
          output = text(detail.content);
          break;
        case "edit":
          input = detail.filePath;
          output =
            detail.unifiedDiff ??
            text({ oldString: detail.oldString, newString: detail.newString });
          break;
        case "unknown":
          input = text(detail.input);
          output = text(detail.output);
          break;
        case "plain_text":
          input = detail.label || "";
          output = detail.text || "";
          break;
        default:
          output = text(detail);
      }
      if (item.error != null) output += `\n${text(item.error)}`;
      return {
        ...base,
        kind: "tool",
        name: item.name,
        status: item.status,
        input,
        output,
      };
    }
    case "error":
    case "notification":
      return { ...base, kind: "note", text: item.message };
    case "todo":
      return {
        ...base,
        kind: "note",
        text: item.items
          .map((task) => `- [${task.completed ? "x" : " "}] ${task.text}`)
          .join("\n"),
      };
    default:
      return {
        ...base,
        kind: "note",
        text: "```json\n" + text(item) + "\n```",
      };
  }
}

export async function capture(
  agent: Pick<Agent, "timeline">,
): Promise<Snapshot> {
  let page = await agent.timeline.refetch({
    direction: "tail",
    limit: 200,
    projection: "projected",
  });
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
      const normalized = await captureImages(
        normalize(
          entry.item,
          `${entry.seqStart}-${entry.seqEnd}`,
          entry.timestamp,
        ),
        cwd,
      );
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
    page = await agent.timeline.refetch({
      direction: "before",
      cursor,
      limit: 200,
      projection: "projected",
    });
  }
  if (!entries.size) throw new Error("这个会话还没有可分享的记录");
  return {
    schemaVersion: 1,
    title,
    provider,
    entries: [...entries].sort(([a], [b]) => a - b).map(([, item]) => item),
  };
}
