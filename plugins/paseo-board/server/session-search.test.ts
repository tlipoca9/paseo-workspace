import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginSessionSearchHit } from "@getpaseo/plugin/server";
import { boardSearchSessionsRpc } from "../shared/contracts.ts";
import { searchBoardSessions } from "./session-search.ts";

const match: PluginSessionSearchHit = {
  agentId: "agent-1", workspaceId: "ws-1", recap: "和尧民排查网络", snippet: "会话内容",
  matchSource: "timeline", updatedAt: "2026-12-21T12:00:00Z",
};

describe("session search SDK boundary", () => {
  for (const query of ["", "尧民", "review zeroproxy"]) {
    it(`forwards ${JSON.stringify(query)} and workspace restrictions without rewriting`, async () => {
      const input = { query, workspaceIds: ["ws-1"], limit: 50 };
      const source = query === "" ? "recent" : query === "尧民" ? "recap" : "timeline";
      const snippet = query ? match.snippet : null;
      const { items: rows } = await searchBoardSessions({ sessions: { async search(actual) {
        assert.deepEqual(actual, input);
        return [{ ...match, matchSource: source, snippet }];
      } } }, input);
      assert.deepEqual(rows, [{ workspaceId: "ws-1", recap: match.recap, snippet, matchSource: source }]);
    });
  }

  it("keeps SDK order and the best hit per workspace, skipping orphaned agents", async () => {
    const { items: rows } = await searchBoardSessions({ sessions: { async search() {
      return [
        { ...match, workspaceId: null }, match, { ...match, workspaceId: "ws-2", agentId: "b" },
        { ...match, agentId: "c", snippet: "older" },
      ];
    } } }, { query: "内容", limit: 10 });
    assert.deepEqual(rows.map(r => r.workspaceId), ["ws-1", "ws-2"]);
    assert.equal(rows[0]?.snippet, match.snippet);
  });

  it("preserves an empty scope and validates the SDK limit and query length", async () => {
    const input = { query: "", workspaceIds: [], limit: 100 };
    await searchBoardSessions({ sessions: { async search(actual) {
      assert.deepEqual(actual, input);
      return [];
    } } }, input);
    const schema = boardSearchSessionsRpc.input;
    assert.throws(() => schema.parse({ ...input, limit: 101 }));
    assert.throws(() => schema.parse({ ...input, query: "a".repeat(201) }));
  });
});
