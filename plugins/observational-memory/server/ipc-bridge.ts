import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface IpcBridgeHandlers {
  onAgyPreInvocation(input: {
    agentId: string;
    conversationId: string | null;
    invocationNum: number | null;
    transcriptPath: string | null;
    payload: Record<string, unknown>;
  }): Promise<{
    injectSystemMessage?: string;
    terminate?: boolean;
  }>;
  onAgyPostInvocation(input: {
    agentId: string;
    conversationId: string | null;
    invocationNum: number | null;
    transcriptPath: string | null;
    payload: Record<string, unknown>;
  }): Promise<void>;
  onCursorPreCompact(input: {
    agentId: string;
    contextTokens: number | null;
    contextWindowSize: number | null;
    trigger: string | null;
    payload: Record<string, unknown>;
  }): Promise<void>;
  onCursorPostToolUse(input: {
    agentId: string;
    toolName: string | null;
    payload: Record<string, unknown>;
  }): Promise<{ additionalContext?: string }>;
  onCodexSessionStart(input: {
    agentId: string;
    source: string | null;
    payload: Record<string, unknown>;
  }): Promise<{ additionalContext?: string }>;
}

export interface OmIpcBridge {
  readonly baseUrl: string;
  readonly token: string;
  readonly active: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
}

const MAX_BODY_BYTES = 512 * 1024;
const AGY_DEDUPE_MAX_ENTRIES = 1_000;

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function tokensEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function createOmIpcBridge(handlers: IpcBridgeHandlers): OmIpcBridge {
  const token = randomBytes(24).toString("hex");
  let server: http.Server | null = null;
  let baseUrl = "";
  let active = false;

  // Antigravity can double-fire hooks when `~/.agents/hooks.json` is reachable via symlink.
  // Deduplicate by `(hookKind, agentId, conversationId, invocationNum)`.
  const seenAgyInvocations = new Set<string>();
  const recordAgyKey = (key: string): boolean => {
    if (seenAgyInvocations.has(key)) return false;
    if (seenAgyInvocations.size >= AGY_DEDUPE_MAX_ENTRIES) {
      const oldest = seenAgyInvocations.values().next().value;
      if (oldest) seenAgyInvocations.delete(oldest);
    }
    seenAgyInvocations.add(key);
    return true;
  };

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer || !tokensEqual(token, bearer)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: "Invalid JSON body" });
      return;
    }

    const agentIdHeader = req.headers["x-paseo-om-agent-id"];
    const agentId =
      (typeof agentIdHeader === "string" ? agentIdHeader.trim() : "") ||
      readString(body.agentId) ||
      "";
    if (!agentId) {
      sendJson(res, 200, {});
      return;
    }

    try {
      if (url === "/hook/agy/pre-invocation") {
        const conversationId =
          readString(body.conversationId) ?? readString(body.conversation_id);
        const invocationNum =
          readFiniteNumber(body.invocationNum) ?? readFiniteNumber(body.invocation_num);
        const transcriptPath =
          readString(body.transcriptPath) ?? readString(body.transcript_path);
        if (conversationId !== null && invocationNum !== null) {
          const dedupeKey = `pre:${agentId}:${conversationId}:${invocationNum}`;
          if (!recordAgyKey(dedupeKey)) {
            sendJson(res, 200, {});
            return;
          }
        }
        const out = await handlers.onAgyPreInvocation({
          agentId,
          conversationId,
          invocationNum,
          transcriptPath,
          payload: body,
        });
        const response: Record<string, unknown> = {};
        if (out.injectSystemMessage) {
          // Antigravity protojson expects `systemMessage` as a nested object, not a plain string.
          response.injectSteps = [
            { systemMessage: { systemMessage: out.injectSystemMessage } },
          ];
        }
        if (out.terminate) {
          response.terminationBehavior = "terminate";
        }
        sendJson(res, 200, response);
        return;
      }

      if (url === "/hook/agy/post-invocation") {
        const conversationId =
          readString(body.conversationId) ?? readString(body.conversation_id);
        const invocationNum =
          readFiniteNumber(body.invocationNum) ?? readFiniteNumber(body.invocation_num);
        const transcriptPath =
          readString(body.transcriptPath) ?? readString(body.transcript_path);
        if (conversationId !== null && invocationNum !== null) {
          const dedupeKey = `post:${agentId}:${conversationId}:${invocationNum}`;
          if (!recordAgyKey(dedupeKey)) {
            sendJson(res, 200, {});
            return;
          }
        }
        await handlers.onAgyPostInvocation({
          agentId,
          conversationId,
          invocationNum,
          transcriptPath,
          payload: body,
        });
        sendJson(res, 200, {});
        return;
      }

      if (url === "/hook/cursor/pre-compact") {
        await handlers.onCursorPreCompact({
          agentId,
          contextTokens: readFiniteNumber(body.context_tokens),
          contextWindowSize: readFiniteNumber(body.context_window_size),
          trigger: readString(body.trigger),
          payload: body,
        });
        sendJson(res, 200, {});
        return;
      }

      if (url === "/hook/cursor/post-tool-use") {
        const out = await handlers.onCursorPostToolUse({
          agentId,
          toolName: readString(body.tool_name) ?? readString(body.toolName),
          payload: body,
        });
        sendJson(res, 200, out.additionalContext ? { additional_context: out.additionalContext } : {});
        return;
      }

      if (url === "/hook/codex/session-start") {
        const out = await handlers.onCodexSessionStart({
          agentId,
          source: readString(body.source),
          payload: body,
        });
        sendJson(
          res,
          200,
          out.additionalContext
            ? {
                hookSpecificOutput: {
                  hookEventName: "SessionStart",
                  additionalContext: out.additionalContext,
                },
              }
            : {},
        );
        return;
      }

      sendJson(res, 404, { error: "Unknown hook route" });
    } catch {
      // Fail-open so external provider hooks never break user turns.
      sendJson(res, 200, {});
    }
  }

  return {
    get baseUrl() {
      return baseUrl;
    },
    get token() {
      return token;
    },
    get active() {
      return active;
    },
    async start(): Promise<void> {
      if (server) return;
      server = http.createServer((req, res) => {
        void handleRequest(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(0, "127.0.0.1", () => {
          server!.off("error", reject);
          const addr = server!.address() as AddressInfo | null;
          if (!addr) {
            reject(new Error("Failed to bind Observational Memory IPC server"));
            return;
          }
          baseUrl = `http://127.0.0.1:${addr.port}`;
          active = true;
          resolve();
        });
      });
    },
    async stop(): Promise<void> {
      active = false;
      seenAgyInvocations.clear();
      if (!server) return;
      const toClose = server;
      server = null;
      baseUrl = "";
      await new Promise<void>((resolve) => {
        toClose.close(() => resolve());
      });
    },
  };
}
