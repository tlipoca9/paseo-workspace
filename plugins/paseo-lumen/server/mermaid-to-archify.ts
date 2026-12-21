/**
 * Deterministic Mermaid-to-Archify transpiler.
 *
 * Converts common Mermaid diagram fences into Archify native JSON or shorthand
 * candidates with publication-grade semantic roles, edge variants, boundaries,
 * and sequence activation bars (legends stay hidden because Mermaid sources do
 * not declare explicit color-role semantics):
 *   - flowchart/graph -> native architecture (with fieldset boundaries when
 *     subgraphs branch) or workflow swimlanes, with cross-fallback
 *   - sequenceDiagram -> native sequence (spread layout, colored calls/returns,
 *     auto-synthesized activation bars, phase bands)
 *   - stateDiagram / stateDiagram-v2 -> native lifecycle (semantic state & edge
 *     inference from both state names and transition labels)
 *   - erDiagram -> erd shorthand
 *   - classDiagram -> native class
 *   - pie / xychart / quadrantChart / sankey / radar / venn -> Archify Chart
 *
 * Unsupported or unparseable diagrams return `unsupported` so callers degrade
 * cleanly to native Mermaid.
 */

export type ArchifyDiagramType =
  | "workflow"
  | "architecture"
  | "sequence"
  | "lifecycle"
  | "erd"
  | "class";

export type ArchifyCandidate =
  | {
      kind: "shorthand";
      diagramType: "workflow" | "architecture" | "sequence" | "erd";
      title: string;
      rows: string[];
      decisionNodeIds?: readonly string[];
    }
  | {
      kind: "native";
      diagramType: "architecture" | "sequence" | "lifecycle" | "class";
      title: string;
      spec: Record<string, unknown>;
    };

export type MermaidTranspileResult =
  | { kind: "chart"; chartType: string; code: string }
  | { kind: "candidates"; sourceType: string; candidates: ArchifyCandidate[] }
  | { kind: "unsupported"; reason: string };

const CHART_HEADER_RE =
  /^(pie|xychart-beta|xychart|quadrantChart|sankey-beta|radar-beta|venn-beta)\b/i;

const ARCHIFY_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export type NodeRole =
  | "frontend"
  | "backend"
  | "database"
  | "cloud"
  | "security"
  | "messagebus"
  | "external";

export type EdgeVariant = "default" | "emphasis" | "security" | "dashed" | "return";

function cleanLabel(raw: string): string {
  let text = raw.trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1);
  }
  text = text
    .replace(/<br\s*\/?>/gi, " · ")
    .replace(/\\n/g, " · ")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim();
  return text;
}

function splitNodeLabel(raw: string): { label: string; sublabel?: string } {
  let text = raw.trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1);
  }

  // Explicit line breaks (<br/>, literal \n, or raw newline) map directly to
  // Archify's 2-line card hierarchy (bold title + muted sublabel).
  const lines = text
    .split(/<br\s*\/?>|\\n|\r?\n/i)
    .map((line) => cleanLabel(line))
    .filter(Boolean);
  if (lines.length >= 2) {
    return {
      label: lines[0]!,
      sublabel: lines.slice(1).join(" · "),
    };
  }

  const single = lines[0] ?? cleanLabel(text);

  // Explicit "title · detail" or "title — detail" separator splits cleanly
  // into title + sublabel so cards stay compact and visually scannable.
  const sepMatch = /^(.+?)\s+[·•—]\s+(.+)$/.exec(single);
  if (sepMatch && sepMatch[1]!.trim().length >= 2 && sepMatch[2]!.trim().length >= 2) {
    return {
      label: sepMatch[1]!.trim(),
      sublabel: sepMatch[2]!.trim(),
    };
  }

  return { label: single };
}

function splitSecondaryCardLabel(label: string): { label: string; sublabel?: string } {
  // Trailing parenthetical detail, e.g. "安全组 (需双向放通)" or "安全组（需双向放通）".
  const parenMatch = /^(.+?)\s*[（(]([^()（）]{2,})[)）]$/.exec(label);
  if (parenMatch && parenMatch[1]!.trim().length >= 2) {
    return {
      label: parenMatch[1]!.trim(),
      sublabel: parenMatch[2]!.trim(),
    };
  }
  // Trailing IP/CIDR/port address, e.g. "云主机 10.0.2.16".
  const ipMatch = /^(.+?)\s+(\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?(?::\d+)?)$/.exec(label);
  if (ipMatch && ipMatch[1]!.trim().length >= 2) {
    return {
      label: ipMatch[1]!.trim(),
      sublabel: ipMatch[2]!.trim(),
    };
  }
  return { label };
}

function estimateLabelWidthPx(label: string): number {
  let units = 0;
  for (const ch of label) {
    if (ch.charCodeAt(0) > 127) units += 1.05;
    else if ("ilI1.,:;|! ".includes(ch)) units += 0.38;
    else if ("mwMW@".includes(ch)) units += 0.8;
    else units += 0.6;
  }
  return Math.ceil(units * 11.5);
}

function makeIdAllocator(): {
  get(raw: string): string;
} {
  const byRaw = new Map<string, string>();
  const used = new Set<string>();
  let seq = 1;

  return {
    get(raw: string): string {
      const key = raw.trim();
      const existing = byRaw.get(key);
      if (existing) return existing;

      let candidate = key.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
      if (!candidate || !/^[a-zA-Z]/.test(candidate)) {
        candidate = `n_${candidate || seq++}`;
      }
      if (!ARCHIFY_ID_RE.test(candidate)) {
        candidate = `n${seq++}`;
      }
      let unique = candidate;
      let suffix = 2;
      while (used.has(unique)) {
        unique = `${candidate}_${suffix++}`;
      }
      used.add(unique);
      byRaw.set(key, unique);
      return unique;
    },
  };
}

function inferRole(
  label: string,
  fallback: NodeRole = "backend",
  opts: { isDecision?: boolean; shape?: ParsedNodeToken["shape"] } = {},
): NodeRole {
  if (opts.shape === "database") return "database";

  const text = label.trim();
  if (
    /\b(db|database|sqlite|postgres|postgresql|mysql|redis|mongo|s3|cos|storage|cache|lru|ledger|index|fts5|store|memory)\b|数据库|存储|缓存|索引|账本|持久化/i.test(
      text,
    )
  ) {
    return "database";
  }
  if (
    /\b(auth|oauth|jwt|guard|policy|tls|rbac|cam|acl|firewall|verify|validate|permission|approve|error|fail|reject|block|deny|audit|401|403|500)\b|鉴权|权限|安全|校验|拦截|风控|审批|失败|拒绝|报错|异常|审计/i.test(
      text,
    )
  ) {
    return "security";
  }
  if (
    /\b(fallback|native|downgrade|legacy|external|github|third[- ]?party|upstream|remote|cdn|llm|model|provider|internet|yunapi|clb)\b|降级|原生|外部|上游|远端|第三方|回退|模型|公网/i.test(
      text,
    )
  ) {
    return "external";
  }
  if (
    /\b(queue|kafka|mq|bus|event|webhook|stream|pubsub|rpc|grpc|mcp|bridge|socket|ws|broker|channel|gateway|proxy|ingress|tunnel|router|cubegw|sandportal|endpoint|api)\b|队列|消息|事件|总线|回调|推送|桥接|网关|代理|隧道|入口|路由|接口/i.test(
      text,
    )
  ) {
    return "messagebus";
  }
  if (
    /\b(user|client|browser|ui|web|app|desktop|sidebar|drawer|frontend|composer|cli|terminal|editor|card|markdown|view|component|sandbox|microvm|envd|cvm|caller|workload)\b|用户|前端|客户端|界面|侧边栏|抽屉|桌面|输入|卡片|组件|视图|文档|代码块|沙箱|云主机/i.test(
      text,
    )
  ) {
    return "frontend";
  }
  if (
    /\b(server|control|master|orchestrator|scheduler|hub|parse|parser|transpile|compiler|compile|planner|controller|dispatch|daemon|sandhub|cubemaster)\b|服务端|控制面|调度|编排|转译|解析|编译|分发|主控|决策|判断/i.test(
      text,
    )
  ) {
    return "cloud";
  }
  if (opts.shape === "circle" || opts.shape === "stadium") {
    return "frontend";
  }
  if (opts.shape === "flag") {
    return "messagebus";
  }
  if (opts.isDecision || opts.shape === "decision" || /[?？]$/.test(text)) {
    return "cloud";
  }
  return fallback;
}

