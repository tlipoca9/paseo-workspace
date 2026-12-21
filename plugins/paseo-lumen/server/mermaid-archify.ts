import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { RenderMermaidOutput } from "../shared/present-contracts.ts";
import {
  transpileMermaidToArchify,
  type ArchifyCandidate,
  type ArchifyDiagramType,
} from "./mermaid-to-archify.ts";

const MAX_CACHE_ENTRIES = 64;
const WORKER_IDLE_MS = 120_000;
const WORKER_REQUEST_TIMEOUT_MS = 15_000;

const RENDERER_SCRIPT: Record<ArchifyDiagramType, string> = {
  workflow: "renderers/workflow/render-workflow.mjs",
  architecture: "renderers/architecture/render-architecture.mjs",
  sequence: "renderers/sequence/render-sequence.mjs",
  lifecycle: "renderers/lifecycle/render-lifecycle.mjs",
  erd: "renderers/erd/render-erd.mjs",
  class: "renderers/class/render-class.mjs",
};

/**
 * Persistent ESM worker script run in a child Node process.
 *
 * Paseo executes plugin server bundles inside `vm.Script` without an
 * `importModuleDynamically` callback, so dynamic `import()` inside the plugin
 * compartment throws `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`. Running Archify
 * in a warm Node ESM child process avoids `vm.Script` restrictions while
 * keeping warm module imports (~15-30ms per diagram) and clean lifecycle
 * teardown.
 */
const ARCHIFY_WORKER_SCRIPT = `
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const root = process.env.ARCHIFY_WORKER_ROOT;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const RENDERER_SCRIPT = ${JSON.stringify(RENDERER_SCRIPT)};

const [diagramsMod, chartsMod, stagesMod] = await Promise.all([
  import(pathToFileURL(path.join(root, "explainer", "diagrams.mjs")).href),
  import(pathToFileURL(path.join(root, "explainer", "charts.mjs")).href),
  import(pathToFileURL(path.join(root, "renderers", "shared", "artifact-stages.mjs")).href),
]);

const { compileExplainerDiagram } = diagramsMod;
const { compileExplainerChart } = chartsMod;
const { runInlineStage } = stagesMod;

function extractNativeStyles(html) {
  return [...html.matchAll(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi)]
    .map((m) => m[0])
    .join("\\n");
}

async function executeSpec(diagramType, spec, qualityProfile) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-lumen-archify-"));
  try {
    const patchedSpec = structuredClone(spec);
    const meta = (patchedSpec.meta && typeof patchedSpec.meta === "object") ? patchedSpec.meta : {};
    meta.locale = "zh-CN";
    meta.visual_preset = "classic";
    meta.quality_profile = qualityProfile;
    meta.feedback_links = false;
    meta.legend = { mode: "hidden" };
    patchedSpec.meta = meta;

    const inputPath = path.join(tmpDir, "diagram.json");
    const outputPath = path.join(tmpDir, "diagram.html");
    writeFileSync(inputPath, JSON.stringify(patchedSpec), "utf8");

    const scriptPath = path.join(root, RENDERER_SCRIPT[diagramType]);
    const res = await runInlineStage([scriptPath, inputPath, outputPath], {
      env: {
        ...process.env,
        ARCHIFY_QUALITY_PROFILE: qualityProfile,
        ARCHIFY_DIAGNOSTIC_FORMAT: "json",
      },
      cwd: tmpDir,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    if (!res || res.status !== 0 || !existsSync(outputPath)) {
      return null;
    }

    const html = readFileSync(outputPath, "utf8");
    const svgMatch =
      html.match(/<svg\\b[^>]*\\bdata-quality-profile="[^"]*"[^>]*>[\\s\\S]*?<\\/svg>/) ??
      html.match(/<svg\\b[^>]*>[\\s\\S]*?<\\/svg>/);
    if (!svgMatch) return null;

    const lanes = Array.isArray(patchedSpec.lanes) ? patchedSpec.lanes : [];
    const singleLane = lanes.length === 1;
    const bareLanes =
      singleLane ||
      (lanes.length > 0 &&
        lanes.every((lane) => typeof lane?.id === "string" && /^lane-\\d+$/.test(lane.id)));

    return {
      ok: true,
      diagramType,
      rawSvg: svgMatch[0],
      rawStyles: extractNativeStyles(html),
      bareLanes,
      singleLane,
    };
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

async function handleDiagram(candidate, hashHex) {
  let spec;
  if (candidate.kind === "shorthand") {
    spec = compileExplainerDiagram(candidate.diagramType, candidate.rows, {
      title: candidate.title,
      id: "m_" + hashHex,
      quality: "showcase",
      locale: "zh-CN",
    });
    if (
      candidate.diagramType === "workflow" &&
      Array.isArray(candidate.decisionNodeIds) &&
      candidate.decisionNodeIds.length > 0 &&
      Array.isArray(spec.nodes)
    ) {
      const decisionSet = new Set(candidate.decisionNodeIds);
      for (const node of spec.nodes) {
        if (typeof node.id === "string" && decisionSet.has(node.id)) {
          node.icon = "decision";
        }
      }
    }
    const meta = (spec.meta && typeof spec.meta === "object") ? spec.meta : {};
    if (candidate.diagramType === "sequence") {
      meta.column_fit = "spread";
    }
    meta.legend = { mode: "hidden" };
    spec.meta = meta;
  } else {
    spec = structuredClone(candidate.spec);
  }

  const showcase = await executeSpec(candidate.diagramType, spec, "showcase");
  if (showcase) return showcase;
  const standard = await executeSpec(candidate.diagramType, spec, "standard");
  if (standard) return standard;
  return { ok: false, error: "renderer exited non-zero" };
}

function handleChart(code) {
  const chart = compileExplainerChart(code);
  if (chart && !chart.error && chart.svg) {
    return {
      ok: true,
      svg: chart.svg,
      type: chart.type,
      width: typeof chart.width === "number" ? Math.round(chart.width) : undefined,
      height: typeof chart.height === "number" ? Math.round(chart.height) : undefined,
    };
  }
  return { ok: false, error: chart?.error || "chart render failed" };
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    try {
      const payload =
        req.kind === "chart"
          ? handleChart(req.code)
          : await handleDiagram(req.candidate, req.hashHex);
      process.stdout.write(JSON.stringify({ id: req.id, ...payload }) + "\\n");
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }) + "\\n",
      );
    }
  });
});
`;

interface WorkerChartResponse {
  id: number;
  ok: boolean;
  svg?: string;
  type?: string;
  width?: number;
  height?: number;
  error?: string;
}

interface WorkerDiagramResponse {
  id: number;
  ok: boolean;
  diagramType?: ArchifyDiagramType;
  rawSvg?: string;
  rawStyles?: string;
  bareLanes?: boolean;
  singleLane?: boolean;
  error?: string;
}

