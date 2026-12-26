import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { uploadSnapshot } from "./upload.ts";
import type { Snapshot } from "../shared/contracts.ts";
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
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/")
    throw new Error("服务地址需要是 HTTP(S) 根地址，不包含路径、账号或查询参数");
  return url.origin;
}

export class Connection {
  private writes: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private readonly path: string;
  constructor(path = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "conversation-share", "connection.json")) {
    this.path = path;
  }

  async read(): Promise<Config> {
    try {
      const { url, token } = storedConfig.parse(JSON.parse(await readFile(this.path, "utf8")));
      return { url: url ? serviceOrigin(url) : "", token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { url: "", token: "" };
      throw new Error("无法读取分享服务配置，请检查 daemon 本机的 conversation-share/connection.json");
    }
  }

  async summary() {
    const { url, token } = await this.read();
    return { url, hasToken: Boolean(token) };
  }

  save(input: Config) {
    const pending = this.writes.catch(() => {}).then(async () => {
      const url = serviceOrigin(input.url);
      const current = await this.read();
      const token = input.token.trim() || (current.url === url ? current.token : "");
      if (token.length < 24 || /\s/.test(token))
        throw new Error("请输入至少 24 个字符的管理 Token；更换服务地址时需要重新填写 Token");
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ url, token }), { mode: 0o600, flag: "wx" });
        await rename(temporary, this.path);
      } finally {
        await rm(temporary, { force: true });
      }
      return { url, hasToken: true };
    });
    this.writes = pending;
    return pending;
  }

  close() {
    this.lifetime.abort();
  }

  private async credentials() {
    const { url, token } = await this.read();
    if (!url || !token) throw new Error("请先在插件设置中配置服务地址和 Token");
    return { url, token };
  }

  async upload(snapshot: Snapshot, id: string, progress: (p: UploadProgress) => void, signal: AbortSignal, origin?: string) {
    const combined = AbortSignal.any([this.lifetime.signal, signal]);
    const config = await this.credentials();
    if (origin !== undefined && config.url !== origin)
      throw new Error("分享服务地址已更换，请恢复原地址后继续上传，或重新生成分享链接");
    return uploadSnapshot(config, snapshot, id, progress, combined);
  }

  async request(path: string, method = "GET"): Promise<unknown> {
    const { url, token } = await this.credentials();
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30000)]);
    const response = await fetch(url + path, {
      method, redirect: "error", signal, headers: { Authorization: `Bearer ${token}` },
    }).catch(() => { throw new Error("无法连接分享服务，请检查地址、网络和 HTTPS 配置"); });
    const reader = response.body?.getReader();
    try {
      if (response.status === 401) throw new Error("管理 Token 无效，请在插件设置中更新");
      if (response.status === 413) throw new Error("分享内容超过服务的大小限制，请减少选择的记录");
      if (!response.ok) throw new Error(`分享服务请求失败（HTTP ${response.status}）`);
      if (response.status === 204) return;
      if (!reader) throw new Error("分享服务返回了空响应");
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1024 * 1024) throw new Error("分享服务响应过大");
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally {
      await reader?.cancel();
    }
  }
}
