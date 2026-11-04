import { randomBytes } from "node:crypto";
import type { Publication, Snapshot, Summary } from "../shared/contracts.ts";
import { isPublishing } from "../shared/publication.ts";

export type UploadProgress = Pick<
  Publication,
  "sentBytes" | "totalBytes" | "originalBytes"
> &
  Pick<Publication, "resumedBytes" | "completedChunks" | "totalChunks"> & {
    phase: "preparing" | "uploading" | "saving";
  };
type Upload = (
  snapshot: Snapshot,
  id: string,
  progress: (value: UploadProgress) => void,
  signal: AbortSignal,
) => Promise<Summary>;
type Job = {
  agentId: string;
  requestId: string;
  snapshot: Snapshot;
  state: Publication;
  controller: AbortController;
};

export class Publications {
  private readonly jobs = new Map<string, Job>();
  private readonly upload: Upload;
  constructor(upload: Upload) {
    this.upload = upload;
  }

  start(agentId: string, requestId: string, snapshot: Snapshot): Publication {
    const existing = [...this.jobs.values()].find(
      (job) =>
        job.agentId === agentId &&
        (job.requestId === requestId || isPublishing(job.state)),
    );
    if (existing) return this.status(existing.state.id);
    if (
      [...this.jobs.values()].filter((job) => isPublishing(job.state)).length >=
      2
    )
      throw new Error("已有 2 个分享正在上传，请等待完成后再试");
    while (this.jobs.size >= 8) {
      const oldest = [...this.jobs.values()].find(
        (job) => !isPublishing(job.state),
      );
      if (!oldest) break;
      this.jobs.delete(oldest.state.id);
    }
    const state: Publication = {
      id: randomBytes(32).toString("base64url"),
      phase: "preparing",
      sentBytes: 0,
      totalBytes: 0,
      originalBytes: 0,
      startedAt: Date.now(),
      entryCount: snapshot.entries.length,
      imageCount: snapshot.entries.reduce(
        (n, entry) => n + (entry.images?.length || 0),
        0,
      ),
    };
    const job = {
      agentId,
      requestId,
      snapshot,
      state,
      controller: new AbortController(),
    };
    this.jobs.set(state.id, job);
    const controller = job.controller;
    queueMicrotask(() => {
      void this.run(job, controller);
    });
    return { ...state };
  }

  status(id: string): Publication {
    return { ...this.get(id).state };
  }
  current(agentId: string): Publication | null {
    const jobs = [...this.jobs.values()]
      .reverse()
      .filter((job) => job.agentId === agentId);
    const job =
      jobs.find((job) => isPublishing(job.state)) ||
      jobs.sort((a, b) => b.state.startedAt - a.state.startedAt)[0];
    return job ? this.status(job.state.id) : null;
  }
  cancel(id: string): Publication {
    const job = this.get(id);
    if (isPublishing(job.state)) {
      job.state.phase = "canceled";
      job.controller.abort();
    }
    return this.status(id);
  }
  retry(id: string): Publication {
    const job = this.get(id);
    if (isPublishing(job.state) || job.state.phase === "completed")
      return this.status(id);
    const active = [...this.jobs.values()].find(
      (other) => other.agentId === job.agentId && isPublishing(other.state),
    );
    if (active) return this.status(active.state.id);
    if (
      [...this.jobs.values()].filter((other) => isPublishing(other.state))
        .length >= 2
    )
      throw new Error("已有 2 个分享正在上传，请等待完成后再试");
    job.controller = new AbortController();
    job.state = {
      ...job.state,
      phase: "preparing",
      sentBytes: 0,
      totalBytes: 0,
      originalBytes: 0,
      startedAt: Date.now(),
      error: undefined,
      resumedBytes: 0,
      completedChunks: 0,
      totalChunks: 0,
    };
    const controller = job.controller;
    queueMicrotask(() => {
      void this.run(job, controller);
    });
    return this.status(id);
  }
  close() {
    for (const id of this.jobs.keys()) this.cancel(id);
    this.jobs.clear();
  }
  private get(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("上传任务已释放，请重新加载会话后再分享");
    return job;
  }
  private async run(job: Job, controller: AbortController) {
    if (controller.signal.aborted) return;
    try {
      const result = await this.upload(
        job.snapshot,
        job.state.id,
        (progress) => {
          if (!controller.signal.aborted) Object.assign(job.state, progress);
        },
        controller.signal,
      );
      if (!controller.signal.aborted)
        Object.assign(job.state, { phase: "completed", result });
    } catch (error) {
      if (!controller.signal.aborted)
        Object.assign(job.state, {
          phase: "failed",
          error: error instanceof Error ? error.message : "上传失败，请重试",
        });
    }
  }
}