type WorkerResponse = WorkerChartResponse | WorkerDiagramResponse;

interface PendingWorkerRequest {
  resolve: (value: WorkerResponse | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

class ArchifyWorkerClient {
  private readonly root: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingWorkerRequest>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(root: string) {
    this.root = root;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.pending.size > 0 || !this.child) return;
    this.child.unref();
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.dispose();
      }
    }, WORKER_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private ensureChild(): ChildProcessWithoutNullStreams | null {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    this.dispose();
    try {
      const child = spawn(process.execPath, ["--input-type=module", "-e", ARCHIFY_WORKER_SCRIPT], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          ARCHIFY_WORKER_ROOT: this.root,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const msg = JSON.parse(trimmed) as WorkerResponse;
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
          this.scheduleIdleShutdown();
        } catch {
          // Ignore malformed stdout lines.
        }
      });
      child.stderr.on("data", (chunk: Buffer | string) => {
        const text = String(chunk).trim();
        if (text) {
          console.error(`[paseo-lumen] archify worker stderr: ${text.slice(0, 400)}`);
        }
      });
      const failAll = (reason: string) => {
        if (this.child === child) {
          this.child = null;
        }
        if (this.rl) {
          this.rl.close();
          this.rl = null;
        }
        this.clearIdleTimer();
        if (this.pending.size > 0) {
          console.error(`[paseo-lumen] archify worker terminated (${reason})`);
          for (const [id, entry] of this.pending) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.resolve(null);
          }
        }
      };
      child.on("error", (err) => failAll(err.message));
      child.on("exit", (code, signal) => failAll(`code=${code ?? "null"} signal=${signal ?? "null"}`));
      return child;
    } catch (err) {
      console.error(
        `[paseo-lumen] failed to spawn archify worker: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  request(payload: Record<string, unknown>): Promise<WorkerResponse | null> {
    const child = this.ensureChild();
    if (!child || !child.stdin.writable) {
      return Promise.resolve(null);
    }
    this.clearIdleTimer();
    child.ref();

    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          console.error(`[paseo-lumen] archify worker request #${id} timed out`);
          this.dispose();
          resolve(null);
        }
      }, WORKER_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        console.error(
          `[paseo-lumen] archify worker write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.dispose();
        resolve(null);
      }
    });
  }

  dispose(): void {
    this.clearIdleTimer();
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    const child = this.child;
    this.child = null;
    if (child && !child.killed && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Ignore kill failures on already-exiting worker.
      }
    }
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
  }
}

let workerClient: ArchifyWorkerClient | null = null;
let workerRoot: string | null = null;
const renderCache = new Map<string, RenderMermaidOutput>();

export function shutdownArchifyWorker(): void {
  if (workerClient) {
    workerClient.dispose();
    workerClient = null;
    workerRoot = null;
  }
}

function getWorkerClient(): ArchifyWorkerClient | null {
  const root = resolveArchifyRoot();
  if (!root) return null;
  if (workerClient && workerRoot === root) {
    return workerClient;
  }
  shutdownArchifyWorker();
  workerRoot = root;
  workerClient = new ArchifyWorkerClient(root);
  return workerClient;
}

export function resolveArchifyRoot(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string | null {
  const candidates = [
    env.ARCHIFY_ROOT?.trim(),
    path.join(homeDir, ".agents", "vendor", "archify", "references", "archify"),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (
      existsSync(path.join(dir, "explainer", "diagrams.mjs")) &&
      existsSync(path.join(dir, "renderers", "shared", "artifact-stages.mjs"))
    ) {
      return dir;
    }
  }
  return null;
}

function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );
}

function sanitizeSvg(svg: string): string {
  return svg
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\b(href|xlink:href)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "");
}

function prefixSvgIds(svg: string, prefix: string): string {
  const ids = new Map<string, string>();
  for (const match of svg.matchAll(/(?<![\w-])id="([^"]+)"/g)) {
    const original = match[1]!;
    ids.set(original, `${prefix}${original}`);
  }
  return svg
    .replace(/(?<![\w-])id="([^"]+)"/g, (_, value: string) => `id="${escapeAttr(ids.get(value) ?? value)}"`)
    .replace(/url\(#([^)]+)\)/g, (_, value: string) => `url(#${ids.get(value) ?? value})`)
    .replace(
      /\b(href|xlink:href)="#([^"]+)"/g,
      (_, attr: string, value: string) => `${attr}="#${escapeAttr(ids.get(value) ?? value)}"`,
    )
    .replace(/\b(aria-labelledby|aria-describedby)="([^"]+)"/g, (_, attr: string, value: string) => {
      const mapped = value
        .split(/\s+/)
        .map((id) => ids.get(id) ?? id)
        .join(" ");
      return `${attr}="${escapeAttr(mapped)}"`;
    })
    .replace(/\s(?:tabindex="[^"]*"|role="button"|aria-pressed="[^"]*")/g, "");
}

function findMatchingCloseG(svg: string, startIndex: number): number {
  let depth = 0;
  const re = /<\/?g\b[^>]*>/gi;
  re.lastIndex = startIndex;
  let match: RegExpExecArray | null;
  while ((match = re.exec(svg)) !== null) {
    const token = match[0];
    if (token.startsWith("</g") || token.startsWith("</G")) {
      depth--;
      if (depth === 0) return re.lastIndex;
    } else if (!token.endsWith("/>")) {
      depth++;
    }
  }
  return -1;
}

const CHART_LABEL_FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Inter', system-ui, sans-serif";

function unescapeXmlText(value: string): string {
  return value
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function measureTextPx(text: string, fontSize = 11.5): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code > 127) width += fontSize * 1.06;
    else if ("mwMW@".includes(ch)) width += fontSize * 0.84;
    else if ("ilI1.,:;|!/ ".includes(ch)) width += fontSize * 0.42;
    else width += fontSize * 0.64;
  }
  return Math.ceil(width * 1.08);
}

function extractAbsolutePathCoords(d: string): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  const tokenRe = /([MLHVCSQTAZmlhvcsqtaz])|(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/g;
  let cmd = "";
  let nums: number[] = [];

  const flush = () => {
    if (!cmd || nums.length === 0) return;
    // Only inspect absolute coordinate commands; relative icons/sigils live in tiny local coords.
    if (cmd === "M" || cmd === "L" || cmd === "T") {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        pts.push({ x: nums[i]!, y: nums[i + 1]! });
      }
    } else if (cmd === "Q" || cmd === "S") {
      for (let i = 0; i + 3 < nums.length; i += 4) {
        pts.push({ x: nums[i]!, y: nums[i + 1]! });
        pts.push({ x: nums[i + 2]!, y: nums[i + 3]! });
      }
    } else if (cmd === "C") {
      for (let i = 0; i + 5 < nums.length; i += 6) {
        pts.push({ x: nums[i]!, y: nums[i + 1]! });
        pts.push({ x: nums[i + 2]!, y: nums[i + 3]! });
        pts.push({ x: nums[i + 4]!, y: nums[i + 5]! });
      }
    }
    nums = [];
  };

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(d)) !== null) {
    if (m[1]) {
      flush();
      cmd = m[1];
    } else if (m[2]) {
      const n = Number(m[2]);
      if (Number.isFinite(n)) nums.push(n);
    }
  }
  flush();
  return pts;
}