function inferFlowEdgeVariant(
  label: string | undefined,
  explicitVariant?: "dashed" | "emphasis",
): "dashed" | "emphasis" | "security" | undefined {
  if (explicitVariant) return explicitVariant;
  const text = (label ?? "").trim();
  if (!text) return undefined;
  if (
    /\b(fail|failed|error|reject|rejected|deny|block|drop|timeout|invalid|abort|cancel|401|403|500)\b|失败|拒绝|拦截|异常|超时|回滚|丢弃|否|无效|错误/i.test(
      text,
    )
  ) {
    return "security";
  }
  if (
    /\b(fallback|async|optional|retry|miss|degrade|skip|unsupported)\b|降级|未覆盖|回退|异步|可选|重试|未命中|跳过|不支持/i.test(
      text,
    )
  ) {
    return "dashed";
  }
  if (
    /\b(ok|yes|pass|passed|allow|allowed|hit|success|primary|support|supported|valid|match|create|forward|render)\b|支持|通过|成功|命中|是|放行|主流程|转发|创建|有效/i.test(
      text,
    )
  ) {
    return "emphasis";
  }
  return undefined;
}

function stripFrontmatterAndComments(raw: string): {
  title: string | null;
  lines: string[];
} {
  let source = raw.replace(/\r\n?/g, "\n").trim();
  let title: string | null = null;

  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(source);
  if (fm) {
    const titleMatch = /^\s*title\s*:\s*(.+)$/m.exec(fm[1]!);
    if (titleMatch) {
      title = cleanLabel(titleMatch[1]!);
    }
    source = source.slice(fm[0].length);
  }

  source = source.replace(/%%\{[\s\S]*?\}%%/g, "");

  const lines: string[] = [];
  for (const rawLine of source.split("\n")) {
    let inQuote: string | null = null;
    let cut = rawLine.length;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!;
      if (inQuote) {
        if (ch === inQuote && rawLine[i - 1] !== "\\") inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "%" && rawLine[i + 1] === "%") {
        cut = i;
        break;
      }
    }
    const line = rawLine.slice(0, cut).trim();
    if (line) lines.push(line);
  }

  return { title, lines };
}

