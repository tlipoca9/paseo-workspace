import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  decodePatchChunk,
  MAX_PATCH_CACHE_BYTES,
  MAX_PATCH_COMPRESSED_BYTES,
  MAX_PATCH_UNCOMPRESSED_BYTES,
  MAX_STAGING_UPLOADS,
  type RunnerErrorCode,
  STAGING_UPLOAD_TTL_MS,
  UNPINNED_PATCH_TTL_MS,
} from "../shared/contracts.ts";
import { isEnoent, type StateMutex } from "./process-utils.ts";

interface StagingUpload {
  uploadId: string;
  sha256: string;
  total: number;
  receivedChunks: number;
  bytes: number;
  createdAtMs: number;
  updatedAtMs: number;
  partPath: string;
  writing: boolean;
}

export type PatchHasResult =
  | { ok: true; exists: boolean; bytes?: number }
  | { ok: false; code: RunnerErrorCode; message: string };

export type PatchUploadResult =
  | {
      ok: true;
      sha256: string;
      receivedChunks: number;
      totalChunks: number;
      complete: boolean;
      bytes: number;
    }
  | { ok: false; code: RunnerErrorCode; message: string };

export class PatchStore {
  readonly patchesDir: string;
  readonly stagingDir: string;
  private readonly staging = new Map<string, StagingUpload>();
  private readonly mutex: StateMutex;
  private readonly getPinnedHashes: () => ReadonlySet<string>;
  private readonly now: () => number;

  constructor(options: {
    stateDir: string;
    mutex: StateMutex;
    getPinnedHashes: () => ReadonlySet<string>;
    now?: () => number;
  }) {
    this.patchesDir = path.join(options.stateDir, "patches");
    this.stagingDir = path.join(this.patchesDir, "staging");
    this.mutex = options.mutex;
    this.getPinnedHashes = options.getPinnedHashes;
    this.now = options.now ?? Date.now;
  }

  patchPath(sha256: string): string {
    return path.join(this.patchesDir, `${sha256}.patch.gz`);
  }

  async initAndPrune(): Promise<void> {
    await mkdir(this.stagingDir, { recursive: true });
    // Clear any stale staging files left by a prior crash
    const stagingFiles = await readdir(this.stagingDir).catch(() => []);
    await Promise.all(
      stagingFiles.map((file) => unlink(path.join(this.stagingDir, file)).catch(() => undefined)),
    );
    this.staging.clear();
    await this.evictExpiredAndOverBudgetLocked(0);
  }

  async has(sha256: string): Promise<PatchHasResult> {
    return this.mutex.run(async () => {
      await this.evictExpiredLocked();
      try {
        const st = await stat(this.patchPath(sha256));
        if (!st.isFile()) return { ok: true, exists: false };
        return { ok: true, exists: true, bytes: st.size };
      } catch (err) {
        if (isEnoent(err)) return { ok: true, exists: false };
        throw err;
      }
    });
  }