function measureMainContentBounds(
  svg: string,
  bareLanes = false,
): { maxX: number; maxY: number } | null {
  // Skip diagrams whose top-level cards/entities rely on nested SVG group transforms.
  if (/\bdata-(?:erd|class)-ui\b/.test(svg)) return null;
  const defsEnd = svg.indexOf("</defs>");
  const rawBody = defsEnd >= 0 ? svg.slice(defsEnd + "</defs>".length) : svg;
  // Strip local-coordinate sigil/brand icon groups so tiny translated glyphs never skew bounds.
  const body = rawBody.replace(
    /<g\b[^>]*\b(?:data-semantic-sigil|data-brand-mark)\b[^>]*>[\s\S]*?<\/g>/gi,
    "",
  );
  let maxX = 0;
  let maxY = 0;

  for (const m of body.matchAll(/<rect\b([^>]*?)\/?>/gi)) {
    const attrs = m[1]!;
    if (/\bwidth="100%"/.test(attrs)) continue;
    if (bareLanes && /\bdata-composition-frame-kind="lane"/.test(attrs)) continue;
    const x = Number(/\bx="([\d.-]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="([\d.-]+)"/.exec(attrs)?.[1]);
    const w = Number(/\bwidth="([\d.]+)"/.exec(attrs)?.[1]);
    const h = Number(/\bheight="([\d.]+)"/.exec(attrs)?.[1]);
    if (Number.isFinite(x) && Number.isFinite(w)) maxX = Math.max(maxX, x + w);
    if (Number.isFinite(y) && Number.isFinite(h)) maxY = Math.max(maxY, y + h);
  }
  for (const m of body.matchAll(/<circle\b([^>]*?)\/?>/gi)) {
    const attrs = m[1]!;
    const cx = Number(/\bcx="([\d.-]+)"/.exec(attrs)?.[1]);
    const cy = Number(/\bcy="([\d.-]+)"/.exec(attrs)?.[1]);
    const r = Number(/\br="([\d.]+)"/.exec(attrs)?.[1] ?? "0");
    if (Number.isFinite(cx) && Number.isFinite(r)) maxX = Math.max(maxX, cx + r);
    if (Number.isFinite(cy) && Number.isFinite(r)) maxY = Math.max(maxY, cy + r);
  }
  for (const m of body.matchAll(/<line\b([^>]*?)\/?>/gi)) {
    const attrs = m[1]!;
    const x1 = Number(/\bx1="([\d.-]+)"/.exec(attrs)?.[1]);
    const x2 = Number(/\bx2="([\d.-]+)"/.exec(attrs)?.[1]);
    const y1 = Number(/\by1="([\d.-]+)"/.exec(attrs)?.[1]);
    const y2 = Number(/\by2="([\d.-]+)"/.exec(attrs)?.[1]);
    if (Number.isFinite(x1)) maxX = Math.max(maxX, x1);
    if (Number.isFinite(x2)) maxX = Math.max(maxX, x2);
    if (Number.isFinite(y1)) maxY = Math.max(maxY, y1);
    if (Number.isFinite(y2)) maxY = Math.max(maxY, y2);
  }
  for (const m of body.matchAll(/<path\b[^>]*\bd="([^"]+)"/gi)) {
    for (const pt of extractAbsolutePathCoords(m[1]!)) {
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }
  for (const m of body.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)) {
    const attrs = m[1]!;
    const x = Number(/\bx="([\d.-]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="([\d.-]+)"/.exec(attrs)?.[1]);
    const fs = Number(/\bfont-size="([\d.]+)"/.exec(attrs)?.[1] ?? "11");
    const fontSize = Number.isFinite(fs) ? fs : 11;
    if (Number.isFinite(x)) {
      const plain = unescapeXmlText(m[2]!.replace(/<[^>]+>/g, "").trim());
      const estW = measureTextPx(plain, fontSize);
      const anchor = /\btext-anchor="([^"]+)"/.exec(attrs)?.[1] ?? "start";
      const rightX = anchor === "middle" ? x + estW / 2 : anchor === "end" ? x : x + estW;
      maxX = Math.max(maxX, rightX);
    }
    if (Number.isFinite(y)) {
      maxY = Math.max(maxY, y + Math.ceil(fontSize * 0.4));
    }
  }

  return maxX > 0 && maxY > 0 ? { maxX, maxY } : null;
}

/**
 * Seats single-line boundary labels on the top border of their structural frame
 * (classic fieldset pill style, matching the RFC diagrams) so labels have generous
 * vertical breathing room above the first row of cards inside each group.
 * Automatically moves the pill to the right (or center) corner when an incoming
 * vertical edge crosses the left portion of the frame's top border.
 */
