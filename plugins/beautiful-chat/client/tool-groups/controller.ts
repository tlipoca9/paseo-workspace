import {
  createSummary,
  createCollapse,
  groupStyles,
  type GroupAppearance,
  type GroupStatus,
} from "./presentation.ts";
import { normalizeToolActionKind, pickPersonaActionLine } from "./persona-copy.ts";

export interface ToolGroupMetadata {
  scope: string;
  kind: string;
  status: string;
  agentRunning?: boolean;
  agentName?: string;
  appearance: GroupAppearance;
}

interface Entry {
  element: HTMLElement;
  metadata: ToolGroupMetadata;
  summary?: ReturnType<typeof createSummary>;
  collapse?: ReturnType<typeof createCollapse>;
}

const ROW = "[data-history-row-id]";
const CHAT = '[data-testid="agent-chat-scroll"]';
const HIDDEN = "data-bc-group-hidden";
const COLLAPSED = "data-bc-group-collapsed";
const TIMELINE_POS = "data-bc-timeline-pos";
const TIMELINE_ROW = "data-bc-timeline-row";
const TIMELINE_STATUS = "data-bc-timeline-status";
const TIMELINE_KIND = "data-bc-timeline-kind";

const TOOL_LABELS: Record<string, [string, string]> = {
  bash: ["command", "commands"],
  shell: ["command", "commands"],
  git: ["Git call", "Git calls"],
  read: ["file read", "files read"],
  write: ["file written", "files written"],
  edit: ["edit", "edits"],
  mcp: ["MCP call", "MCP calls"],
  task: ["agent task", "agent tasks"],
  reasoning: ["thought", "thoughts"],
};

function activeHeadline(group: Entry[], agentRunning: boolean): string {
  const actor = group.find(({ metadata }) => metadata.agentName)?.metadata.agentName || "AI";
  const rowSeed =
    group[0]?.element.closest<HTMLElement>(ROW)?.dataset.historyRowId ??
    `${group[0]?.metadata.scope ?? ""}:${group.length}`;
  for (let i = group.length - 1; i >= 0; i -= 1) {
    const { metadata } = group[i]!;
    if (!isActiveStatus(metadata.status)) continue;
    const action = normalizeToolActionKind(metadata.kind);
    return pickPersonaActionLine(actor, action, `${rowSeed}:${i}`);
  }
  if (agentRunning) {
    return pickPersonaActionLine(actor, "thinking", `${rowSeed}:${group.length}`);
  }
  return `${actor} 的行动记录`;
}

function isActiveStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "running" ||
    normalized === "executing" ||
    normalized === "pending" ||
    normalized === "queued" ||
    normalized === "started" ||
    normalized === "in_progress" ||
    normalized === "in-progress"
  );
}

function categories(entries: Entry[]): string {
  const counts = new Map<string, { count: number; plural: string }>();
  for (const { metadata } of entries) {
    const [singular, plural] = TOOL_LABELS[metadata.kind] ?? [metadata.kind, metadata.kind];
    const category = counts.get(singular) ?? { count: 0, plural };
    category.count++;
    counts.set(singular, category);
  }
  return [...counts]
    .map(([singular, { count, plural }]) => `${count} ${count === 1 ? singular : plural}`)
    .join(" · ");
}

function adjacent(previous: Entry, next: Entry): boolean {
  if (previous.metadata.scope !== next.metadata.scope) return false;
  const before = previous.element.closest<HTMLElement>(ROW)!;
  const after = next.element.closest<HTMLElement>(ROW)!;
  if (before.nextElementSibling !== after) return false;
  const beforeIndex = before.dataset.index;
  const afterIndex = after.dataset.index;
  // Missing virtual rows may contain a prompt or reply and must remain a boundary.
  return (
    (beforeIndex === undefined && afterIndex === undefined) ||
    (beforeIndex !== undefined &&
      afterIndex !== undefined &&
      Number(afterIndex) === Number(beforeIndex) + 1)
  );
}

