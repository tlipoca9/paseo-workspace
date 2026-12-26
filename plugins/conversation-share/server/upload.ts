import { createHash } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { z } from "zod";
import { summarySchema, type Snapshot, type Summary } from "../shared/contracts.ts";
import type { UploadProgress } from "./publications.ts";

const chunkSize = 1024 * 1024;
const uploadState = z.object({
  chunkSize: z.literal(chunkSize), size: z.number().int().positive(), sha256: z.string(),
  received: z.array(z.number().int().nonnegative()), result: summarySchema.optional(),
});
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const failures: Record<number, string> = {
  401: "管理 Token 无效，请在插件设置中更新",
  413: "分享内容超过服务的大小限制，请减少选择的记录",
  404: "上传任务不存在，请检查服务端版本后重新生成链接",
  409: "上传内容校验未通过，请重新加载会话后生成链接",
};

class TransferError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

async function response(res: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let length = 0;
  try {
    for await (const part of res) {
      length += part.length;
      if (length > 1024 * 1024) throw new TransferError("分享服务响应过大");
      parts.push(part);
    }
    const code = res.statusCode ?? 0;
    if (code < 200 || code >= 300) {
      throw new TransferError(failures[code] ?? `分享服务请求失败（HTTP ${code}），可重试上传`,
        code >= 500 || code === 408 || code === 429);
    }
    return code === 204 ? null : JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch (error) {
    res.destroy();
    if (error instanceof TransferError) throw error;
    throw new TransferError("上传响应中断，可继续上传已保存的分块", true);
  }
}

export async function uploadSnapshot(
  config: { url: string; token: string }, snapshot: Snapshot, id: string,
  progress: (value: UploadProgress) => void, signal: AbortSignal,
): Promise<Summary> {
  const controller = new AbortController();
  const transfer = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(300000)]);
  const secure = config.url.startsWith("https:");
  const send = secure ? httpsRequest : httpRequest;
  const agent = new (secure ? HttpsAgent : HttpAgent)({ keepAlive: true, maxSockets: 3 });
  const path = `/api/v1/uploads/${id}`;

  function checkCanceled() {
    if (transfer.aborted)
      throw new Error(signal.aborted ? "上传已取消" : "上传超过 5 分钟，可继续上传已保存的分块");
  }

  async function request(suffix: string, body: Buffer, binary = false) {
    const headers = {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": binary ? "application/octet-stream" : "application/json",
      "Content-Length": body.length,
      ...(binary ? { "X-Content-SHA256": hash(body) } : {}),
    };
    for (let attempt = 0; ; attempt++) {
      checkCanceled();
      try {
        return await new Promise<unknown>((resolve, reject) => {
          const method = suffix === "/complete" ? "POST" : "PUT";
          const req = send(new URL(path + suffix, config.url), { method, agent, headers, signal: transfer },
            res => response(res).then(resolve, reject));
          req.setTimeout(60000, () => req.destroy(new Error("网络连续 60 秒无响应")));
          req.on("error", () => reject(new TransferError("上传连接中断，可继续上传已保存的分块", true)));
          req.end(body);
        });
      } catch (error) {
        checkCanceled();
        if (!(error instanceof TransferError) || !error.retryable || attempt >= 2) throw error;
        await delay(250 * 2 ** attempt, undefined, { signal: transfer }).catch(checkCanceled);
      }
    }
  }

  try {
    checkCanceled();
    const json = Buffer.from(JSON.stringify(snapshot));
    progress({ phase: "preparing", sentBytes: 0, totalBytes: 0, originalBytes: json.length });
    const body = await promisify(gzip)(json);
    const digest = hash(body);
    const metadata = Buffer.from(JSON.stringify({ size: body.length, sha256: digest }));
    const state = uploadState.parse(await request("", metadata));
    if (state.size !== body.length || state.sha256 !== digest)
      throw new Error("服务端上传内容不匹配，请重新生成链接");
    if (state.result) return state.result;

    const totalChunks = Math.ceil(body.length / chunkSize);
    const received = new Set(state.received);
    if (received.size !== state.received.length || state.received.some(i => i >= totalChunks))
      throw new Error("服务端返回的分块进度无效");
    const chunk = (i: number) => body.subarray(i * chunkSize, (i + 1) * chunkSize);
    const resumedBytes = state.received.reduce((sum, i) => sum + chunk(i).length, 0);
    let sentBytes = resumedBytes;
    let completedChunks = received.size;
    function report(phase: "uploading" | "saving") {
      progress({ phase, sentBytes, totalBytes: body.length, originalBytes: json.length,
        resumedBytes, completedChunks, totalChunks });
    }
    report("uploading");
    let next = 0;
    async function worker() {
      while (next < totalChunks) {
        const i = next++;
        if (received.has(i)) continue;
        const data = chunk(i);
        await request(`/chunks/${i}`, data, true);
        sentBytes += data.length;
        completedChunks++;
        report("uploading");
      }
    }
    const workers = Array.from({ length: Math.min(3, totalChunks) }, worker);
    try {
      await Promise.all(workers);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(workers);
      throw error;
    }
    report("saving");
    return summarySchema.parse(await request("/complete", Buffer.alloc(0)));
  } finally {
    controller.abort();
    agent.destroy();
  }
}