function seatBoundaryLabelsOnFrameTop(svg: string): string {
  const frames = new Map<string, { x: number; y: number; width: number }>();
  for (const m of svg.matchAll(/<rect\b[^>]*\bdata-graph-role="structural-frame"[^>]*\/?>/gi)) {
    const tag = m[0];
    const id = /\bdata-composition-frame-id="([^"]+)"/.exec(tag)?.[1];
    const x = Number(/\bx="([\d.-]+)"/.exec(tag)?.[1]);
    const y = Number(/\by="([\d.-]+)"/.exec(tag)?.[1]);
    const width = Number(/\bwidth="([\d.]+)"/.exec(tag)?.[1]);
    if (id !== undefined && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width)) {
      frames.set(id, { x, y, width });
    }
  }
  if (frames.size === 0) return svg;

  // Collect routed edge polylines so we can keep top-border pills clear of crossing arrows.
  const edgeSegments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const m of svg.matchAll(/<path\b[^>]*\bdata-edge-from="[^"]*"[^>]*\bd="([^"]+)"/gi)) {
    const pts = extractAbsolutePathCoords(m[1]!);
    for (let i = 1; i < pts.length; i++) {
      edgeSegments.push({
        x1: pts[i - 1]!.x,
        y1: pts[i - 1]!.y,
        x2: pts[i]!.x,
        y2: pts[i]!.y,
      });
    }
  }

  const hitsEdgeBand = (xStart: number, xEnd: number, yCenter: number, halfH: number): boolean => {
    const minY = yCenter - halfH;
    const maxY = yCenter + halfH;
    for (const s of edgeSegments) {
      const segMinX = Math.min(s.x1, s.x2);
      const segMaxX = Math.max(s.x1, s.x2);
      const segMinY = Math.min(s.y1, s.y2);
      const segMaxY = Math.max(s.y1, s.y2);
      if (segMaxX < xStart || segMinX > xEnd || segMaxY < minY || segMinY > maxY) {
        continue;
      }
      return true;
    }
    return false;
  };

  return svg.replace(
    /<g\b[^>]*\bdata-graph-role="structural-frame-label"[^>]*>[\s\S]*?<\/g>/gi,
    (group) => {
      const id = /\bdata-composition-frame-id="([^"]+)"/.exec(group)?.[1];
      if (id === undefined) return group;
      const frame = frames.get(id);
      if (!frame) return group;

      const texts = [...group.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)];
      if (texts.length !== 1 || texts[0]![2]!.includes("<tspan")) return group;
      const maskMatch = /<rect\b([^>]*\bdata-graph-role="structural-frame-label-mask"[^>]*?)\/?>/i.exec(group);
      if (!maskMatch) return group;

      const textMatch = texts[0]!;
      const plainLabel = unescapeXmlText(textMatch[2]!.trim());
      const fontSize = 10;
      const maskH = 20;
      const origW = Number(/\bwidth="([\d.]+)"/.exec(maskMatch[1]!)?.[1] ?? "0");
      const maskW = Number(Math.max(origW + 8, measureTextPx(plainLabel, fontSize) + 16).toFixed(1));

      const leftX = frame.x + 14;
      const rightX = frame.x + frame.width - maskW - 14;
      const centerX = frame.x + (frame.width - maskW) / 2;
      const candidates =
        rightX > leftX + 24 ? [leftX, rightX, centerX] : [leftX];
      const chosenX =
        candidates.find((cx) => !hitsEdgeBand(cx - 8, cx + maskW + 8, frame.y, maskH / 2 + 4)) ??
        leftX;

      const maskX = Number(chosenX.toFixed(1));
      const maskY = Number((frame.y - maskH / 2).toFixed(1));

      const nextMaskAttrs = maskMatch[1]!
        .replace(/\s*\b(?:x|y|width|height|rx)="[^"]*"/gi, "")
        .trim();
      const updatedMask = `<rect ${nextMaskAttrs} x="${maskX}" y="${maskY}" width="${maskW}" height="${maskH}" rx="6"/>`;

      const textX = Number((maskX + 8).toFixed(1));
      const textY = Number((frame.y + 0.4).toFixed(1));
      const nextTextAttrs = textMatch[1]!
        .replace(/\s*\b(?:x|y|font-size|dominant-baseline)="[^"]*"/gi, "")
        .trim();
      const updatedText = `<text ${nextTextAttrs} x="${textX}" y="${textY}" font-size="${fontSize}" dominant-baseline="central">${textMatch[2]}</text>`;

      return group.replace(maskMatch[0], updatedMask).replace(textMatch[0], updatedText);
    },
  );
}

/**
 * Gives bottom U-loopback edges generous breathing room below cards, seats their
 * label pill cleanly centered on the horizontal rail with symmetric rounded
 * corners, and expands any enclosing structural frame so intra-group loopbacks
 * stay neatly inside their boundary box instead of poking outside the border.
 */
