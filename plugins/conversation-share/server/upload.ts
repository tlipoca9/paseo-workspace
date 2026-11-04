import { createHash } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { z } from "zod";
import {
  summarySchema,
  type Snapshot,
  type Summary,
} from "../shared/contracts.ts";
import type { UploadProgress } from "./publications.ts";

const chunkSize = 1024 * 1024;
const uploadState = z.object({
  chunkSize: z.literal(chunkSize),
  size: z.number().int().positive(),
  sha256: z.string(),
  received: z.array(z.number().int().nonnegative()),
  result: summarySchema.optional(),
});
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

class TransferError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

export async function uploadSnapshot(
  config: { url: string; token: string },
  snapshot: Snapshot,
  id: string,
  progress: (value: UploadProgress) => void,
  signal: AbortSignal,
): Promise<Summary> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) controller.abort();
  const timer = setTimeout(abort, 300000);
  const agent = config.url.startsWith("https:")
    ? new HttpsAgent({ keepAlive: true, maxSockets: 3 })
    : new HttpAgent({ keepAlive: true, maxSockets: 3 });
  const request = async (
    path: string,
    method: string,
    body: Buffer,
    binary = false,
  ) => {
    for (let attempt = 0; ; attempt++) {
      if (controller.signal.aborted)
        throw new Error(
          signal.aborted
            ? "上传已取消"
            : "上传超过 5 分钟，可继续上传已保存的分块",
        );
      try {
        return await new Promise<unknown>((resolve, reject) => {
          const url = new URL(path, config.url);
          const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
            url,
            {
              method,
              agent,
              signal: controller.signal,
              headers: {
                Authorization: `Bearer ${config.token}`,
                "Content-Type": binary
                  ? "application/octet-stream"
                  : "application/json",
                "Content-Length": body.length,
                ...(binary ? { "X-Content-SHA256": hash(body) } : {}),
              },
            },
            async (res) => {
              try {
                const parts: Buffer[] = [];
                let length = 0;
                for await (const part of res) {
                  length += part.length;
                  if (length > 1024 * 1024)
                    throw new TransferError("分享服务响应过大");
                  parts.push(Buffer.from(part));
                }
                const code = res.statusCode || 0;
                if (code === 401)
                  throw new TransferError(
                    "管理 Token 无效，请在插件设置中更新",
                  );
                if (code === 413)
                  throw new TransferError(
                    "分享内容超过服务的大小限制，请减少选择的记录",
                  );
                if (code === 404)
                  throw new TransferError(
                    "上传任务不存在，请检查服务端版本后重新生成链接",
                  );
                if (code === 409)
                  throw new TransferError(
                    "上传内容校验未通过，请重新加载会话后生成链接",
                  );
                if (code < 200 || code >= 300)
                  throw new TransferError(
                    `分享服务请求失败（HTTP ${code}），可重试上传`,
                    code >= 500 || code === 408 || code === 429,
                  );
                resolve(
                  code === 204
                    ? null
                    : JSON.parse(Buffer.concat(parts).toString("utf8")),
                );
              } catch (error) {
                res.destroy();
                reject(
                  error instanceof TransferError
                    ? error
                    : new TransferError(
                        "上传响应中断，可继续上传已保存的分块",
                        true,
                      ),
                );
              }
            },
          );
          req.setTimeout(60000, () =>
            req.destroy(new Error("网络连续 60 秒无响应")),
          );
          req.on("error", () =>
            reject(
              new TransferError("上传连接中断，可继续上传已保存的分块", true),
            ),
          );
          req.end(body);
        });
      } catch (error) {
        if (controller.signal.aborted)
          throw new Error(
            signal.aborted
              ? "上传已取消"
              : "上传超过 5 分钟，可继续上传已保存的分块",
          );
        if (
          !(error instanceof TransferError) ||
          !error.retryable ||
          attempt >= 2
        )
          throw error;
        await delay(250 * 2 ** attempt, undefined, {
          signal: controller.signal,
        });
      }
    }
  };
  try {
    if (controller.signal.aborted) throw new Error("上传已取消");
    const json = Buffer.from(JSON.stringify(snapshot));
    progress({
      phase: "preparing",
      sentBytes: 0,
      totalBytes: 0,
      originalBytes: json.length,
    });
    const body = await promisify(gzip)(json);
    const digest = hash(body);
    const path = `/api/v1/uploads/${id}`;
    const state = uploadState.parse(
      await request(
        path,
        "PUT",
        Buffer.from(JSON.stringify({ size: body.length, sha256: digest })),
      ),
    );
    if (state.size !== body.length || state.sha256 !== digest)
      throw new Error("服务端上传内容不匹配，请重新生成链接");
    if (state.result) return state.result;
    const totalChunks = Math.ceil(body.length / chunkSize);
    const received = new Set(state.received);
    if (
      received.size !== state.received.length ||
      state.received.some((index) => index >= totalChunks)
    )
      throw new Error("服务端返回的分块进度无效");
    const chunk = (index: number) =>
      body.subarray(
        index * chunkSize,
        Math.min((index + 1) * chunkSize, body.length),
      );
    let confirmedBytes = [...received].reduce(
      (sum, index) => sum + chunk(index).length,
      0,
    );
    let completedChunks = received.size;
    const base = {
      totalBytes: body.length,
      originalBytes: json.length,
      resumedBytes: confirmedBytes,
      totalChunks,
    };
    const report = () =>
      progress({
        ...base,
        phase: "uploading",
        sentBytes: confirmedBytes,
        completedChunks,
      });
    report();
    const missing = Array.from(
      { length: totalChunks },
      (_, index) => index,
    ).filter((index) => !received.has(index));
    let next = 0;
    const workers = Array.from(
      { length: Math.min(3, missing.length) },
      async () => {
        while (next < missing.length && !controller.signal.aborted) {
          const index = missing[next++];
          const data = chunk(index);
          await request(`${path}/chunks/${index}`, "PUT", data, true);
          confirmedBytes += data.length;
          completedChunks++;
          report();
        }
      },
    );
    try {
      await Promise.all(workers);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(workers);
      throw error;
    }
    progress({
      ...base,
      phase: "saving",
      sentBytes: confirmedBytes,
      completedChunks,
    });
    return summarySchema.parse(
      await request(`${path}/complete`, "POST", Buffer.alloc(0)),
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    controller.abort();
    agent.destroy();
  }
}