function splitTopLevelSemicolons(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let bracketDepth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[" || ch === "(" || ch === "{") {
      bracketDepth++;
    } else if (ch === "]" || ch === ")" || ch === "}") {
      if (bracketDepth > 0) bracketDepth--;
    } else if (ch === ";" && bracketDepth === 0) {
      const seg = line.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = line.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/* ── Flowchart / Graph Parser ──────────────────────────────────────────────── */

interface FlowNode {
  rawId: string;
  id: string;
  label: string;
  sublabel?: string;
  role: NodeRole;
  isDecision: boolean;
  laneId: string | null;
  explicitLabel: boolean;
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  variant?: "dashed" | "emphasis" | "security";
}

interface ParsedNodeToken {
  rawId: string;
  label?: string;
  sublabel?: string;
  shape?: "rect" | "round" | "stadium" | "circle" | "database" | "decision" | "flag";
}

const FLOW_SKIP_LINE_RE =
  /^(?:style|classDef|class|linkStyle|click|direction|accTitle|accDescr)\b/i;

function parseFlowNodeToken(token: string): ParsedNodeToken | null {
  let clean = token.trim();
  clean = clean.replace(/:::[A-Za-z0-9_-]+$/g, "").trim();
  if (!clean) return null;

  const idMatch = /^([A-Za-z0-9_.-]+)(.*)$/.exec(clean);
  if (!idMatch) return null;
  const rawId = idMatch[1]!;
  const rest = idMatch[2]!.trim();
  if (!rest) {
    return { rawId };
  }

  const shapes: Array<{
    open: string;
    close: string;
    shape: NonNullable<ParsedNodeToken["shape"]>;
  }> = [
    { open: "(((", close: ")))", shape: "circle" },
    { open: "((", close: "))", shape: "circle" },
    { open: "([", close: "])", shape: "stadium" },
    { open: "[(", close: ")]", shape: "database" },
    { open: "[[", close: "]]", shape: "rect" },
    { open: "{{", close: "}}", shape: "decision" },
    { open: "[/", close: "/]", shape: "rect" },
    { open: "[\\", close: "\\]", shape: "rect" },
    { open: "[", close: "]", shape: "rect" },
    { open: "(", close: ")", shape: "round" },
    { open: "{", close: "}", shape: "decision" },
    { open: ">", close: "]", shape: "flag" },
  ];

  for (const spec of shapes) {
    if (
      rest.startsWith(spec.open) &&
      rest.endsWith(spec.close) &&
      rest.length > spec.open.length + spec.close.length
    ) {
      const inner = rest.slice(spec.open.length, rest.length - spec.close.length);
      const split = splitNodeLabel(inner);
      return {
        rawId,
        label: split.label,
        ...(split.sublabel ? { sublabel: split.sublabel } : {}),
        shape: spec.shape,
      };
    }
  }

  return { rawId };
}

interface EdgeOpMatch {
  start: number;
  end: number;
  label?: string;
  variant?: "dashed" | "emphasis";
}

function findFlowEdgeOps(stmt: string): EdgeOpMatch[] {
  const ops: EdgeOpMatch[] = [];
  let quote: string | null = null;
  let depth = 0;

  let i = 0;
  while (i < stmt.length) {
    const ch = stmt[i]!;
    if (quote) {
      if (ch === quote && stmt[i - 1] !== "\\") quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "]" || ch === ")" || ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth > 0) {
      i++;
      continue;
    }

    const slice = stmt.slice(i);

    let m = /^-\.\s+([^.\n]+?)\s+\.->/.exec(slice);
    if (m) {
      ops.push({ start: i, end: i + m[0].length, label: cleanLabel(m[1]!), variant: "dashed" });
      i += m[0].length;
      continue;
    }
    m = /^==\s+([^=\n]+?)\s+==>/.exec(slice);
    if (m) {
      ops.push({ start: i, end: i + m[0].length, label: cleanLabel(m[1]!), variant: "emphasis" });
      i += m[0].length;
      continue;
    }
    m = /^--\s+([^-\n]+?)\s+--[>ox]/.exec(slice);
    if (m) {
      ops.push({ start: i, end: i + m[0].length, label: cleanLabel(m[1]!) });
      i += m[0].length;
      continue;
    }

    m = /^(?:<)?(-\.+->|-\.+-|==+>|===+|--+[>ox]|---+)(?:\s*\|([^|]+)\|)?/.exec(slice);
    if (m) {
      const arrow = m[1]!;
      const variant: "dashed" | "emphasis" | undefined = arrow.includes(".")
        ? "dashed"
        : arrow.startsWith("==")
          ? "emphasis"
          : undefined;
      ops.push({
        start: i,
        end: i + m[0].length,
        ...(m[2] ? { label: cleanLabel(m[2]) } : {}),
        ...(variant ? { variant } : {}),
      });
      i += m[0].length;
      continue;
    }

    i++;
  }

  return ops;
}

function splitAmpersand(segment: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote && segment[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "(" || ch === "{") depth++;
    else if (ch === "]" || ch === ")" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === "&" && depth === 0) {
      const p = segment.slice(start, i).trim();
      if (p) parts.push(p);
      start = i + 1;
    }
  }
  const tail = segment.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function computeTopologicalRanks(
  nodeIds: string[],
  edges: Array<{ from: string; to: string }>,
): Map<string, number> {
  const idSet = new Set(nodeIds);
  const outgoing = new Map<string, string[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) {
    if (idSet.has(e.from) && idSet.has(e.to) && e.from !== e.to) {
      outgoing.get(e.from)!.push(e.to);
    }
  }

  // Strip DFS back edges so cyclic graphs still get clean forward ranks.
  const forward = new Map<string, string[]>(nodeIds.map((id) => [id, []]));
  const state = new Map<string, number>();
  for (const start of nodeIds) {
    if (state.has(start)) continue;
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const targets = outgoing.get(top.id)!;
      if (top.next >= targets.length) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const target = targets[top.next++]!;
      if (state.get(target) === 1) continue;
      forward.get(top.id)!.push(target);
      if (!state.has(target)) {
        state.set(target, 1);
        stack.push({ id: target, next: 0 });
      }
    }
  }

  const inDeg = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  for (const targets of forward.values()) {
    for (const t of targets) inDeg.set(t, (inDeg.get(t) ?? 0) + 1);
  }
  const rank = new Map<string, number>();
  const queue = nodeIds.filter((id) => (inDeg.get(id) ?? 0) === 0);
  for (const id of queue) rank.set(id, 0);

  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    const curRank = rank.get(cur) ?? 0;
    for (const next of forward.get(cur) ?? []) {
      rank.set(next, Math.max(rank.get(next) ?? 0, curRank + 1));
      const rem = (inDeg.get(next) ?? 1) - 1;
      inDeg.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  for (const id of nodeIds) {
    if (!rank.has(id)) rank.set(id, 0);
  }
  return rank;
}

function buildNativeArchitectureSpec(
  nodeList: FlowNode[],
  edges: FlowEdge[],
  activeLanes: Array<{ id: string; label: string }>,
  title: string,
  isVertical: boolean,
): Record<string, unknown> | null {
  if (nodeList.length === 0 || nodeList.length > 24) return null;

  const globalRanks = computeTopologicalRanks(
    nodeList.map((n) => n.id),
    edges,
  );
  const pos = new Map<string, { row: number; col: number }>();
  const boundaries: Array<{ kind: "region" | "security-group"; label: string; pad: number; wraps: string[] }> = [];

  let sideBySideBoundaries = false;

  if (activeLanes.length > 0) {
    // Group nodes by subgraph (plus optional unassigned group) so every boundary
    // wraps a strictly axis-aligned, non-overlapping rectangle of members.
    interface GroupBlock {
      id: string;
      label: string | null;
      nodes: FlowNode[];
      localCoords: Map<string, { r: number; c: number }>;
      rows: number;
      cols: number;
      minGlobalRank: number;
    }

    const rawGroups: Array<{ id: string; label: string | null; nodes: FlowNode[] }> = activeLanes.map(
      (lane) => ({
        id: lane.id,
        label: lane.label,
        nodes: nodeList.filter((n) => n.laneId === lane.id),
      }),
    );
    const unassigned = nodeList.filter((n) => !n.laneId);
    if (unassigned.length > 0) {
      rawGroups.push({ id: "__unassigned", label: null, nodes: unassigned });
    }

    const blocks: GroupBlock[] = rawGroups.map((g) => {
      const memberSet = new Set(g.nodes.map((n) => n.id));
      const entryNodeIds = new Set<string>();
      for (const e of edges) {
        if (!memberSet.has(e.from) && memberSet.has(e.to)) {
          entryNodeIds.add(e.to);
        }
      }
      const orderedIds = [
        ...g.nodes.filter((n) => entryNodeIds.has(n.id)).map((n) => n.id),
        ...g.nodes.filter((n) => !entryNodeIds.has(n.id)).map((n) => n.id),
      ];
      const localRanks = computeTopologicalRanks(orderedIds, edges);
      const byCol = new Map<number, FlowNode[]>();
      for (const n of g.nodes) {
        const c = localRanks.get(n.id) ?? 0;
        const arr = byCol.get(c) ?? [];
        arr.push(n);
        byCol.set(c, arr);
      }
      const colsSorted = [...byCol.keys()].sort((a, b) => a - b);
      const localCoords = new Map<string, { r: number; c: number }>();
      let maxRows = 1;
      colsSorted.forEach((origCol, colIdx) => {
        const members = byCol.get(origCol)!;
        maxRows = Math.max(maxRows, members.length);
        members.forEach((member, rowIdx) => {
          localCoords.set(member.id, { r: rowIdx, c: colIdx });
        });
      });
      const minGlobalRank = Math.min(...g.nodes.map((n) => globalRanks.get(n.id) ?? 0));
      return {
        id: g.id,
        label: g.label,
        nodes: g.nodes,
        localCoords,
        rows: maxRows,
        cols: Math.max(1, colsSorted.length),
        minGlobalRank,
      };
    });

    blocks.sort((a, b) => a.minGlobalRank - b.minGlobalRank);

    const sumCols = blocks.reduce((acc, b) => acc + b.cols, 0);
    // Keep desktop chat-card width compact (~700-860px) so text renders at 1:1
    // scale without shrinking; only place subgraph blocks side-by-side when
    // combined width stays within 3 columns.
    const placeSideBySide = !isVertical && sumCols <= 3 && blocks.length <= 2;

    if (placeSideBySide) {
      sideBySideBoundaries = blocks.filter((b) => Boolean(b.label)).length >= 2;
      let colCursor = 0;
      for (const b of blocks) {
        for (const n of b.nodes) {
          const lc = b.localCoords.get(n.id)!;
          pos.set(n.id, { row: lc.r, col: colCursor + lc.c });
        }
        if (b.label) {
          const isSec = /安全|鉴权|隔离|风控|auth|security|dmz|trust/i.test(b.label);
          boundaries.push({
            kind: isSec ? "security-group" : "region",
            label: b.label,
            pad: sideBySideBoundaries ? 20 : 24,
            wraps: b.nodes.map((n) => n.id),
          });
        }
        colCursor += b.cols;
      }
    } else {
      const maxBlockCols = Math.max(1, ...blocks.map((b) => b.cols));
      let rowCursor = 0;
      for (let bi = 0; bi < blocks.length; bi++) {
        const b = blocks[bi]!;
        let bestDir: 1 | -1 = 1;
        let bestOffset = 0;

        if (bi > 0) {
          const memberSet = new Set(b.nodes.map((n) => n.id));
          const crossLinks: Array<{ fixedCol: number; localCol: number; weight: number }> = [];
          for (const e of edges) {
            if (pos.has(e.from) && memberSet.has(e.to)) {
              const lc = b.localCoords.get(e.to);
              if (lc) crossLinks.push({ fixedCol: pos.get(e.from)!.col, localCol: lc.c, weight: 1 });
            } else if (memberSet.has(e.from) && pos.has(e.to)) {
              const lc = b.localCoords.get(e.from);
              if (lc) crossLinks.push({ fixedCol: pos.get(e.to)!.col, localCol: lc.c, weight: 0.5 });
            }
          }
          if (crossLinks.length > 0) {
            const dirs: Array<1 | -1> = b.cols >= 2 ? [1, -1] : [1];
            const maxOffset = Math.max(0, maxBlockCols - b.cols);
            let bestCost = Number.POSITIVE_INFINITY;
            for (const dir of dirs) {
              for (let offset = 0; offset <= maxOffset; offset++) {
                let travel = 0;
                for (const link of crossLinks) {
                  const col = offset + (dir === 1 ? link.localCol : b.cols - 1 - link.localCol);
                  travel += link.weight * Math.abs(link.fixedCol - col);
                }
                const dirPenalty = dir === -1 ? (b.rows === 1 ? 0.4 : 1.6) : 0;
                const shiftPenalty = offset * 0.08;
                const cost = travel + dirPenalty + shiftPenalty;
                if (cost < bestCost) {
                  bestCost = cost;
                  bestDir = dir;
                  bestOffset = offset;
                }
              }
            }
          }
        }

        for (const n of b.nodes) {
          const lc = b.localCoords.get(n.id)!;
          const col = bestOffset + (bestDir === 1 ? lc.c : b.cols - 1 - lc.c);
          pos.set(n.id, { row: rowCursor + lc.r, col });
        }
        if (b.label) {
          const isSec = /安全|鉴权|隔离|风控|auth|security|dmz|trust/i.test(b.label);
          boundaries.push({
            kind: isSec ? "security-group" : "region",
            label: b.label,
            pad: 26,
            wraps: b.nodes.map((n) => n.id),
          });
        }
        rowCursor += b.rows;
      }
    }
  } else {
    const byRank = new Map<number, FlowNode[]>();
    for (const n of nodeList) {
      const r = globalRanks.get(n.id) ?? 0;
      const arr = byRank.get(r) ?? [];
      arr.push(n);
      byRank.set(r, arr);
    }
    const ranksSorted = [...byRank.keys()].sort((a, b) => a - b);
    const maxCols = 5;
    if (!isVertical && ranksSorted.length <= maxCols) {
      ranksSorted.forEach((rVal, colIdx) => {
        byRank.get(rVal)!.forEach((n, rowIdx) => {
          pos.set(n.id, { row: rowIdx, col: colIdx });
        });
      });
    } else {
      // Top-to-bottom layout or wide graph wrapped cleanly.
      ranksSorted.forEach((rVal, rowIdx) => {
        byRank.get(rVal)!.forEach((n, colIdx) => {
          pos.set(n.id, { row: rowIdx, col: Math.min(colIdx, 11) });
        });
      });
    }
  }

  const maxCol = Math.max(0, ...[...pos.values()].map((p) => p.col));
  const maxRow = Math.max(0, ...[...pos.values()].map((p) => p.row));
  if (maxCol >= 12) return null;

  const hasAnySublabel = nodeList.some((n) => Boolean(n.sublabel));
  const maxPrimaryPx = Math.max(...nodeList.map((n) => estimateLabelWidthPx(n.label)));
  const maxSubPx = Math.max(
    0,
    ...nodeList.map((n) => (n.sublabel ? Math.ceil(estimateLabelWidthPx(n.sublabel) * 0.92) : 0)),
  );
  const maxCardTextPx = Math.max(maxPrimaryPx, maxSubPx);
  const maxCellW = maxCol + 1 <= 3 ? 228 : 196;
  const cellW = Math.max(152, Math.min(maxCellW, maxCardTextPx + 54));
  const cellH = hasAnySublabel ? 64 : 58;

  // Measure horizontal gap strictly from same-row adjacent-column edge labels
  // so long loopback/skip labels never inflate adjacent column spacing.
  const maxAdjEdgeLabelPx = Math.max(
    0,
    ...edges
      .filter((e) => {
        const a = pos.get(e.from);
        const b = pos.get(e.to);
        return Boolean(e.label && a && b && a.row === b.row && Math.abs(a.col - b.col) === 1);
      })
      .map((e) => estimateLabelWidthPx(e.label!)),
  );
  const hasVerticalEdgeLabel = edges.some((e) => {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    return Boolean(e.label && a && b && a.row !== b.row);
  });
  const gapX = sideBySideBoundaries
    ? Math.max(96, Math.min(148, maxAdjEdgeLabelPx + 60))
    : Math.max(64, Math.min(104, maxAdjEdgeLabelPx + 28));
  const gapY =
    boundaries.length > 0
      ? hasVerticalEdgeLabel
        ? 108
        : 96
      : hasVerticalEdgeLabel
        ? 80
        : 66;

  const components = nodeList.map((n) => {
    const p = pos.get(n.id)!;
    return {
      id: n.id,
      type: n.role,
      label: n.label,
      ...(n.sublabel ? { sublabel: n.sublabel } : {}),
      row: p.row,
      col: p.col,
      size: [cellW, cellH],
      ...(n.isDecision ? { icon: "decision" } : {}),
    };
  });

  const occupied = new Set([...pos.values()].map((p) => `${p.row},${p.col}`));
  const edgeCounts = new Map<string, number>();
  const connections = edges.map((e) => {
    const base = `${e.from}-to-${e.to}`;
    const count = (edgeCounts.get(base) ?? 0) + 1;
    edgeCounts.set(base, count);

    const a = pos.get(e.from);
    const b = pos.get(e.to);
    let sideHints: { fromSide?: string; toSide?: string } = {};
    if (a && b && a.row === b.row && Math.abs(a.col - b.col) >= 2) {
      const lo = Math.min(a.col, b.col);
      const hi = Math.max(a.col, b.col);
      let hasBetween = false;
      for (let c = lo + 1; c < hi; c++) {
        if (occupied.has(`${a.row},${c}`)) {
          hasBetween = true;
          break;
        }
      }
      if (hasBetween) {
        if (a.row === maxRow) {
          sideHints = { fromSide: "bottom", toSide: "bottom" };
        } else if (a.row === 0 && boundaries.length === 0) {
          sideHints = { fromSide: "top", toSide: "top" };
        }
      }
    }

    return {
      id: `${base}-${count}`,
      from: e.from,
      to: e.to,
      ...(e.label ? { label: e.label } : {}),
      ...(e.variant ? { variant: e.variant } : {}),
      ...sideHints,
    };
  });

  return {
    schema_version: 1,
    diagram_type: "architecture",
    meta: {
      title,
      output: "diagram.html",
      locale: "zh-CN",
      visual_preset: "classic",
      quality_profile: "showcase",
      feedback_links: false,
      legend: { mode: "hidden" },
    },
    layout: {
      mode: "grid",
      origin: boundaries.length > 0 ? [36, 48] : [28, 36],
      cols: maxCol + 1,
      cellW,
      cellH,
      gapX,
      gapY,
    },
    components,
    ...(boundaries.length > 0 ? { boundaries } : {}),
    ...(connections.length > 0 ? { connections } : {}),
  };
}

function parseFlowchart(lines: string[], explicitTitle: string | null): MermaidTranspileResult {
  const header = lines[0] ?? "";
  const isVertical = /^(?:flowchart|graph)\s+(?:TB|TD|BT)\b/i.test(header);
  const idAlloc = makeIdAllocator();
  const laneAlloc = makeIdAllocator();
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const lanes = new Map<string, { id: string; label: string }>();
  const laneStack: string[] = [];

  const upsertNode = (token: ParsedNodeToken): FlowNode => {
    const existing = nodes.get(token.rawId);
    const currentLane = laneStack.length > 0 ? laneStack[laneStack.length - 1]! : null;
    if (existing) {
      if (token.label && !existing.explicitLabel) {
        existing.label = token.label;
        if (token.sublabel) existing.sublabel = token.sublabel;
        existing.explicitLabel = true;
      }
      if (token.shape === "decision") existing.isDecision = true;
      if (token.label || token.shape) {
        let nextRole = inferRole(existing.label, existing.role, {
          isDecision: existing.isDecision,
          shape: token.shape,
        });
        if (nextRole === "backend" && existing.sublabel) {
          nextRole = inferRole(existing.sublabel, "backend", { isDecision: existing.isDecision });
        }
        if (nextRole === "backend" && existing.rawId !== existing.label) {
          nextRole = inferRole(existing.rawId, "backend", { isDecision: existing.isDecision });
        }
        existing.role = nextRole;
      }
      if (!existing.laneId && currentLane) existing.laneId = currentLane;
      return existing;
    }

    const label = token.label || token.rawId;
    const isDecision = token.shape === "decision" || /[?？]$/.test(label);
    let role = inferRole(label, "backend", { isDecision, shape: token.shape });
    if (role === "backend" && token.sublabel) {
      role = inferRole(token.sublabel, "backend", { isDecision });
    }
    if (role === "backend" && token.label && token.rawId !== token.label) {
      role = inferRole(token.rawId, "backend", { isDecision });
    }

    const node: FlowNode = {
      rawId: token.rawId,
      id: idAlloc.get(token.rawId),
      label,
      ...(token.sublabel ? { sublabel: token.sublabel } : {}),
      role,
      isDecision,
      laneId: currentLane,
      explicitLabel: Boolean(token.label),
    };
    nodes.set(token.rawId, node);
    return node;
  };

  for (let i = 1; i < lines.length; i++) {
    for (const stmt of splitTopLevelSemicolons(lines[i]!)) {
      if (!stmt || FLOW_SKIP_LINE_RE.test(stmt)) continue;

      if (/^end$/i.test(stmt)) {
        laneStack.pop();
        continue;
      }

      const subMatch = /^subgraph\s+(.+)$/i.exec(stmt);
      if (subMatch) {
        const rest = subMatch[1]!.trim();
        let laneRawId = rest;
        let laneLabel = rest;
        const bracketed = /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/.exec(rest);
        if (bracketed) {
          laneRawId = bracketed[1]!;
          laneLabel = cleanLabel(bracketed[2]!);
        } else {
          laneLabel = cleanLabel(rest);
        }
        const laneId = laneAlloc.get(laneRawId);
        if (!lanes.has(laneId)) {
          lanes.set(laneId, { id: laneId, label: laneLabel || laneId });
        }
        laneStack.push(laneId);
        continue;
      }

      const ops = findFlowEdgeOps(stmt);
      if (ops.length === 0) {
        for (const piece of splitAmpersand(stmt)) {
          const parsed = parseFlowNodeToken(piece);
          if (parsed) upsertNode(parsed);
        }
        continue;
      }

      const groups: FlowNode[][] = [];
      let cursor = 0;
      for (const op of ops) {
        const seg = stmt.slice(cursor, op.start).trim();
        const groupNodes: FlowNode[] = [];
        for (const piece of splitAmpersand(seg)) {
          const parsed = parseFlowNodeToken(piece);
          if (parsed) groupNodes.push(upsertNode(parsed));
        }
        groups.push(groupNodes);
        cursor = op.end;
      }
      const lastSeg = stmt.slice(cursor).trim();
      const tailNodes: FlowNode[] = [];
      for (const piece of splitAmpersand(lastSeg)) {
        const parsed = parseFlowNodeToken(piece);
        if (parsed) tailNodes.push(upsertNode(parsed));
      }
      groups.push(tailNodes);

      for (let g = 0; g < ops.length; g++) {
        const fromGroup = groups[g]!;
        const toGroup = groups[g + 1]!;
        const op = ops[g]!;
        for (const fromNode of fromGroup) {
          for (const toNode of toGroup) {
            const variant = inferFlowEdgeVariant(op.label, op.variant);
            edges.push({
              from: fromNode.id,
              to: toNode.id,
              ...(op.label ? { label: op.label } : {}),
              ...(variant ? { variant } : {}),
            });
          }
        }
      }
    }
  }

  const nodeList = [...nodes.values()];
  if (nodeList.length === 0) {
    return { kind: "unsupported", reason: "empty flowchart" };
  }

  // When a diagram already uses 2-line title/sublabel cards (from <br/> or ·),
  // promote sibling cards with trailing parentheticals or IP addresses (e.g.
  // "安全组 (需双向放通)", "云主机 10.0.2.16") so all cards share a uniform rhythm.
  const hasExplicitSublabel = nodeList.some((n) => Boolean(n.sublabel));
  if (hasExplicitSublabel) {
    for (const node of nodeList) {
      if (!node.sublabel) {
        const secondary = splitSecondaryCardLabel(node.label);
        if (secondary.sublabel) {
          node.label = secondary.label;
          node.sublabel = secondary.sublabel;
        }
      }
    }
  }

  const title = explicitTitle || "流程图";
  const decisionNodeIds = nodeList.filter((n) => n.isDecision).map((n) => n.id);

  const activeLanes = [...lanes.values()].filter((lane) =>
    nodeList.some((n) => n.laneId === lane.id),
  );
  const unassignedCount = nodeList.filter((n) => !n.laneId).length;
  const useLanes =
    activeLanes.length > 0 &&
    activeLanes.length + (unassignedCount > 0 ? 1 : 0) <= 6 &&
    activeLanes.every((lane) => nodeList.filter((n) => n.laneId === lane.id).length <= 6) &&
    unassignedCount <= 6;

  const workflowRows: string[] = [];
  let defaultLaneId: string | null = null;
  if (useLanes) {
    for (const lane of activeLanes) {
      workflowRows.push(`lane ${lane.id} | ${lane.label}`);
    }
    if (unassignedCount > 0) {
      defaultLaneId = laneAlloc.get("main_lane");
      workflowRows.push(`lane ${defaultLaneId} | 主流程`);
    }
  }
  for (const node of nodeList) {
    const fullLabel = node.sublabel ? `${node.label} · ${node.sublabel}` : node.label;
    if (useLanes) {
      const laneId = node.laneId ?? defaultLaneId ?? activeLanes[0]!.id;
      workflowRows.push(`${node.id} | ${fullLabel} | ${node.role} | ${laneId}`);
    } else {
      workflowRows.push(`${node.id} | ${fullLabel} | ${node.role}`);
    }
  }
  for (const edge of edges) {
    if (edge.variant) {
      workflowRows.push(`${edge.from} > ${edge.to} | ${edge.label ?? ""} | ${edge.variant}`);
    } else if (edge.label) {
      workflowRows.push(`${edge.from} > ${edge.to} | ${edge.label}`);
    } else {
      workflowRows.push(`${edge.from} > ${edge.to}`);
    }
  }

  const archRows: string[] = [];
  for (const node of nodeList) {
    const fullLabel = node.sublabel ? `${node.label} · ${node.sublabel}` : node.label;
    archRows.push(`${node.id} | ${fullLabel} | ${node.role}`);
  }
  for (const edge of edges) {
    if (edge.variant) {
      archRows.push(`${edge.from} > ${edge.to} | ${edge.label ?? ""} | ${edge.variant}`);
    } else if (edge.label) {
      archRows.push(`${edge.from} > ${edge.to} | ${edge.label}`);
    } else {
      archRows.push(`${edge.from} > ${edge.to}`);
    }
  }

  const nativeArchSpec = buildNativeArchitectureSpec(
    nodeList,
    edges,
    activeLanes,
    explicitTitle || (activeLanes.length > 0 ? "架构与流程图" : "流程图"),
    isVertical,
  );

  const workflowCandidate: ArchifyCandidate = {
    kind: "shorthand",
    diagramType: "workflow",
    title,
    rows: workflowRows,
    decisionNodeIds,
  };
  const shorthandArchCandidate: ArchifyCandidate = {
    kind: "shorthand",
    diagramType: "architecture",
    title,
    rows: archRows,
  };
  const nativeArchCandidate: ArchifyCandidate | null = nativeArchSpec
    ? {
        kind: "native",
        diagramType: "architecture",
        title: explicitTitle || "架构图",
        spec: nativeArchSpec,
      }
    : null;

  const candidates: ArchifyCandidate[] = [];
  // Prefer native `architecture` for any subgraph diagram (crisp fieldset
  // boundaries, uniform 2-line cards, serpentine U-turn avoiding wrap-around
  // wires), vertical flowcharts, and multi-line sublabel diagrams.
  if (nativeArchCandidate && (activeLanes.length > 0 || isVertical || hasExplicitSublabel)) {
    candidates.push(nativeArchCandidate, workflowCandidate, shorthandArchCandidate);
  } else {
    candidates.push(workflowCandidate);
    if (nativeArchCandidate) candidates.push(nativeArchCandidate);
    candidates.push(shorthandArchCandidate);
  }

  return {
    kind: "candidates",
    sourceType: "flowchart",
    candidates,
  };
}

/* ── Sequence Diagram Parser ───────────────────────────────────────────────── */

function inferSequenceMessageVariant(arrow: string, label: string): EdgeVariant {
  if (arrow.startsWith("--")) return "return";
  if (arrow.endsWith("x")) return "security";
  if (
    /\b(fail|error|reject|auth|verify|rollback|revoke|write|persist|lock|block)\b|失败|异常|拒绝|鉴权|校验|回滚|写表|微批|拦截/i.test(
      label,
    )
  ) {
    return "security";
  }
  if (
    /\b(async|notify|callback|webhook|fallback|retry|event|poll|sync)\b|异步|通知|回调|降级|重试|对账|推送/i.test(
      label,
    )
  ) {
    return "dashed";
  }
  return "emphasis";
}

function parseSequenceDiagram(
  lines: string[],
  explicitTitle: string | null,
): MermaidTranspileResult {
  const idAlloc = makeIdAllocator();
  const actors = new Map<string, { id: string; label: string; role: NodeRole }>();
  let title = explicitTitle || "时序图";

  interface SeqEntry {
    kind: "phase" | "message";
    label: string;
    from?: string;
    to?: string;
    variant?: EdgeVariant;
  }
  const entries: SeqEntry[] = [];

  const ensureActor = (raw: string, explicitLabel?: string, isUserActor = false): string => {
    const key = raw.trim();
    const existing = actors.get(key);
    if (existing) {
      if (explicitLabel) {
        existing.label = explicitLabel;
        if (!isUserActor) existing.role = inferRole(explicitLabel, existing.role);
      }
      return existing.id;
    }
    const id = idAlloc.get(key);
    const label = explicitLabel || cleanLabel(key);
    const role: NodeRole = isUserActor ? "frontend" : inferRole(label, "backend");
    actors.set(key, { id, label, role });
    return id;
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(?:autonumber|end|activate\s+|deactivate\s+|Note\s+|box\s+|create\s+|destroy\s+)/i.test(line)) {
      continue;
    }
    const titleMatch = /^title\s*:\s*(.+)$/i.exec(line);
    if (titleMatch) {
      title = cleanLabel(titleMatch[1]!);
      continue;
    }
    const declMatch = /^(participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (declMatch) {
      const isUser = declMatch[1]!.toLowerCase() === "actor";
      const rawName = declMatch[2]!;
      const label = declMatch[3] ? cleanLabel(declMatch[3]) : cleanLabel(rawName);
      ensureActor(rawName, label, isUser);
      continue;
    }
    const blockMatch = /^(alt|else|opt|loop|par|and|critical|option|break)\s+(.+)$/i.exec(line);
    if (blockMatch) {
      const prefix = blockMatch[1]!.toLowerCase();
      const label = cleanLabel(blockMatch[2]!);
      if (label) {
        entries.push({ kind: "phase", label: prefix === "loop" ? `循环：${label}` : label });
      }
      continue;
    }

    const msgMatch =
      /^(.+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-])?\s*(.+?)\s*:\s*(.*)$/.exec(line);
    if (msgMatch) {
      const fromRaw = msgMatch[1]!.trim();
      const arrow = msgMatch[2]!;
      const toRaw = msgMatch[4]!.trim();
      const label = cleanLabel(msgMatch[5]!) || "消息";
      const fromId = ensureActor(fromRaw);
      const toId = ensureActor(toRaw);
      const variant = inferSequenceMessageVariant(arrow, label);
      entries.push({ kind: "message", from: fromId, to: toId, label, variant });
    }
  }

  const rawMessages = entries.filter((e) => e.kind === "message");
  if (actors.size < 2 || rawMessages.length === 0) {
    return { kind: "unsupported", reason: "sequence needs at least 2 participants and 1 message" };
  }

  // Ensure visual diversity when 3+ participants all collapsed to generic backend.
  const actorList = [...actors.values()];
  if (actorList.length >= 3 && actorList.filter((a) => a.role === "backend").length === actorList.length) {
    actorList[0]!.role = "frontend";
    actorList[1]!.role = "cloud";
  }

  // Build native sequence spec with spacious Y rhythm, phase segments, and
  // auto-synthesized activation bars on call -> return lifelines.
  const edgeCounts = new Map<string, number>();
  const makeMsgId = (from: string, to: string) => {
    const base = `${from}-to-${to}`;
    const count = (edgeCounts.get(base) ?? 0) + 1;
    edgeCounts.set(base, count);
    return `${base}-${count}`;
  };

  const nativeMessages: Array<{
    id: string;
    from: string;
    to: string;
    label: string;
    y: number;
    variant: EdgeVariant;
  }> = [];
  const phases: Array<{ label: string; firstIdx: number; lastIdx: number }> = [];

  let cursorY = 172;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind === "phase") {
      const next = entries[i + 1];
      if (!next || next.kind !== "message") continue;
      if (nativeMessages.length > 0) cursorY += 32;
      phases.push({ label: entry.label, firstIdx: nativeMessages.length, lastIdx: nativeMessages.length });
    } else {
      nativeMessages.push({
        id: makeMsgId(entry.from!, entry.to!),
        from: entry.from!,
        to: entry.to!,
        label: entry.label,
        y: cursorY,
        variant: entry.variant ?? "emphasis",
      });
      if (phases.length > 0) {
        phases[phases.length - 1]!.lastIdx = nativeMessages.length - 1;
      }
      cursorY += 54;
    }
  }

  const segments = phases
    .filter((p) => p.lastIdx >= p.firstIdx && nativeMessages[p.firstIdx] && nativeMessages[p.lastIdx])
    .map((p) => ({
      from: nativeMessages[p.firstIdx]!.y - 26,
      to: nativeMessages[p.lastIdx]!.y + 20,
      label: p.label,
    }));

  // Synthesize non-overlapping activation bars for callees between call & return.
  const actorRoleById = new Map(actorList.map((a) => [a.id, a.role]));
  const openCalls = new Map<string, number>();
  const activations: Array<{ participant: string; from: number; to: number; type: NodeRole }> = [];
  for (const msg of nativeMessages) {
    if (msg.from === msg.to) continue;
    if (msg.variant !== "return") {
      if (!openCalls.has(msg.to)) {
        openCalls.set(msg.to, msg.y);
      }
    } else {
      const startedY = openCalls.get(msg.from);
      if (startedY !== undefined && msg.y > startedY) {
        activations.push({
          participant: msg.from,
          from: startedY - 4,
          to: msg.y + 4,
          type: actorRoleById.get(msg.from) ?? "backend",
        });
        openCalls.delete(msg.from);
      }
    }
  }

  const nativeBaseSpec = {
    schema_version: 1,
    diagram_type: "sequence",
    meta: {
      title,
      output: "diagram.html",
      locale: "zh-CN",
      visual_preset: "classic",
      quality_profile: "showcase",
      feedback_links: false,
      column_fit: "spread",
      legend: { mode: "hidden" },
    },
    participants: actorList.map((a) => ({ id: a.id, label: a.label, type: a.role })),
    messages: nativeMessages,
    ...(segments.length > 0 ? { segments } : {}),
  };

  // Shorthand fallback if native spec with activations/segments triggers any strict layout check.
  const rows: string[] = [];
  for (const actor of actorList) {
    rows.push(`actor ${actor.id} | ${actor.label} | ${actor.role}`);
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind === "phase") {
      const next = entries[i + 1];
      if (!next || next.kind !== "message") continue;
      rows.push(`phase | ${entry.label}`);
    } else if (entry.variant) {
      rows.push(`${entry.from} | ${entry.to} | ${entry.label} | ${entry.variant}`);
    } else {
      rows.push(`${entry.from} | ${entry.to} | ${entry.label}`);
    }
  }

  const candidates: ArchifyCandidate[] = [];
  if (activations.length > 0) {
    candidates.push({
      kind: "native",
      diagramType: "sequence",
      title,
      spec: { ...nativeBaseSpec, activations },
    });
  }
  candidates.push(
    {
      kind: "native",
      diagramType: "sequence",
      title,
      spec: nativeBaseSpec,
    },
    {
      kind: "shorthand",
      diagramType: "sequence",
      title,
      rows,
    },
  );

  return {
    kind: "candidates",
    sourceType: "sequence",
    candidates,
  };
}