function refineBottomLoopbacksAndFrames(svg: string): string {
  // 1. Collect node boxes and structural frames.
  const nodes = new Map<string, { x: number; y: number; width: number; height: number }>();
  const openNodeRe = /<g\b[^>]*\bdata-node-id="([^"]+)"[^>]*>/g;
  let nm: RegExpExecArray | null;
  while ((nm = openNodeRe.exec(svg)) !== null) {
    const end = findMatchingCloseG(svg, nm.index);
    if (end < 0) continue;
    const chunk = svg.slice(nm.index, end);
    const rectMatch = /<rect\b([^>]+?)\/?>/.exec(chunk);
    if (!rectMatch) continue;
    const attrs = rectMatch[1]!;
    const x = Number(/\bx="([\d.-]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="([\d.-]+)"/.exec(attrs)?.[1]);
    const width = Number(/\bwidth="([\d.]+)"/.exec(attrs)?.[1]);
    const height = Number(/\bheight="([\d.]+)"/.exec(attrs)?.[1]);
    if ([x, y, width, height].every(Number.isFinite)) {
      nodes.set(nm[1]!, { x, y, width, height });
    }
  }

  interface FrameRect {
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
    members: Set<string>;
  }
  const frames: FrameRect[] = [];
  for (const m of svg.matchAll(/<rect\b[^>]*\bdata-graph-role="structural-frame"[^>]*\/?>/gi)) {
    const tag = m[0];
    const id = /\bdata-composition-frame-id="([^"]+)"/.exec(tag)?.[1];
    const x = Number(/\bx="([\d.-]+)"/.exec(tag)?.[1]);
    const y = Number(/\by="([\d.-]+)"/.exec(tag)?.[1]);
    const width = Number(/\bwidth="([\d.]+)"/.exec(tag)?.[1]);
    const height = Number(/\bheight="([\d.]+)"/.exec(tag)?.[1]);
    if (id !== undefined && [x, y, width, height].every(Number.isFinite)) {
      const members = new Set<string>();
      for (const [nodeId, n] of nodes) {
        if (
          n.x >= x - 2 &&
          n.x + n.width <= x + width + 2 &&
          n.y >= y - 2 &&
          n.y + n.height <= y + height + 2
        ) {
          members.add(nodeId);
        }
      }
      frames.push({ id, x, y, width, height, members });
    }
  }

  // 2. Detect bottom U-loopback edges (4 orthogonal points: down -> across -> up).
  interface LoopbackUpdate {
    edgeId: string;
    from: string;
    to: string;
    x1: number;
    x2: number;
    y0: number;
    newRailY: number;
    newPathD: string;
    newPoints: string;
    hasLabel: boolean;
    variant: string;
  }

  const updatesByEdgeId = new Map<string, LoopbackUpdate>();
  const rowStackCount = new Map<number, number>();

  for (const m of svg.matchAll(/<path\b([^>]*\bdata-edge-from="[^"]*"[^>]*)\/?>/gi)) {
    const attrs = m[1]!;
    const from = /\bdata-edge-from="([^"]+)"/.exec(attrs)?.[1];
    const to = /\bdata-edge-to="([^"]+)"/.exec(attrs)?.[1];
    const edgeId = /\bdata-edge-id="([^"]+)"/.exec(attrs)?.[1];
    const compPts = /\bdata-composition-points="([^"]+)"/.exec(attrs)?.[1];
    if (!from || !to || !edgeId || !compPts) continue;

    const pts = compPts
      .split(";")
      .map((pair) => pair.split(",").map(Number))
      .filter((p): p is [number, number] => p.length === 2 && p.every(Number.isFinite));
    if (pts.length !== 4) continue;

    const [p0, p1, p2, p3] = pts as [[number, number], [number, number], [number, number], [number, number]];
    const isBottomU =
      Math.abs(p0[0] - p1[0]) < 1 &&
      Math.abs(p2[0] - p3[0]) < 1 &&
      Math.abs(p1[1] - p2[1]) < 1 &&
      Math.abs(p0[1] - p3[1]) < 1 &&
      p1[1] > p0[1] + 8 &&
      Math.abs(p2[0] - p1[0]) >= 60;
    if (!isBottomU) continue;

    const y0 = p0[1];
    const rowKey = Math.round(y0);
    const stackIdx = rowStackCount.get(rowKey) ?? 0;
    rowStackCount.set(rowKey, stackIdx + 1);

    const hasLabel = /\bdata-edge-label="[^"]+"/.test(attrs);
    const classAttr = /\bclass="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const variant = classAttr.includes("a-dashed")
      ? "dashed"
      : classAttr.includes("a-security")
        ? "security"
        : classAttr.includes("a-emphasis")
          ? "emphasis"
          : "default";

    const drop = (hasLabel ? 36 : 28) + stackIdx * 28;
    const newRailY = Math.max(p1[1], Number((y0 + drop).toFixed(1)));
    const x1 = p0[0];
    const x2 = p3[0];
    const dir = x2 >= x1 ? 1 : -1;
    const r = Number(Math.min(8, Math.abs(x2 - x1) / 4, (newRailY - y0) / 2).toFixed(1));
    const newPathD = `M ${x1} ${y0} L ${x1} ${Number((newRailY - r).toFixed(1))} Q ${x1} ${newRailY} ${Number((x1 + dir * r).toFixed(1))} ${newRailY} L ${Number((x2 - dir * r).toFixed(1))} ${newRailY} Q ${x2} ${newRailY} ${x2} ${Number((newRailY - r).toFixed(1))} L ${x2} ${y0}`;
    const newPoints = `${x1},${y0};${x1},${newRailY};${x2},${newRailY};${x2},${y0}`;

    updatesByEdgeId.set(edgeId, {
      edgeId,
      from,
      to,
      x1,
      x2,
      y0,
      newRailY,
      newPathD,
      newPoints,
      hasLabel,
      variant,
    });
  }

  if (updatesByEdgeId.size === 0) return svg;

  // 3. Rewrite both the crossover underlay and main edge paths for each loopback.
  let out = svg.replace(
    /<g\b[^>]*\bdata-graph-role="automatic-crossover"[^>]*>[\s\S]*?<\/g>/gi,
    (group) => {
      const edgeId = /\bdata-edge-id="([^"]+)"/.exec(group)?.[1];
      if (!edgeId) return group;
      const upd = updatesByEdgeId.get(edgeId);
      if (!upd) return group;
      return group
        .replace(/\bd="[^"]*"/g, `d="${upd.newPathD}"`)
        .replace(/\bdata-composition-points="[^"]*"/, `data-composition-points="${upd.newPoints}"`);
    },
  );

  // 4. Center each loopback label cleanly as a crisp pill directly on its rail.
  out = out.replace(
    /<g\b([^>]*\bdata-edge-id="([^"]+)"[^>]*)>[\s\S]*?<\/g>/gi,
    (group, _attrs: string, edgeId: string) => {
      const upd = updatesByEdgeId.get(edgeId);
      if (!upd || !upd.hasLabel) return group;
      const rectMatch = /<rect\b([^>]*?)\/?>/i.exec(group);
      const textMatch = /<text\b([^>]*)>([\s\S]*?)<\/text>/i.exec(group);
      if (!rectMatch || !textMatch) return group;

      const plainLabel = unescapeXmlText(textMatch[2]!.replace(/<[^>]+>/g, "").trim());
      const fontSize = 9.5;
      const pillH = 20;
      const origW = Number(/\bwidth="([\d.]+)"/.exec(rectMatch[1]!)?.[1] ?? "0");
      const maxSpanW = Math.max(80, Math.abs(upd.x2 - upd.x1) - 48);
      const pillW = Number(
        Math.min(maxSpanW, Math.max(origW + 14, measureTextPx(plainLabel, fontSize) + 22)).toFixed(1),
      );
      const midX = Number(((upd.x1 + upd.x2) / 2).toFixed(1));
      const rectX = Number((midX - pillW / 2).toFixed(1));
      const rectY = Number((upd.newRailY - pillH / 2).toFixed(1));

      const nextRectAttrs = rectMatch[1]!
        .replace(/\s*\b(?:x|y|width|height|rx|data-loopback-pill)="[^"]*"/gi, "")
        .trim();
      const updatedRect = `<rect ${nextRectAttrs} data-loopback-pill="${upd.variant}" x="${rectX}" y="${rectY}" width="${pillW}" height="${pillH}" rx="10"/>`;

      const textY = Number((upd.newRailY + 0.4).toFixed(1));
      const nextTextAttrs = textMatch[1]!
        .replace(/\s*\b(?:x|y|font-size|dominant-baseline|text-anchor)="[^"]*"/gi, "")
        .trim();
      const updatedText = `<text ${nextTextAttrs} x="${midX}" y="${textY}" font-size="${fontSize}" text-anchor="middle" dominant-baseline="central">${textMatch[2]}</text>`;

      return group.replace(rectMatch[0], updatedRect).replace(textMatch[0], updatedText);
    },
  );

  // 5. Expand any enclosing structural frame so intra-frame loopbacks stay cleanly inside.
  const frameBottomNeeded = new Map<string, number>();
  for (const upd of updatesByEdgeId.values()) {
    const enclosing = frames.find((f) => f.members.has(upd.from) && f.members.has(upd.to));
    if (!enclosing) continue;
    const requiredBottom = Math.ceil(upd.newRailY + (upd.hasLabel ? 26 : 20));
    const currentBottom = enclosing.y + enclosing.height;
    if (requiredBottom <= currentBottom) continue;
    // Defensive guard: never expand into another frame placed directly underneath.
    const wouldHitLowerFrame = frames.some(
      (other) =>
        other.id !== enclosing.id &&
        other.y >= currentBottom - 2 &&
        other.y < requiredBottom + 10 &&
        other.x < enclosing.x + enclosing.width &&
        other.x + other.width > enclosing.x,
    );
    if (wouldHitLowerFrame) continue;
    frameBottomNeeded.set(
      enclosing.id,
      Math.max(frameBottomNeeded.get(enclosing.id) ?? currentBottom, requiredBottom),
    );
  }

  if (frameBottomNeeded.size > 0) {
    out = out.replace(/<rect\b[^>]*\bdata-graph-role="structural-frame"[^>]*\/?>/gi, (tag) => {
      const id = /\bdata-composition-frame-id="([^"]+)"/.exec(tag)?.[1];
      if (!id) return tag;
      const targetBottom = frameBottomNeeded.get(id);
      if (targetBottom === undefined) return tag;
      const y = Number(/\by="([\d.-]+)"/.exec(tag)?.[1]);
      if (!Number.isFinite(y)) return tag;
      const newH = Math.round(targetBottom - y);
      return tag.replace(/\bheight="[\d.]+"/, `height="${newH}"`);
    });
  }

  return out;
}

