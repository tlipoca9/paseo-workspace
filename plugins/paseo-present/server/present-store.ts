import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { detectTableFormat, parseTableContent } from "../shared/present-csv.ts";
import { imageTypes, type Artifact, type LoadRequest } from "../shared/contracts.ts";

const MiB = 1024 * 1024;
const previewLimits = { image: 10 * MiB, table: 5 * MiB, html: MiB, markdown: MiB / 4, file: MiB / 4 };
const extensions = ["md", "html", "txt", "csv", "tsv", "json"];
const inlineName = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.(md|html|txt|csv|tsv|json)$/i;
const maxEntries = 4096;

function resolveLocal(file: string, cwd?: string) {
  if (file.startsWith("~/")) return path.resolve(homedir(), file.slice(2));
  if (!cwd && !path.isAbsolute(file)) throw new Error("Relative path requires a workspace");
  return path.resolve(cwd ?? "", file);
}

async function identity(file: string, inline = false) {
  const info = await (inline ? lstat : stat)(file);
  if (!info.isFile()) throw new Error(`Expected a regular file at ${file}`);
  return { dev: info.dev, ino: info.ino };
}

type Target = { path: string; artifactId?: string; url?: never } | { url: string; path?: never };

export class ArtifactStore {
  private readonly dir: string;
  private readonly quota: number;

  constructor(dir = path.join(homedir(), ".paseo", "plugin-data", "paseo-present"), quota = 256 * MiB) {
    this.dir = path.resolve(dir);
    this.quota = quota;
  }

  // A daemon reload can briefly leave two installations writing to the same directory.
  private async persist(write: () => Promise<void>) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.dir, {
      lockfilePath: path.join(this.dir, ".write-lock"),
      retries: { retries: 30, minTimeout: 10, maxTimeout: 500 },
    });
    try {
      await write();
    } finally {
      await release();
    }
  }

  private async paths(): Promise<Map<string, { dev: number; ino: number }>> {
    try {
      return new Map(JSON.parse(await readFile(path.join(this.dir, "paths.json"), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
  }

  private async reserve(bytes: number) {
    const files = (await readdir(this.dir)).filter(name => inlineName.test(name));
    let remaining = this.quota - bytes;
    for (const name of files) remaining -= (await lstat(path.join(this.dir, name))).size;
    if (remaining < 0 || files.length >= maxEntries) {
      throw new Error("Inline artifact storage is full. Write to a workspace file and pass its path.");
    }
  }

  async present(input: LoadRequest & { content?: string; url?: string }): Promise<Target> {
    const { kind, url, content } = input;
    if (kind === "link") {
      if (!url || !/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new Error("Expected an HTTP(S) URL");
      return { url };
    }
    if (input.path) {
      const file = resolveLocal(input.path, input.cwd);
      const id = await identity(file);
      await this.persist(async () => {
        const paths = await this.paths();
        paths.delete(file);
        paths.set(file, id);
        if (paths.size > maxEntries) paths.delete(paths.keys().next().value!);
        const index = path.join(this.dir, "paths.json");
        // Reuse one staging file so interrupted writes cannot accumulate.
        const temp = index + ".pending";
        const flags = constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW;
        const handle = await open(temp, flags, 0o600);
        try { await handle.writeFile(JSON.stringify([...paths])); }
        finally { await handle.close(); }
        await rename(temp, index);
      });
      return { path: file };
    }
    if (!content || kind === "image") throw new Error(`Provide a file path for ${kind}`);
    if (Buffer.byteLength(content) > 5 * MiB) throw new Error("Inline content exceeds 5 MiB. Use a file path.");
    let ext = kind === "html" ? "html" : kind === "markdown" ? "md" : "txt";
    if (kind === "table") {
      const format = input.format ?? detectTableFormat(content);
      parseTableContent(content, { format });
      ext = format;
    }
    const artifactId = randomUUID();
    const file = path.join(this.dir, `${artifactId}.${ext}`);
    await this.persist(async () => {
      await this.reserve(Buffer.byteLength(content));
      await writeFile(file, content, { mode: 0o600, flag: "wx" });
    });
    return { path: file, artifactId };
  }

  private async resolve({ artifactId, path: file, cwd }: LoadRequest) {
    if (artifactId && /^[a-z\d-]+$/i.test(artifactId)) {
      for (const ext of extensions) {
        const candidate = path.join(this.dir, `${artifactId}.${ext}`);
        if (inlineName.test(path.basename(candidate)) && await lstat(candidate).catch(() => null)) {
          return { resolvedPath: candidate, id: await identity(candidate, true) };
        }
      }
    }
    if (!file) throw new Error("Missing artifact path");
    const resolvedPath = resolveLocal(file, cwd);
    const inline = path.dirname(resolvedPath) === this.dir && inlineName.test(path.basename(resolvedPath));
    const id = inline ? await identity(resolvedPath, true) : (await this.paths()).get(resolvedPath);
    if (!id) throw new Error("Unknown artifact. Present this file again to enable preview.");
    return { resolvedPath, id };
  }

  async load(input: LoadRequest): Promise<Artifact> {
    const { kind } = input;
    if (kind === "link") return { ok: true };
    const result: Artifact = { ok: false };
    try {
      const { resolvedPath, id } = await this.resolve(input);
      const file = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || id.dev !== info.dev || id.ino !== info.ino) {
          throw new Error("Artifact was replaced. Present the new file to enable preview.");
        }
        const size = info.size;
        Object.assign(result, { resolvedPath, sizeBytes: size });
        const limit = previewLimits[kind];
        if (size > limit && (kind === "image" || kind === "table")) {
          throw new Error(`Preview exceeds ${limit / MiB} MiB. Open the file instead.`);
        }
        const buffer = Buffer.alloc(Math.min(size, limit));
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const chunk = await file.read(buffer.subarray(bytesRead));
          if (!chunk.bytesRead) break;
          bytesRead += chunk.bytesRead;
        }
        const bytes = buffer.subarray(0, bytesRead);
        if (kind === "image") {
          const ext = path.extname(resolvedPath).slice(1).toLowerCase();
          const mimeType = Object.hasOwn(imageTypes, ext) ? imageTypes[ext] : "application/octet-stream";
          return { ...result, ok: true, mimeType, dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}` };
        }
        if (kind === "table") {
          const table = parseTableContent(bytes.toString(), { format: input.format, hintPath: resolvedPath });
          return { ...result, ok: true, table, truncated: table.truncated };
        }
        const text = kind === "file" && bytes.includes(0) ? undefined : bytes.toString();
        return { ...result, ok: true, text, truncated: size > bytesRead };
      } finally {
        await file.close();
      }
    } catch (error) {
      return { ...result, error: String(error) };
    }
  }
}