  async existsLocked(sha256: string): Promise<boolean> {
    try {
      const st = await stat(this.patchPath(sha256));
      return st.isFile();
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }

  async uploadChunk(frame: Uint8Array): Promise<PatchUploadResult> {
    const decoded = decodePatchChunk(frame);
    if (!decoded.ok) return decoded;
    const { header, chunk } = decoded;

    // Phase 1: Validate & append chunk under StateMutex
    let partPathToCommit: string | null = null;
    let totalBytes = 0;

    const stageRes = await this.mutex.run(async (): Promise<PatchUploadResult | { commit: true }> => {
      await this.pruneExpiredStagingLocked();

      let entry = this.staging.get(header.uploadId);
      if (!entry) {
        if (header.index !== 0) {
          return {
            ok: false,
            code: "chunk_out_of_order",
            message: `Expected first chunk index 0 for upload ${header.uploadId}, got ${header.index}`,
          };
        }
        if (this.staging.size >= MAX_STAGING_UPLOADS) {
          return {
            ok: false,
            code: "patch_cache_full",
            message: `Too many concurrent patch uploads (max ${MAX_STAGING_UPLOADS})`,
          };
        }
        await mkdir(this.stagingDir, { recursive: true });
        const partPath = path.join(this.stagingDir, `${header.uploadId}.part`);
        entry = {
          uploadId: header.uploadId,
          sha256: header.sha256,
          total: header.total,
          receivedChunks: 0,
          bytes: 0,
          createdAtMs: this.now(),
          updatedAtMs: this.now(),
          partPath,
          writing: false,
        };
        this.staging.set(header.uploadId, entry);
      } else {
        if (entry.writing) {
          return {
            ok: false,
            code: "chunk_out_of_order",
            message: `Concurrent chunk write in progress for upload ${header.uploadId}`,
          };
        }
        if (entry.sha256 !== header.sha256 || entry.total !== header.total) {
          return {
            ok: false,
            code: "invalid_input",
            message: `Mismatched sha256 or total chunks for upload ${header.uploadId}`,
          };
        }
        if (header.index !== entry.receivedChunks) {
          return {
            ok: false,
            code: "chunk_out_of_order",
            message: `Expected chunk ${entry.receivedChunks}, got ${header.index}`,
          };
        }
      }

      if (entry.bytes + chunk.byteLength > MAX_PATCH_COMPRESSED_BYTES) {
        this.staging.delete(header.uploadId);
        await unlink(entry.partPath).catch(() => undefined);
        return {
          ok: false,
          code: "patch_too_large",
          message: `Compressed patch exceeds ${MAX_PATCH_COMPRESSED_BYTES} bytes`,
        };
      }

      entry.writing = true;
      try {
        const fh = await open(entry.partPath, entry.receivedChunks === 0 ? "w" : "a", 0o600);
        try {
          if (chunk.byteLength > 0) await fh.writeFile(chunk);
        } finally {
          await fh.close();
        }
        entry.receivedChunks += 1;
        entry.bytes += chunk.byteLength;
        entry.updatedAtMs = this.now();
      } catch (err) {
        this.staging.delete(header.uploadId);
        await unlink(entry.partPath).catch(() => undefined);
        throw err;
      } finally {
        entry.writing = false;
      }

      if (entry.receivedChunks < entry.total) {
        return {
          ok: true,
          sha256: entry.sha256,
          receivedChunks: entry.receivedChunks,
          totalChunks: entry.total,
          complete: false,
          bytes: entry.bytes,
        };
      }

      // Detach staging entry so heavy verification runs outside StateMutex
      this.staging.delete(header.uploadId);
      partPathToCommit = entry.partPath;
      totalBytes = entry.bytes;
      return { commit: true };
    });

    if ("ok" in stageRes) return stageRes;

    // Phase 2: Verify sha256(gzBytes) and bounded gunzip OUTSIDE StateMutex
    try {
      const gzBytes = await readFile(partPathToCommit!);
      const actualHash = createHash("sha256").update(gzBytes).digest("hex");
      if (actualHash !== header.sha256) {
        await unlink(partPathToCommit!).catch(() => undefined);
        return {
          ok: false,
          code: "patch_corrupted",
          message: `Patch sha256 mismatch: expected ${header.sha256}, got ${actualHash}`,
        };
      }
      try {
        zlib.gunzipSync(gzBytes, { maxOutputLength: MAX_PATCH_UNCOMPRESSED_BYTES });
      } catch (err) {
        await unlink(partPathToCommit!).catch(() => undefined);
        const code =
          typeof err === "object" && err !== null && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE"
            ? "patch_too_large"
            : "patch_corrupted";
        return {
          ok: false,
          code,
          message:
            code === "patch_too_large"
              ? `Uncompressed patch exceeds ${MAX_PATCH_UNCOMPRESSED_BYTES} bytes`
              : `Invalid gzip patch payload: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      // Phase 3: Re-check existence & cache budget atomically inside StateMutex before commit
      return await this.mutex.run(async (): Promise<PatchUploadResult> => {
        const destPath = this.patchPath(header.sha256);
        if (await this.existsLocked(header.sha256)) {
          await unlink(partPathToCommit!).catch(() => undefined);
          return {
            ok: true,
            sha256: header.sha256,
            receivedChunks: header.total,
            totalChunks: header.total,
            complete: true,
            bytes: totalBytes,
          };
        }

        const freed = await this.evictExpiredAndOverBudgetLocked(gzBytes.byteLength);
        if (!freed) {
          await unlink(partPathToCommit!).catch(() => undefined);
          return {
            ok: false,
            code: "patch_cache_full",
            message: `Patch cache budget (${MAX_PATCH_CACHE_BYTES} bytes) exhausted by pinned patches`,
          };
        }

        await rename(partPathToCommit!, destPath);
        return {
          ok: true,
          sha256: header.sha256,
          receivedChunks: header.total,
          totalChunks: header.total,
          complete: true,
          bytes: gzBytes.byteLength,
        };
      });
    } catch (err) {
      await unlink(partPathToCommit!).catch(() => undefined);
      throw err;
    }
  }

  async pruneUnpinnedLocked(): Promise<void> {
    await this.pruneExpiredStagingLocked();
    await this.evictExpiredAndOverBudgetLocked(0);
  }

  private async pruneExpiredStagingLocked(): Promise<void> {
    const nowMs = this.now();
    for (const [uploadId, entry] of this.staging) {
      if (!entry.writing && nowMs - entry.updatedAtMs > STAGING_UPLOAD_TTL_MS) {
        this.staging.delete(uploadId);
        await unlink(entry.partPath).catch(() => undefined);
      }
    }
  }

  private async evictExpiredLocked(): Promise<void> {
    const pinned = this.getPinnedHashes();
    const nowMs = this.now();
    const files = await readdir(this.patchesDir).catch(() => []);
    for (const file of files) {
      if (!file.endsWith(".patch.gz")) continue;
      const hash = file.slice(0, -".patch.gz".length);
      if (pinned.has(hash)) continue;
      const fullPath = path.join(this.patchesDir, file);
      const st = await stat(fullPath).catch(() => null);
      if (!st?.isFile()) continue;
      if (nowMs - st.mtimeMs > UNPINNED_PATCH_TTL_MS) {
        await unlink(fullPath).catch(() => undefined);
      }
    }
  }

  private async evictExpiredAndOverBudgetLocked(incomingBytes: number): Promise<boolean> {
    const pinned = this.getPinnedHashes();
    const nowMs = this.now();
    const files = await readdir(this.patchesDir).catch(() => []);

    const records: Array<{ hash: string; fullPath: string; size: number; mtimeMs: number; pinned: boolean }> = [];
    let totalBytes = 0;

    for (const file of files) {
      if (!file.endsWith(".patch.gz")) continue;
      const hash = file.slice(0, -".patch.gz".length);
      const fullPath = path.join(this.patchesDir, file);
      const st = await stat(fullPath).catch(() => null);
      if (!st?.isFile()) continue;
      const isPinned = pinned.has(hash);
      if (!isPinned && nowMs - st.mtimeMs > UNPINNED_PATCH_TTL_MS) {
        await unlink(fullPath).catch(() => undefined);
        continue;
      }
      totalBytes += st.size;
      records.push({ hash, fullPath, size: st.size, mtimeMs: st.mtimeMs, pinned: isPinned });
    }

    if (totalBytes + incomingBytes <= MAX_PATCH_CACHE_BYTES) return true;

    const unpinned = records
      .filter((r) => !r.pinned)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    for (const candidate of unpinned) {
      await unlink(candidate.fullPath).catch(() => undefined);
      totalBytes -= candidate.size;
      if (totalBytes + incomingBytes <= MAX_PATCH_CACHE_BYTES) return true;
    }

    return totalBytes + incomingBytes <= MAX_PATCH_CACHE_BYTES;
  }
}
