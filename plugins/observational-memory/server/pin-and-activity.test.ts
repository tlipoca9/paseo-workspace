import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  OM_SETTINGS_DEFAULTS,
  omPinNoteRpc,
  type OmAgentStatusSnapshot,
} from "../shared/om-contracts.ts";
import { deriveWorkspaceOmIndicator } from "../shared/om-activity.ts";
import { ObservationalMemoryLedgerStore } from "./ledger-store.ts";
import { createObservationalMemoryRuntime } from "./runtime.ts";
import { isValidRecordId } from "./tokens.ts";

describe("om_pin_note RPC contract and runtime persistence", () => {
  it("validates om_pin_note input defaults and rejects blank content", () => {
    assert.equal(omPinNoteRpc.name, "om_pin_note");

    const parsed = omPinNoteRpc.input.parse({
      agentId: "  agent-1  ",
      content: "  Remember to use Postgres 16  ",
    });
    assert.equal(parsed.agentId, "agent-1");
    assert.equal(parsed.content, "Remember to use Postgres 16");
    assert.equal(parsed.relevance, "high");
    assert.equal(parsed.workspaceId, undefined);

    assert.throws(() =>
      omPinNoteRpc.input.parse({
        agentId: "agent-1",
        content: "   ",
      }),
    );
    assert.throws(() =>
      omPinNoteRpc.input.parse({
        agentId: "",
        content: "valid note",
      }),
    );
  });

  it("persists user-pinned notes into om_observations with unique ids, monotonic seq, and subscriber broadcast", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    const runtime = createObservationalMemoryRuntime({
      store,
      getSettings: () => OM_SETTINGS_DEFAULTS,
      enableBridge: false,
    });

    const snapshots: OmAgentStatusSnapshot[] = [];
    const unsub = runtime.subscribe("agent-pin-1", (snap) => {
      snapshots.push(snap);
    });
    // Flush initial subscription microtask.
    await new Promise((r) => setImmediate(r));
    const initialCount = snapshots.length;

    const first = await runtime.pinNote({
      agentId: "agent-pin-1",
      content: "Always run node scripts/check-all.mjs before handoff.",
      workspaceId: "ws-42",
    });

    assert.equal(first.ok, true);
    assert.ok(isValidRecordId(first.observation.id));
    assert.equal(first.observation.content, "Always run node scripts/check-all.mjs before handoff.");
    assert.equal(first.observation.relevance, "high");
    assert.equal(first.observation.dropped, false);
    assert.equal(first.status.activeObservations, 1);
    assert.ok(snapshots.length > initialCount, "should notify subscribed listeners");
    assert.equal(snapshots[snapshots.length - 1]?.activeObservations, 1);

    const meta = store.getAgentMeta("agent-pin-1");
    assert.equal(meta?.workspaceId, "ws-42");

    // Pinning identical content again must produce a distinct unique id and higher seq.
    const second = await runtime.pinNote({
      agentId: "agent-pin-1",
      content: "Always run node scripts/check-all.mjs before handoff.",
      relevance: "critical",
    });

    assert.equal(second.ok, true);
    assert.ok(isValidRecordId(second.observation.id));
    assert.notEqual(second.observation.id, first.observation.id);
    assert.equal(second.observation.relevance, "critical");
    assert.equal(second.status.activeObservations, 2);

    const persisted = store.listObservations("agent-pin-1");
    assert.equal(persisted.length, 2);
    assert.ok(persisted[1]!.seq > persisted[0]!.seq);

    const view = await runtime.getView("agent-pin-1", "full");
    assert.equal(view.observations.length, 2);
    assert.equal(view.observations[0]?.id, first.observation.id);
    assert.equal(view.observations[1]?.id, second.observation.id);

    // Direct runtime call rejects blank content.
    await assert.rejects(() =>
      runtime.pinNote({
        agentId: "agent-pin-1",
        content: "   \n  ",
      }),
    );

    unsub();
    await runtime.dispose();
  });
});

describe("quiet workspace activity indicator derivation", () => {
  it("stays silent (idle/inactive) when no agents are actively running memory work", () => {
    assert.deepEqual(deriveWorkspaceOmIndicator([]), {
      active: false,
      tone: "idle",
      activity: "idle",
    });

    assert.deepEqual(
      deriveWorkspaceOmIndicator([
        { agentId: "a1", activity: "idle" },
        { agentId: "a2", activity: "idle" },
      ]),
      {
        active: false,
        tone: "idle",
        activity: "idle",
      },
    );
  });

  it("emits tone running only while observing, reflecting, dropping, or rolling_over", () => {
    for (const activity of ["observing", "reflecting", "dropping", "rolling_over"] as const) {
      const state = deriveWorkspaceOmIndicator([{ agentId: "a1", activity }]);
      assert.equal(state.active, true);
      assert.equal(state.tone, "running");
      assert.equal(state.agentId, "a1");
      assert.equal(state.activity, activity);
      assert.equal(state.labelKey, `activity.${activity}`);
    }
  });

  it("prioritizes higher-impact active stages when multiple agents in one workspace are busy", () => {
    const state = deriveWorkspaceOmIndicator([
      { agentId: "a-idle", activity: "idle" },
      { agentId: "a-obs", activity: "observing" },
      { agentId: "a-roll", activity: "rolling_over" },
      { agentId: "a-ref", activity: "reflecting" },
    ]);
    assert.equal(state.active, true);
    assert.equal(state.tone, "running");
    assert.equal(state.agentId, "a-roll");
    assert.equal(state.activity, "rolling_over");
    assert.equal(state.labelKey, "activity.rolling_over");
  });
});
