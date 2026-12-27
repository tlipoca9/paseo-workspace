import type { PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { createCatalogService } from "./server/catalog.ts";
import {
  snippetsDeleteRpc,
  snippetsPromoteRpc,
  snippetsRecordUseRpc,
  snippetsSaveRpc,
  snippetsSearchRpc,
} from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const catalog = createCatalogService();

  server.handle(
    snippetsSearchRpc,
    wrapRpc((input, { paseo }) => catalog.search(input, paseo)),
  );
  server.handle(
    snippetsRecordUseRpc,
    wrapRpc(({ id }) => catalog.recordUse(id)),
  );
  server.handle(
    snippetsSaveRpc,
    wrapRpc((input) => catalog.save(input)),
  );
  server.handle(
    snippetsDeleteRpc,
    wrapRpc((input) => catalog.delete(input)),
  );
  server.handle(
    snippetsPromoteRpc,
    wrapRpc((input) => catalog.promote(input)),
  );

  return () => {
    catalog.dispose();
  };
}