/**
 * Ensures the SVG viewBox always clears every routed back-edge, seated boundary
 * pill, and label with generous breathing room while trimming excessive trailing
 * empty bands on compact diagrams.
 */
function tightenDiagramViewBox(svg: string, bareLanes = false): string {
  const openSvgMatch = /^<svg\b[^>]*>/i.exec(svg);
  if (!openSvgMatch) return svg;
  const vbMatch = /\bviewBox="([\d.-]+)[ ,]+([\d.-]+)[ ,]+([\d.]+)[ ,]+([\d.]+)"/.exec(
    openSvgMatch[0],
  );
  if (!vbMatch) return svg;
  const vbX = Number(vbMatch[1]);
  const vbY = Number(vbMatch[2]);
  const vbW = Number(vbMatch[3]);
  const vbH = Number(vbMatch[4]);
  if (![vbX, vbY, vbW, vbH].every(Number.isFinite) || vbW <= 0 || vbH <= 0) {
    return svg;
  }

  const bounds = measureMainContentBounds(svg, bareLanes);
  if (!bounds) return svg;

  // Ensure seated top boundary label pills keep at least 14px top breathing room.
  let minTopY = vbY + 14;
  for (const m of svg.matchAll(/<rect\b[^>]*\bdata-graph-role="structural-frame-label-mask"[^>]*\/?>/gi)) {
    const y = Number(/\by="([\d.-]+)"/.exec(m[0])?.[1]);
    if (Number.isFinite(y)) minTopY = Math.min(minTopY, y);
  }
  const nextVbY = minTopY < vbY + 14 ? Math.floor(minTopY - 14) : vbY;
  const topShift = vbY - nextVbY;

  const minSafeW = Math.ceil(bounds.maxX - vbX + 28);
  const minSafeH = Math.ceil(bounds.maxY - nextVbY + 24);
  let newW = Math.max(vbW, minSafeW);
  let newH = Math.max(vbH + topShift, minSafeH);

  // Trim excessive trailing whitespace on compact diagrams so they center cleanly.
  if (vbW - (bounds.maxX - vbX) > 64) {
    newW = Math.max(260, Math.ceil(bounds.maxX - vbX + 34));
  }
  if (newH - (bounds.maxY - nextVbY) > 52) {
    newH = Math.max(120, Math.ceil(bounds.maxY - nextVbY + 28));
  }

  if (
    nextVbY === vbY &&
    Math.round(newW) === Math.round(vbW) &&
    Math.round(newH) === Math.round(vbH)
  ) {
    return svg;
  }

  const finalW = Math.round(newW);
  const finalH = Math.round(newH);
  return svg.replace(/^<svg\b[^>]*>/i, (tag) => {
    let next = tag.replace(/\bviewBox="[^"]*"/, `viewBox="${vbX} ${nextVbY} ${finalW} ${finalH}"`);
    if (/\bwidth="[\d.]+"/.test(next)) {
      next = next.replace(/\bwidth="[\d.]+"/, `width="${finalW}"`);
    }
    if (/\bheight="[\d.]+"/.test(next)) {
      next = next.replace(/\bheight="[\d.]+"/, `height="${finalH}"`);
    }
    return next;
  });
}

/**
 * Fixes Pele (Archify Chart) SVG legend positioning defects:
 * Pele emits legend labels with `text-anchor="middle"` at an estimated midpoint,
 * which shifts text leftward on top of the color swatch whenever the rendered
 * font metrics (e.g. CJK or wider Latin fonts) exceed Pele's guess.
 * Rewrite every `.pele-legend-item` label to `text-anchor="start"` anchored 8px
 * to the right of its swatch, vertically centered via `dominant-baseline="central"`,
 * and widen the SVG `viewBox` if needed so labels never clip on the right.
 */
function polishArchifyChartSvg(svg: string): string {
  const vbMatch = /\bviewBox="([\d.-]+)[ ,]+([\d.-]+)[ ,]+([\d.]+)[ ,]+([\d.]+)"/.exec(svg);
  const vbX = vbMatch ? Number(vbMatch[1]) : 0;
  const vbY = vbMatch ? Number(vbMatch[2]) : 0;
  const vbW = vbMatch ? Number(vbMatch[3]) : 0;
  const vbH = vbMatch ? Number(vbMatch[4]) : 0;

  let maxRightNeeded = vbX + vbW;

  let out = svg.replace(
    /<g\b[^>]*\bclass="[^"]*\bpele-legend-item\b[^"]*"[^>]*>[\s\S]*?<\/g>/gi,
    (itemMarkup) => {
      const rectMatch = /<rect\b([^>]*?)\/?>/i.exec(itemMarkup);
      const textMatch = /<text\b([^>]*)>([\s\S]*?)<\/text>/i.exec(itemMarkup);
      if (!rectMatch || !textMatch) return itemMarkup;

      const rAttrs = rectMatch[1]!;
      const rx = Number(/\bx="([\d.-]+)"/.exec(rAttrs)?.[1]);
      const ry = Number(/\by="([\d.-]+)"/.exec(rAttrs)?.[1]);
      const rw = Number(/\bwidth="([\d.]+)"/.exec(rAttrs)?.[1]);
      const rh = Number(/\bheight="([\d.]+)"/.exec(rAttrs)?.[1]);
      if (![rx, ry, rw, rh].every(Number.isFinite)) return itemMarkup;

      const labelX = Number((rx + rw + 8).toFixed(1));
      const labelY = Number((ry + rh / 2 + 0.4).toFixed(1));
      const plainLabel = unescapeXmlText(textMatch[2]!.replace(/<[^>]+>/g, "").trim());
      const estWidth = measureTextPx(plainLabel, 11.5);
      maxRightNeeded = Math.max(maxRightNeeded, labelX + estWidth + 20);

      let nextAttrs = textMatch[1]!
        .replace(/\s*\bx="[^"]*"/gi, "")
        .replace(/\s*\by="[^"]*"/gi, "")
        .replace(/\s*\btext-anchor="[^"]*"/gi, "")
        .replace(/\s*\bdominant-baseline="[^"]*"/gi, "")
        .replace(/\s*\bfont-family="[^"]*"/gi, "");
      nextAttrs += ` x="${labelX}" y="${labelY}" text-anchor="start" dominant-baseline="central" font-family="${CHART_LABEL_FONT_FAMILY}"`;

      return itemMarkup.replace(textMatch[0], `<text${nextAttrs}>${textMatch[2]}</text>`);
    },
  );

  if (vbW > 0 && vbH > 0 && maxRightNeeded > vbX + vbW) {
    const newW = Math.ceil(maxRightNeeded - vbX);
    out = out.replace(
      /\bviewBox="[^"]*"/,
      `viewBox="${vbX} ${vbY} ${newW} ${vbH}"`,
    );
    // Keep chart title centered across the widened canvas.
    out = out.replace(
      /(<text\b[^>]*\bclass="[^"]*\bpele-title\b[^"]*"[^>]*>[\s\S]*?<tspan\b[^>]*\bx=")[\d.-]+(")/i,
      `$1${(vbX + newW / 2).toFixed(1)}$2`,
    );
  }

  return out;
}

