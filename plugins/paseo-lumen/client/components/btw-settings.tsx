import React, { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  BTW_SETTINGS_DEFAULTS,
  btwListModelsRpc,
  btwSettingsDefinition,
  type BtwMode,
  type BtwModelOption,
  type BtwSettingsValues,
} from "../../shared/btw-contracts";
import { getLumenTokens } from "../theme";

const CONTEXT_TURN_OPTIONS = [4, 8, 10, 16, 24] as const;
const IDLE_ARCHIVE_OPTIONS = [5, 10, 20, 30] as const;

const LumenSettingsInner = memo(function LumenSettingsInner({ theme }: PluginSurfaceProps) {
  const tokens = getLumenTokens(theme.colors);
  const settings = useSettings(btwSettingsDefinition);
  const fetchModels = useRpc(btwListModelsRpc);

  const [models, setModels] = useState<BtwModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelFilter, setModelFilter] = useState("");

  useEffect(() => {
    let active = true;
    setLoadingModels(true);
    void fetchModels({})
      .then((res) => {
        if (active) setModels(res.models ?? []);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingModels(false);
      });
    return () => {
      active = false;
    };
  }, [fetchModels]);

  const values: BtwSettingsValues =
    settings.status === "ready" ? settings.values : BTW_SETTINGS_DEFAULTS;
  const revision = settings.status === "ready" ? settings.revision : null;

  const commit = useCallback(
    (patch: Partial<BtwSettingsValues>) => {
      if (!revision) return;
      void settings.save({ ...values, ...patch }, revision);
    },
    [revision, settings, values],
  );

  const groupedModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const groups = new Map<string, { label: string; items: BtwModelOption[] }>();
    for (const m of models) {
      if (
        q &&
        !m.provider.toLowerCase().includes(q) &&
        !m.providerLabel.toLowerCase().includes(q) &&
        !m.modelId.toLowerCase().includes(q) &&
        !m.modelLabel.toLowerCase().includes(q)
      ) {
        continue;
      }
      let g = groups.get(m.provider);
      if (!g) {
        g = { label: m.providerLabel, items: [] };
        groups.set(m.provider, g);
      }
      g.items.push(m);
    }
    return [...groups.entries()];
  }, [models, modelFilter]);

  const cardStyle = {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: tokens.borderSubtle,
    backgroundColor: tokens.surfaceRaised,
    padding: 14,
    gap: 10,
  } as const;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: tokens.surface0 }}
      contentContainerStyle={{ padding: 20, maxWidth: 680, width: "100%", alignSelf: "center", gap: 16 }}
    >
      {/* Header */}
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 18, fontWeight: "700", color: tokens.foreground }}>
            Lumen · /btw
          </Text>
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 6,
              backgroundColor: tokens.geminiSurface,
              borderWidth: 1,
              borderColor: tokens.geminiBorder,
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: tokens.starLavender }}>
              Side Questions
            </Text>
          </View>
        </View>
        <Text style={{ fontSize: 13, color: tokens.foregroundMuted, lineHeight: 19 }}>
          Configure default behavior for non-blocking /btw side questions. You can override mode or
          model per question directly in the floating card.
        </Text>
      </View>

      {settings.status === "error" || settings.status === "invalid" ? (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            backgroundColor: tokens.dangerBg,
            borderWidth: 1,
            borderColor: tokens.dangerBorder,
          }}
        >
          <Text style={{ fontSize: 12.5, color: tokens.danger }}>{settings.error}</Text>
        </View>
      ) : null}

      {settings.saveError ? (
        <View
          style={{
            padding: 10,
            borderRadius: 10,
            backgroundColor: tokens.dangerBg,
            borderWidth: 1,
            borderColor: tokens.dangerBorder,
          }}
        >
          <Text style={{ fontSize: 12, color: tokens.danger }}>{settings.saveError}</Text>
        </View>
      ) : null}

      {/* Default Mode */}
      <View style={cardStyle}>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: tokens.foreground }}>
            Default execution mode
          </Text>
          <Text style={{ fontSize: 12.5, color: tokens.foregroundMuted }}>
            Uses the same modes as Paseo&apos;s main composer. You can switch modes per turn in the
            /btw composer bar without losing conversation memory.
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {(
            [
              {
                id: "" as BtwMode,
                title: "Follow main",
                desc: "Match the main agent's active mode automatically",
              },
              {
                id: "chat-only" as BtwMode,
                title: "Chat only",
                desc: "Text-only from conversation context; no tools",
              },
              {
                id: "plan" as BtwMode,
                title: "Plan",
                desc: "Read files & inspect code without modifying workspace",
              },
              {
                id: "auto" as BtwMode,
                title: "Auto",
                desc: "Approve edits and safe commands automatically",
              },
              {
                id: "full-access" as BtwMode,
                title: "Full access",
                desc: "Run commands and tools without asking",
              },
            ] as const
          ).map((opt) => {
            const normalizedVal =
              values.defaultMode === "fast"
                ? "chat-only"
                : values.defaultMode === "inspect"
                  ? "plan"
                  : values.defaultMode;
            const active = normalizedVal === opt.id;
            return (
              <Pressable
                key={opt.id || "follow"}
                onPress={() => commit({ defaultMode: opt.id })}
                disabled={!revision || settings.saving}
                style={{
                  minWidth: 160,
                  flexGrow: 1,
                  flexBasis: "30%",
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: active ? tokens.geminiBorderHover : tokens.borderSubtle,
                  backgroundColor: active ? tokens.geminiSurface : "transparent",
                  gap: 2,
                }}
              >
                <Text
                  style={{
                    fontSize: 12.5,
                    fontWeight: "600",
                    color: active ? tokens.starLavender : tokens.foreground,
                  }}
                >
                  {active ? "✦ " : ""}
                  {opt.title}
                </Text>
                <Text style={{ fontSize: 11.5, color: tokens.foregroundMuted, lineHeight: 16 }}>
                  {opt.desc}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Default Thinking Effort */}
      <View style={cardStyle}>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: tokens.foreground }}>
            Default thinking effort
          </Text>
          <Text style={{ fontSize: 12.5, color: tokens.foregroundMuted }}>
            Controls the default reasoning level for /btw turns. You can switch thinking effort
            per turn in the /btw composer bar.
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {(
            [
              { id: "", label: "Fast (lowest)" },
              { id: "follow", label: "Follow main" },
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
            ] as const
          ).map((opt) => {
            const active = (values.defaultThinking ?? "") === opt.id;
            return (
              <Pressable
                key={opt.id || "fast"}
                onPress={() => commit({ defaultThinking: opt.id })}
                disabled={!revision || settings.saving}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? tokens.geminiBorderHover : tokens.borderSubtle,
                  backgroundColor: active ? tokens.geminiSurface : "transparent",
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active ? "600" : "400",
                    color: active ? tokens.starBlue : tokens.foreground,
                  }}
                >
                  {active ? "✦ " : ""}
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Default Model / Provider */}
      <View style={cardStyle}>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: tokens.foreground }}>
            Default provider &amp; model
          </Text>
          <Text style={{ fontSize: 12.5, color: tokens.foregroundMuted }}>
            Follow the main agent with fastest thinking effort, or pin any enabled provider/model.
          </Text>
        </View>

        <Pressable
          onPress={() => commit({ defaultTarget: "" })}
          disabled={!revision || settings.saving}
          style={{
            paddingHorizontal: 11,
            paddingVertical: 9,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: values.defaultTarget === "" ? tokens.geminiBorderHover : tokens.borderSubtle,
            backgroundColor: values.defaultTarget === "" ? tokens.geminiSurface : "transparent",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <View style={{ gap: 1 }}>
            <Text
              style={{
                fontSize: 13,
                fontWeight: "600",
                color: values.defaultTarget === "" ? tokens.starBlue : tokens.foreground,
              }}
            >
              ✦ Follow main agent (recommended)
            </Text>
            <Text style={{ fontSize: 11.5, color: tokens.foregroundMuted }}>
              Uses the active agent&apos;s provider &amp; model with minimal thinking effort
            </Text>
          </View>
          {values.defaultTarget === "" ? (
            <Text style={{ fontSize: 13, fontWeight: "700", color: tokens.starBlue }}>✓</Text>
          ) : null}
        </Pressable>

        <TextInput
          value={modelFilter}
          onChangeText={setModelFilter}
          placeholder="Filter providers or models (e.g. antigravity, codex, flash)…"
          placeholderTextColor={tokens.foregroundSubtle}
          style={{
            borderWidth: 1,
            borderColor: tokens.borderSubtle,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            fontSize: 12.5,
            color: tokens.foreground,
            backgroundColor: tokens.surfaceBody,
          }}
        />

        {loadingModels ? (
          <Text style={{ fontSize: 12, color: tokens.foregroundMuted }}>
            Loading enabled providers…
          </Text>
        ) : groupedModels.length === 0 ? (
          <Text style={{ fontSize: 12, color: tokens.foregroundMuted }}>
            No matching models found.
          </Text>
        ) : (
          <View style={{ maxHeight: 240 }}>
            <ScrollView nestedScrollEnabled style={{ maxHeight: 240 }}>
              <View style={{ gap: 10 }}>
                {groupedModels.map(([providerId, group]) => (
                  <View key={providerId} style={{ gap: 4 }}>
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: "700",
                        color: tokens.foregroundSubtle,
                        textTransform: "uppercase",
                        letterSpacing: 0.6,
                      }}
                    >
                      {group.label}
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {group.items.map((m) => {
                        const target = `${providerId}/${m.modelId}`;
                        const active = values.defaultTarget === target;
                        return (
                          <Pressable
                            key={target}
                            onPress={() => commit({ defaultTarget: target })}
                            disabled={!revision || settings.saving}
                            style={{
                              paddingHorizontal: 9,
                              paddingVertical: 5,
                              borderRadius: 7,
                              borderWidth: 1,
                              borderColor: active ? tokens.geminiBorderHover : tokens.borderSubtle,
                              backgroundColor: active ? tokens.geminiSurface : "transparent",
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: active ? "600" : "400",
                                color: active ? tokens.starBlue : tokens.foreground,
                              }}
                            >
                              {active ? "✓ " : ""}
                              {m.modelLabel}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ))}
              </View>
            </ScrollView>
          </View>
        )}
      </View>

      {/* Context turns & Idle archive */}
      <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap" }}>
        <View style={[cardStyle, { flex: 1, minWidth: 240 }]}>
          <Text style={{ fontSize: 13.5, fontWeight: "600", color: tokens.foreground }}>
            Session context window
          </Text>
          <Text style={{ fontSize: 12, color: tokens.foregroundMuted }}>
            Recent main-thread turns included in /btw context.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {CONTEXT_TURN_OPTIONS.map((count) => {
              const active = values.contextTurns === count;
              return (
                <Pressable
                  key={count}
                  onPress={() => commit({ contextTurns: count })}
                  disabled={!revision || settings.saving}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: active ? tokens.geminiBorderHover : tokens.borderSubtle,
                    backgroundColor: active ? tokens.geminiSurface : "transparent",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: active ? "600" : "400",
                      color: active ? tokens.starBlue : tokens.foreground,
                    }}
                  >
                    {count} turns
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={[cardStyle, { flex: 1, minWidth: 240 }]}>
          <Text style={{ fontSize: 13.5, fontWeight: "600", color: tokens.foreground }}>
            Auto-archive idle helper
          </Text>
          <Text style={{ fontSize: 12, color: tokens.foregroundMuted }}>
            Archive ephemeral background /btw session after inactivity.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {IDLE_ARCHIVE_OPTIONS.map((mins) => {
              const active = values.idleArchiveMinutes === mins;
              return (
                <Pressable
                  key={mins}
                  onPress={() => commit({ idleArchiveMinutes: mins })}
                  disabled={!revision || settings.saving}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: active ? tokens.geminiBorderHover : tokens.borderSubtle,
                    backgroundColor: active ? tokens.geminiSurface : "transparent",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: active ? "600" : "400",
                      color: active ? tokens.starBlue : tokens.foreground,
                    }}
                  >
                    {mins}m
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      {/* Footer reset + save state */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: 4,
        }}
      >
        <Text style={{ fontSize: 12, color: tokens.foregroundSubtle }}>
          {settings.saving ? "Saving…" : "Changes apply immediately to new /btw questions."}
        </Text>
        <Pressable
          onPress={() => void settings.reset()}
          disabled={!revision || settings.saving}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: tokens.borderSubtle,
          }}
        >
          <Text style={{ fontSize: 12, color: tokens.foregroundMuted }}>Reset defaults</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
});

/** Paseo plugin evaluation requires `typeof Component === "function"`. */
export function LumenSettingsScreen(props: PluginSurfaceProps) {
  return <LumenSettingsInner {...props} />;
}
