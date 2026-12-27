import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginComposerPillContribution,
  PluginText,
} from "@getpaseo/plugin/client";
import { LATER_PILL_ID } from "../shared/contracts.ts";
import {
  createPillReconciler,
  isAgentIdleReady,
  resolveLaterPillIconColor,
  type AgentIdleState,
  type PillTarget,
} from "./pill-reconciler.ts";

interface RecordedRegistration {
  readonly contribution: PluginComposerPillContribution<PluginText>;
  readonly updates: Partial<PluginButton<PluginText>>[];
  removedCount: number;
}

function createHarness(options?: {
  id?: string;
  throwOnRemoveForAgents?: ReadonlySet<string>;
}) {
  const registrations: RecordedRegistration[] = [];
  const Content = (() => null) as unknown as React.ComponentType<PluginButtonContentProps>;
  const icon = "Clock";

  const reconciler = createPillReconciler({
    id: options?.id,
    icon,
    Content,
    formatLabel: (count) => (count > 0 ? `Later ${count}` : "Later"),
    formatTitle: (count) => (count > 0 ? `Later (${count})` : "Later"),
    addComposerPill(contribution): PluginButtonRegistration<PluginText> {
      const record: RecordedRegistration = {
        contribution,
        updates: [],
        removedCount: 0,
      };
      registrations.push(record);
      return {
        update(patch) {
          record.updates.push(patch);
        },
        remove() {
          record.removedCount += 1;
          if (options?.throwOnRemoveForAgents?.has(contribution.agentId)) {
            throw new Error(`remove failed for ${contribution.agentId}`);
          }
        },
      };
    },
  });

  return { reconciler, registrations, Content, icon };
}

function makeTargets(list: PillTarget[]): Map<string, PillTarget> {
  return new Map(list.map((target) => [target.agentId, target]));
}

function withMutedConsoleWarn(fn: () => void): unknown[][] {
  const calls: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    fn();
  } finally {
    console.warn = originalWarn;
  }
  return calls;
}

describe("createPillReconciler", () => {
  it("registers a new pill with popover behavior and default LATER_PILL_ID", () => {
    const { reconciler, registrations, Content, icon } = createHarness();

    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 2 }]));

    assert.equal(registrations.length, 1);
    const first = registrations[0]!;
    assert.equal(first.contribution.id, LATER_PILL_ID);
    assert.equal(first.contribution.agentId, "a1");
    assert.equal(first.contribution.workspaceId, "ws1");
    assert.equal(first.contribution.button.title, "Later (2)");
    assert.equal(first.contribution.button.label, "Later 2");
    assert.equal(first.contribution.button.icon, icon);
    assert.deepEqual(first.contribution.button.behavior, {
      kind: "popover",
      Content,
    });
    assert.equal(first.updates.length, 0);
    assert.equal(first.removedCount, 0);
  });

  it("updates only title and label without behavior across repeated openCount transitions (0 -> 2 -> 5 -> 0)", () => {
    const { reconciler, registrations } = createHarness();

    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 0 }]));
    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 2 }]));
    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 5 }]));
    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 0 }]));

    assert.equal(registrations.length, 1);
    const first = registrations[0]!;
    assert.equal(first.updates.length, 3);
    assert.equal(first.removedCount, 0);

    const expectedPatches = [
      { title: "Later (2)", label: "Later 2" },
      { title: "Later (5)", label: "Later 5" },
      { title: "Later", label: "Later" },
    ];

    for (let i = 0; i < expectedPatches.length; i += 1) {
      const patch = first.updates[i]!;
      assert.deepEqual(Object.keys(patch).sort(), ["label", "title"]);
      assert.equal("behavior" in patch, false);
      assert.equal("visible" in patch, false);
      assert.equal("disabled" in patch, false);
      assert.deepEqual(patch, expectedPatches[i]);
    }
  });

  it("does not call update when openCount and workspaceId are unchanged", () => {
    const { reconciler, registrations } = createHarness();

    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 1 }]));
    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws1", openCount: 1 }]));

    assert.equal(registrations.length, 1);
    assert.equal(registrations[0]!.updates.length, 0);
    assert.equal(registrations[0]!.removedCount, 0);
  });

  it("removes pill when agent disappears and recreates on workspaceId change", () => {
    const { reconciler, registrations, Content } = createHarness({ id: "custom-later" });

    reconciler.sync(
      makeTargets([
        { agentId: "a1", workspaceId: "ws1", openCount: 1 },
        { agentId: "a2", workspaceId: "ws1", openCount: 0 },
      ]),
    );
    assert.equal(registrations.length, 2);

    // a2 disappears, a1 moves to ws2
    reconciler.sync(makeTargets([{ agentId: "a1", workspaceId: "ws2", openCount: 1 }]));

    assert.equal(registrations.length, 3);
    // a2 was removed
    assert.equal(registrations[1]!.removedCount, 1);
    // old a1 was removed before re-registering
    assert.equal(registrations[0]!.removedCount, 1);
    assert.equal(registrations[0]!.updates.length, 0);
    // new a1 registered with ws2 and full popover behavior
    const recreated = registrations[2]!;
    assert.equal(recreated.contribution.id, "custom-later");
    assert.equal(recreated.contribution.agentId, "a1");
    assert.equal(recreated.contribution.workspaceId, "ws2");
    assert.deepEqual(recreated.contribution.button.behavior, {
      kind: "popover",
      Content,
    });
  });

  it("continues cleaning up and syncing other pills when remove() throws", () => {
    const { reconciler, registrations } = createHarness({
      throwOnRemoveForAgents: new Set(["a1", "a3"]),
    });

    reconciler.sync(
      makeTargets([
        { agentId: "a1", workspaceId: "ws1", openCount: 1 },
        { agentId: "a2", workspaceId: "ws1", openCount: 2 },
        { agentId: "a3", workspaceId: "ws1", openCount: 0 },
      ]),
    );

    const syncWarnings = withMutedConsoleWarn(() => {
      // a1 (throws on remove) and a2 both disappear; a3 moves to ws2 (throws on old remove); a4 is added
      reconciler.sync(
        makeTargets([
          { agentId: "a3", workspaceId: "ws2", openCount: 4 },
          { agentId: "a4", workspaceId: "ws2", openCount: 1 },
        ]),
      );
    });

    assert.equal(syncWarnings.length, 2);
    assert.equal(registrations[0]!.removedCount, 1); // a1 attempted remove
    assert.equal(registrations[1]!.removedCount, 1); // a2 still removed despite a1 throwing
    assert.equal(registrations[2]!.removedCount, 1); // old a3 attempted remove
    assert.equal(registrations.length, 5); // new a3 + a4 registered
    assert.equal(registrations[3]!.contribution.agentId, "a3");
    assert.equal(registrations[3]!.contribution.workspaceId, "ws2");
    assert.equal(registrations[4]!.contribution.agentId, "a4");

    const disposeWarnings = withMutedConsoleWarn(() => {
      reconciler.dispose();
    });

    assert.equal(disposeWarnings.length, 1); // new a3 throws on dispose
    assert.equal(registrations[3]!.removedCount, 1);
    assert.equal(registrations[4]!.removedCount, 1); // a4 still removed during dispose
  });

  it("disposes all active pills idempotently and ignores subsequent sync calls", () => {
    const { reconciler, registrations } = createHarness();

    reconciler.sync(
      makeTargets([
        { agentId: "a1", workspaceId: "ws1", openCount: 1 },
        { agentId: "a2", workspaceId: "ws2", openCount: 2 },
      ]),
    );

    reconciler.dispose();
    // Idempotent dispose
    reconciler.dispose();
    reconciler.dispose();

    assert.equal(registrations[0]!.removedCount, 1);
    assert.equal(registrations[1]!.removedCount, 1);

    // Subsequent sync is a no-op
    reconciler.sync(makeTargets([{ agentId: "a3", workspaceId: "ws3", openCount: 5 }]));
    assert.equal(registrations.length, 2);
  });
});

