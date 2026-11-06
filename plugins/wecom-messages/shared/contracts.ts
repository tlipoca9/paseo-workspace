import {
  defineAttachmentSource,
  defineRpc,
  PluginAttachmentContextSchema,
  PluginAttachmentSearchInputSchema,
  PluginAttachmentSearchPayloadSchema,
  PluginAttachmentFilterOptionsInputSchema,
  PluginAttachmentFilterOptionsPayloadSchema
} from "@getpaseo/plugin";
import { z } from "zod";

export const context = defineRpc({
  name: "messages.context",
  input: z.object({}),
  output: PluginAttachmentContextSchema
});
export const search = defineRpc({
  name: "messages.search",
  input: PluginAttachmentSearchInputSchema,
  output: PluginAttachmentSearchPayloadSchema
});
export const filterOptions = defineRpc({
  name: "messages.options",
  input: PluginAttachmentFilterOptionsInputSchema,
  output: PluginAttachmentFilterOptionsPayloadSchema
});
export const messages = defineAttachmentSource({
  id: "messages",
  title: "企业微信消息",
  icon: "MessageSquare",
  pickerTitle: "聊天记录",
  searchPlaceholder: "搜索关键词或原句，留空按会话浏览",
  context,
  search,
  filterOptions,
  localResources: true,
  groupedResults: true,
  filters: [
    {
      id: "mode",
      label: "匹配方式",
      kind: "select",
      options: [
        { value: "keyword", label: "关键词" },
        { value: "literal", label: "原句" }
      ]
    },
    { id: "in", label: "会话", kind: "select" },
    { id: "sender", label: "发送人", kind: "select" },
    {
      id: "member",
      label: "已记录成员",
      description: "依据本机留存记录，不代表当前群成员",
      kind: "select"
    },
    {
      id: "chatKind",
      label: "聊天类型",
      kind: "select",
      options: [
        { value: "single", label: "单聊" },
        { value: "group", label: "群聊" },
        { value: "app", label: "应用提醒" }
      ]
    },
    {
      id: "messageType",
      label: "消息类型",
      kind: "select",
      options: [
        { value: "text", label: "文字" },
        { value: "image", label: "图片" },
        { value: "voice", label: "语音" },
        { value: "app", label: "应用消息" },
        { value: "meeting", label: "会议" },
        { value: "call", label: "通话" },
        { value: "system", label: "系统消息" }
      ]
    },
    { id: "since", label: "开始时间", kind: "datetime", boundary: "inclusive" },
    { id: "until", label: "结束时间", kind: "datetime", boundary: "inclusive" }
  ]
});
