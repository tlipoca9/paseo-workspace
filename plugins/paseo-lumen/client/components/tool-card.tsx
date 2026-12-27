import { memo, useMemo, useRef, useState, type CSSProperties } from "react";
import { openExternalUrl } from "@getpaseo/plugin/client";
import {
  Badge,
  Button,
  CodeText,
  CopyButton,
  Icon,
  Markdown,
} from "@getpaseo/plugin/client/ui";
import { dispatchBtwRequest, useBtwAvailable } from "@paseo-ws/kit/client";
import {
  formatDuration,
  normalizeToolCall,
  type LiveToolCallPayload,
  type NormalizedToolCall,
} from "../model";
import { useCollapseMotion } from "../collapse-motion";
import { trackPointerGlow } from "../pointer-glow";
import { holdRowBeforeExpand } from "../scroll-anchor";
import { CodeBlock, FileLink, type OpenFileHandler } from "./code-block";
import { ChangeCounts } from "./file-changes-view";

const icons = {
  shell: "Terminal",
  git: "GitBranch",
  read: "FileText",
  write: "FilePlus",
  edit: "FilePen",
  search: "Search",
  fetch: "Globe",
  task: "Bot",
  plan: "ListChecks",
  mcp: "Plug",
  worktree: "GitFork",
  status: "Info",
  other: "Wrench",
} satisfies Record<NormalizedToolCall["category"], string>;

const tones: Partial<
  Record<NormalizedToolCall["category"], "info" | "teal" | "accent" | "lilac" | "warning" | "success">
> = {
  read: "info",
  search: "teal",
  fetch: "teal",
  git: "warning",
  worktree: "warning",
  write: "lilac",
  task: "lilac",
  edit: "accent",
  plan: "accent",
  mcp: "accent",
};

const row: CSSProperties = { display: "flex", alignItems: "center", minWidth: 0, gap: 6 };
const stack: CSSProperties = {
  display: "grid",
  minWidth: 0,
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: 6,
};
const ellipsis: CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

