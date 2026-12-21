import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { renderMermaidWithArchify, resolveArchifyRoot, shutdownArchifyWorker } from "./mermaid-archify.ts";
import { transpileMermaidToArchify } from "./mermaid-to-archify.ts";

describe("transpileMermaidToArchify", () => {
  it("transpiles branching subgraph flowchart into native architecture with boundaries and workflow fallback", () => {
    const code = `
%%{init: {'theme': 'dark'}}%%
flowchart LR
  subgraph client [客户端]
    U([用户请求]) --> UI[前端界面]
  end
  subgraph core [核心服务]
    UI -->|JWT| AUTH{鉴权校验}
    AUTH -->|通过| API[业务接口] --> DB[(SQLite 数据库)]
    AUTH -.->|失败| ERR[返回 401]
  end
  style ERR fill:#f00
`;
    const res = transpileMermaidToArchify(code);
    assert.equal(res.kind, "candidates");
    assert.equal(res.sourceType, "flowchart");
    assert.equal(res.candidates[0]?.diagramType, "architecture");
    assert.equal(res.candidates[0]?.kind, "native");
    assert.equal(res.candidates[1]?.diagramType, "workflow");

    if (res.candidates[0]?.kind === "native") {
      const spec = res.candidates[0].spec;
      const boundaries = spec.boundaries as Array<{ label: string; wraps: string[] }>;
      assert.equal(boundaries.length, 2);
      assert.equal(boundaries[0]?.label, "客户端");
      assert.equal(boundaries[1]?.label, "核心服务");
      const meta = spec.meta as Record<string, unknown>;
      assert.equal(meta.locale, "zh-CN");
      assert.equal(meta.visual_preset, "classic");
    }

    if (res.candidates[1]?.kind === "shorthand") {
      assert.ok(res.candidates[1].rows.some((r) => r.startsWith("lane client | 客户端")));
      assert.ok(res.candidates[1].rows.some((r) => r.includes("| SQLite 数据库 | database")));
      assert.ok(res.candidates[1].rows.some((r) => r.includes("AUTH > ERR | 失败 | dashed")));
      assert.deepEqual(res.candidates[1].decisionNodeIds, ["AUTH"]);
    }
  });

  it("lays out compact 2-subgraph flowchart side-by-side in native architecture", () => {
    const code = `
flowchart LR
  subgraph prep [前置准备]
    A[选虚拟网段]
  end
  subgraph run [运行阶段]
    B[起实例直通]
  end
  A -->|校验通过| B
`;
    const res = transpileMermaidToArchify(code);
    assert.equal(res.kind, "candidates");
    assert.equal(res.candidates[0]?.diagramType, "architecture");
    assert.equal(res.candidates[0]?.kind, "native");
    if (res.candidates[0]?.kind === "native") {
      const components = res.candidates[0].spec.components as Array<{ id: string; row: number; col: number }>;
      assert.equal(components.find((c) => c.id === "A")?.row, 0);
      assert.equal(components.find((c) => c.id === "A")?.col, 0);
      assert.equal(components.find((c) => c.id === "B")?.row, 0);
      assert.equal(components.find((c) => c.id === "B")?.col, 1);
    }
  });

  it("uses serpentine U-turn, 2-line sublabels, bottom loopback, and solid normal hops for serial 2-zone subgraphs", () => {
    const code = `
flowchart LR
  subgraph vpc [客户 VPC]
    CVM[云主机 10.0.2.16] --> RT[VPC 路由表<br/>VirtualCidr -> HAVIP] --> SG[安全组 (需双向放通)]
  end
  subgraph ags [AGS 平台 (NetworkConnector)]
    SG --> GW[CubeGW 业务网关<br/>HAVIP 入口 + VIP 映射表] --> VS[宿主机 CubeVS<br/>mvm_meta.vip 1:1 改写] --> SB[沙箱实例<br/>内部 169.254.68.6]
    SB -.->|同连接器 VIP 互访，在 CubeGW 内部环回| GW
  end
`;
    const res = transpileMermaidToArchify(code);
    assert.equal(res.kind, "candidates");
    assert.equal(res.candidates[0]?.kind, "native");
    assert.equal(res.candidates[0]?.diagramType, "architecture");
    if (res.candidates[0]?.kind === "native") {
      const spec = res.candidates[0].spec;
      const components = spec.components as Array<{
        id: string;
        label: string;
        sublabel?: string;
        row: number;
        col: number;
      }>;
      const byId = new Map(components.map((c) => [c.id, c]));
      // Row 0 flows L->R, Row 1 mirrors R->L so SG (col 2) drops straight down into GW (col 2).
      assert.equal(byId.get("CVM")?.col, 0);
      assert.equal(byId.get("RT")?.col, 1);
      assert.equal(byId.get("SG")?.col, 2);
      assert.equal(byId.get("GW")?.col, 2);
      assert.equal(byId.get("VS")?.col, 1);
      assert.equal(byId.get("SB")?.col, 0);
      // 2-line title + sublabel cards across all 6 nodes.
      assert.equal(byId.get("RT")?.label, "VPC 路由表");
      assert.equal(byId.get("RT")?.sublabel, "VirtualCidr -> HAVIP");
      assert.equal(byId.get("CVM")?.label, "云主机");
      assert.equal(byId.get("CVM")?.sublabel, "10.0.2.16");
      assert.equal(byId.get("SG")?.label, "安全组");
      assert.equal(byId.get("SG")?.sublabel, "需双向放通");

      const connections = spec.connections as Array<{
        from: string;
        to: string;
        variant?: string;
        fromSide?: string;
        toSide?: string;
      }>;
      // Normal solid `-->` into Security Group must NOT become red dashed security variant.
      const rtToSg = connections.find((c) => c.from === "RT" && c.to === "SG");
      assert.equal(rtToSg?.variant, undefined);
      // Bottom row loopback skips VS and routes cleanly via bottom ports.
      const loopback = connections.find((c) => c.from === "SB" && c.to === "GW");
      assert.equal(loopback?.variant, "dashed");
      assert.equal(loopback?.fromSide, "bottom");
      assert.equal(loopback?.toSide, "bottom");
    }
  });

  it("transpiles sequenceDiagram into native sequence with activations, colored calls, and phases", () => {
    const code = `
sequenceDiagram
  actor U as 用户
  participant GW as 网关
  participant DB as SQLite
  U->>GW: 发起查询
  alt 命中缓存
    GW-->>U: 立即返回
  else 未命中
    GW->>DB: 执行 FTS5 检索
    DB-->>GW: 返回匹配片段
    GW-->>U: 渲染结果
  end
`;
    const res = transpileMermaidToArchify(code);
    assert.equal(res.kind, "candidates");
    assert.equal(res.sourceType, "sequence");
    assert.equal(res.candidates[0]?.diagramType, "sequence");
    assert.equal(res.candidates[0]?.kind, "native");
    if (res.candidates[0]?.kind === "native") {
      const spec = res.candidates[0].spec;
      const activations = spec.activations as Array<{ participant: string }>;
      assert.ok(Array.isArray(activations) && activations.length >= 1);
      const messages = spec.messages as Array<{ variant: string }>;
      assert.ok(messages.some((m) => m.variant === "emphasis"));
      assert.ok(messages.some((m) => m.variant === "return"));
    }
  });

  it("transpiles stateDiagram-v2 into lifecycle spec with semantic state types from transition labels", () => {
    const code = `
stateDiagram-v2
  [*] --> Parsing
  Parsing --> ArchifyRendered : 转译并渲染成功
  Parsing --> NativeFallback : 不支持语法或异常
  ArchifyRendered --> [*]
  NativeFallback --> [*]
`;
    const res = transpileMermaidToArchify(code);
    assert.equal(res.kind, "candidates");
    assert.equal(res.candidates[0]?.diagramType, "lifecycle");
    if (res.candidates[0]?.kind === "native") {
      const mainPath = res.candidates[0].spec.mainPath as string[];
      assert.ok(mainPath.length >= 2);
      assert.equal(mainPath[0], "Parsing");
      const states = res.candidates[0].spec.states as Array<{ id: string; type: string }>;
      assert.equal(states.find((s) => s.id === "ArchifyRendered")?.type, "success");
      assert.equal(states.find((s) => s.id === "NativeFallback")?.type, "failure");
    }
  });

  it("transpiles erDiagram and classDiagram", () => {
    const er = transpileMermaidToArchify(`
erDiagram
  WORKSPACE ||--o{ AGENT : contains
  WORKSPACE {
    string id PK
    string title
  }
  AGENT {
    string id PK
    string workspace_id FK
  }
`);
    assert.equal(er.kind, "candidates");
    assert.equal(er.candidates[0]?.diagramType, "erd");

    const cls = transpileMermaidToArchify(`
classDiagram
  class MemoryLedgerReader {
    <<interface>>
    +readAgentMemories(agentId) Snapshot
  }
  class SqliteMemoryLedgerReader {
    -dbPath: string
    +readAgentMemories(agentId) Snapshot
  }
  MemoryLedgerReader <|.. SqliteMemoryLedgerReader : implements
`);
    assert.equal(cls.kind, "candidates");
    assert.equal(cls.candidates[0]?.diagramType, "class");
  });

  it("detects chart fences and reports unsupported headers cleanly", () => {
    const pie = transpileMermaidToArchify(`pie title 占比\n  "前端" : 40\n  "后端" : 60`);
    assert.equal(pie.kind, "chart");

    const gantt = transpileMermaidToArchify(`gantt\n  title Plan\n  section A\n  Task1 :a1, 2026-01-01, 3d`);
    assert.equal(gantt.kind, "unsupported");
  });
});

