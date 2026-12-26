import { useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import {
  publish, publicationStatus, currentPublication, cancelPublication, retryPublication, type Publication,
} from "../shared/contracts";
import { isPublishing } from "../shared/publication";

export function usePublication(agentId: string) {
  const begin = useRpc(publish);
  const status = useRpc(publicationStatus);
  const current = useRpc(currentPublication);
  const cancel = useRpc(cancelPublication);
  const retry = useRpc(retryPublication);
  const [job, setJob] = useState<Publication | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reconnecting, reconnect] = useState(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const generation = useRef(0);
  const active = isPublishing(job);

  useEffect(() => {
    const version = ++generation.current;
    void current({ agentId }).then(value => {
      if (version === generation.current) setJob(value);
    }).catch(e => { if (version === generation.current) setError(String(e)); });
    return () => { generation.current++; };
  }, [agentId, current]);

  useEffect(() => {
    if (!job || !active || busy) return;
    const id = job.id;
    const version = generation.current;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const valid = () => !stopped && version === generation.current;
    async function poll() {
      try {
        const value = await status({ id }).catch(() => current({ agentId }));
        if (!valid()) return;
        reconnect(false);
        setJob(value);
        if (!value) setError("上传任务已释放，请查看已分享链接或重新生成");
      } catch {
        if (valid()) reconnect(true);
      }
      if (valid()) timer = setTimeout(poll, 750);
    }
    timer = setTimeout(poll, 250);
    return () => { stopped = true; clearTimeout(timer); };
  }, [agentId, job?.id, active, busy, status, current]);

  async function run(action: () => Promise<Publication>) {
    const version = ++generation.current;
    setBusy(true);
    setError("");
    reconnect(false);
    try {
      const value = await action();
      if (version !== generation.current) return;
      setJob(value);
      request.current = null;
    } catch (e) {
      if (version === generation.current) setError(String(e));
    } finally {
      if (version === generation.current) setBusy(false);
    }
  }

  return {
    job, busy, error, reconnecting, pending: busy || active,
    start(input: { draftId: string; title: string; entryIds: string[] }) {
      const key = JSON.stringify(input);
      if (request.current?.key !== key) request.current = { key, id: `${Date.now()}-${Math.random()}` };
      const requestId = request.current.id;
      void run(() => begin({ ...input, requestId }));
    },
    control() {
      if (job) void run(() => (active ? cancel : retry)({ id: job.id }));
    },
    reset() {
      generation.current++;
      request.current = null;
      setJob(null);
      setError("");
      reconnect(false);
    },
  };
}
