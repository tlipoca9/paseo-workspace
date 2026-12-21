import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CallbackActivityIndicatorState } from "./select.ts";
import {
  createActivityIndicatorReconciler,
  type ActivityIndicatorContributionInput,
  type ActivityIndicatorHandle,
} from "./controller.ts";

describe("createActivityIndicatorReconciler", () => {
  it("adds, updates, skips no-ops, removes idle workspaces, and cleans up on dispose", () => {
    const added: ActivityIndicatorContributionInput<string>[] = [];
    const updates: Array<{
      id: string;
      workspaceId: string;
      patch: Partial<Pick<ActivityIndicatorContributionInput<string>, "tone" | "label">>;
    }> = [];
    const removed: Array<{ id: string; workspaceId: string }> = [];

    const reconciler = createActivityIndicatorReconciler<string>({
      addActivityIndicator(contribution): ActivityIndicatorHandle<string> {
        added.push(contribution);
        return {
          update(patch) {
            updates.push({ id: contribution.id, workspaceId: contribution.workspaceId, patch });
          },
          remove() {
            removed.push({ id: contribution.id, workspaceId: contribution.workspaceId });
          },
        };
      },
      formatLabel(state) {
        return state.childNames.length > 0
          ? `waiting:${state.count}:${state.childNames.join(",")}`
          : `waiting:${state.count}`;
      },
    });

    const runningState: CallbackActivityIndicatorState = {
      count: 1,
      tone: "running",
      childNames: ["Worker"],
    };
    const attentionState: CallbackActivityIndicatorState = {
      count: 1,
      tone: "attention",
      childNames: ["Worker"],
    };

    reconciler.sync(new Map([["ws-1", runningState]]));
    assert.deepEqual(added, [
      {
        id: "waiting-callbacks",
        workspaceId: "ws-1",
        tone: "running",
        label: "waiting:1:Worker",
      },
    ]);
    assert.equal(updates.length, 0);

    // Identical state produces no redundant update.
    reconciler.sync(new Map([["ws-1", { ...runningState }]]));
    assert.equal(updates.length, 0);

    // Tone escalation updates existing registration in place.
    reconciler.sync(
      new Map([
        ["ws-1", attentionState],
        ["ws-2", { count: 2, tone: "running", childNames: [] }],
      ]),
    );
    assert.equal(added.length, 2);
    assert.equal(added[1]?.id, "waiting-callbacks");
    assert.equal(added[1]?.workspaceId, "ws-2");
    assert.deepEqual(updates, [
      {
        id: "waiting-callbacks",
        workspaceId: "ws-1",
        patch: { tone: "attention", label: "waiting:1:Worker" },
      },
    ]);

    // Clearing ws-1 removes its indicator while keeping ws-2.
    reconciler.sync(new Map([["ws-2", { count: 2, tone: "running", childNames: [] }]]));
    assert.deepEqual(removed, [{ id: "waiting-callbacks", workspaceId: "ws-1" }]);

    // Dispose removes remaining indicators.
    reconciler.dispose();
    assert.deepEqual(removed, [
      { id: "waiting-callbacks", workspaceId: "ws-1" },
      { id: "waiting-callbacks", workspaceId: "ws-2" },
    ]);
  });
});
