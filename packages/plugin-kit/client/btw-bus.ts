import { useSyncExternalStore } from "react";

export interface BtwRequest {
  agentId?: string | null;
  quote: string;
  mode?: string;
  prompt?: string;
}

export interface BtwAssistRequest {
  agentId?: string | null;
  draft: string;
}

const request = "paseo:btw:request";
const assist = "paseo:btw:assist";
const changed = "paseo:btw:ready-changed";
const available = () => globalThis.document?.documentElement.dataset.paseoBtwReady === "true";

function listen(type: string, listener: EventListener) {
  const target = globalThis.document;
  target?.addEventListener(type, listener);
  return () => target?.removeEventListener(type, listener);
}

export function dispatchBtwRequest(detail: BtwRequest) {
  globalThis.document?.dispatchEvent(new CustomEvent<BtwRequest>(request, { detail }));
}

export function subscribeBtwRequest(receive: (request: BtwRequest) => void) {
  return listen(request, (event) => {
    const data = (event as CustomEvent<BtwRequest>).detail;
    if (typeof data?.quote !== "string") return;
    if (data.agentId != null && typeof data.agentId !== "string") return;
    if (data.mode !== undefined && typeof data.mode !== "string") return;
    if (data.prompt !== undefined && typeof data.prompt !== "string") return;
    receive(data);
  });
}

export function dispatchAssistRequest(detail: BtwAssistRequest) {
  globalThis.document?.dispatchEvent(new CustomEvent<BtwAssistRequest>(assist, { detail }));
}

export function subscribeAssistRequest(receive: (request: BtwAssistRequest) => void) {
  return listen(assist, (event) => {
    const data = (event as CustomEvent<BtwAssistRequest>).detail;
    if (typeof data?.draft !== "string") return;
    if (data.agentId != null && typeof data.agentId !== "string") return;
    receive(data);
  });
}

export function setBtwAvailable(ready: boolean) {
  if (typeof document === "undefined" || available() === ready) return;
  const dataset = document.documentElement.dataset;
  if (ready) dataset.paseoBtwReady = "true";
  else delete dataset.paseoBtwReady;
  document.dispatchEvent(new CustomEvent<boolean>(changed, { detail: ready }));
}

const subscribe = (notify: () => void) => listen(changed, notify);
export function useBtwAvailable() {
  return useSyncExternalStore(subscribe, available, () => false);
}