/* ── State Diagram -> Archify Lifecycle Parser ─────────────────────────────── */

type LifecycleStateType =
  | "start"
  | "active"
  | "waiting"
  | "decision"
  | "success"
  | "failure"
  | "neutral"
  | "external";

function inferLifecycleStateType(
  label: string,
  opts: {
    isStart?: boolean;
    isChoice?: boolean;
    isTerminal?: boolean;
    incomingLabels?: string[];
  } = {},
): LifecycleStateType {
  if (opts.isChoice || /[?？]$/.test(label)) return "decision";
  const combined = [label, ...(opts.incomingLabels ?? [])].join(" ");
  if (
    /\b(fail|failed|error|reject|rejected|timeout|abort|aborted|cancel|cancelled|expired|invalid|unsupported)\b|失败|错误|拒绝|超时|中止|取消|异常|不支持/i.test(
      combined,
    )
  ) {
    return "failure";
  }
  if (
    /\b(fallback|degrade|degraded|wait|waiting|pending|idle|pause|paused|queued|draft|sleep)\b|降级|回退|等待|挂起|排队|空闲|草稿/i.test(
      combined,
    )
  ) {
    return "waiting";
  }
  if (
    /\b(done|complete|completed|success|succeeded|resolved|merged|ready|approved|ok|rendered|published|deployed|live)\b|完成|成功|通过|已解决|已合并|已渲染|就绪/i.test(
      combined,
    )
  ) {
    return "success";
  }
  if (opts.isStart) return "start";
  if (opts.isTerminal) return "neutral";
  return "active";
}

