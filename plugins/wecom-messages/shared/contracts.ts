import {
  defineAttachmentSource,
  defineRpc,
  PluginAttachmentContextSchema,
  PluginAttachmentSearchInputSchema,
  PluginAttachmentSearchPayloadSchema,
  PluginAttachmentFilterOptionsInputSchema,
  PluginAttachmentFilterOptionsPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";

export const context = defineRpc({
  name: "messages.context",
  input: z.object({}),
  output: PluginAttachmentContextSchema,
});
export const search = defineRpc({
  name: "messages.search",
  input: PluginAttachmentSearchInputSchema,
  output: PluginAttachmentSearchPayloadSchema,
});
export const filterOptions = defineRpc({
  name: "messages.options",
  input: PluginAttachmentFilterOptionsInputSchema,
  output: PluginAttachmentFilterOptionsPayloadSchema,
});
export const messages = defineAttachmentSource({
  id: "messages",
  title: "企业微信消息",
  icon: "MessageSquare",
  pickerTitle: "引用企业微信消息",
  searchPlaceholder: "搜索关键词或原句，留空浏览最近消息",
  context,
  search,
  filterOptions,
  localResources: true,
  filters: [
    {
      id: "mode",
      label: "匹配方式",
      kind: "select",
      options: [
        { value: "keyword", label: "关键词" },
        { value: "literal", label: "原句" },
      ],
    },
    { id: "in", label: "会话", kind: "select" },
    { id: "sender", label: "发送人", kind: "select" },
    { id: "since", label: "开始时间", kind: "datetime", boundary: "inclusive" },
    { id: "until", label: "结束时间", kind: "datetime", boundary: "inclusive" },
  ],
});
