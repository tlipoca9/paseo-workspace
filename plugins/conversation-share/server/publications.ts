import { randomBytes } from "node:crypto";
import type { Publication, Snapshot, Summary } from "../shared/contracts.ts";
import { isPublishing } from "../shared/publication.ts";

export type UploadProgress = Pick<Publication,
  "sentBytes" | "totalBytes" | "originalBytes" | "resumedBytes" | "completedChunks" | "totalChunks"
> & { phase: "preparing" | "uploading" | "saving" };
type Upload = (
  snapshot: Snapshot, id: string, report: (p: UploadProgress) => void, signal: AbortSignal, origin: string,
) => Promise<Summary>;
type Source = { agentId: string; requestId: string; snapshot: Snapshot; origin: string };
type Job = Source & { state: Publication; controller: AbortController };

export class Publications {
  private readonly jobs = new Map<string, Job>();
  private readonly inFlight = new Set<AbortController>();
  private readonly upload: Upload;
  constructor(upload: Upload) {
    this.upload = upload;
  }

  start(agentId: string, requestId: string, snapshot: Snapshot, origin: string) {
    const existing = [...this.jobs.values()].find(j => j.agentId === agentId && j.requestId === requestId);
    if (existing) return this.status(existing.state.id);
    return this.launch({ agentId, requestId, snapshot, origin }, randomBytes(32).toString("base64url"));
  }

  retry(id: string) {
    const job = this.get(id);
    return isPublishing(job.state) || job.state.phase === "completed" ? this.status(id) : this.launch(job, id);
  }

  private launch({ agentId, requestId, snapshot, origin }: Source, id: string) {
    const active = [...this.jobs.values()].filter(j => isPublishing(j.state));
    const current = active.find(j => j.agentId === agentId);
    if (current) return this.status(current.state.id);
    // Canceled attempts still hold their slot until compression and network work settle.
    const queued = active.filter(j => !this.inFlight.has(j.controller));
    if (this.inFlight.size + queued.length >= 2) throw new Error("已有 2 个分享正在上传，请等待完成后再试");

    // Reinsert retries in launch order. Each attempt owns its controller and mutable state.
    this.jobs.delete(id);
    if (this.jobs.size >= 8) {
      const oldest = [...this.jobs.values()].find(j => !isPublishing(j.state))!;
      this.jobs.delete(oldest.state.id);
    }
    const state: Publication = {
      id, phase: "preparing", sentBytes: 0, totalBytes: 0, originalBytes: 0, startedAt: Date.now(),
      entryCount: snapshot.entries.length,
      imageCount: snapshot.entries.reduce((n, e) => n + (e.images?.length ?? 0), 0),
    };
    const controller = new AbortController();
    this.jobs.set(id, { agentId, requestId, snapshot, origin, state, controller });
    const update = (patch: Partial<Publication>) => {
      if (!controller.signal.aborted && isPublishing(state)) Object.assign(state, patch);
    };
    queueMicrotask(async () => {
      if (controller.signal.aborted) return;
      this.inFlight.add(controller);
      try {
        const result = await this.upload(snapshot, id, update, controller.signal, origin);
        update({ phase: "completed", result });
      } catch (error) {
        update({ phase: "failed", error: error instanceof Error ? error.message : "上传失败，请重试" });
      } finally {
        this.inFlight.delete(controller);
      }
    });
    return { ...state };
  }

  private get(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("上传任务已释放，请重新加载会话后再分享");
    return job;
  }

  status(id: string) {
    return { ...this.get(id).state };
  }

  current(agentId: string) {
    const job = [...this.jobs.values()].findLast(j => j.agentId === agentId);
    return job ? this.status(job.state.id) : null;
  }

  cancel(id: string) {
    const job = this.get(id);
    if (isPublishing(job.state)) {
      job.state.phase = "canceled";
      job.controller.abort();
    }
    return this.status(id);
  }

  close() {
    for (const id of this.jobs.keys()) this.cancel(id);
    this.jobs.clear();
  }
}