function findLongestSimplePath(
  startId: string,
  adjacency: Map<string, string[]>,
): string[] {
  let best: string[] = [startId];
  const visited = new Set<string>([startId]);
  const path: string[] = [startId];
  let steps = 0;

  const dfs = (current: string) => {
    if (++steps > 4000) return;
    if (path.length > best.length) {
      best = [...path];
    }
    const nexts = adjacency.get(current) ?? [];
    for (const next of nexts) {
      if (visited.has(next)) continue;
      visited.add(next);
      path.push(next);
      dfs(next);
      path.pop();
      visited.delete(next);
    }
  };
  dfs(startId);
  return best;
}

function parseStateDiagram(
  lines: string[],
  explicitTitle: string | null,
): MermaidTranspileResult {
  const idAlloc = makeIdAllocator();
  const stateLabels = new Map<string, string>();
  const choiceStates = new Set<string>();
  const startCandidates: string[] = [];
  const terminalCandidates = new Set<string>();
  const rawTransitions: Array<{ from: string; to: string; label?: string }> = [];

  const registerState = (rawId: string, label?: string): string => {
    const id = idAlloc.get(rawId);
    if (label) {
      stateLabels.set(id, label);
    } else if (!stateLabels.has(id)) {
      stateLabels.set(id, cleanLabel(rawId));
    }
    return id;
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(?:direction|note\s+|end\s*note|classDef|class|style|\}|--)/i.test(line)) continue;

    let m = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)/i.exec(line);
    if (m) {
      registerState(m[2]!, cleanLabel(m[1]!));
      continue;
    }

    m = /^state\s+([A-Za-z0-9_.-]+)\s+<<\s*(choice|fork|join)\s*>>/i.exec(line);
    if (m) {
      const id = registerState(m[1]!);
      if (m[2]!.toLowerCase() === "choice") choiceStates.add(id);
      continue;
    }

    m = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (m) {
      const fromRaw = m[1]!;
      const toRaw = m[2]!;
      const label = m[3] ? cleanLabel(m[3]) : undefined;
      if (fromRaw === "[*]" && toRaw !== "[*]") {
        const target = registerState(toRaw);
        startCandidates.push(target);
      } else if (toRaw === "[*]" && fromRaw !== "[*]") {
        const src = registerState(fromRaw);
        terminalCandidates.add(src);
      } else if (fromRaw !== "[*]" && toRaw !== "[*]") {
        const fromId = registerState(fromRaw);
        const toId = registerState(toRaw);
        rawTransitions.push({ from: fromId, to: toId, ...(label ? { label } : {}) });
      }
      continue;
    }

    m = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(line);
    if (m) {
      registerState(m[1]!, cleanLabel(m[2]!));
    }
  }

  const allIds = [...stateLabels.keys()];
  if (allIds.length < 2 || rawTransitions.length === 0) {
    return { kind: "unsupported", reason: "stateDiagram needs at least 2 states and 1 transition" };
  }

  const incomingLabels = new Map<string, string[]>();
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>(allIds.map((id) => [id, 0]));
  for (const t of rawTransitions) {
    const list = adjacency.get(t.from) ?? [];
    list.push(t.to);
    adjacency.set(t.from, list);
    inDegree.set(t.to, (inDegree.get(t.to) ?? 0) + 1);
    if (t.label) {
      const labels = incomingLabels.get(t.to) ?? [];
      labels.push(t.label);
      incomingLabels.set(t.to, labels);
    }
  }

  const startId =
    startCandidates[0] ??
    allIds.find((id) => (inDegree.get(id) ?? 0) === 0) ??
    allIds[0]!;

  let mainPath = findLongestSimplePath(startId, adjacency);
  if (mainPath.length < 2) {
    const first = rawTransitions.find((t) => t.from !== t.to);
    if (!first) {
      return { kind: "unsupported", reason: "stateDiagram has no multi-state path" };
    }
    mainPath = [first.from, first.to];
  }

  const states = allIds.map((id) => ({
    id,
    label: stateLabels.get(id)!,
    type: inferLifecycleStateType(stateLabels.get(id)!, {
      isStart: id === mainPath[0],
      isChoice: choiceStates.has(id),
      isTerminal: terminalCandidates.has(id),
      incomingLabels: incomingLabels.get(id),
    }),
  }));
  const stateTypeById = new Map(states.map((s) => [s.id, s.type]));

  const edgeCounts = new Map<string, number>();
  const transitions = rawTransitions.map((t) => {
    const base = `${t.from}-to-${t.to}`;
    const count = (edgeCounts.get(base) ?? 0) + 1;
    edgeCounts.set(base, count);
    const targetType = stateTypeById.get(t.to);
    const labelText = t.label ?? "";
    let variant: "emphasis" | "security" | "dashed" | undefined;
    if (
      targetType === "failure" ||
      /\b(fail|failed|error|reject|timeout|abort|cancel|unsupported)\b|失败|错误|拒绝|超时|异常|不支持/i.test(
        labelText,
      )
    ) {
      variant = "security";
    } else if (/\b(retry|fallback|back)\b|重试|降级|回退/i.test(labelText)) {
      variant = "dashed";
    } else if (
      targetType === "success" ||
      /\b(ok|pass|success|complete|approve)\b|成功|通过|完成/i.test(labelText)
    ) {
      variant = "emphasis";
    }
    return {
      id: `${base}-${count}`,
      from: t.from,
      to: t.to,
      ...(t.label ? { label: t.label } : {}),
      ...(variant ? { variant } : {}),
    };
  });

  const title = explicitTitle || "状态流转图";
  return {
    kind: "candidates",
    sourceType: "stateDiagram",
    candidates: [
      {
        kind: "native",
        diagramType: "lifecycle",
        title,
        spec: {
          schema_version: 3,
          diagram_type: "lifecycle",
          meta: {
            title,
            output: "diagram.html",
            locale: "zh-CN",
            visual_preset: "classic",
            quality_profile: "showcase",
            feedback_links: false,
            legend: { mode: "hidden" },
          },
          mainPath,
          states,
          transitions,
        },
      },
    ],
  };
}

