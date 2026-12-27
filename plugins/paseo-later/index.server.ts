import type { PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { LaterStore } from "./server/later-store.ts";
import {
  laterMutateRpc,
  laterSubscribe,
  type LaterStoreSnapshot,
} from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const store = new LaterStore();

  server.handle(laterSubscribe, (_, { push, signal }) => {
    if (signal.aborted) return;
    const send = (snapshot: LaterStoreSnapshot) => {
      void push(snapshot).catch((error) => {
        if (!signal.aborted) console.warn("Later update failed", error);
      });
    };
    const unsubscribe = store.subscribe(send);
    signal.addEventListener("abort", unsubscribe, { once: true });
    send(store.getSnapshot());
  });

  server.handle(laterMutateRpc, wrapRpc((input) => store.mutate(input)));

  return () => {};
}
