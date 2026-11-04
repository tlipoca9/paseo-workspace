import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Entry, SnapshotImage } from "../shared/contracts.ts";
import { escapeMarkdown, markdownImages } from "../shared/markdown-images.ts";

export const maxImageBytes = 8 * 1024 * 1024;

function mimeType(
  bytes: Buffer,
): Exclude<SnapshotImage, { error: string }>["mimeType"] {
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii")))
    return "image/gif";
  if (
    bytes.subarray(0, 4).toString() === "RIFF" &&
    bytes.subarray(8, 12).toString() === "WEBP"
  )
    return "image/webp";
  throw new Error("图片格式不支持，仅支持 PNG、JPEG、GIF 和 WebP");
}

export async function readImage(
  source: string,
  cwd?: string,
): Promise<SnapshotImage> {
  try {
    let bytes: Buffer;
    if (/^data:/i.test(source)) {
      const data =
        /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(
          source,
        );
      if (!data) throw new Error("图片编码或格式不支持");
      if (data[1].length > Math.ceil(maxImageBytes / 3) * 4)
        throw new Error("图片超过 8 MiB");
      bytes = Buffer.from(data[1], "base64");
    } else {
      if (/^[a-z][a-z\d+.-]*:/i.test(source) && !source.startsWith("file:"))
        throw new Error("图片不是本机文件，无法保存；可先下载到本机再分享");
      let path = source.startsWith("file:")
        ? fileURLToPath(source)
        : decodeURIComponent(source);
      if (path.startsWith("~/")) path = resolve(homedir(), path.slice(2));
      if (!isAbsolute(path) && !cwd) throw new Error("无法确定图片所在目录");
      path = resolve(cwd || "/", path);
      // Read only explicit Markdown images, never paths mentioned in prose or tool input.
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error("图片不是普通文件");
        if (stat.size > maxImageBytes) throw new Error("图片超过 8 MiB");
        const buffer = Buffer.alloc(Math.min(stat.size + 1, maxImageBytes + 1));
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(
            buffer,
            length,
            buffer.length - length,
            null,
          );
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > stat.size)
          throw new Error("读取期间图片发生变化，请重新加载");
        bytes = buffer.subarray(0, length);
      } finally {
        await file.close();
      }
    }
    if (bytes.length > maxImageBytes) throw new Error("图片超过 8 MiB");
    return { mimeType: mimeType(bytes), data: bytes.toString("base64") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      error:
        code === "ENOENT"
          ? "图片文件已不存在，请恢复图片后重新加载"
          : code
            ? "无法读取图片文件，请检查文件权限后重新加载"
            : error instanceof Error
              ? error.message
              : "无法读取图片",
    };
  }
}

export async function captureImages(
  entry: Entry,
  cwd?: string,
): Promise<Entry> {
  if (!entry.text || entry.kind === "tool") return entry;
  const occurrences = markdownImages(entry.text);
  if (!occurrences.length) return entry;
  if (occurrences.length > 100)
    throw new Error("单条记录超过 100 张图片，请分享较短的记录");
  const images: SnapshotImage[] = [];
  const sources = new Map<string, number>();
  let result = "";
  let offset = 0;
  let size = 0;
  for (const occurrence of occurrences) {
    let index = sources.get(occurrence.source);
    if (index === undefined) {
      index = images.length;
      sources.set(occurrence.source, index);
      const image = await readImage(occurrence.source, cwd);
      size += "data" in image ? image.data.length : 0;
      if (size > 24 * 1024 * 1024)
        throw new Error("单条记录的图片超过 24 MiB，请分享较短的记录");
      images.push(image);
    }
    result +=
      entry.text.slice(offset, occurrence.start) +
      `![${escapeMarkdown(occurrence.alt)}](paseo-share-image:${index})`;
    offset = occurrence.end;
  }
  return { ...entry, text: result + entry.text.slice(offset), images };
}