/* ── ER Diagram Parser ─────────────────────────────────────────────────────── */

function parseCardinality(marker: string): "one" | "many" {
  return marker.includes("{") || marker.includes("}") ? "many" : "one";
}

function parseErDiagram(lines: string[], explicitTitle: string | null): MermaidTranspileResult {
  const idAlloc = makeIdAllocator();
  const entities = new Map<
    string,
    { id: string; label: string; fields: Array<{ name: string; type: string; keys: string[] }> }
  >();
  const relationships: Array<{
    from: string;
    to: string;
    fromCard: "one" | "many";
    toCard: "one" | "many";
    label?: string;
  }> = [];

  const ensureEntity = (
    rawName: string,
  ): { id: string; label: string; fields: Array<{ name: string; type: string; keys: string[] }> } => {
    const clean = cleanLabel(rawName);
    const id = idAlloc.get(clean);
    let entity = entities.get(id);
    if (!entity) {
      entity = { id, label: clean, fields: [] };
      entities.set(id, entity);
    }
    return entity;
  };

  let activeEntity: ReturnType<typeof ensureEntity> | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeEntity) {
      if (line === "}") {
        activeEntity = null;
        continue;
      }
      const fieldMatch = /^([^\s]+)\s+([A-Za-z][A-Za-z0-9_]*)(?:\s+([A-Za-z,\s]+?))?(?:\s+"[^"]*")?$/.exec(
        line,
      );
      if (fieldMatch) {
        const type = fieldMatch[1]!.trim();
        const name = fieldMatch[2]!.trim();
        const rawKeys = (fieldMatch[3] ?? "")
          .split(/[,\s]+/)
          .map((k) => k.trim().toLowerCase())
          .filter((k) => k === "pk" || k === "fk" || k === "uk");
        activeEntity.fields.push({ name, type, keys: rawKeys });
      }
      continue;
    }

    const blockStart = /^([A-Za-z0-9_"-]+)\s*\{$/.exec(line);
    if (blockStart) {
      activeEntity = ensureEntity(blockStart[1]!);
      continue;
    }

    const relMatch =
      /^([A-Za-z0-9_"-]+)\s+([|}o]{1,2})(?:--|\.\.)([|{o]{1,2})\s+([A-Za-z0-9_"-]+)(?:\s*:\s*(.+))?$/.exec(
        line,
      );
    if (relMatch) {
      const left = ensureEntity(relMatch[1]!);
      const right = ensureEntity(relMatch[4]!);
      const fromCard = parseCardinality(relMatch[2]!);
      const toCard = parseCardinality(relMatch[3]!);
      const label = relMatch[5] ? cleanLabel(relMatch[5]) : undefined;
      relationships.push({
        from: left.id,
        to: right.id,
        fromCard,
        toCard,
        ...(label ? { label } : {}),
      });
    }
  }

  if (entities.size === 0) {
    return { kind: "unsupported", reason: "empty erDiagram" };
  }

  const inferFkReference = (entityId: string, fieldName: string): string | null => {
    const stem = fieldName.replace(/_id$/i, "").toLowerCase();
    const neighbors = relationships
      .filter((r) => r.from === entityId || r.to === entityId)
      .map((r) => (r.from === entityId ? r.to : r.from))
      .filter((id) => id !== entityId);

    const candidates = [
      ...neighbors.filter(
        (id) => id.toLowerCase() === stem || entities.get(id)?.label.toLowerCase() === stem,
      ),
      ...neighbors,
      ...[...entities.keys()].filter((id) => id !== entityId && id.toLowerCase() === stem),
    ];

    for (const targetId of candidates) {
      const target = entities.get(targetId);
      if (!target) continue;
      const pk = target.fields.find((f) => f.keys.includes("pk")) ?? target.fields[0];
      if (pk) {
        return `${target.id}.${pk.name}`;
      }
    }
    return null;
  };

  const rows: string[] = [];
  for (const entity of entities.values()) {
    rows.push(`entity ${entity.id} | ${entity.label}`);
    for (const f of entity.fields) {
      let keys = [...f.keys];
      let ref: string | null = null;
      if (keys.includes("fk")) {
        ref = inferFkReference(entity.id, f.name);
        if (!ref) {
          keys = keys.filter((k) => k !== "fk");
        }
      }
      if (keys.length > 0 && ref) {
        rows.push(`${entity.id}.${f.name} | ${f.type} | ${keys.join(",")} | ${ref}`);
      } else if (keys.length > 0) {
        rows.push(`${entity.id}.${f.name} | ${f.type} | ${keys.join(",")}`);
      } else {
        rows.push(`${entity.id}.${f.name} | ${f.type}`);
      }
    }
  }
  for (const rel of relationships) {
    if (rel.label) {
      rows.push(`${rel.from} > ${rel.to} | ${rel.fromCard}:${rel.toCard} | ${rel.label}`);
    } else {
      rows.push(`${rel.from} > ${rel.to} | ${rel.fromCard}:${rel.toCard}`);
    }
  }

  return {
    kind: "candidates",
    sourceType: "erDiagram",
    candidates: [
      {
        kind: "shorthand",
        diagramType: "erd",
        title: explicitTitle || "实体关系图",
        rows,
      },
    ],
  };
}

