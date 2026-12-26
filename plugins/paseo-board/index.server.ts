import type { PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { BoardStore } from "./server/board-store.ts";
import { searchBoardSessions } from "./server/session-search.ts";
import { boardMutateRpc, boardSearchSessionsRpc, boardSubscribe, type BoardState } from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const store = new BoardStore();
  server.handle(boardSubscribe, (_, { push, signal }) => {
    if (signal.aborted) return;
    const send = (state: BoardState) => {
      void push({ state }).catch(error => {
        if (!signal.aborted) console.warn("Board update failed", error);
      });
    };
    const unsubscribe = store.subscribe(send);
    signal.addEventListener("abort", unsubscribe, { once: true });
    send(store.getState());
  });
  server.handle(boardMutateRpc, wrapRpc(input => store.mutate(input)));
  server.handle(boardSearchSessionsRpc, wrapRpc((input, { paseo }) => searchBoardSessions(paseo, input)));
  return () => {};
}
