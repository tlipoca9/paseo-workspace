import { memo, useMemo, useRef, useState, type CSSProperties } from "react";
import { openExternalUrl } from "@getpaseo/plugin/client";
import {
  Badge,
  Button,
  CodeText,
  CopyButton,
  Disclosure,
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
import { holdRowBeforeExpand } from "../scroll-anchor";
import { CodeBlock, FileLink } from "./code-block";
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
    const request = {
      agentId,
      quote,
      mode: "plan",
      prompt: "请诊断这次工具调用失败的原因，并给出可验证的修复建议。",
    };
    dispatchBtwRequest(request);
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
        className="paseo-btn"
        title={url}
        style={{ minWidth: 0, maxWidth: "100%" }}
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
  return (
    <span style={{ ...row, flexWrap: "wrap", fontSize: 12, lineHeight: 1.4 }}>
      <Icon name={icons[category]} size={14} />
      <strong style={{ fontWeight: 500, overflowWrap: "anywhere" }}>{verb}</strong>
      <span
        title={tool.filePath || tool.command || target}
        style={{
          ...ellipsis,
          minWidth: 0,
          maxWidth: "100%",
          flexShrink: 1,
          fontFamily: command ? "var(--paseo-mono-font)" : undefined,
        }}
      >
        {target}
      </span>
      {!!tool.commandExtraLines && <small>+{tool.commandExtraLines} lines</small>}
      {subpath && (
        <small style={{ ...ellipsis, color: "var(--paseo-foreground-muted)" }}>{subpath}</small>
      )}
      {badge && <Badge label={badge} size="xs" />}
      <ChangeCounts added={tool.diffAdded} removed={tool.diffRemoved} />
      {positiveOutcome && <Badge label={positiveOutcome} tone="success" size="xs" />}
      {duration && (
        <CodeText tone="muted" size="xs">
          {duration}
        </CodeText>
      )}
      {active && <Badge label="running" dot tone="accent" size="xs" />}
      {agentNotification && (
        <Badge label={agentNotification.eventLabel} tone={failed ? "danger" : "accent"} size="xs" />
      )}
      {failed && !agentNotification && (
        <Badge label="failed" tone={inTrail ? "neutral" : "danger"} size="xs" />
      )}
      {status === "canceled" && <Badge label="canceled" size="xs" />}
      {!!tool.exitCode && <Badge label={`exit ${tool.exitCode}`} tone="warning" size="xs" />}
    </span>
  );
}

function ToolDetails({
  tool,
  agentId,
  cwd,
}: {
  tool: NormalizedToolCall;
  agentId: string;
  cwd?: string;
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
    <div style={{ ...stack, padding: "4px 8px 8px", overflowWrap: "anywhere" }}>
      {agentNotification?.body && <Markdown>{agentNotification.body}</Markdown>}
      {command && <CodeBlock text={command} label="Command" />}
      {tool.cwd && <FileLink path={tool.cwd} cwd={cwd} />}
      {(code != null || diff) && (
        <CodeBlock
          path={filePath}
          cwd={cwd}
          label={diff ? "diff" : (tool.language ?? "file")}
          text={diff ?? code ?? ""}
          diffLines={diffLines}
          startLine={startLine ?? 1}
        />
      )}
      {tool.url && <WebLink url={tool.url} title={tool.url} />}
      {!!tool.searchFiles?.length && (
        <div style={{ ...stack, maxHeight: 240, overflow: "auto", justifyItems: "start" }}>
          {tool.searchFiles.map((path, i) => (
            <FileLink key={i} path={path} cwd={cwd} />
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
          {log && <CodeBlock text={log} label="Log" tail />}
        </div>
      ))}
      {!!tool.paramRows?.length && (
        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1fr) minmax(0, 3fr)",
            gap: 4,
            margin: 0,
          }}
        >
          {tool.paramRows.map(({ key, value }) => (
            <div key={key} style={{ display: "contents" }}>
              <dt>
                <CodeText size="xs" tone="muted">
                  {key}
                </CodeText>
              </dt>
              <dd style={{ margin: 0 }}>
                <CodeText size="sm" selectable>
                  {value}
                </CodeText>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {tool.rawInputJson && <CodeBlock text={tool.rawInputJson} label="Input" />}
      {output &&
        (category === "plan" ? (
          <Markdown>{output}</Markdown>
        ) : (
          <CodeBlock text={output} label="Output" tail />
        ))}
      {tool.truncatedFilePath && <FileLink path={tool.truncatedFilePath} cwd={cwd} />}
      {error && <CodeBlock text={error} label="Error" tail />}
      {tool.canDiagnose && <DiagnoseButton tool={tool} agentId={agentId} />}
    </div>
  );
}

interface ToolCardProps {
  data: LiveToolCallPayload;
  agentId: string;
  running: boolean;
  cwd?: string;
  inTrail?: boolean;
}

export const ToolCard = memo(function ToolCard({
  data,
  agentId,
  running,
  cwd,
  inTrail = false,
}: ToolCardProps) {
  const tool = useMemo(() => normalizeToolCall(data), [data]);
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const label = <ToolHeading tool={tool} running={running} inTrail={inTrail} />;
  const subtle = inTrail && ["read", "search", "fetch"].includes(tool.category);
  return (
    <div
      ref={root}
      className={subtle ? undefined : "paseo-card"}
      style={{ ...row, alignItems: "flex-start", paddingInline: 4, minHeight: 32 }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        {tool.hasExpandableBody ? (
          <Disclosure
            label={label}
            open={open}
            onOpenChange={(next) => {
              if (next) holdRowBeforeExpand(root.current);
              setOpen(next);
            }}
          >
            {open && <ToolDetails tool={tool} agentId={agentId} cwd={cwd} />}
          </Disclosure>
        ) : (
          <div style={{ paddingBlock: 7 }}>{label}</div>
        )}
      </div>
      {tool.filePath && <FileLink compact path={tool.filePath} cwd={cwd} />}
      {tool.command && (
        <CopyButton text={tool.command} size="sm" accessibilityLabel="Copy command" />
      )}
    </div>
  );
});
