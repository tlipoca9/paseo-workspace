import type { PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  return client.addAttachmentSource(messages);
}
