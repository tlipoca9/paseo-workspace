import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SnippetListItem, SnippetSearchInput } from "../shared/contracts.ts";
import {
  MAX_SEARCH_QUERY_LENGTH,
  type SnippetComposerLike,
  clampSearchQuery,
  insertAndRewriteSnippet,
  insertSnippet,
  searchSnippetsWithContext,
} from "./composer-actions.ts";

function makeSnippet(overrides: Partial<SnippetListItem> = {}): SnippetListItem {
  return {
    id: "review",
    title: "Code Review",
    keywords: ["review"],
    body: "Please review ${0:these changes}.",
    scope: "global",
    ...overrides,
  };
}

describe("clampSearchQuery", () => {
  it("returns short queries unchanged", () => {
    assert.equal(clampSearchQuery("hello"), "hello");
    assert.equal(clampSearchQuery(""), "");
  });

  it("keeps queries of exact MAX_SEARCH_QUERY_LENGTH unchanged", () => {
    const exact = "a".repeat(MAX_SEARCH_QUERY_LENGTH);
    assert.equal(clampSearchQuery(exact), exact);
    assert.equal(clampSearchQuery(exact).length, 200);
  });

  it("truncates queries longer than MAX_SEARCH_QUERY_LENGTH to 200 chars", () => {
    const long = "x".repeat(250);
    const clamped = clampSearchQuery(long);
    assert.equal(clamped.length, 200);
    assert.equal(clamped, "x".repeat(200));
  });
});

