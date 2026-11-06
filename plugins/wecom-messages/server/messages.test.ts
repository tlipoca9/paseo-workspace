import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";

const account = "9007199254740993";
const message = {
  ref: "wxwork-message:v1:WyI5MDA3MTk5MjU0NzQwOTkzIiwibWVzc2FnZV90YWJsZSIsIlI6MSIsIjkyMjMzNzIwMzY4NTQ3NzU4MDciXQ",
  account,
  source_table: "message_table",
  message_id: "9223372036854775807",
  server_id: "9223372036854775806",
  sequence: "9223372036854775805",
  conversation_id: "R:1",
  conversation: "项目讨论",
  conversation_kind: "group",
  sender_id: "9223372036854775804",
  sender: "Alice",
  content_type: 0,
  type_name: "text",
  send_time: 1793908800,
  time: "2026-11-06 04:00:00",
  text: "完整正文\n" + "讨论内容。".repeat(300)
};
const index = {
  account,
  ready: true,
  syncing: false,
  last_successful_sync: "2026-11-05T20:00:00Z",
  last_error: null
};
const envelope = (data: unknown) => ({
  ok: true,
  data:
    data && typeof data === "object" && "messages" in data
      ? {
          groups: [{ id: "R:1", title: "项目讨论", count: 51 }],
          total: 51,
          selected_group: "R:1",
          selected_total: 51,
          groups_truncated: false,
          next_cursor: null,
          ...data
        }
      : data,
  meta: { index }
});
const defaults = {
  "daemon status": envelope({
    ...index,
    service: { elasticsearch_available: true }
  }),
  "messages browse": envelope({ messages: [message], has_more: true })
};