/**
 * Editorial SVG polish passes (modeled on the RFC diagram aesthetics pipeline):
 * 1. Replace Archify's open V-chevron arrowheads with crisp fixed-size solid
 *    triangular arrowheads (`markerUnits="userSpaceOnUse"`, 10×7px) and strip
 *    departure port dots so thick emphasis edges never balloon arrowheads over
 *    tight corners.
 * 2. Normalize structural frame stroke widths to crisp 1.25px hairlines.
 * 3. Re-center single-line bare node labels (such as lifecycle start states
 *    without a left icon) inside their cards.
 * 4. Keep viewBox bounds tight while guaranteeing clearance for bottom back-edges.
 */
function polishArchifySvg(svg: string, bareLanes = false): string {
  let out = svg;

  // Pass 1: Crisp fixed-size solid triangular arrowheads & clean arrow starts (no departure dots).
  out = out.replace(
    /<marker\b([^>]*\bid="[^"]*arrowhead[^"]*"[^>]*)>([\s\S]*?)<\/marker>/gi,
    (_full, rawAttrs: string, inner: string) => {
      const cleanedAttrs = rawAttrs
        .replace(/\s*\b(?:markerUnits|viewBox|markerWidth|markerHeight|refX|refY|orient)="[^"]*"/gi, "")
        .trim();
      const updatedInner = inner.replace(
        /(<polygon\b[^>]*\bpoints=")[^"]+(")/i,
        "$10 0, 10 3.5, 0 7$2",
      );
      return `<marker ${cleanedAttrs} markerUnits="userSpaceOnUse" viewBox="0 0 10 7" markerWidth="10" markerHeight="7" refX="8.8" refY="3.5" orient="auto">${updatedInner}</marker>`;
    },
  );
  out = out.replace(/\s+marker-start="url\(#[^"]*edge-port-[^"]*\)"/gi, "");
  out = out.replace(/<marker\b[^>]*\bid="[^"]*edge-port-[^"]*"[^>]*>[\s\S]*?<\/marker>/gi, "");

  // Pass 2: Crisp 1.25px structural frame borders.
  out = out.replace(/<rect\b[^>]*data-graph-role="structural-frame"[^>]*\/?>/gi, (tag) => {
    if (/\bstroke-width="[^"]*"/.test(tag)) {
      return tag.replace(/\bstroke-width="[^"]*"/, 'stroke-width="1.25"');
    }
    return tag.replace(/(\s*\/?>)$/, ' stroke-width="1.25"$1');
  });

  // Pass 3: Re-center bare single-line node labels (e.g. lifecycle start state
  // that has an exterior initial-marker arrow but no interior left sigil icon).
  const chunks: string[] = [];
  const openNodeRe = /<g\b[^>]*\bdata-node-id="[^"]+"[^>]*>/g;
  let pos = 0;
  let nodeMatch: RegExpExecArray | null;
  while ((nodeMatch = openNodeRe.exec(out)) !== null) {
    if (nodeMatch.index < pos) continue;
    const end = findMatchingCloseG(out, nodeMatch.index);
    if (end < 0) continue;
    chunks.push(out.slice(pos, nodeMatch.index));
    let group = out.slice(nodeMatch.index, end);
    pos = end;

    const withoutExternalMarker = group.replace(
      /<g\b[^>]*data-lifecycle-initial-marker[^>]*>[\s\S]*?<\/g>/gi,
      "",
    );
    if (
      !withoutExternalMarker.includes("data-semantic-sigil") &&
      !withoutExternalMarker.includes("data-brand-mark") &&
      !withoutExternalMarker.includes("<circle")
    ) {
      const texts = [...group.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)];
      if (texts.length === 1) {
        const textMatch = texts[0]!;
        const textAttrs = textMatch[1]!;
        const textInner = textMatch[2]!;
        if (
          textAttrs.includes("data-node-label") &&
          !textInner.includes("<tspan") &&
          textAttrs.includes('text-anchor="start"')
        ) {
          const rectMatch = /<rect\b([^>]+?)\/?>/.exec(group);
          const rx = rectMatch ? /\bx="([^"]+)"/.exec(rectMatch[1]!) : null;
          const rw = rectMatch ? /\bwidth="([^"]+)"/.exec(rectMatch[1]!) : null;
          if (rx && rw) {
            const centerX = Math.round((Number(rx[1]) + Number(rw[1]) / 2) * 10) / 10;
            if (Number.isFinite(centerX)) {
              const updatedText = textMatch[0]
                .replace(/\bx="[^"]*"/, `x="${centerX}"`)
                .replace(/\btext-anchor="start"/, 'text-anchor="middle"');
              group = group.replace(textMatch[0], updatedText);
            }
          }
        }
      }
    }

    chunks.push(group);
  }
  chunks.push(out.slice(pos));
  return tightenDiagramViewBox(
    refineBottomLoopbacksAndFrames(seatBoundaryLabelsOnFrameTop(chunks.join(""))),
    bareLanes,
  );
}

function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i]!;
    if (quote) {
      if (c === quote && selector[i - 1] !== "\\") quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "(" || c === "[") {
      depth++;
    } else if (c === ")" || c === "]") {
      if (depth > 0) depth--;
    } else if (c === "," && depth === 0) {
      parts.push(selector.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selector.slice(start));
  return parts;
}

const NON_CLASSIC_PRESET_RE =
  /\[data-preset="(?:signal-flow|blueprint|editorial|sketch|pastel|playbook|notebook)"\]/;