/* ── Class Diagram Parser ──────────────────────────────────────────────────── */

type ArchifyClassKind = "class" | "abstract" | "interface" | "enum" | "record";
type ArchifyClassRelKind =
  | "dependency"
  | "association"
  | "inheritance"
  | "realization"
  | "composition"
  | "aggregation";

function parseVisibility(ch: string): "public" | "private" | "protected" | "package" | undefined {
  if (ch === "+") return "public";
  if (ch === "-") return "private";
  if (ch === "#") return "protected";
  if (ch === "~") return "package";
  return undefined;
}

function parseClassDiagram(lines: string[], explicitTitle: string | null): MermaidTranspileResult {
  const idAlloc = makeIdAllocator();
  interface ParsedType {
    id: string;
    label: string;
    kind: ArchifyClassKind;
    attributes: Array<{ name: string; type?: string; visibility?: string }>;
    methods: Array<{ name: string; parameters?: string; returns?: string; visibility?: string }>;
  }
  const types = new Map<string, ParsedType>();
  const rels: Array<{ from: string; to: string; kind: ArchifyClassRelKind; label?: string }> = [];

  const ensureType = (rawName: string): ParsedType => {
    const label = cleanLabel(rawName);
    const id = idAlloc.get(label);
    let item = types.get(id);
    if (!item) {
      item = { id, label, kind: "class", attributes: [], methods: [] };
      types.set(id, item);
    }
    return item;
  };

  const addMember = (target: ParsedType, rawMember: string) => {
    const trimmed = rawMember.trim();
    if (!trimmed) return;
    const stereo = /^<<\s*(interface|abstract|enumeration|enum|record)\s*>>$/i.exec(trimmed);
    if (stereo) {
      const k = stereo[1]!.toLowerCase();
      target.kind = k === "enumeration" ? "enum" : (k as ArchifyClassKind);
      return;
    }
    const vis = parseVisibility(trimmed[0]!);
    const body = vis ? trimmed.slice(1).trim() : trimmed;
    const methodMatch = /^([A-Za-z0-9_]+)\s*\(([^)]*)\)(?:\s*:?\s*(.+))?$/.exec(body);
    if (methodMatch) {
      target.methods.push({
        name: methodMatch[1]!,
        ...(methodMatch[2]?.trim() ? { parameters: methodMatch[2].trim() } : {}),
        ...(methodMatch[3]?.trim() ? { returns: methodMatch[3].trim() } : {}),
        ...(vis ? { visibility: vis } : {}),
      });
      return;
    }
    const colonField = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(body);
    if (colonField) {
      target.attributes.push({
        name: colonField[1]!,
        type: colonField[2]!.trim(),
        ...(vis ? { visibility: vis } : {}),
      });
      return;
    }
    const spaceField = /^([^\s]+)\s+([A-Za-z0-9_]+)$/.exec(body);
    if (spaceField) {
      target.attributes.push({
        name: spaceField[2]!,
        type: spaceField[1]!,
        ...(vis ? { visibility: vis } : {}),
      });
      return;
    }
    target.attributes.push({ name: body, ...(vis ? { visibility: vis } : {}) });
  };

  let activeClass: ParsedType | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeClass) {
      if (line === "}") {
        activeClass = null;
        continue;
      }
      addMember(activeClass, line);
      continue;
    }

    if (/^(?:direction|note\s+|style|classDef|cssClass|namespace)/i.test(line)) continue;

    const classBlock = /^class\s+([A-Za-z0-9_.-]+)(?:\s*\[\s*"([^"]+)"\s*\])?\s*(\{)?$/i.exec(line);
    if (classBlock) {
      const target = ensureType(classBlock[1]!);
      if (classBlock[2]) target.label = cleanLabel(classBlock[2]);
      if (classBlock[3]) activeClass = target;
      continue;
    }

    const stereoLine =
      /^<<\s*(interface|abstract|enumeration|enum|record)\s*>>\s+([A-Za-z0-9_.-]+)$/i.exec(line);
    if (stereoLine) {
      const target = ensureType(stereoLine[2]!);
      const k = stereoLine[1]!.toLowerCase();
      target.kind = k === "enumeration" ? "enum" : (k as ArchifyClassKind);
      continue;
    }

    const relMatch =
      /^([A-Za-z0-9_.-]+)\s*(?:"[^"]*"\s*)?(<\|--|<\|\.\.|--\|>|\.\.\|>|\*--|o--|--\*|--o|-->|<--|\.\.>|<.\.|--|\.\.)\s*(?:"[^"]*"\s*)?([A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(
        line,
      );
    if (relMatch) {
      const left = ensureType(relMatch[1]!);
      const op = relMatch[2]!;
      const right = ensureType(relMatch[3]!);
      const label = relMatch[4] ? cleanLabel(relMatch[4]) : undefined;
      let from = left.id;
      let to = right.id;
      let kind: ArchifyClassRelKind = "association";
      if (op === "<|--") {
        from = right.id;
        to = left.id;
        kind = "inheritance";
      } else if (op === "--|>") {
        kind = "inheritance";
      } else if (op === "<|..") {
        from = right.id;
        to = left.id;
        kind = "realization";
      } else if (op === "..|>") {
        kind = "realization";
      } else if (op === "*--" || op === "--*") {
        kind = "composition";
      } else if (op === "o--" || op === "--o") {
        kind = "aggregation";
      } else if (op === "..>" || op === "<..") {
        if (op === "<..") {
          from = right.id;
          to = left.id;
        }
        kind = "dependency";
      } else if (op === "<--") {
        from = right.id;
        to = left.id;
        kind = "association";
      }
      rels.push({ from, to, kind, ...(label ? { label } : {}) });
      continue;
    }

    const memberLine = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(line);
    if (memberLine) {
      const target = ensureType(memberLine[1]!);
      addMember(target, memberLine[2]!);
    }
  }

  const typeList = [...types.values()];
  if (typeList.length === 0) {
    return { kind: "unsupported", reason: "empty classDiagram" };
  }

  const perRow = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(typeList.length))));
  const placedTypes = typeList.map((t, index) => ({
    id: t.id,
    label: t.label,
    kind: t.kind,
    row: Math.floor(index / perRow),
    col: index % perRow,
    ...(t.attributes.length > 0 ? { attributes: t.attributes } : {}),
    ...(t.methods.length > 0 ? { methods: t.methods } : {}),
  }));

  const edgeCounts = new Map<string, number>();
  const relationships = rels.map((r) => {
    const base = `${r.from}-to-${r.to}`;
    const count = (edgeCounts.get(base) ?? 0) + 1;
    edgeCounts.set(base, count);
    return {
      id: `${base}-${count}`,
      from: r.from,
      to: r.to,
      kind: r.kind,
      ...(r.label ? { label: r.label } : {}),
    };
  });

  const title = explicitTitle || "类图";
  return {
    kind: "candidates",
    sourceType: "classDiagram",
    candidates: [
      {
        kind: "native",
        diagramType: "class",
        title,
        spec: {
          schema_version: 1,
          diagram_type: "class",
          meta: {
            title,
            output: "diagram.html",
            locale: "zh-CN",
            visual_preset: "classic",
            quality_profile: "showcase",
            feedback_links: false,
          },
          layout: { mode: "grid", gapX: 96, gapY: 72 },
          types: placedTypes,
          ...(relationships.length > 0 ? { relationships } : {}),
        },
      },
    ],
  };
}

/* ── Main Entry Point ──────────────────────────────────────────────────────── */

export function transpileMermaidToArchify(rawCode: string): MermaidTranspileResult {
  const { title, lines } = stripFrontmatterAndComments(rawCode);
  if (lines.length === 0) {
    return { kind: "unsupported", reason: "empty mermaid diagram" };
  }

  const header = lines[0]!;
  const chartMatch = CHART_HEADER_RE.exec(header);
  if (chartMatch) {
    return { kind: "chart", chartType: chartMatch[1]!.toLowerCase(), code: rawCode };
  }
  if (/^(?:flowchart|graph)\b/i.test(header)) {
    return parseFlowchart(lines, title);
  }
  if (/^sequenceDiagram\b/i.test(header)) {
    return parseSequenceDiagram(lines, title);
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(header)) {
    return parseStateDiagram(lines, title);
  }
  if (/^erDiagram\b/i.test(header)) {
    return parseErDiagram(lines, title);
  }
  if (/^classDiagram\b/i.test(header)) {
    return parseClassDiagram(lines, title);
  }

  return {
    kind: "unsupported",
    reason: `unsupported mermaid diagram header: ${header.slice(0, 40)}`,
  };
}
