import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  useComposer,
  useRpc,
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import {
  ORCHESTRATE_METADATA_KEY,
  ORCHESTRATE_SETTINGS_DEFAULTS,
  orchestrateListCatalogRpc,
  orchestrateSettingsDefinition,
  type CatalogModeOption,
  type CatalogModelOption,
  type OrchestrateSettings,
} from "../shared/contracts.ts";

export function OrchestrateComposerToggle() {
  const composer = useComposer();
  const settings = useSettings(orchestrateSettingsDefinition);
  const defaultEnabled =
    settings.status === "ready" ? settings.values.enabledByDefault : false;
  const explicit = composer.agent.metadata[ORCHESTRATE_METADATA_KEY];
  const active = typeof explicit === "boolean" ? explicit : defaultEnabled;

  const onValueChange = useCallback(
    ({ value }: { value: boolean }) =>
      composer.setMetadata({ [ORCHESTRATE_METADATA_KEY]: value }),
    [composer],
  );

  return (
    <Toggle
      title="Orchestrate"
      icon="GitBranch"
      value={active}
      onValueChange={onValueChange}
    />
  );
}

export function OrchestrateSettingsScreen({ theme }: PluginSurfaceProps) {
  const { colors } = theme;
  const settings = useSettings(orchestrateSettingsDefinition);
  const fetchCatalog = useRpc(orchestrateListCatalogRpc);

  const values: OrchestrateSettings =
    settings.status === "ready" ? settings.values : ORCHESTRATE_SETTINGS_DEFAULTS;
  const revision = settings.status === "ready" ? settings.revision : null;

  const [models, setModels] = useState<CatalogModelOption[]>([]);
  const [providerModes, setProviderModes] = useState<Record<string, CatalogModeOption[]>>({});
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [modelFilter, setModelFilter] = useState("");
  const [timeoutMinutes, setTimeoutMinutes] = useState(String(values.timeoutMinutes));
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    setTimeoutMinutes(String(values.timeoutMinutes));
  }, [values.timeoutMinutes]);

  useEffect(() => {
    let active = true;
    setLoadingCatalog(true);
    void fetchCatalog({})
      .then((res) => {
        if (!active) return;
        setModels(res.models ?? []);
        setProviderModes(res.providerModes ?? {});
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingCatalog(false);
      });
    return () => {
      active = false;
    };
  }, [fetchCatalog]);

  const commit = useCallback(
    (patch: Partial<OrchestrateSettings>) => {
      if (!revision) return;
      const next: OrchestrateSettings = {
        ...values,
        ...patch,
      };
      void settings
        .save(next, revision)
        .then(() => {
          setSavedNotice("Saved");
          setTimeout(() => setSavedNotice(null), 1500);
        })
        .catch(() => {
          setSavedNotice("Save failed");
        });
    },
    [revision, settings, values],
  );

  const selectedModel = useMemo(() => {
    if (!values.executorProvider) return null;
    return (
      models.find(
        (m) => m.provider === values.executorProvider && m.modelId === values.executorModel,
      ) ?? null
    );
  }, [models, values.executorModel, values.executorProvider]);

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.provider.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.modelLabel.toLowerCase().includes(q),
    );
  }, [modelFilter, models]);

  const thinkingOptions = selectedModel?.thinkingOptions ?? [];
  const modeOptions = values.executorProvider ? (providerModes[values.executorProvider] ?? []) : [];

  const handleSelectModel = (model: CatalogModelOption | null) => {
    if (!model) {
      commit({
        executorProvider: "",
        executorModel: "",
        executorThinking: values.executorThinking || "medium",
        executorModeId: "",
      });
      return;
    }
    const nextThinking =
      model.thinkingOptions?.some((t) => t.id === values.executorThinking)
        ? values.executorThinking
        : "";
    const nextModes = providerModes[model.provider] ?? [];
    const nextMode = nextModes.some((m) => m.id === values.executorModeId)
      ? values.executorModeId
      : "";
    commit({
      executorProvider: model.provider,
      executorModel: model.modelId,
      executorThinking: nextThinking,
      executorModeId: nextMode,
    });
  };

  const chipStyle = (selected: boolean) => ({
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: selected ? colors.accent : colors.border,
    backgroundColor: selected ? colors.accent : colors.surface2,
  });

  const chipTextStyle = (selected: boolean) => ({
    fontSize: 12,
    fontWeight: "600" as const,
    color: selected ? colors.accentForeground : colors.foreground,
  });

  let currentExecutorLabel = "Inherit main agent model";
  if (values.executorProvider) {
    currentExecutorLabel = values.executorModel
      ? `${values.executorProvider} / ${values.executorModel}`
      : values.executorProvider;
  }

  const thinkingSection = (() => {
    if (!selectedModel) {
      return (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {[
              { id: "", label: "Model Default" },
              { id: "low", label: "low" },
              { id: "medium", label: "medium" },
              { id: "high", label: "high" },
            ].map((opt) => {
              const isSelected = values.executorThinking === opt.id;
              return (
                <Pressable
                  key={opt.id || "default"}
                  onPress={() => commit({ executorThinking: opt.id })}
                  style={chipStyle(isSelected)}
                >
                  <Text style={chipTextStyle(isSelected)}>{opt.label}</Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            Preferred level when inheriting main agent; falls back to the model default with a note
            if unsupported.
          </Text>
        </View>
      );
    }
    if (thinkingOptions.length === 0) {
      return (
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          This model does not expose configurable thinking levels.
        </Text>
      );
    }
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable
          onPress={() => commit({ executorThinking: "" })}
          style={chipStyle(values.executorThinking === "")}
        >
          <Text style={chipTextStyle(values.executorThinking === "")}>
            Model Default
            {selectedModel.defaultThinkingOptionId
              ? ` (${selectedModel.defaultThinkingOptionId})`
              : ""}
          </Text>
        </Pressable>
        {thinkingOptions.map((opt) => {
          const isSelected = values.executorThinking === opt.id;
          return (
            <Pressable
              key={opt.id}
              onPress={() => commit({ executorThinking: opt.id })}
              style={chipStyle(isSelected)}
            >
              <Text style={chipTextStyle(isSelected)}>{opt.label}</Text>
            </Pressable>
          );
        })}
      </View>
    );
  })();

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: 20, gap: 16, maxWidth: 680 }}
    >
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 18, fontWeight: "700", color: colors.foreground }}>
            Paseo Orchestrate
          </Text>
          {savedNotice ? (
            <Text style={{ fontSize: 12, color: colors.statusSuccess }}>{savedNotice}</Text>
          ) : null}
        </View>
        <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
          Keep your active session as the Orchestrator (investigate, plan, review) and delegate
          edits and test loops to a visible Executor subagent.
        </Text>
      </View>

      {/* Executor model picker */}
      <View
        style={{
          padding: 14,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          gap: 10,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
            Executor Model
          </Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            Current: {currentExecutorLabel}
          </Text>
        </View>

        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <Pressable
            onPress={() => handleSelectModel(null)}
            style={chipStyle(!values.executorProvider)}
          >
            <Text style={chipTextStyle(!values.executorProvider)}>Inherit Main Agent</Text>
          </Pressable>
          <TextInput
            value={modelFilter}
            onChangeText={setModelFilter}
            placeholder="Filter providers / models..."
            placeholderTextColor={colors.foregroundMuted}
            style={{
              flex: 1,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 6,
              color: colors.foreground,
              backgroundColor: colors.surface0,
              fontSize: 12,
            }}
          />
        </View>

        {loadingCatalog ? (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            Loading available providers and models...
          </Text>
        ) : (
          <View
            style={{
              maxHeight: 220,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              backgroundColor: colors.surface0,
              overflow: "hidden",
            }}
          >
            <ScrollView nestedScrollEnabled contentContainerStyle={{ padding: 6, gap: 4 }}>
              {filteredModels.map((m) => {
                const isSelected =
                  values.executorProvider === m.provider && values.executorModel === m.modelId;
                return (
                  <Pressable
                    key={`${m.provider}/${m.modelId}`}
                    onPress={() => handleSelectModel(m)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      borderRadius: 6,
                      backgroundColor: isSelected ? colors.surface2 : "transparent",
                    }}
                  >
                    <View style={{ flex: 1, gap: 1 }}>
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: isSelected ? "700" : "500",
                          color: isSelected ? colors.accent : colors.foreground,
                        }}
                      >
                        {m.modelLabel}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                        {m.provider} · {m.modelId}
                      </Text>
                    </View>
                    {isSelected ? (
                      <Text style={{ fontSize: 11, fontWeight: "700", color: colors.accent }}>
                        Selected
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
              {filteredModels.length === 0 ? (
                <Text style={{ fontSize: 12, color: colors.foregroundMuted, padding: 8 }}>
                  No matching models found.
                </Text>
              ) : null}
            </ScrollView>
          </View>
        )}

        {/* Thinking options (live from selected model, or preferred fallback when inheriting) */}
        <View style={{ gap: 6, paddingTop: 4 }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
            Executor Thinking Level
          </Text>
          {thinkingSection}
        </View>

        {/* Mode options (live from selected provider) */}
        {selectedModel && modeOptions.length > 0 ? (
          <View style={{ gap: 6, paddingTop: 4 }}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
              Executor Permission Mode
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                onPress={() => commit({ executorModeId: "" })}
                style={chipStyle(values.executorModeId === "")}
              >
                <Text style={chipTextStyle(values.executorModeId === "")}>Provider Default</Text>
              </Pressable>
              {modeOptions.map((mode) => {
                const isSelected = values.executorModeId === mode.id;
                return (
                  <Pressable
                    key={mode.id}
                    onPress={() => commit({ executorModeId: mode.id })}
                    style={chipStyle(isSelected)}
                  >
                    <Text style={chipTextStyle(isSelected)}>{mode.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>

      {/* Behavior settings */}
      <View
        style={{
          padding: 14,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          gap: 12,
        }}
      >
        <Pressable
          onPress={() => commit({ enabledByDefault: !values.enabledByDefault })}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
              Enable Orchestrate by default on new sessions
            </Text>
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              You can always toggle per session from the composer toolbar or /orchestrate.
            </Text>
          </View>
          <Text
            style={{
              fontSize: 12,
              fontWeight: "700",
              color: values.enabledByDefault ? colors.statusSuccess : colors.foregroundMuted,
            }}
          >
            {values.enabledByDefault ? "ON" : "OFF"}
          </Text>
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
            Executor Timeout (minutes, 1-60)
          </Text>
          <TextInput
            value={timeoutMinutes}
            onChangeText={setTimeoutMinutes}
            onBlur={() => {
              const parsed = Math.max(1, Math.min(60, Number.parseInt(timeoutMinutes, 10) || 15));
              if (parsed !== values.timeoutMinutes) {
                commit({ timeoutMinutes: parsed });
              }
            }}
            keyboardType="numeric"
            style={{
              width: 72,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 5,
              color: colors.foreground,
              backgroundColor: colors.surface0,
              fontSize: 12.5,
            }}
          />
        </View>
      </View>
    </ScrollView>
  );
}