describe("renderMermaidWithArchify integration", () => {
  const hasArchify = Boolean(resolveArchifyRoot());

  after(() => {
    shutdownArchifyWorker();
  });

  it("avoids dynamic import() in mermaid-archify.ts so Paseo vm.Script plugin compartments execute it cleanly", () => {
    const source = readFileSync(new URL("./mermaid-archify.ts", import.meta.url), "utf8");
    const outsideWorker = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/const ARCHIFY_WORKER_SCRIPT = `[\s\S]*?`;/, "");
    assert.doesNotMatch(outsideWorker, /\bimport\s*\(/);
  });

  it("renders flowchart, branching architecture, sequence, state, erd, class, and pie with RFC polish", async () => {
    if (!hasArchify) return;

    const samples: Array<{
      name: string;
      code: string;
      expectedEngine: "archify" | "archify-chart";
      expectedType: string;
    }> = [
      {
        name: "flowchart-linear",
        code: `flowchart LR
  A([用户输入]) --> B{是否命中缓存}
  B -->|是| C[(返回缓存)]
  B -->|否| D[查询后端] --> C`,
        expectedEngine: "archify",
        expectedType: "workflow",
      },
      {
        name: "flowchart-branching-subgraphs",
        code: `flowchart LR
  subgraph client [客户端]
    MD([Markdown 代码块]) --> RPC[present.render_mermaid]
  end
  subgraph server [paseo-lumen 服务端]
    RPC --> PARSE{Mermaid 转译}
    PARSE -->|支持| ARCH[Archify 渲染器] --> CACHE[(LRU SVG 缓存)]
    PARSE -.->|未覆盖语法| FALLBACK[降级原生 Mermaid]
  end`,
        expectedEngine: "archify",
        expectedType: "architecture",
      },
      {
        name: "sequence",
        code: `sequenceDiagram
  actor U as 用户
  participant A as Paseo 客户端
  participant D as Daemon
  U->>A: 输入关键词
  A->>D: search_session_recall
  D-->>A: 返回匹配结果
  A-->>U: 展示预览`,
        expectedEngine: "archify",
        expectedType: "sequence",
      },
      {
        name: "state",
        code: `stateDiagram-v2
  [*] --> Pending
  Pending --> Running : 启动
  Running --> Completed : 完成
  Running --> Failed : 异常
  Failed --> Running : 重试`,
        expectedEngine: "archify",
        expectedType: "lifecycle",
      },
      {
        name: "erd",
        code: `erDiagram
  WORKSPACE ||--o{ AGENT : has
  WORKSPACE {
    string id PK
    string title
  }
  AGENT {
    string id PK
    string workspace_id FK
  }`,
        expectedEngine: "archify",
        expectedType: "erd",
      },
      {
        name: "class",
        code: `classDiagram
  class RecallIndex {
    +search(query) Match[]
    +getRecap(agentId) Recap
  }
  class LivingTitleService {
    +evaluateAgentTurn(agentId) void
  }
  LivingTitleService --> RecallIndex : updates`,
        expectedEngine: "archify",
        expectedType: "class",
      },
      {
        name: "pie",
        code: `pie title 缓存命中分布
  "命中" : 86
  "未命中" : 14`,
        expectedEngine: "archify-chart",
        expectedType: "pie",
      },
    ];

    for (const sample of samples) {
      const out = await renderMermaidWithArchify(sample.code);
      assert.equal(out.ok, true, `${sample.name} failed: ${out.reason ?? "unknown"}`);
      assert.equal(out.engine, sample.expectedEngine, `${sample.name} engine mismatch`);
      assert.equal(out.diagramType, sample.expectedType, `${sample.name} diagramType mismatch`);
      assert.ok(out.svg && out.svg.includes("<svg"), `${sample.name} missing SVG`);
      assert.doesNotMatch(out.svg!, /<script/i);
      if (sample.expectedEngine === "archify") {
        assert.ok(out.styles && out.styles.length > 100, `${sample.name} missing scoped CSS`);
        assert.ok(
          out.scopeClass && out.styles!.includes(`.${out.scopeClass}`),
          `${sample.name} missing scope class`,
        );
        // RFC polish invariants: solid triangular arrowheads, zero departure port dots,
        // zh-CN locale, no inferred legend, no print media or dark-theme CSS leaks.
        assert.ok(out.svg!.includes('lang="zh-CN"'), `${sample.name} missing zh-CN locale`);
        assert.doesNotMatch(out.svg!, /edge-port-/, `${sample.name} leaked departure port dots`);
        assert.doesNotMatch(
          out.svg!,
          /<g\b[^>]*\bdata-legend="/,
          `${sample.name} must not emit inferred legend`,
        );
        if (out.svg!.includes("arrowhead")) {
          assert.ok(
            out.svg!.includes('points="0 0, 10 3.5, 0 7"'),
            `${sample.name} missing solid triangle arrowhead`,
          );
          assert.ok(
            out.svg!.includes('markerUnits="userSpaceOnUse"'),
            `${sample.name} arrowhead must use userSpaceOnUse so thick edges never balloon markers`,
          );
        }
        assert.doesNotMatch(out.styles!, /@media\s+print/i, `${sample.name} leaked @media print`);
        assert.doesNotMatch(
          out.styles!,
          /\[data-theme="dark"\]/,
          `${sample.name} leaked dark theme CSS`,
        );
      } else if (sample.expectedEngine === "archify-chart" && out.svg!.includes("pele-legend-item")) {
        // Pie/chart legends must anchor start to the right of the swatch (never middle-anchor overlap).
        assert.ok(
          out.svg!.includes('text-anchor="start"'),
          `${sample.name} chart legend text must use text-anchor="start"`,
        );
        assert.ok(
          out.svg!.includes('dominant-baseline="central"'),
          `${sample.name} chart legend text must vertically center with dominant-baseline="central"`,
        );
      }
    }
  });

  it("falls back from workflow to architecture for wide graphs and supports xychart-beta + LRU caching", async () => {
    if (!hasArchify) return;

    const wide = `flowchart LR
  S1[阶段1] --> S2[阶段2] --> S3[阶段3] --> S4[阶段4] --> S5[阶段5] --> S6[阶段6] --> S7[阶段7] --> S8[阶段8]`;
    const first = await renderMermaidWithArchify(wide);
    assert.equal(first.ok, true, `wide flowchart failed: ${first.reason ?? "unknown"}`);
    assert.equal(first.engine, "archify");
    assert.ok(first.svg && first.svg.includes("<svg"));

    const second = await renderMermaidWithArchify(wide);
    assert.equal(second, first);

    const xy = await renderMermaidWithArchify(`xychart-beta
  title "响应耗时"
  x-axis ["T1", "T2", "T3"]
  y-axis "ms" 0 --> 120
  bar [45, 72, 95]`);
    assert.equal(xy.ok, true, `xychart failed: ${xy.reason ?? "unknown"}`);
    assert.equal(xy.engine, "archify-chart");
    assert.ok(xy.svg && xy.svg.includes("<svg"));
  });

  it("renders 2-zone serial VPC/AGS flow cleanly in serpentine architecture with bottom loopback clearance", async () => {
    if (!hasArchify) return;

    const loopback = `flowchart LR
  subgraph vpc [客户 VPC]
    CVM[云主机 10.0.2.16] --> RT[VPC 路由表 · VirtualCidr -> HAVIP] --> SG[安全组（需双向放通）]
  end
  subgraph ags [AGS 平台 (NetworkConnector)]
    SG --> GW[CubeGW 业务网关 · HAVIP 入口 + VIP 映射表] --> VS[宿主机 CubeVS · mvm_meta.vip 1:1 改写] --> SB[沙箱实例 · 内部 169.254.68.6]
    SB -.->|同连接器 VIP 互访 · 在 CubeGW 内部环回| GW
  end`;
    const out = await renderMermaidWithArchify(loopback);
    assert.equal(out.ok, true, `loopback architecture failed: ${out.reason ?? "unknown"}`);
    assert.equal(out.diagramType, "architecture");
    assert.ok(out.svg && out.height);
    assert.doesNotMatch(out.svg, /<g\b[^>]*\bdata-legend="/);
    // Both structural frame pills are seated and 2-line sublabels render inside cards.
    assert.ok(out.svg.includes("VirtualCidr"), "missing sublabel text");
    assert.ok(
      out.svg.includes('data-loopback-pill="dashed"'),
      "bottom loopback label should render as a centered pill on the dashed rail",
    );
    const agsFrame = /<rect\b[^>]*data-composition-frame-id="1"[^>]*>/i.exec(out.svg)?.[0];
    assert.ok(agsFrame, "missing AGS structural frame");
    const frameY = Number(/\by="([\d.-]+)"/.exec(agsFrame)?.[1]);
    const frameH = Number(/\bheight="([\d.]+)"/.exec(agsFrame)?.[1]);
    const loopPts = /data-edge-from="SB"[^>]*data-composition-points="([^"]+)"/i.exec(out.svg)?.[1];
    assert.ok(loopPts, "missing SB->GW loopback points");
    const railY = Number(loopPts.split(";")[1]?.split(",")[1]);
    assert.ok(
      frameY + frameH >= railY + 20,
      `AGS frame bottom (${frameY + frameH}) must cleanly enclose bottom loopback rail (${railY})`,
    );
    assert.ok(
      out.height >= frameY + frameH + 20,
      `Expected viewBox height >= ${frameY + frameH + 20} to clear expanded frame, got ${out.height}`,
    );
  });

  it("falls back cleanly for unsupported diagram types", async () => {
    const out = await renderMermaidWithArchify(
      "gantt\n  title Roadmap\n  section S\n  A :a1, 2026-01-01, 2d",
    );
    assert.equal(out.ok, false);
    assert.equal(out.engine, "fallback");
  });
});