describe("LaterPillIcon idle-ready predicate and color resolution", () => {
  const statuses: readonly PluginAgentSnapshot["status"][] = [
    "initializing",
    "idle",
    "running",
    "error",
    "closed",
  ];
  const attentionReasons: readonly PluginAgentSnapshot["attentionReason"][] = [
    null,
    "finished",
    "permission",
    "error",
  ];

  it("evaluates isAgentIdleReady across the full status x attentionReason matrix", () => {
    for (const status of statuses) {
      for (const attentionReason of attentionReasons) {
        const agent: AgentIdleState = { status, attentionReason };
        const expected =
          status === "idle" &&
          attentionReason !== "permission" &&
          attentionReason !== "error";

        assert.equal(
          isAgentIdleReady(agent),
          expected,
          `unexpected isAgentIdleReady for status=${status}, attentionReason=${String(attentionReason)}`,
        );
      }
    }
  });

  it("returns false from isAgentIdleReady when agent is null or undefined", () => {
    assert.equal(isAgentIdleReady(null), false);
    assert.equal(isAgentIdleReady(undefined), false);
  });

  it("resolves accentColor only when openCount > 0, isIdleReady is true, and accentColor is non-empty", () => {
    const defaultColor = "#888888";
    const accentColor = "#2563eb";
    const openCounts = [0, 1, 5];
    const idleStates: readonly (boolean | null | undefined)[] = [
      true,
      false,
      null,
      undefined,
    ];
    const accents: readonly (string | undefined)[] = [accentColor, undefined, "", "   "];

    for (const openCount of openCounts) {
      for (const isIdleReady of idleStates) {
        for (const accent of accents) {
          const expected =
            openCount > 0 && isIdleReady === true && accent !== undefined && accent.trim() !== ""
              ? accent.trim()
              : defaultColor;

          assert.equal(
            resolveLaterPillIconColor({
              openCount,
              isIdleReady,
              accentColor: accent,
              defaultColor,
            }),
            expected,
            `unexpected color for openCount=${openCount}, isIdleReady=${String(isIdleReady)}, accent=${JSON.stringify(accent)}`,
          );
        }
      }
    }
  });

  it("combines isAgentIdleReady and resolveLaterPillIconColor for end-to-end highlight decisions", () => {
    const defaultColor = "#666666";
    const accentColor = "#10b981";

    for (const status of statuses) {
      for (const attentionReason of attentionReasons) {
        const idleReady = isAgentIdleReady({ status, attentionReason });
        for (const openCount of [0, 1, 5]) {
          const expected =
            openCount > 0 &&
            status === "idle" &&
            attentionReason !== "permission" &&
            attentionReason !== "error"
              ? accentColor
              : defaultColor;

          assert.equal(
            resolveLaterPillIconColor({
              openCount,
              isIdleReady: idleReady,
              accentColor,
              defaultColor,
            }),
            expected,
          );
        }
      }
    }

    // Non-agent context passes openCount = 0 and isIdleReady = false, keeping defaultColor
    assert.equal(
      resolveLaterPillIconColor({
        openCount: 0,
        isIdleReady: false,
        accentColor,
        defaultColor,
      }),
      defaultColor,
    );
  });
});