function DiagnoseButton({ tool, agentId }: { tool: NormalizedToolCall; agentId: string }) {
  const available = useBtwAvailable();
  if (!available) return null;

  function diagnose() {
    const quote = [
      tool.command ? `Command: ${tool.command}` : `${tool.verb} ${tool.filePath || tool.target}`,
      tool.exitCode && `Exit code: ${tool.exitCode}`,
      tool.error && `Error:\n${tool.error.slice(0, 1200)}`,
      tool.agentNotification?.failed && tool.agentNotification.body.slice(-1400),
      tool.output && `Output tail:\n${tool.output.trim().slice(-1400)}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    dispatchBtwRequest({
      agentId,
      quote,
      mode: "plan",
      prompt: "请诊断这次工具调用失败的原因，并给出可验证的修复建议。",
    });
  }

  return (
    <Button variant="secondary" size="sm" icon="MessageCircle" onPress={diagnose}>
      Diagnose with /btw
    </Button>
  );
}

function WebLink({ url, title }: { url: string; title: string }) {
  const [failed, setFailed] = useState(false);
  if (!/^https?:\/\//i.test(url)) return <CodeText selectable>{url}</CodeText>;
  return (
    <div style={row}>
      <button
        type="button"
        className="lumen-inline-link"
        title={url}
        onClick={() =>
          void openExternalUrl(url).then(
            () => setFailed(false),
            () => setFailed(true),
          )
        }
      >
        <Icon name="ExternalLink" size={13} />
        <span style={ellipsis}>{title}</span>
      </button>
      {failed && <span role="status">Could not open URL</span>}
    </div>
  );
}

function ToolHeading({
  tool,
  running,
  inTrail,
}: {
  tool: NormalizedToolCall;
  running: boolean;
  inTrail: boolean;
}) {
  const { category, status, verb, target, subpath, agentNotification, positiveOutcome } = tool;
  const active = !agentNotification && running && status === "running";
  const failed = status === "failed" || agentNotification?.failed;
  const duration = formatDuration(tool.durationMs);
  const badge =
    tool.lineRangeLabel || tool.fileBadge || tool.httpStatusLabel || tool.searchCountLabel;
  const command = category === "git" || category === "shell";
  const iconTone = failed && (!inTrail || agentNotification?.failed) ? "danger" : tones[category];

  return (
    <>
      <span className="lumen-step-main">
        <span className="lumen-cat-badge" data-tone={iconTone} aria-hidden>
          <Icon name={icons[category]} size={13} />
        </span>
        <span className="lumen-verb" data-tone={iconTone}>{verb}</span>
        <span
          className="lumen-target"
          data-mono={command ? "true" : undefined}
          title={tool.filePath || tool.command || target}
        >
          {target}
        </span>
        {!!tool.commandExtraLines && (
          <span className="lumen-subpath">+{tool.commandExtraLines} lines</span>
        )}
        {subpath && <span className="lumen-subpath">{subpath}</span>}
      </span>
      <span className="lumen-step-meta">
        {badge && <span className="lumen-pill">{badge}</span>}
        <ChangeCounts added={tool.diffAdded} removed={tool.diffRemoved} />
        {positiveOutcome && <Badge label={positiveOutcome} tone="success" size="xs" />}
        {duration && (
          <CodeText tone="muted" size="xs">
            {duration}
          </CodeText>
        )}
        {agentNotification?.eventLabel && (
          <Badge label={agentNotification.eventLabel} tone={failed ? "danger" : "accent"} size="xs" />
        )}
        {failed && !agentNotification && (
          <Badge label="failed" tone={inTrail ? "neutral" : "danger"} size="xs" />
        )}
        {status === "canceled" && <Badge label="canceled" size="xs" />}
        {!!tool.exitCode && <Badge label={`exit ${tool.exitCode}`} tone="warning" size="xs" />}
      </span>
    </>
  );
}

function ToolDetails({
  tool,
  agentId,
  cwd,
  openFile,
}: {
  tool: NormalizedToolCall;
  agentId: string;
  cwd?: string;
  openFile?: OpenFileHandler;
}) {
  const {
    command,
    code,
    filePath,
    startLine,
    diff,
    diffLines,
    output,
    error,
    category,
    agentNotification,
  } = tool;
  return (
    <div className="lumen-step-body">
      {agentNotification?.body && <Markdown>{agentNotification.body}</Markdown>}
      {command && <CodeBlock text={command} label="Command" language="bash" />}
      {tool.cwd && <FileLink path={tool.cwd} cwd={cwd} revealOnly />}
      {(code != null || diff) && (
        <CodeBlock
          path={filePath}
          cwd={cwd}
          label={diff ? "diff" : (tool.language ?? "file")}
          text={diff ?? code ?? ""}
          diffLines={diffLines}
          language={tool.language}
          startLine={startLine ?? 1}
          onOpenFile={openFile}
        />
      )}
      {tool.url && <WebLink url={tool.url} title={tool.url} />}
      {!!tool.searchFiles?.length && (
        <div style={{ ...stack, maxHeight: 240, overflow: "auto", justifyItems: "start" }}>
          {tool.searchFiles.map((path, i) => (
            <FileLink key={i} path={path} cwd={cwd} onOpenFile={openFile} />
          ))}
        </div>
      )}
      {tool.webResults?.map(({ title, url }, i) => (
        <WebLink key={i} title={title} url={url} />
      ))}
      {tool.subagentActions?.map(({ toolName, summary }, i) => (
        <div key={i} style={row}>
          <Badge label={toolName} size="xs" />
          {summary}
        </div>
      ))}
      {tool.worktreeCommands?.map(({ command, status, exitCode, durationMs, log }, i) => (
        <div key={i} style={stack}>
          <div style={row}>
            <Badge label={status} tone={exitCode || status === "failed" ? "warning" : "neutral"} />
            <CodeText selectable>{command}</CodeText>
            {exitCode != null && <small>exit {exitCode}</small>}
            {formatDuration(durationMs)}
          </div>
          {log && <CodeBlock text={log} label="Log" mode="output" tail />}
        </div>
      ))}
      {!!tool.paramRows?.length && !tool.rawInputJson && (
        <dl className="lumen-params">
          {tool.paramRows.map(({ key, value }) => (
            <div key={key} style={{ display: "contents" }}>
              <dt>
                <CodeText size="xs" tone="muted">
                  {key}
                </CodeText>
              </dt>
              <dd>
                <CodeText size="sm" selectable>
                  {value}
                </CodeText>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {tool.rawInputJson && <CodeBlock text={tool.rawInputJson} label="Input" language="json" />}
      {output &&
        (category === "plan" ? (
          <Markdown>{output}</Markdown>
        ) : (
          <CodeBlock text={output} label="Output" mode="output" tail />
        ))}
      {tool.truncatedFilePath && <FileLink path={tool.truncatedFilePath} cwd={cwd} onOpenFile={openFile} />}
      {error && <CodeBlock text={error} label="Error" mode="output" tail />}
      {tool.canDiagnose && (
        <div className="lumen-detail-actions">
          <DiagnoseButton tool={tool} agentId={agentId} />
        </div>
      )}
    </div>
  );
}

interface ToolCardProps {
  data: LiveToolCallPayload;
  agentId: string;
  running: boolean;
  cwd?: string;
  openFile?: OpenFileHandler;
  inTrail?: boolean;
}

export const ToolCard = memo(function ToolCard({
  data,
  agentId,
  running,
  cwd,
  openFile,
  inTrail = false,
}: ToolCardProps) {
  const root = useRef<HTMLDivElement>(null);
  const disclosure = useCollapseMotion(false);
  const tool = useMemo(
    () => normalizeToolCall(data, { headerOnly: !disclosure.mounted }),
    [data, disclosure.mounted],
  );
  const active = !tool.agentNotification && running && tool.status === "running";
  const failed = tool.status === "failed" || Boolean(tool.agentNotification?.failed);
  const loudFailed = failed && (!inTrail || Boolean(tool.agentNotification?.failed));

  const canOpenDirect = !tool.hasExpandableBody && Boolean(tool.filePath && openFile);
  const directCopyText = tool.filePath
    ? tool.startLine && tool.startLine > 1
      ? `${tool.filePath}:${tool.startLine}`
      : tool.filePath
    : undefined;

  function toggle() {
    if (!disclosure.open) {
      holdRowBeforeExpand(root.current);
      disclosure.openNow();
    } else {
      disclosure.closeAnimated(disclosure.bodyRef, root, { triggerEdge: "top" });
    }
  }

  function collapse() {
    disclosure.closeAnimated(disclosure.bodyRef, root, {
      triggerEdge: "bottom",
      onFallbackScroll: () => root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    });
  }

  function openDirect() {
    if (tool.filePath && openFile) {
      void Promise.resolve(openFile(tool.filePath, tool.startLine)).catch(() => {});
    }
  }

  const interactive = tool.hasExpandableBody || canOpenDirect;

  return (
    <div
      ref={root}
      className="lumen-step-card"
      data-open={disclosure.mounted ? "true" : undefined}
      data-active={active ? "true" : undefined}
      data-failed={loudFailed ? "true" : undefined}
    >
      <div
        className="lumen-step-row"
        data-interactive={interactive ? "true" : undefined}
        onPointerMove={interactive ? trackPointerGlow : undefined}
      >
        {tool.hasExpandableBody ? (
          <button
            type="button"
            className="lumen-step-head"
            aria-expanded={disclosure.open}
            onClick={toggle}
          >
            <ToolHeading tool={tool} running={running} inTrail={inTrail} />
          </button>
        ) : canOpenDirect ? (
          <button
            type="button"
            className="lumen-step-head"
            title={`Open ${tool.target} in side pane`}
            onClick={openDirect}
          >
            <ToolHeading tool={tool} running={running} inTrail={inTrail} />
          </button>
        ) : (
          <div className="lumen-step-head">
            <ToolHeading tool={tool} running={running} inTrail={inTrail} />
          </div>
        )}
        <div className="lumen-step-actions">
          {canOpenDirect && directCopyText ? (
            <CopyButton text={directCopyText} size="sm" accessibilityLabel="Copy file path" />
          ) : (
            <>
              {tool.filePath && (
                <FileLink
                  compact
                  path={tool.filePath}
                  cwd={cwd}
                  lineStart={tool.startLine}
                  onOpenFile={openFile}
                />
              )}
              {tool.command && (
                <CopyButton text={tool.command} size="sm" accessibilityLabel="Copy command" />
              )}
            </>
          )}
        </div>
        {tool.hasExpandableBody ? (
          <button
            type="button"
            className="lumen-chevron-slot"
            tabIndex={-1}
            aria-hidden
            onClick={toggle}
          >
            <span className="lumen-chevron" data-open={disclosure.open ? "true" : undefined}>
              <Icon name="ChevronRight" size={13} />
            </span>
          </button>
        ) : canOpenDirect ? (
          <button
            type="button"
            className="lumen-chevron-slot"
            title={`Open ${tool.target} in side pane`}
            tabIndex={-1}
            aria-hidden
            onClick={openDirect}
          >
            <Icon name="PanelRightOpen" size={13} />
          </button>
        ) : (
          <span className="lumen-chevron-slot" aria-hidden />
        )}
      </div>
      {disclosure.mounted && (
        <div
          ref={disclosure.bodyRef}
          className="lumen-exit-wrap"
          data-closing={disclosure.closing ?? undefined}
          style={disclosure.exitStyle}
        >
          <div className="lumen-exit-inner">
            <ToolDetails tool={tool} agentId={agentId} cwd={cwd} openFile={openFile} />
            <button type="button" className="lumen-collapse-bar" onClick={collapse}>
              <span className="lumen-collapse-icon" aria-hidden>
                <Icon name="ChevronUp" size={12} />
              </span>
              <span>收起</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
