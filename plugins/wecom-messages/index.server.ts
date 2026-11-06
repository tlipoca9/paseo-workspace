import type { PluginServerContext } from "@getpaseo/plugin/server";
import { context, search, filterOptions } from "./shared/contracts.ts";
import { Messages } from "./server/messages.ts";

export default function contribute(server: PluginServerContext) {
  const messages = new Messages();
  server.handle(context, () => messages.context());
  server.handle(search, (input) => messages.search(input));
  server.handle(filterOptions, (input) => messages.options(input));
  return () => messages.close();
}
