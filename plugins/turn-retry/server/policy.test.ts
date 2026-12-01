import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginTurnFinishEvent } from "@getpaseo/plugin/server";
import {
  TURN_RETRY_DEFAULTS,
  computeExponentialBackoffMs,
  evaluateTurnFinish,
  extractTrailingRetriableError,
} from "./policy.ts";

function makeEvent(overrides: Partial<PluginTurnFinishEvent> = {}): PluginTurnFinishEvent {
  return {
    agent: {
      id: "agent-1",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "cursor",
      cwd: "/tmp/work",
      title: "Cursor Agent",
      background: false,
      metadata: {},
      ...overrides.agent,
    },
    turnId: overrides.turnId ?? "turn-1",
    outcome: overrides.outcome ?? { kind: "completed" },
    attempt: overrides.attempt ?? 0,
    lastAssistantText:
      overrides.lastAssistantText !== undefined
        ? overrides.lastAssistantText
        : "Error: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)",
  };
}

describe("extractTrailingRetriableError", () => {
  it("matches standalone Cursor ACP RetriableError output", () => {
    const error =
      "Error: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)";
    assert.equal(extractTrailingRetriableError(error), error);
  });

  it("matches Cursor ACP RetriableError appended after partial assistant text", () => {
    const text =
      "I checked the routing table and next I will edit qdisc.go.\n\nError: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)\n\n";
    assert.equal(
      extractTrailingRetriableError(text),
      "Error: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)",
    );
  });

  it("ignores RetriableError quoted inside prose or fenced code blocks", () => {
    const prose =
      "The log showed `Error: RetriableError: [canceled] http/2 stream closed` during the run.";
    assert.equal(extractTrailingRetriableError(prose), null);

    const fenced = [
      "Here is the error from the logs:",
      "```text",
      "Error: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)",
      "```",
    ].join("\n");
    assert.equal(extractTrailingRetriableError(fenced), null);
  });

  it("returns null for empty or null assistant text", () => {
    assert.equal(extractTrailingRetriableError(null), null);
    assert.equal(extractTrailingRetriableError("   \n\n  "), null);
  });
});

describe("computeExponentialBackoffMs", () => {
  it("computes 1s / 2s / 4s exponential backoff by default", () => {
    assert.equal(computeExponentialBackoffMs(0, 1_000), 1_000);
    assert.equal(computeExponentialBackoffMs(1, 1_000), 2_000);
    assert.equal(computeExponentialBackoffMs(2, 1_000), 4_000);
  });

  it("caps backoff at 60s and allows zero delay", () => {
    assert.equal(computeExponentialBackoffMs(10, 1_000), 60_000);
    assert.equal(computeExponentialBackoffMs(2, 0), 0);
  });
});

describe("evaluateTurnFinish", () => {
  it("continues up to 3 times with 1s / 2s / 4s backoff, then fails on exhaustion", () => {
    const first = evaluateTurnFinish(makeEvent({ attempt: 0 }), TURN_RETRY_DEFAULTS);
    assert.equal(first.action, "continue");
    assert.equal(first.delayMs, 1_000);
    assert.equal(first.statusLabel, "Retrying Cursor turn (1/3)");

    const second = evaluateTurnFinish(makeEvent({ attempt: 1 }), TURN_RETRY_DEFAULTS);
    assert.equal(second.action, "continue");
    assert.equal(second.delayMs, 2_000);
    assert.equal(second.statusLabel, "Retrying Cursor turn (2/3)");

    const third = evaluateTurnFinish(makeEvent({ attempt: 2 }), TURN_RETRY_DEFAULTS);
    assert.equal(third.action, "continue");
    assert.equal(third.delayMs, 4_000);
    assert.equal(third.statusLabel, "Retrying Cursor turn (3/3)");

    const exhausted = evaluateTurnFinish(makeEvent({ attempt: 3 }), TURN_RETRY_DEFAULTS);
    assert.equal(exhausted.action, "fail");
    assert.equal(exhausted.code, "cursor_retriable_error_exhausted");
    assert.match(exhausted.error, /after 3 retries:/);
  });

  it("retries background subagents by default and skips them when disabled", () => {
    const subagentEvent = makeEvent({
      agent: {
        id: "subagent-1",
        workspaceId: "wks-1",
        parentAgentId: "parent-1",
        provider: "cursor",
        cwd: "/tmp/work",
        title: "Subagent",
        background: true,
        metadata: {},
      },
    });
    assert.equal(evaluateTurnFinish(subagentEvent, TURN_RETRY_DEFAULTS).action, "continue");
    assert.equal(
      evaluateTurnFinish(subagentEvent, {
        ...TURN_RETRY_DEFAULTS,
        includeBackgroundAgents: false,
      }).action,
      "finish",
    );
  });

  it("ignores non-cursor providers and normal completions", () => {
    assert.deepEqual(
      evaluateTurnFinish(
        makeEvent({
          agent: {
            id: "agent-2",
            workspaceId: null,
            parentAgentId: null,
            provider: "codex",
            cwd: "/tmp/work",
            title: null,
            background: false,
            metadata: {},
          },
        }),
        TURN_RETRY_DEFAULTS,
      ),
      { action: "finish" },
    );

    assert.deepEqual(
      evaluateTurnFinish(
        makeEvent({ lastAssistantText: "All checks passed." }),
        TURN_RETRY_DEFAULTS,
      ),
      { action: "finish" },
    );
  });

  it("also retries native turn_failed outcomes carrying RetriableError", () => {
    const decision = evaluateTurnFinish(
      makeEvent({
        outcome: {
          kind: "failed",
          error: {
            message: "RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)",
          },
        },
        lastAssistantText: null,
      }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(decision.action, "continue");
    assert.equal(decision.delayMs, 1_000);
  });

  it("does nothing when disabled", () => {
    assert.deepEqual(
      evaluateTurnFinish(makeEvent(), { ...TURN_RETRY_DEFAULTS, enabled: false }),
      { action: "finish" },
    );
  });
});