const INTERACTIVE_OR_CHROME_RE =
  /\[data-(?:sketch|focus-active|reach-active|route-active|lens-active|legend-preview-active|relationship-direct-active|intent-trace-active|share-route|share-reach|embed|present|edit-overlay|edit-guide)\b|:(?:hover|focus|focus-visible|focus-within|active)\b/;

function scopeNativeCss(styles: string, scope: string, prefix: string, svg: string): string {
  const css = styles
    .replace(/<style[^>]*>/gi, "")
    .replace(/<\/style>/gi, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");

  const presentClasses = new Set<string>(
    [...svg.matchAll(/\bclass="([^"]*)"/g)].flatMap((m) => m[1]!.split(/\s+/)).filter(Boolean),
  );
  const applies = (selector: string) =>
    [...selector.replace(/:not\([^)]*\)/g, "").matchAll(/\.([A-Za-z_][\w-]*)/g)].every((m) =>
      presentClasses.has(m[1]!),
    );

  const transform = (input: string): string => {
    let result = "";
    let cursor = 0;
    while (cursor < input.length) {
      const opening = input.indexOf("{", cursor);
      if (opening < 0) break;
      const selector = input.slice(cursor, opening).trim();
      let depth = 1;
      let end = opening + 1;
      let quote = "";
      for (; end < input.length && depth > 0; end++) {
        const c = input[end]!;
        if (quote) {
          if (c === quote && input[end - 1] !== "\\") quote = "";
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === "{") {
          depth++;
        } else if (c === "}") {
          depth--;
        }
      }
      const body = input
        .slice(opening + 1, end - 1)
        .replace(/url\(#([^)]+)\)/g, (_, id: string) => `url(#${prefix}${id})`);
      cursor = end;

      if (selector.startsWith("@media") || selector.startsWith("@supports") || selector.startsWith("@layer")) {
        if (/^@media\s+print\b/i.test(selector)) continue;
        const inner = transform(body);
        if (inner) result += `${selector}{${inner}}`;
        continue;
      }
      if (selector.startsWith("@")) continue;

      const selectors = splitSelectorList(selector)
        .map((raw) => {
          let s = raw.trim();
          if (!s) return null;
          if (/(^|[\s>+~])body(?:\b|$)/.test(s)) return null;
          if (INTERACTIVE_OR_CHROME_RE.test(s)) return null;
          if (/\[data-theme="dark"\]/.test(s)) return null;
          if (NON_CLASSIC_PRESET_RE.test(s) && !s.includes('data-preset="classic"')) {
            return null;
          }

          s = s.replace(/\.diagram-container\s*>\s*svg\b/g, "svg");
          if (/\.diagram-container\b/.test(s)) return null;

          if (!applies(s)) return null;

          let next = s.replace(/#([A-Za-z][\w-]*)/g, (_, id: string) => `#${prefix}${id}`);
          next = next.replace(/^:root\b|^html\b/, scope);
          if (next.startsWith("[data-theme=") || next.startsWith("[data-preset=")) {
            next = scope + next;
          }
          return next.startsWith(scope) ? next : `${scope} ${next}`;
        })
        .filter((s): s is string => Boolean(s));

      if (selectors.length > 0) {
        result += `${selectors.join(",")}{${body}}`;
      }
    }
    return result;
  };

  return transform(css);
}

function parseViewBoxDimensions(svg: string): { width?: number; height?: number } {
  const m = /\bviewBox=["'][\d.-]+[ ,]+[\d.-]+[ ,]+([\d.]+)[ ,]+([\d.]+)["']/.exec(svg);
  if (!m) return {};
  const width = Number(m[1]);
  const height = Number(m[2]);
  return {
    ...(Number.isFinite(width) && width > 0 ? { width: Math.round(width) } : {}),
    ...(Number.isFinite(height) && height > 0 ? { height: Math.round(height) } : {}),
  };
}

function cacheSet(key: string, value: RenderMermaidOutput): void {
  if (renderCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  renderCache.set(key, value);
}

async function renderArchifyCandidate(
  worker: ArchifyWorkerClient,
  candidate: ArchifyCandidate,
  hashHex: string,
): Promise<RenderMermaidOutput | null> {
  const res = (await worker.request({
    kind: "diagram",
    candidate,
    hashHex,
  })) as WorkerDiagramResponse | null;
  if (!res || !res.ok || !res.rawSvg) {
    return null;
  }

  const scopeClass = `pp-af-${hashHex}`;
  const idPrefix = `${scopeClass}-`;
  const rawSvg = sanitizeSvg(res.rawSvg);
  const polishedSvg = polishArchifySvg(rawSvg, Boolean(res.bareLanes));
  const svg = prefixSvgIds(polishedSvg, idPrefix);
  const styles = scopeNativeCss(res.rawStyles ?? "", `.${scopeClass}`, idPrefix, polishedSvg);
  const dims = parseViewBoxDimensions(svg);

  return {
    ok: true,
    engine: "archify",
    diagramType: res.diagramType ?? candidate.diagramType,
    svg,
    styles,
    scopeClass,
    bareLanes: Boolean(res.bareLanes),
    singleLane: Boolean(res.singleLane),
    ...dims,
  };
}

export async function renderMermaidWithArchify(rawCode: string): Promise<RenderMermaidOutput> {
  const normalized = rawCode.trim();
  if (!normalized) {
    return { ok: false, engine: "fallback", reason: "empty mermaid diagram" };
  }

  const hashHex = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  const cached = renderCache.get(hashHex);
  if (cached) {
    renderCache.delete(hashHex);
    renderCache.set(hashHex, cached);
    return cached;
  }

  const transpiled = transpileMermaidToArchify(normalized);
  if (transpiled.kind === "unsupported") {
    const out: RenderMermaidOutput = {
      ok: false,
      engine: "fallback",
      reason: transpiled.reason,
    };
    cacheSet(hashHex, out);
    return out;
  }

  const worker = getWorkerClient();
  if (!worker) {
    return { ok: false, engine: "fallback", reason: "archify runtime not available" };
  }

  if (transpiled.kind === "chart") {
    const chart = (await worker.request({
      kind: "chart",
      code: transpiled.code,
    })) as WorkerChartResponse | null;
    if (chart && chart.ok && chart.svg) {
      const scopeClass = `pp-af-${hashHex}`;
      const cleaned = polishArchifyChartSvg(
        sanitizeSvg(chart.svg).replace(
          /^<svg\b[^>]*>/,
          (tag) => tag.replace(/\s(?:width|height)="[^"]*"/g, ""),
        ),
      );
      const svg = prefixSvgIds(cleaned, `${scopeClass}-`);
      const dims = parseViewBoxDimensions(svg);
      const out: RenderMermaidOutput = {
        ok: true,
        engine: "archify-chart",
        diagramType: chart.type || transpiled.chartType,
        svg,
        scopeClass,
        width: dims.width ?? (typeof chart.width === "number" ? Math.round(chart.width) : undefined),
        height: dims.height ?? (typeof chart.height === "number" ? Math.round(chart.height) : undefined),
      };
      cacheSet(hashHex, out);
      return out;
    }
    return {
      ok: false,
      engine: "fallback",
      reason: chart?.error || "archify chart render failed",
    };
  }

  for (const candidate of transpiled.candidates) {
    const rendered = await renderArchifyCandidate(worker, candidate, hashHex);
    if (rendered) {
      cacheSet(hashHex, rendered);
      return rendered;
    }
  }

  const fallback: RenderMermaidOutput = {
    ok: false,
    engine: "fallback",
    reason: `archify could not render ${transpiled.sourceType}`,
  };
  cacheSet(hashHex, fallback);
  return fallback;
}