async function setup(t: TestContext, responses: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "wecom-rpc-test-"));
  const executable = join(dir, "wxwork");
  const config = join(dir, "config.json");
  const calls = join(dir, "calls.jsonl");
  await writeFile(config, JSON.stringify({ ...defaults, ...responses }));
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const responses = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
const start = args.indexOf('--format') + 2;
const command = args.slice(start, start + (['messages', 'daemon'].includes(args[start]) ? 2 : 1)).join(' ');
const result = responses[command];
if (!result) { process.stderr.write('Unexpected command: ' + command); process.exit(2); }
process.stdout.write(JSON.stringify(result));
process.exitCode = result.ok ? 0 : 1;
`,
    { mode: 0o755 }
  );
  const previous = {
    binary: process.env.WECOM_MESSAGES_WXWORK,
    config: process.env.WECOM_MESSAGES_CONFIG
  };
  process.env.WECOM_MESSAGES_WXWORK = executable;
  process.env.WECOM_MESSAGES_CONFIG = config;
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const stop = contribute({
    handle(contract: PluginRpcContract, handler: (input: unknown) => unknown) {
      handlers.set(contract.name, async (input) =>
        contract.output.parse(await handler(contract.input.parse(input)))
      );
    }
  } as unknown as PluginServerContext);
  t.after(async () => {
    stop();
    if (previous.binary === undefined) delete process.env.WECOM_MESSAGES_WXWORK;
    else process.env.WECOM_MESSAGES_WXWORK = previous.binary;
    if (previous.config === undefined) delete process.env.WECOM_MESSAGES_CONFIG;
    else process.env.WECOM_MESSAGES_CONFIG = previous.config;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    call: async (name: string, input: unknown = {}) => {
      const handler = handlers.get(name);
      assert.ok(handler, `RPC ${name} is registered`);
      return (await handler(input)) as any;
    },
    calls: async () =>
      (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
  };
}

test("recent messages expose the full selected snapshot and lossless source without reading context", async (t) => {
  const rpc = await setup(t);
  assert.deepEqual(await rpc.call("messages.context"), { scope: account });
  const result = await rpc.call("messages.search", {
    query: "",
    scope: account
  });
  assert.equal(result.status, "ready");
  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.id, message.ref);
  assert.equal(item.source.scope, account);
  assert.equal(item.source.ref, message.ref);
  assert.ok(item.text.includes(message.text));
  assert.ok(item.text.includes(message.sender_id));
  assert.ok(item.text.includes(message.message_id));
  assert.ok(item.text.includes("messages get"));
  assert.match(item.title, /项目讨论/);
  assert.deepEqual(result.coverage, { truncated: true });
  assert.deepEqual(result.index, {
    state: "ready",
    syncing: false,
    lastSuccessAt: "2026-11-05T20:00:00Z"
  });
  const calls = await rpc.calls();
  assert.ok(
    calls.every((args) => args.includes("status") || args.includes("browse"))
  );
  assert.ok(
    calls.some((args) => args.includes("browse") && args.includes("--"))
  );
});

test("grouped chat records preserve exact counts, full bodies and a separate message cursor", async (t) => {
  const rpc = await setup(t, {
    "messages browse": envelope({
      messages: [message],
      has_more: true,
      next_cursor: "wxwork-browse:v1:page2",
      groups: [
        { id: "R:1", title: "项目讨论", count: 120 },
        { id: "R:2", title: "其他会话", count: 3 }
      ],
      total: 123,
      selected_group: "R:1",
      selected_total: 120,
      groups_truncated: false
    })
  });
  const result = await rpc.call("messages.search", {
    query: "值班",
    scope: account,
    group: "wecom-group:R:1",
    cursor: "wxwork-browse:v1:page1",
    filters: { member: "99", chatKind: "group", messageType: "text" }
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.grouping, {
    groups: [
      { id: "wecom-group:R:1", title: "项目讨论", count: 120 },
      { id: "wecom-group:R:2", title: "其他会话", count: 3 }
    ],
    total: 123,
    selectedId: "wecom-group:R:1",
    selectedTotal: 120,
    truncated: false
  });
  assert.equal(result.coverage.nextCursor, "wxwork-browse:v1:page2");
  assert.equal(result.items[0].previewText, message.text);
  const args = (await rpc.calls()).find((args) => args.includes("browse"))!;
  for (const [key, value] of [
    ["--group", "R:1"],
    ["--cursor", "wxwork-browse:v1:page1"],
    ["--member", "99"],
    ["--chat-kind", "group"],
    ["--message-type", "text"]
  ]) {
    assert.equal(args[args.indexOf(key!) + 1], value);
  }
});

test("opening chat records preserves unknown conversations and selects their messages without mixing groups", async (t) => {
  const unknown = { ...message, conversation_id: "", conversation: "" };
  const rpc = await setup(t, {
    "messages browse": envelope({
      messages: [unknown],
      has_more: true,
      next_cursor: "wxwork-browse:v1:unknown-page2",
      groups: [
        { id: "", title: "", count: 65 },
        { id: "wecom-group:", title: "Named conversation", count: 2 }
      ],
      total: 67,
      selected_group: "",
      selected_total: 65
    })
  });
  // The RPC harness parses the response with the same SDK schema as the picker.
  const opened = await rpc.call("messages.search", { query: "", scope: account });
  assert.equal(opened.status, "ready");
  const [unknownGroup, namedGroup] = opened.grouping.groups;
  assert.ok(unknownGroup.id.length > 0);
  assert.notEqual(unknownGroup.id, namedGroup.id);
  assert.equal(unknownGroup.title, "未知会话");
  assert.equal(unknownGroup.count, 65);
  assert.equal(opened.grouping.total, 67);
  assert.equal(opened.grouping.selectedId, unknownGroup.id);
  const page = await rpc.call("messages.search", {
    query: "",
    scope: account,
    group: unknownGroup.id,
    cursor: opened.coverage.nextCursor
  });
  assert.equal(page.items[0].previewText, unknown.text);
  assert.equal(page.items[0].source.ref, unknown.ref);
  await rpc.call("messages.search", {
    query: "",
    scope: account,
    group: namedGroup.id
  });
  const browses = (await rpc.calls()).filter((args) => args.includes("browse"));
  assert.equal(browses[0].includes("--group"), false);
  assert.equal(browses[1][browses[1].indexOf("--group") + 1], "");
  assert.equal(
    browses[1][browses[1].indexOf("--cursor") + 1],
    "wxwork-browse:v1:unknown-page2"
  );
  assert.equal(browses[2][browses[2].indexOf("--group") + 1], "wecom-group:");
});

test("literal search sends independent safe argv with exact sender, conversation and inclusive instants", async (t) => {
  const rpc = await setup(t);
  const query = '--literal $(touch /tmp/unwanted) "中文原句"';
  await rpc.call("messages.search", {
    query,
    scope: account,
    filters: {
      mode: "literal",
      in: "R:1",
      sender: "9223372036854775804",
      since: "2026-11-05T00:00:00+08:00",
      until: "2026-11-06T23:59:59Z"
    }
  });
  const args = (await rpc.calls()).find((args) => args.includes("browse"))!;
  assert.deepEqual(args.slice(args.indexOf("messages")), [
    "messages",
    "browse",
    "-n",
    "50",
    "--literal",
    "--in",
    "R:1",
    "--sender",
    "9223372036854775804",
    "--since",
    "2026-11-05T00:00:00+08:00",
    "--until",
    "2026-11-06T23:59:59Z",
    "--",
    query
  ]);
});

test("sender candidates use retained-history discovery and its independent cursor", async (t) => {
  const rpc = await setup(t, {
    "messages senders": envelope({
      account,
      items: [{ sender_id: "9223372036854775804", sender: "Alice" }],
      has_more: true,
      next_cursor: "wxwork-senders:v1:page2",
      coverage: "retained_history"
    })
  });
  const result = await rpc.call("messages.options", {
    scope: account,
    filterId: "sender",
    query: "Ali",
    cursor: "wxwork-senders:v1:page1"
  });
  assert.deepEqual(result.items, [
    { value: "9223372036854775804", label: "Alice" }
  ]);
  assert.deepEqual(result.coverage, {
    truncated: true,
    nextCursor: "wxwork-senders:v1:page2"
  });
  assert.equal(result.scope, account);
  const calls = await rpc.calls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].slice(calls[1].indexOf("messages")), [
    "messages",
    "senders",
    "-n",
    "50",
    "--cursor",
    "wxwork-senders:v1:page1",
    "--",
    "Ali"
  ]);
});

test("conversation discovery uses named sessions and reports its bounded coverage", async (t) => {
  const rpc = await setup(t, {
    sessions: envelope([
      { conversation_id: "R:9007199254740993", display_name: "项目讨论" }
    ]),
    "find-chat": envelope([
      { conversation_id: "R:9007199254740993", display_name: "项目讨论" }
    ])
  });
  for (const query of ["", "项目"]) {
    const result = await rpc.call("messages.options", {
      scope: account,
      filterId: "in",
      query
    });
    assert.deepEqual(result.items, [
      { value: "R:9007199254740993", label: "项目讨论" }
    ]);
    assert.deepEqual(result.coverage, { truncated: false });
  }
  const calls = await rpc.calls();
  assert.deepEqual(calls[1].slice(calls[1].indexOf("sessions")), [
    "sessions",
    "-n",
    "51"
  ]);
  assert.deepEqual(calls[3].slice(calls[3].indexOf("find-chat")), [
    "find-chat",
    "-n",
    "51",
    "--",
    "项目"
  ]);
});

test("a sender index upgrade error stays in that candidate response while search remains readable", async (t) => {
  const rpc = await setup(t, {
    "messages senders": {
      ok: false,
      error: { code: "index_upgrade_required", message: "Upgrade index" },
      meta: { index }
    }
  });
  const options = await rpc.call("messages.options", {
    scope: account,
    filterId: "sender",
    query: ""
  });
  assert.equal(options.status, "error");
  assert.equal(options.error.code, "index_upgrade_required");
  assert.match(options.error.message, /wxwork rebuild/);
  assert.deepEqual(options.items, []);
  const result = await rpc.call("messages.search", {
    scope: account,
    query: ""
  });
  assert.equal(result.items[0].source.ref, message.ref);
  assert.ok((await rpc.calls()).every((args) => !args.includes("rebuild")));
});

test("message search rejects candidate cursors and unsupported or ambiguous filters", async (t) => {
  const rpc = await setup(t);
  const invalid = [
    { cursor: "wxwork-senders:v1:page1" },
    { filters: { mode: "wildcard" } },
    { filters: { sender: "Alice" } },
    { filters: { since: "2026-11-06 00:00:00" } },
    { filters: { until: "2026-11-06T00:00:00.123Z" } },
    {
      filters: { since: "2026-11-06T00:00:00Z", until: "2026-11-05T00:00:00Z" }
    },
    { filters: { arbitrary: "value" } }
  ];
  for (const params of invalid) {
    const result = await rpc.call("messages.search", {
      scope: account,
      query: "",
      ...params
    });
    assert.equal(result.error?.code, "invalid_query");
    assert.deepEqual(result.items, []);
  }
  // Context remains usable after rejecting malformed requests.
  assert.deepEqual(await rpc.call("messages.context"), { scope: account });
  assert.ok((await rpc.calls()).every((args) => !args.includes("browse")));
});

test("an unavailable service cannot authorize cache reads with an empty or cached account", async (t) => {
  const rpc = await setup(t, {
    "daemon status": {
      ok: true,
      data: {
        ...index,
        account: "",
        ready: false,
        service: { elasticsearch_available: false }
      },
      meta: { index: { ...index, account: "" } }
    }
  });
  await assert.rejects(() => rpc.call("messages.context"), /index_unavailable/);
  const result = await rpc.call("messages.search", {
    scope: account,
    query: ""
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.error.code, "index_unavailable");
  assert.deepEqual(result.items, []);
  assert.ok((await rpc.calls()).every((args) => args.includes("status")));
});

test("candidate cursors are rejected outside sender discovery and unknown fields never run a query", async (t) => {
  const rpc = await setup(t);
  for (const input of [
    { filterId: "in", cursor: "sender-cursor" },
    { filterId: "unknown" }
  ]) {
    const result = await rpc.call("messages.options", {
      scope: account,
      query: "",
      ...input
    });
    assert.equal(result.error?.code, "invalid_query");
  }
  await rpc.call("messages.context");
  assert.ok((await rpc.calls()).every((args) => args.includes("status")));
});

test("index preparation, read failures, empty results and source sync failures remain distinct", async (t) => {
  const cases = [
    {
      name: "preparing",
      response: {
        "daemon status": envelope({
          ...index,
          ready: false,
          service: { elasticsearch_available: true }
        })
      },
      status: "preparing",
      code: undefined,
      count: 0
    },
    {
      name: "read unavailable",
      response: {
        "messages browse": {
          ok: false,
          error: { code: "index_unavailable", message: "Unavailable" }
        }
      },
      status: "unavailable",
      code: "index_unavailable",
      count: 0
    },
    {
      name: "rejected query",
      response: {
        "messages browse": {
          ok: false,
          error: { code: "query_failed", message: "Rejected" }
        }
      },
      status: "error",
      code: "query_failed",
      count: 0
    },
    {
      name: "no results",
      response: {
        "messages browse": envelope({ messages: [], has_more: false })
      },
      status: "ready",
      code: undefined,
      count: 0
    },
    {
      name: "source sync failed",
      response: {
        "daemon status": envelope({
          ...index,
          syncing: true,
          last_error: "source unreadable",
          service: { elasticsearch_available: true }
        })
      },
      status: "ready",
      code: undefined,
      count: 1
    }
  ];
  for (const scenario of cases)
    await t.test(scenario.name, async (t) => {
      const rpc = await setup(t, scenario.response);
      const result = await rpc.call("messages.search", {
        scope: account,
        query: ""
      });
      assert.equal(result.status, scenario.status);
      assert.equal(result.error?.code, scenario.code);
      assert.equal(result.items.length, scenario.count);
    });
});

test("account changes before or during body and candidate reads discard all foreign results", async (t) => {
  for (const kind of ["request", "meta", "message", "sender", "conversation"])
    await t.test(kind, async (t) => {
      const rpc = await setup(t, {
        "messages browse": {
          ...envelope({
            messages: [
              { ...message, account: kind === "message" ? "other" : account }
            ],
            has_more: false
          }),
          meta: {
            index: { ...index, account: kind === "meta" ? "other" : account }
          }
        },
        "messages senders": envelope({
          account: "other",
          items: [{ sender_id: "2", sender: "Bob" }],
          has_more: false,
          next_cursor: null
        }),
        sessions: {
          ...envelope([{ conversation_id: "R:2", display_name: "Other" }]),
          meta: { index: { ...index, account: "other" } }
        }
      });
      const result =
        kind === "sender" || kind === "conversation"
          ? await rpc.call("messages.options", {
              scope: account,
              query: "",
              filterId: kind === "sender" ? "sender" : "in"
            })
          : await rpc.call("messages.search", {
              scope: kind === "request" ? "other" : account,
              query: ""
            });
      assert.equal(result.error?.code, "account_mismatch");
      assert.deepEqual(result.items, []);
    });
});

test("media summaries and unknown types keep their full snapshot and source identity", async (t) => {
  const media = {
    ...message,
    type_name: "image",
    content_type: 101,
    text: "[image]"
  };
  const rpc = await setup(t, {
    "messages browse": envelope({ messages: [media], has_more: false })
  });
  const { items } = await rpc.call("messages.search", {
    scope: account,
    query: ""
  });
  assert.match(items[0].text, /image \(101\)/);
  assert.ok(items[0].text.endsWith("[image]"));
  assert.equal(items[0].source.ref, message.ref);
});

test("search displays the verbatim full message separately from reference metadata", async (t) => {
  const text =
    "前面的讨论。".repeat(300) +
    "ERR_CONNECTION_RESET 需要重试" +
    "后文。".repeat(300) +
    "\n  原始空格\t🙂 e\u0301\n最后一行";
  const rpc = await setup(t, {
    "messages browse": envelope({
      messages: [{ ...message, text }],
      has_more: false
    })
  });
  const { items } = await rpc.call("messages.search", {
    scope: account,
    query: "err_connection_reset"
  });
  assert.equal(items[0].previewText, text);
  assert.equal(items[0].identifier, message.sender);
  assert.equal(items[0].title, `${message.sender} · ${message.conversation}`);
  assert.equal(items[0].subtitle, message.time);
  assert.ok(items[0].text.endsWith(text));
  assert.ok(items[0].text.indexOf("引用资料") < items[0].text.indexOf(text));
});

test("sender candidates display English names without changing the selected ID", async (t) => {
  const rpc = await setup(t, {
    "messages senders": envelope({
      account,
      items: [
        { sender_id: "2", sender: "小明", aliases: ["xiaoming", "ming.xia"] }
      ],
      has_more: false,
      next_cursor: null
    })
  });
  const result = await rpc.call("messages.options", {
    scope: account,
    filterId: "sender",
    query: "xiaoming"
  });
  assert.deepEqual(result.items, [
    { value: "2", label: "小明 · xiaoming · ming.xia" }
  ]);
});

test("message cards retain original Markdown, buttons and the complete source snapshot", async (t) => {
  const markdown =
    '[告警通知]\n级别：<font color="#0052d9">提示</font>\n摘要：原消息字段\n**错误率**：0.02/s\n[看板](https://example.com/dashboard)';
  const text =
    JSON.stringify({
      msgtype: "message",
      layouts: [
        {
          type: "column_layout",
          components: [{ type: "markdown", text: markdown }]
        },
        {
          type: "flex_layout",
          components: [
            {
              type: "button",
              text: "告警详情",
              interaction: {
                type: 2002,
                data: {
                  url: "https://example.com/detail",
                  report_data: "do not execute"
                }
              }
            },
            {
              type: "button",
              text: "智能分析",
              interaction: {
                type: 2001,
                data: { report_data: "do not execute" }
              }
            }
          ]
        }
      ]
    }) + '\n{"userid_mapping":{},"user_data":""}\n[告警通知]';
  const rpc = await setup(t, {
    "messages browse": envelope({
      messages: [{ ...message, text }],
      has_more: false
    })
  });
  const { items } = await rpc.call("messages.search", {
    query: "",
    scope: account
  });
  assert.deepEqual(items[0].previewBlocks, [
    { type: "markdown", text: markdown },
    { type: "action", label: "告警详情", url: "https://example.com/detail" },
    { type: "action", label: "智能分析" }
  ]);
  assert.equal(items[0].previewText, text);
  assert.ok(items[0].text.endsWith(text));
  assert.equal((await rpc.calls()).length, 2);
});

test("unknown or malformed cards fall back to their complete original text", async (t) => {
  const texts = [
    '{"msgtype":"message","layouts":[',
    JSON.stringify({
      msgtype: "message",
      layouts: [
        {
          type: "column_layout",
          components: [{ type: "unknown", text: "不可丢失" }]
        }
      ]
    })
  ];
  const rpc = await setup(t, {
    "messages browse": envelope({
      messages: texts.map((text) => ({ ...message, text })),
      has_more: false
    })
  });
  const { items } = await rpc.call("messages.search", {
    query: "",
    scope: account
  });
  for (const [index, item] of items.entries()) {
    assert.equal(item.previewBlocks, undefined);
    assert.equal(item.previewText, texts[index]);
    assert.ok(item.text.endsWith(texts[index]));
  }
});