describe("searchSnippetsWithContext", () => {
  it("skips readLocation on new-workspace and passes only clamped query", async () => {
    let readLocationCalls = 0;
    const receivedInputs: SnippetSearchInput[] = [];
    const expected = [makeSnippet()];

    const result = await searchSnippetsWithContext({
      query: "q".repeat(220),
      composerContext: "new-workspace",
      hostId: "srv_1",
      platform: "web",
      readLocation: () => {
        readLocationCalls += 1;
        return { workspaceId: "ws-should-not-be-used" };
      },
      searchRpc: async (input) => {
        receivedInputs.push(input);
        return { ok: true, data: expected, error: null };
      },
    });

    assert.equal(readLocationCalls, 0);
    assert.deepEqual(receivedInputs, [{ query: "q".repeat(200) }]);
    assert.deepEqual(result, expected);
  });

  it("passes workspaceId/agentId from readLocation on agent and draft contexts", async () => {
    const receivedInputs: SnippetSearchInput[] = [];

    await searchSnippetsWithContext({
      query: "fix",
      composerContext: "agent",
      hostId: "srv_1",
      platform: "web",
      readLocation: (hostId, platform) => {
        assert.equal(hostId, "srv_1");
        assert.equal(platform, "web");
        return { agentId: "ag-42" };
      },
      searchRpc: async (input) => {
        receivedInputs.push(input);
        return { ok: true, data: [], error: null };
      },
    });

    await searchSnippetsWithContext({
      query: "init",
      composerContext: "draft",
      hostId: "srv_2",
      platform: "web",
      readLocation: (hostId, platform) => {
        assert.equal(hostId, "srv_2");
        assert.equal(platform, "web");
        return { workspaceId: "ws-9" };
      },
      searchRpc: async (input) => {
        receivedInputs.push(input);
        return { ok: true, data: [], error: null };
      },
    });

    assert.deepEqual(receivedInputs, [
      { query: "fix", agentId: "ag-42" },
      { query: "init", workspaceId: "ws-9" },
    ]);
  });

  it("throws new Error(res.error) when searchRpc returns ok: false", async () => {
    await assert.rejects(
      () =>
        searchSnippetsWithContext({
          query: "boom",
          composerContext: "agent",
          hostId: "srv_1",
          platform: "web",
          readLocation: () => ({}),
          searchRpc: async () => ({
            ok: false,
            data: null,
            error: "RPC search failed",
          }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "RPC search failed");
        return true;
      },
    );
  });
});

describe("insertSnippet", () => {
  it("uses setPrompt, records use, and focuses with placeholder selection when composer is empty", async () => {
    const calls: string[] = [];
    const focusArgs: Array<Parameters<SnippetComposerLike["focus"]>[0]> = [];
    const recordedIds: string[] = [];

    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt(value: string) {
        calls.push(`setPrompt:${value}`);
      },
      insertText(value: string) {
        calls.push(`insertText:${value}`);
      },
      async focus(options) {
        calls.push("focus");
        focusArgs.push(options);
      },
    };

    const expanded = await insertSnippet({
      snippet: { id: "review", body: "Please review ${0:these changes}." },
      composer,
      recordUse: async ({ id }) => {
        calls.push(`recordUse:${id}`);
        recordedIds.push(id);
      },
    });

    assert.deepEqual(expanded, {
      text: "Please review these changes.",
      selection: { start: 14, end: 27 },
      focused: true,
    });
    assert.deepEqual(calls, [
      "setPrompt:Please review these changes.",
      "recordUse:review",
      "focus",
    ]);
    assert.deepEqual(recordedIds, ["review"]);
    assert.deepEqual(focusArgs, [{ selection: { start: 14, end: 27 } }]);
  });

  it("uses insertText, records use, and focuses without selection when composer is non-empty", async () => {
    const calls: string[] = [];
    const focusArgs: Array<Parameters<SnippetComposerLike["focus"]>> = [];

    const composer: SnippetComposerLike = {
      prompt: "Existing draft ",
      setPrompt(value: string) {
        calls.push(`setPrompt:${value}`);
      },
      insertText(value: string) {
        calls.push(`insertText:${value}`);
      },
      async focus(...args) {
        calls.push("focus");
        focusArgs.push(args);
      },
    };

    const expanded = await insertSnippet({
      snippet: { id: "sig", body: "Check $0 carefully" },
      composer,
      recordUse: async ({ id }) => {
        calls.push(`recordUse:${id}`);
      },
    });

    assert.deepEqual(expanded, {
      text: "Check  carefully",
      selection: { start: 6, end: 6 },
      focused: true,
    });
    assert.deepEqual(calls, [
      "insertText:Check  carefully",
      "recordUse:sig",
      "focus",
    ]);
    assert.deepEqual(focusArgs, [[]]);
  });

  it("swallows recordUse rejection without failing insert", async () => {
    let focused = false;
    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt() {},
      insertText() {},
      async focus() {
        focused = true;
      },
    };

    const expanded = await insertSnippet({
      snippet: { id: "failing-record", body: "Hello world" },
      composer,
      recordUse: async () => {
        throw new Error("network down");
      },
    });

    // Flush microtasks to verify no unhandled rejection occurs.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(expanded.text, "Hello world");
    assert.equal(expanded.focused, true);
    assert.equal(focused, true);
  });

  it("isolates composer.focus rejection after setPrompt and returns focused: false without throwing", async () => {
    const calls: string[] = [];
    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt(value: string) {
        calls.push(`setPrompt:${value}`);
      },
      insertText() {},
      async focus() {
        calls.push("focus");
        throw new Error("Native dictation overlay focus timeout");
      },
    };

    const result = await insertSnippet({
      snippet: { id: "focus-fail-empty", body: "Draft ${0:text}" },
      composer,
      recordUse: async ({ id }) => {
        calls.push(`recordUse:${id}`);
      },
    });

    assert.deepEqual(result, {
      text: "Draft text",
      selection: { start: 6, end: 10 },
      focused: false,
    });
    assert.deepEqual(calls, [
      "setPrompt:Draft text",
      "recordUse:focus-fail-empty",
      "focus",
    ]);
  });

  it("isolates composer.focus rejection after insertText and returns focused: false without throwing", async () => {
    const calls: string[] = [];
    const composer: SnippetComposerLike = {
      prompt: "Existing ",
      setPrompt() {},
      insertText(value: string) {
        calls.push(`insertText:${value}`);
      },
      async focus() {
        calls.push("focus");
        throw new Error("Focus rejected by overlay");
      },
    };

    const result = await insertSnippet({
      snippet: { id: "focus-fail-append", body: "suffix" },
      composer,
      recordUse: async ({ id }) => {
        calls.push(`recordUse:${id}`);
      },
    });

    assert.deepEqual(result, {
      text: "suffix",
      selection: { start: 6, end: 6 },
      focused: false,
    });
    assert.deepEqual(calls, [
      "insertText:suffix",
      "recordUse:focus-fail-append",
      "focus",
    ]);
  });

  it("propagates setPrompt error and does not call recordUse or focus", async () => {
    let recordUseCalled = false;
    let focusCalled = false;

    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt() {
        throw new Error("Composer is locked");
      },
      insertText() {},
      async focus() {
        focusCalled = true;
      },
    };

    await assert.rejects(
      () =>
        insertSnippet({
          snippet: { id: "locked", body: "Hi" },
          composer,
          recordUse: async () => {
            recordUseCalled = true;
          },
        }),
      /Composer is locked/,
    );

    assert.equal(recordUseCalled, false);
    assert.equal(focusCalled, false);
  });

  it("propagates insertText error and does not call recordUse or focus", async () => {
    let recordUseCalled = false;
    let focusCalled = false;

    const composer: SnippetComposerLike = {
      prompt: "already here",
      setPrompt() {},
      insertText() {
        throw new Error("Composer is locked");
      },
      async focus() {
        focusCalled = true;
      },
    };

    await assert.rejects(
      () =>
        insertSnippet({
          snippet: { id: "locked", body: "Hi" },
          composer,
          recordUse: async () => {
            recordUseCalled = true;
          },
        }),
      /Composer is locked/,
    );

    assert.equal(recordUseCalled, false);
    assert.equal(focusCalled, false);
  });
});

