import { useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import {
  publish,
  publicationStatus,
  currentPublication,
  cancelPublication,
  retryPublication,
  type Publication,
} from "../shared/contracts";
import { isPublishing } from "../shared/publication";

export function usePublication(agentId: string) {
  const begin = useRpc(publish);
  const status = useRpc(publicationStatus);
  const current = useRpc(currentPublication);
  const cancel = useRpc(cancelPublication);
  const retry = useRpc(retryPublication);
  const [job, setJob] = useState<Publication | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<unknown>();
  const [reconnecting, setReconnecting] = useState(false);
  const alive = useRef(true);
  const request = useRef<{ key: string; id: string } | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    alive.current = true;
    const version = generation.current;
    void current({ agentId })
      .then((value) => {
        if (alive.current && generation.current === version) setJob(value);
      })
      .catch((value) => {
        if (alive.current && generation.current === version) setError(value);
      });
    return () => {
      alive.current = false;
    };
  }, [agentId]);
  useEffect(() => {
    if (!job || !isPublishing(job)) return;
    let stopped = false;
    const id = job.id;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await status({ id });
        if (!stopped) {
          setJob(value);
          setReconnecting(false);
        }
      } catch {
        if (!stopped) {
          setReconnecting(true);
          try {
            const value = await current({ agentId });
            if (!stopped) {
              setJob(value);
              setReconnecting(false);
              if (!value)
                setError(
                  new Error(
                    "上传任务已结束或插件已重载，请查看已分享链接，或重新生成",
                  ),
                );
            }
          } catch {}
        }
      } finally {
        if (!stopped) timer = setTimeout(poll, 750);
      }
    };
    timer = setTimeout(poll, 250);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [agentId, job?.id, isPublishing(job)]);

  const run = async (action: () => Promise<Publication>) => {
    const version = ++generation.current;
    setStarting(true);
    setError(undefined);
    setReconnecting(false);
    try {
      const value = await action();
      if (alive.current && generation.current === version) {
        setJob(value);
        request.current = null;
      }
    } catch (value) {
      if (alive.current && generation.current === version) setError(value);
    } finally {
      if (alive.current && generation.current === version) setStarting(false);
    }
  };
  return {
    job,
    reconnecting,
    error:
      error || (job?.phase === "failed" ? new Error(job.error) : undefined),
    isPending: starting || isPublishing(job),
    data: job?.result,
    start(input: { draftId: string; title: string; entryIds: string[] }) {
      const key = JSON.stringify(input);
      if (request.current?.key !== key)
        request.current = {
          key,
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
        };
      void run(() => begin({ ...input, requestId: request.current!.id }));
    },
    cancel() {
      if (job) void run(() => cancel({ id: job.id }));
    },
    retry() {
      if (job) void run(() => retry({ id: job.id }));
    },
    reset() {
      generation.current++;
      setJob(null);
      setError(undefined);
      setReconnecting(false);
      request.current = null;
    },
  };
}