/** Groups mounted Paseo rows without moving or recreating their React-owned cards. */
export function createToolGroups(doc: Document) {
  const entries = new Map<HTMLElement, Entry>();
  const expanded = new WeakMap<HTMLElement, boolean>();
  const hiddenRows = new Set<HTMLElement>();
  let disposed = false;
  let scheduled = false;
  let returnToSummary: HTMLElement | undefined;
  const style = doc.createElement("style");
  // Paseo measures every history row to preserve the reading position. display:none
  // erases its viewport coordinates and feeds a false offset back into that loop.
  style.textContent = `
    [${HIDDEN}] {
      height: 0 !important; min-height: 0 !important;
      overflow: hidden !important; visibility: hidden !important;
      pointer-events: none !important;
    }
    [${COLLAPSED}] > [data-bc-tool-content] { display: none !important; }
    ${groupStyles}
  `;
  doc.head.append(style);

  function schedule() {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!disposed) reconcile();
    });
  }

  const timelineRows = new Set<HTMLElement>();

  function clearTimelineAttrs(element: HTMLElement) {
    element.removeAttribute(TIMELINE_POS);
    element.removeAttribute(TIMELINE_STATUS);
    element.removeAttribute(TIMELINE_KIND);
  }

  function clearTimelineRows() {
    for (const row of timelineRows) row.removeAttribute(TIMELINE_ROW);
    timelineRows.clear();
  }

  function showGroup(group: Entry[], active: Set<Entry>, isTail: boolean) {
    if (group.length < 1) return;
    const first = group[0]!;
    active.add(first);
    if (!first.summary) {
      first.summary = createSummary(doc, () => {
        const nextOpen = !expanded.get(first.element);
        if (nextOpen) {
          const scroller = first.element.closest<HTMLElement>(CHAT);
          if (scroller && typeof WheelEvent === "function") {
            scroller.dispatchEvent(
              new WheelEvent("wheel", { deltaY: -10, bubbles: true, cancelable: true }),
            );
            if (scroller.scrollTop > 2) {
              scroller.scrollTop = scroller.scrollTop - 2;
              scroller.dispatchEvent(new Event("scroll"));
            }
          }
        }
        expanded.set(first.element, nextOpen);
        schedule();
      });
      first.element.prepend(first.summary.element);
    }
    const open = expanded.get(first.element) === true;
    const running = group.filter(({ metadata }) => isActiveStatus(metadata.status)).length;
    const canceled = group.filter(({ metadata }) => metadata.status === "canceled").length;
    const agentRunning = isTail && group.some(({ metadata }) => metadata.agentRunning === true);
    const statuses: GroupStatus[] = [
      { kind: "running", count: running },
      ...(running === 0 && agentRunning ? [{ kind: "thinking" as const, count: 1 }] : []),
      { kind: "canceled", count: canceled },
    ];
    const appearance = first.metadata.appearance;
    const hasReasoning = group.some(({ metadata }) => metadata.kind === "reasoning");
    const unit = hasReasoning
      ? group.length === 1
        ? "step"
        : "steps"
      : group.length === 1
        ? "tool call"
        : "tool calls";
    const actor = group.find(({ metadata }) => metadata.agentName)?.metadata.agentName;
    const headline = activeHeadline(group, agentRunning);
    first.summary.update(
      group.length,
      categories(group),
      statuses.filter(({ count }) => count > 0),
      open,
      appearance,
      unit,
      headline,
      actor,
    );
    first.element.toggleAttribute(COLLAPSED, !open);
    if (open) {
      group.forEach((entry, index) => {
        const pos =
          group.length === 1
            ? "single"
            : index === 0
              ? "first"
              : index === group.length - 1
                ? "last"
                : "middle";
        const status = isActiveStatus(entry.metadata.status)
          ? "active"
          : entry.metadata.status === "failed"
            ? "failed"
            : "completed";
        const kind = entry.metadata.kind === "reasoning" ? "reasoning" : "tool";
        entry.element.setAttribute(TIMELINE_POS, pos);
        entry.element.setAttribute(TIMELINE_STATUS, status);
        entry.element.setAttribute(TIMELINE_KIND, kind);
        const hostRow = entry.element.closest<HTMLElement>(ROW);
        if (hostRow) {
          hostRow.setAttribute(TIMELINE_ROW, pos);
          timelineRows.add(hostRow);
        }
        entry.element.style.setProperty("--bc-group-border", appearance.border);
        entry.element.style.setProperty("--bc-group-glass", appearance.glass);
        entry.element.style.setProperty("--bc-group-accent", appearance.accent);
        entry.element.style.setProperty("--bc-group-accent-bg", appearance.accentBg);
        entry.element.style.setProperty("--bc-group-success", appearance.success ?? appearance.accent);
        entry.element.style.setProperty("--bc-group-danger", appearance.danger);
        entry.element.style.setProperty("--bc-group-muted", appearance.muted);
        entry.element.style.setProperty("--bc-group-surface", appearance.surface);
      });
      if (!first.collapse) {
        first.collapse = createCollapse(doc, () => {
          expanded.set(first.element, false);
          returnToSummary = first.element;
          schedule();
        });
      }
      const last = group[group.length - 1]!.element;
      if (first.collapse.element.parentElement !== last) last.append(first.collapse.element);
      first.collapse.update(group.length, appearance, unit);
    } else {
      first.collapse?.element.remove();
      first.collapse = undefined;
      for (const entry of group.slice(1)) {
        const row = entry.element.closest<HTMLElement>(ROW)!;
        row.setAttribute(HIDDEN, "");
        hiddenRows.add(row);
      }
    }
  }

  function reconcile() {
    for (const row of hiddenRows) row.removeAttribute(HIDDEN);
    hiddenRows.clear();
    clearTimelineRows();
    const byRow = new Map<Element, Entry>();
    for (const entry of entries.values()) {
      entry.element.removeAttribute(COLLAPSED);
      clearTimelineAttrs(entry.element);
      const row = entry.element.closest(ROW);
      if (entry.element.isConnected && row?.closest(CHAT)) byRow.set(row, entry);
    }
    const active = new Set<Entry>();
    for (const chat of doc.querySelectorAll(CHAT)) {
      let group: Entry[] = [];
      for (const row of chat.querySelectorAll(ROW)) {
        const entry = byRow.get(row);
        if (!entry) {
          showGroup(group, active, false);
          group = [];
          continue;
        }
        if (group.length && !adjacent(group[group.length - 1]!, entry)) {
          showGroup(group, active, false);
          group = [];
        }
        group.push(entry);
      }
      showGroup(group, active, true);
    }
    for (const entry of entries.values()) {
      if (!active.has(entry)) {
        entry.summary?.dispose();
        entry.summary?.element.remove();
        entry.summary = undefined;
        entry.collapse?.element.remove();
        entry.collapse = undefined;
      }
    }
    if (returnToSummary) {
      const button = entries.get(returnToSummary)?.summary?.element;
      returnToSummary = undefined;
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
    }
  }

  const observer = new doc.defaultView!.MutationObserver(schedule);
  observer.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-history-row-id", "data-index"],
  });
  return {
    register(element: HTMLElement, metadata: ToolGroupMetadata) {
      const entry: Entry = { element, metadata };
      entries.set(element, entry);
      schedule();
      return () => {
        if (entries.get(element) !== entry) return;
        entries.delete(element);
        element.removeAttribute(COLLAPSED);
        entry.summary?.dispose();
        entry.summary?.element.remove();
        entry.collapse?.element.remove();
        schedule();
      };
    },
    update(element: HTMLElement, metadata: Partial<Pick<ToolGroupMetadata, "status" | "agentRunning">>) {
      const entry = entries.get(element);
      if (!entry) return;
      entry.metadata = { ...entry.metadata, ...metadata };
      schedule();
    },
    dispose() {
      disposed = true;
      observer.disconnect();
      for (const row of hiddenRows) row.removeAttribute(HIDDEN);
      clearTimelineRows();
      for (const entry of entries.values()) {
        entry.element.removeAttribute(COLLAPSED);
        entry.summary?.dispose();
        entry.summary?.element.remove();
        entry.collapse?.element.remove();
      }
      entries.clear();
      hiddenRows.clear();
      style.remove();
    },
  };
}
