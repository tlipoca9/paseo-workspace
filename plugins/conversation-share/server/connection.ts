import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { uploadSnapshot } from "./upload.ts";
import { type Snapshot, type Summary } from "../shared/contracts.ts";
import type { UploadProgress } from "./publications.ts";

const storedConfig = z.object({ url: z.string(), token: z.string() });
type Config = z.infer<typeof storedConfig>;

export function serviceOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("请输入完整的服务地址，例如 https://share.example.com");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error(
      "服务地址需要是 HTTP(S) 根地址，不包含路径、账号或查询参数",
    );
  }
  return url.origin;
}

export class Connection {
  private writes: Promise<unknown> = Promise.resolve();
  private readonly requests = new Set<AbortController>();
  private readonly path: string;
  constructor(
    path = join(
      process.env.PASEO_HOME || join(homedir(), ".paseo"),
      "conversation-share",
      "connection.json",
    ),
  ) {
    this.path = path;
  }

  async read(): Promise<Config> {
    try {
      return storedConfig.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { url: "", token: "" };
      throw new Error(
        "无法读取分享服务配置，请检查 daemon 本机的 conversation-share/connection.json",
      );
    }
  }

  async summary() {
    const config = await this.read();
    return { url: config.url, hasToken: Boolean(config.token) };
  }

  close() {
    for (const controller of this.requests) controller.abort();
    this.requests.clear();
  }

  save(input: Config) {
    const pending = this.writes
      .catch(() => {})
      .then(async () => {
        const url = serviceOrigin(input.url);
        const current = await this.read();
        const token =
          input.token.trim() || (current.url === url ? current.token : "");
        if (token.length < 24 || /\s/.test(token))
          throw new Error(
            "请输入至少 24 个字符的管理 Token；更换服务地址时需要重新填写 Token",
          );
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify({ url, token }), {
            mode: 0o600,
            flag: "wx",
          });
          await rename(temporary, this.path);
        } finally {
          await rm(temporary, { force: true });
        }
        return { url, hasToken: true };
      });
    this.writes = pending;
    return pending;
  }

  async upload(
    snapshot: Snapshot,
    id: string,
    progress: (value: UploadProgress) => void,
    signal: AbortSignal,
  ): Promise<Summary> {
    const config = await this.read();
    if (!config.url || !config.token)
      throw new Error("请先在插件设置中配置服务地址和 Token");
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    this.requests.add(controller);
    try {
      return await uploadSnapshot(
        { ...config, url: serviceOrigin(config.url) },
        snapshot,
        id,
        progress,
        controller.signal,
      );
    } finally {
      signal.removeEventListener("abort", abort);
      this.requests.delete(controller);
      controller.abort();
    }
  }

  async request(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<unknown> {
    const config = await this.read();
    if (!config.url || !config.token)
      throw new Error("请先在插件设置中配置服务地址和 Token");
    const controller = new AbortController();
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(serviceOrigin(config.url) + path, {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }).catch(() => {
        throw new Error("无法连接分享服务，请检查地址、网络和 HTTPS 配置");
      });
      if (response.status === 401)
        throw new Error("管理 Token 无效，请在插件设置中更新");
      if (response.status === 413)
        throw new Error("分享内容超过服务的大小限制，请减少选择的记录");
      if (!response.ok)
        throw new Error(`分享服务请求失败（HTTP ${response.status}）`);
      if (response.status === 204) return undefined;
      // Management responses contain metadata only; bound reads from a misconfigured service.
      const reader = response.body?.getReader();
      if (!reader) throw new Error("分享服务返回了空响应");
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 1024 * 1024) throw new Error("分享服务响应过大");
          chunks.push(value);
        }
      } finally {
        await reader.cancel();
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally {
      clearTimeout(timer);
      this.requests.delete(controller);
      controller.abort();
    }
  }
}
