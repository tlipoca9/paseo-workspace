import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginTurnFinishEvent } from "@getpaseo/plugin/server";
import {
  DEFAULT_ANTIGRAVITY_MODEL_RELOAD_PROMPT,
  DEFAULT_ANTIGRAVITY_RESUME_PROMPT,
  DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_PROMPT,
  TURN_RETRY_DEFAULTS,
  computeExponentialBackoffMs,
  evaluateTurnFinish,
  evaluateTurnFinishDetailed,
  extractAntigravityModelNotFoundNotice,
  extractAntigravityTransientNotFoundNotice,
  extractTrailingRetriableError,
  formatResumeClock,
  parseResetDurationMs,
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

function makeAgyEvent(overrides: Partial<PluginTurnFinishEvent> = {}): PluginTurnFinishEvent {
  return makeEvent({
    agent: {
      id: "agent-agy-1",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/tmp/work",
      title: "Antigravity Agent",
      background: false,
      metadata: {},
      ...overrides.agent,
    },
    outcome: overrides.outcome ?? { kind: "completed" },
    attempt: overrides.attempt ?? 0,
    lastAssistantText:
      overrides.lastAssistantText !== undefined
        ? overrides.lastAssistantText
        : "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 6m52s.",
    ...overrides,
  });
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

describe("parseResetDurationMs and formatResumeClock", () => {
  it("parses compact Antigravity reset durations including multi-hour weekly windows", () => {
    assert.equal(
      parseResetDurationMs(
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 6m52s.",
      ),
      (6 * 60 + 52) * 1000,
    );
    assert.equal(parseResetDurationMs("Resets in 1h 23m 45s"), (3600 + 23 * 60 + 45) * 1000);
    assert.equal(parseResetDurationMs("Resets in 59h20m33s."), (59 * 3600 + 20 * 60 + 33) * 1000);
    assert.equal(parseResetDurationMs("RESOURCE_EXHAUSTED (code 429)"), null);
  });

  it("formats same-day times as HH:MM:SS and cross-day times as MM-DD HH:MM:SS", () => {
    const base = new Date(2026, 11, 1, 14, 0, 0).getTime();
    assert.equal(formatResumeClock(base + 15 * 60 * 1000 + 5 * 1000, base), "14:15:05");
    const late = new Date(2026, 11, 1, 23, 30, 0).getTime();
    assert.equal(formatResumeClock(late + 90 * 60 * 1000, late), "12-02 01:00:00");
  });
});

describe("evaluateTurnFinish (Cursor)", () => {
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

  it("ignores non-handled providers and normal completions", () => {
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

  it("retries ACP -32603 turn_failed transport errors whose RetriableError prefix was stripped", () => {
    const transportMessages = [
      "Internal error: [canceled] http/2 stream closed with error code CANCEL (0x8)",
      "Internal error: [unavailable] http/2 stream closed without a response",
      "Internal error: [internal] http/2 stream closed with error code INTERNAL_ERROR (0x2)",
      "Internal error: [resource_exhausted] http/2 stream closed with error code ENHANCE_YOUR_CALM (0xb)",
      "Internal error: Connection stalled",
      "Internal error: Connection stalled repeatedly",
      "Internal error: [unavailable] read ECONNRESET",
      "Internal error: socket hang up",
      "Internal error: PING timed out",
      "Internal error: ERR_HTTP2_SESSION_ERROR",
      "Internal error: getaddrinfo EAI_AGAIN api2.cursor.sh",
    ];

    for (const message of transportMessages) {
      const evaluated = evaluateTurnFinishDetailed(
        makeEvent({
          outcome: {
            kind: "failed",
            error: {
              code: "-32603",
              message,
            },
          },
          lastAssistantText: null,
        }),
        TURN_RETRY_DEFAULTS,
      );
      assert.equal(evaluated.reason, "cursor_retriable_error", `expected retry for: ${message}`);
      assert.equal(evaluated.maxAttempts, 3);
      assert.equal(evaluated.decision.action, "continue");
      assert.equal(evaluated.decision.delayMs, 1_000);
      assert.equal(evaluated.decision.statusLabel, "Retrying Cursor turn (1/3)");
    }

    const exhausted = evaluateTurnFinish(
      makeEvent({
        attempt: 3,
        outcome: {
          kind: "failed",
          error: {
            code: "-32603",
            message: "Internal error: [canceled] http/2 stream closed with error code CANCEL (0x8)",
          },
        },
        lastAssistantText: null,
      }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(exhausted.action, "fail");
    assert.equal(exhausted.code, "cursor_retriable_error_exhausted");
    assert.match(exhausted.error, /after 3 retries: Internal error: \[canceled\] http\/2 stream/);
  });

  it("does not retry non-transport ACP -32603 failures or completed messages quoting transport errors", () => {
    const nonRetriableFailedMessages = [
      "Internal error: Failed to initialize session services",
      "Internal error: [canceled] user aborted request",
      "Internal error: [permission_denied] http/2 stream closed with error code INADEQUATE_SECURITY (0xc)",
      "Internal error: [permission_denied] http/2 stream closed with error code HTTP_1_1_REQUIRED (0xd)",
      "Internal error: Proxy 127.0.0.1:8080 refused to tunnel to api2.cursor.sh:443: 407",
      "Internal error: Out of disk space. Free some space and try again.",
    ];

    for (const message of nonRetriableFailedMessages) {
      assert.deepEqual(
        evaluateTurnFinish(
          makeEvent({
            outcome: {
              kind: "failed",
              error: { code: "-32603", message },
            },
            lastAssistantText: null,
          }),
          TURN_RETRY_DEFAULTS,
        ),
        { action: "finish" },
        `expected finish for non-retriable failure: ${message}`,
      );
    }

    assert.deepEqual(
      evaluateTurnFinish(
        makeEvent({
          outcome: { kind: "completed" },
          lastAssistantText:
            "Internal error: [canceled] http/2 stream closed with error code CANCEL (0x8)",
        }),
        TURN_RETRY_DEFAULTS,
      ),
      { action: "finish" },
    );
  });

  it("does nothing when disabled", () => {
    assert.deepEqual(
      evaluateTurnFinish(makeEvent(), { ...TURN_RETRY_DEFAULTS, enabled: false }),
      { action: "finish" },
    );
  });
});

describe("evaluateTurnFinish (Antigravity 5h quota)", () => {
  it("schedules continuation with reset duration + buffer and exact target clock time", () => {
    const nowMs = new Date(2026, 11, 1, 14, 0, 0).getTime();
    const decision = evaluateTurnFinish(makeAgyEvent({ attempt: 0 }), TURN_RETRY_DEFAULTS, {
      nowMs,
    });
    assert.equal(decision.action, "continue");
    assert.equal(decision.delayMs, (6 * 60 + 52 + 30) * 1000);
    assert.equal(decision.prompt, DEFAULT_ANTIGRAVITY_RESUME_PROMPT);
    assert.equal(
      decision.statusLabel,
      "等待 Antigravity 5h 配额恢复，预计 14:07:22 自动继续（第 1/6 次）",
    );
  });

  it("handles failed turns with ACP 429 + reset duration and trailing warning lines", () => {
    const nowMs = new Date(2026, 11, 1, 14, 0, 0).getTime();
    const failed = evaluateTurnFinish(
      makeAgyEvent({
        outcome: {
          kind: "failed",
          error: {
            message:
              "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h27m5s.",
          },
        },
        lastAssistantText: null,
      }),
      TURN_RETRY_DEFAULTS,
      { nowMs },
    );
    assert.equal(failed.action, "continue");
    assert.equal(failed.delayMs, (3600 + 27 * 60 + 5 + 30) * 1000);
    assert.equal(
      failed.statusLabel,
      "等待 Antigravity 5h 配额恢复，预计 15:27:35 自动继续（第 1/6 次）",
    );

    const trailing = evaluateTurnFinish(
      makeAgyEvent({
        lastAssistantText:
          "Finished step 1.\n\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.",
      }),
      TURN_RETRY_DEFAULTS,
      { nowMs },
    );
    assert.equal(trailing.action, "continue");
    assert.equal(trailing.delayMs, (5 * 60 + 30) * 1000);
  });

  it("ignores normal replies quoting quota text, weekly resets > 6h, and bare 429 without duration", () => {
    assert.deepEqual(
      evaluateTurnFinish(
        makeAgyEvent({
          lastAssistantText:
            'The log says "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 6m52s."',
        }),
        TURN_RETRY_DEFAULTS,
      ),
      { action: "finish" },
    );

    assert.deepEqual(
      evaluateTurnFinish(
        makeAgyEvent({
          outcome: {
            kind: "failed",
            error: {
              message:
                "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 59h20m33s.",
            },
          },
          lastAssistantText: null,
        }),
        TURN_RETRY_DEFAULTS,
      ),
      { action: "finish" },
    );

    assert.deepEqual(
      evaluateTurnFinish(
        makeAgyEvent({
          outcome: { kind: "failed", error: { message: "RESOURCE_EXHAUSTED (code 429)" } },
          lastAssistantText: null,
        }),
        TURN_RETRY_DEFAULTS,
      ),
      { action: "finish" },
    );
  });

  it("fails after reaching antigravityMaxResumes and respects the provider toggle", () => {
    const exhausted = evaluateTurnFinish(makeAgyEvent({ attempt: 6 }), TURN_RETRY_DEFAULTS);
    assert.equal(exhausted.action, "fail");
    assert.equal(exhausted.code, "antigravity_quota_resume_exhausted");

    assert.deepEqual(
      evaluateTurnFinish(makeAgyEvent({ attempt: 0 }), {
        ...TURN_RETRY_DEFAULTS,
        antigravityQuotaResumeEnabled: false,
      }),
      { action: "finish" },
    );
  });
});

describe("evaluateTurnFinish (Antigravity stale model catalog reload)", () => {
  const modelErrorText =
    "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n";

  it("requests reloadSession with 2s -> 4s backoff and fails after cap (default 2)", () => {
    const first = evaluateTurnFinish(
      makeAgyEvent({ attempt: 0, lastAssistantText: modelErrorText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(first.action, "continue");
    assert.equal(first.reloadSession, true);
    assert.equal(first.delayMs, 2_000);
    assert.equal(first.prompt, DEFAULT_ANTIGRAVITY_MODEL_RELOAD_PROMPT);
    assert.equal(
      first.statusLabel,
      "Antigravity 模型状态异常，正在重启会话进程并自动继续（第 1/2 次）",
    );

    const second = evaluateTurnFinish(
      makeAgyEvent({ attempt: 1, lastAssistantText: modelErrorText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(second.action, "continue");
    assert.equal(second.reloadSession, true);
    assert.equal(second.delayMs, 4_000);
    assert.equal(
      second.statusLabel,
      "Antigravity 模型状态异常，正在重启会话进程并自动继续（第 2/2 次）",
    );

    const exhausted = evaluateTurnFinish(
      makeAgyEvent({ attempt: 2, lastAssistantText: modelErrorText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(exhausted.action, "fail");
    assert.equal(exhausted.code, "antigravity_model_reload_exhausted");
    assert.match(exhausted.error, /after 2 session reloads:/);
  });

  it("matches trailing warning lines and failed turn errors with generating and executing", () => {
    const trailing = evaluateTurnFinish(
      makeAgyEvent({
        attempt: 0,
        lastAssistantText:
          "Checked the files.\n\n⚠ generating and executing failed: unknown model key MODEL_PLACEHOLDER_M901: model not found",
      }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(trailing.action, "continue");
    assert.equal(trailing.reloadSession, true);

    const failed = evaluateTurnFinish(
      makeAgyEvent({
        attempt: 0,
        outcome: {
          kind: "failed",
          error: {
            message:
              "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
          },
        },
        lastAssistantText: null,
      }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(failed.action, "continue");
    assert.equal(failed.reloadSession, true);
  });

  it("ignores prose/fenced code quotes and respects antigravityModelReloadEnabled", () => {
    assert.equal(
      extractAntigravityModelNotFoundNotice(
        makeAgyEvent({
          lastAssistantText:
            'In the logs we saw `⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found` earlier.',
        }),
      ),
      null,
    );

    assert.equal(
      extractAntigravityModelNotFoundNotice(
        makeAgyEvent({
          lastAssistantText: [
            "Error snippet:",
            "```text",
            "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
            "```",
          ].join("\n"),
        }),
      ),
      null,
    );

    assert.deepEqual(
      evaluateTurnFinish(makeAgyEvent({ attempt: 0, lastAssistantText: modelErrorText }), {
        ...TURN_RETRY_DEFAULTS,
        antigravityModelReloadEnabled: false,
      }),
      { action: "finish" },
    );
  });
});

describe("evaluateTurnFinish (Antigravity transient upstream 404)", () => {
  const notFoundText = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";

  it("retries in place without reloading session using 2s -> 4s -> 8s backoff, then fails at cap (default 3)", () => {
    const firstEval = evaluateTurnFinishDetailed(
      makeAgyEvent({ attempt: 0, lastAssistantText: notFoundText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(firstEval.reason, "antigravity_transient_not_found");
    assert.equal(firstEval.maxAttempts, 3);
    assert.equal(firstEval.decision.action, "continue");
    assert.equal(firstEval.decision.reloadSession, undefined);
    assert.equal(firstEval.decision.delayMs, 2_000);
    assert.equal(firstEval.decision.prompt, DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_PROMPT);
    assert.equal(
      firstEval.decision.statusLabel,
      "Antigravity 上游偶发 404，正在自动重试（第 1/3 次）",
    );

    const second = evaluateTurnFinish(
      makeAgyEvent({ attempt: 1, lastAssistantText: notFoundText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(second.action, "continue");
    assert.equal(second.reloadSession, undefined);
    assert.equal(second.delayMs, 4_000);
    assert.equal(second.statusLabel, "Antigravity 上游偶发 404，正在自动重试（第 2/3 次）");

    const third = evaluateTurnFinish(
      makeAgyEvent({ attempt: 2, lastAssistantText: notFoundText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(third.action, "continue");
    assert.equal(third.reloadSession, undefined);
    assert.equal(third.delayMs, 8_000);
    assert.equal(third.statusLabel, "Antigravity 上游偶发 404，正在自动重试（第 3/3 次）");

    const exhausted = evaluateTurnFinish(
      makeAgyEvent({ attempt: 3, lastAssistantText: notFoundText }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(exhausted.action, "fail");
    assert.equal(exhausted.code, "antigravity_transient_not_found_exhausted");
    assert.match(exhausted.error, /after 3 retries:/);
  });

  it("matches trailing warning lines and failed turn errors carrying transport 404", () => {
    const trailing = evaluateTurnFinish(
      makeAgyEvent({
        attempt: 0,
        lastAssistantText:
          "Read the config file.\n\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(trailing.action, "continue");
    assert.equal(trailing.reloadSession, undefined);

    const failed = evaluateTurnFinish(
      makeAgyEvent({
        attempt: 0,
        outcome: {
          kind: "failed",
          error: {
            message:
              "agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.",
          },
        },
        lastAssistantText: null,
      }),
      TURN_RETRY_DEFAULTS,
    );
    assert.equal(failed.action, "continue");
    assert.equal(failed.reloadSession, undefined);
    assert.equal(failed.delayMs, 2_000);
  });

  it("ignores prose, fenced code blocks, list quotes, non-warning lines, and respects toggle", () => {
    assert.equal(
      extractAntigravityTransientNotFoundNotice(
        makeAgyEvent({
          lastAssistantText:
            "日志里出现了 `⚠ NOT_FOUND (code 404): Requested entity was not found.`。",
        }),
      ),
      null,
    );

    assert.equal(
      extractAntigravityTransientNotFoundNotice(
        makeAgyEvent({
          lastAssistantText: [
            "Error snippet:",
            "```text",
            "⚠ NOT_FOUND (code 404): Requested entity was not found.",
            "```",
          ].join("\n"),
        }),
      ),
      null,
    );

    assert.equal(
      extractAntigravityTransientNotFoundNotice(
        makeAgyEvent({
          lastAssistantText: "- ⚠ NOT_FOUND (code 404): Requested entity was not found.",
        }),
      ),
      null,
    );

    assert.equal(
      extractAntigravityTransientNotFoundNotice(
        makeAgyEvent({
          lastAssistantText: "NOT_FOUND (code 404): Requested entity was not found.",
        }),
      ),
      null,
    );

    assert.deepEqual(
      evaluateTurnFinish(makeAgyEvent({ attempt: 0, lastAssistantText: notFoundText }), {
        ...TURN_RETRY_DEFAULTS,
        antigravityTransientRetryEnabled: false,
      }),
      { action: "finish" },
    );
  });
});

describe("overlapping Antigravity notices", () => {
  it("prefers reload, then transient recovery, then quota as policies are disabled", () => {
    const message = [
      "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M1: model not found",
      "NOT_FOUND (code 404): Requested entity was not found",
      "Individual quota reached. Resets in 2m",
    ].join("\n");
    const event = makeAgyEvent({ outcome: { kind: "failed", error: { message } } });
    const config = { ...TURN_RETRY_DEFAULTS };
    assert.equal(evaluateTurnFinishDetailed(event, config).reason, "antigravity_model_reload");
    config.antigravityModelReloadEnabled = false;
    assert.equal(evaluateTurnFinishDetailed(event, config).reason, "antigravity_transient_not_found");
    config.antigravityTransientRetryEnabled = false;
    assert.equal(evaluateTurnFinishDetailed(event, config).reason, "antigravity_quota_resume");
  });

  it("parses a reset beyond the audit summary and honors the 400 character limit", () => {
    const notice = "Individual quota reached.".padEnd(400 - "Resets in 2m".length) + "Resets in 2m";
    const decide = (lastAssistantText: string) =>
      evaluateTurnFinish(makeAgyEvent({ lastAssistantText }), TURN_RETRY_DEFAULTS);
    const decision = decide(notice);
    assert.equal(decision.action, "continue");
    assert.equal(decision.delayMs, 150_000);
    assert.deepEqual(decide(notice + "."), { action: "finish" });
  });
});