describe("insertAndRewriteSnippet", () => {
  it("sets prompt, fires recordUse, calls onClose before onRewrite, and skips focus when empty", async () => {
    const order: string[] = [];
    let focusCalled = false;

    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt(value: string) {
        order.push(`setPrompt:${value}`);
      },
      insertText(value: string) {
        order.push(`insertText:${value}`);
      },
      async focus() {
        focusCalled = true;
      },
    };

    const result = insertAndRewriteSnippet({
      snippet: { id: "rw", body: "Summarize ${0:the diff}" },
      composer,
      recordUse: async ({ id }) => {
        order.push(`recordUse:${id}`);
      },
      onClose: () => {
        order.push("onClose");
      },
      onRewrite: (draft) => {
        order.push(`onRewrite:${draft}`);
      },
    });

    assert.equal(result, "Summarize the diff");
    assert.equal(focusCalled, false);
    assert.deepEqual(order, [
      "setPrompt:Summarize the diff",
      "recordUse:rw",
      "onClose",
      "onRewrite:Summarize the diff",
    ]);
  });

  it("synthesizes previousPrompt + expandedText for snapshot composer without live mutation", () => {
    const order: string[] = [];
    let focusCalled = false;

    const composer: SnippetComposerLike = {
      prompt: "Prefix: ",
      setPrompt() {},
      insertText(value: string) {
        order.push(`insertText:${value}`);
      },
      async focus() {
        focusCalled = true;
      },
    };

    const result = insertAndRewriteSnippet({
      snippet: { id: "snap", body: "details ${0:here}" },
      composer,
      recordUse: async ({ id }) => {
        order.push(`recordUse:${id}`);
      },
      onClose: () => {
        order.push("onClose");
      },
      onRewrite: (draft) => {
        order.push(`onRewrite:${draft}`);
      },
    });

    assert.equal(result, "Prefix: details here");
    assert.equal(focusCalled, false);
    assert.deepEqual(order, [
      "insertText:details here",
      "recordUse:snap",
      "onClose",
      "onRewrite:Prefix: details here",
    ]);
  });

  it("uses updated composer.prompt when composer mutates live on insertText", () => {
    let rewritten = "";
    let currentPrompt = "Start  end";
    const composer: SnippetComposerLike = {
      get prompt() {
        return currentPrompt;
      },
      setPrompt() {},
      insertText(value: string) {
        // Simulate mid-cursor insertion
        currentPrompt = `Start ${value} end`;
      },
      async focus() {},
    };

    const result = insertAndRewriteSnippet({
      snippet: { id: "live", body: "MIDDLE" },
      composer,
      recordUse: async () => {},
      onClose: () => {},
      onRewrite: (draft) => {
        rewritten = draft;
      },
    });

    assert.equal(result, "Start MIDDLE end");
    assert.equal(rewritten, "Start MIDDLE end");
  });

  it("uses readLatestPrompt when provided to read updated prompt after insertText", () => {
    let livePrompt = "Before | After";
    let rewritten = "";

    const composer: SnippetComposerLike = {
      prompt: livePrompt, // stale snapshot on composer object
      setPrompt() {},
      insertText(value: string) {
        livePrompt = `Before ${value} After`;
      },
      async focus() {},
    };

    const result = insertAndRewriteSnippet({
      snippet: { id: "latest", body: "INSERTED" },
      composer,
      readLatestPrompt: () => livePrompt,
      recordUse: async () => {},
      onClose: () => {},
      onRewrite: (draft) => {
        rewritten = draft;
      },
    });

    assert.equal(result, "Before INSERTED After");
    assert.equal(rewritten, "Before INSERTED After");
  });

  it("swallows recordUse rejection without failing insertAndRewriteSnippet", async () => {
    let rewritten = "";
    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt() {},
      insertText() {},
      async focus() {},
    };

    const result = insertAndRewriteSnippet({
      snippet: { id: "err-rec", body: "Draft" },
      composer,
      recordUse: async () => {
        throw new Error("record failed");
      },
      onClose: () => {},
      onRewrite: (draft) => {
        rewritten = draft;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(result, "Draft");
    assert.equal(rewritten, "Draft");
  });

  it("skips recordUse, onClose, and onRewrite when setPrompt throws", () => {
    let recordUseCalled = false;
    let closeCalled = false;
    let rewriteCalled = false;

    const composer: SnippetComposerLike = {
      prompt: "",
      setPrompt() {
        throw new Error("Locked composer");
      },
      insertText() {},
      async focus() {},
    };

    assert.throws(
      () =>
        insertAndRewriteSnippet({
          snippet: { id: "fail1", body: "Body" },
          composer,
          recordUse: async () => {
            recordUseCalled = true;
          },
          onClose: () => {
            closeCalled = true;
          },
          onRewrite: () => {
            rewriteCalled = true;
          },
        }),
      /Locked composer/,
    );

    assert.equal(recordUseCalled, false);
    assert.equal(closeCalled, false);
    assert.equal(rewriteCalled, false);
  });

  it("skips recordUse, onClose, and onRewrite when insertText throws", () => {
    let recordUseCalled = false;
    let closeCalled = false;
    let rewriteCalled = false;

    const composer: SnippetComposerLike = {
      prompt: "Existing",
      setPrompt() {},
      insertText() {
        throw new Error("Locked composer");
      },
      async focus() {},
    };

    assert.throws(
      () =>
        insertAndRewriteSnippet({
          snippet: { id: "fail2", body: "Body" },
          composer,
          recordUse: async () => {
            recordUseCalled = true;
          },
          onClose: () => {
            closeCalled = true;
          },
          onRewrite: () => {
            rewriteCalled = true;
          },
        }),
      /Locked composer/,
    );

    assert.equal(recordUseCalled, false);
    assert.equal(closeCalled, false);
    assert.equal(rewriteCalled, false);
  });
});
