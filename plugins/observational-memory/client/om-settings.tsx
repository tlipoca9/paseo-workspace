import React, { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  OM_SETTINGS_DEFAULTS,
  observationalMemorySettingsDefinition,
  omListModelsRpc,
  resolveWorkerRoute,
  type ObservationalMemorySettings,
  type OmModelOption,
  type OmProviderOption,
  type WorkerRouteRule,
} from "../shared/om-contracts.ts";
import { useOmTranslation } from "./i18n.ts";

const DEFAULT_PROVIDERS = ["codex", "antigravity", "cursor", "claude", "pi"] as const;

function makeRuleId(): string {
  return `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function parseIntField(raw: string, fallback: number, min: number, max: number): number {
  const cleaned = raw.replace(/[^0-9]/g, "");
  if (!cleaned) return fallback;
  const n = Number.parseInt(cleaned, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseFloatField(raw: string, fallback: number, min: number, max: number): number {
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const ModelPickerField = memo(function ModelPickerField({
  label,
  hint,
  value,
  placeholder,
  models,
  colors,
  onChange,
  t,
}: {
  label: string;
  hint?: string;
  value: string;
  placeholder: string;
  models: OmModelOption[];
  colors: PluginSurfaceProps["theme"]["colors"];
  onChange: (next: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return models.filter((m) => {
      if (!q) return true;
      return (
        m.provider.toLowerCase().includes(q) ||
        m.providerLabel.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.modelLabel.toLowerCase().includes(q)
      );
    });
  }, [models, filter]);

  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{label}</Text>
      {hint ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <TextInput
          value={draft}
          onChangeText={(txt) => setDraft(txt)}
          onBlur={() => {
            if (draft.trim() !== value) onChange(draft.trim());
          }}
          placeholder={placeholder}
          placeholderTextColor={colors.foregroundMuted}
          style={{
            flex: 1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            color: colors.foreground,
            backgroundColor: colors.surface0,
            fontSize: 13,
          }}
        />
        <Pressable
          onPress={() => setOpen((prev) => !prev)}
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            backgroundColor: open ? colors.accent : colors.surface2,
          }}
        >
          <Text
            style={{
              color: open ? colors.accentForeground : colors.foreground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {open ? t("settings.hide") : t("settings.pick")}
          </Text>
        </Pressable>
        {value ? (
          <Pressable
            onPress={() => onChange("")}
            style={{
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 8,
              paddingVertical: 7,
              backgroundColor: colors.surface2,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {t("settings.clear")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {open ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 10,
            padding: 10,
            backgroundColor: colors.surface0,
            gap: 8,
          }}
        >
          <TextInput
            value={filter}
            onChangeText={setFilter}
            placeholder={t("settings.filterModelsPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            style={{
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 5,
              color: colors.foreground,
              backgroundColor: colors.surface1,
              fontSize: 12,
            }}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Pressable
              onPress={() => {
                onChange("");
                setOpen(false);
              }}
              style={{
                borderWidth: 1,
                borderColor: value === "" ? colors.accent : colors.border,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 4,
                backgroundColor: value === "" ? colors.accent : colors.surface2,
              }}
            >
              <Text
                style={{
                  color: value === "" ? colors.accentForeground : colors.foreground,
                  fontSize: 11,
                }}
              >
                {t("settings.followSessionOption")}
              </Text>
            </Pressable>
            {filtered.slice(0, 36).map((m) => {
              const target = `${m.provider}/${m.modelId}`;
              const selected = value === target;
              return (
                <Pressable
                  key={target}
                  onPress={() => {
                    onChange(target);
                    setOpen(false);
                  }}
                  style={{
                    borderWidth: 1,
                    borderColor: selected ? colors.accent : colors.border,
                    borderRadius: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    backgroundColor: selected ? colors.accent : colors.surface1,
                  }}
                >
                  <Text
                    style={{
                      color: selected ? colors.accentForeground : colors.foreground,
                      fontSize: 11,
                    }}
                  >
                    {target}
                  </Text>
                </Pressable>
              );
            })}
            {filtered.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {t("settings.noMatchingModels")}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
});

const NumericSettingRow = memo(function NumericSettingRow({
  label,
  hint,
  value,
  onCommit,
  colors,
  isFloat = false,
}: {
  label: string;
  hint: string;
  value: number;
  onCommit: (raw: string) => void;
  colors: PluginSurfaceProps["theme"]["colors"];
  isFloat?: boolean;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  return (
    <SettingsRow label={label} hint={hint}>
      <TextInput
        value={draft}
        onChangeText={setDraft}
        onBlur={() => onCommit(draft)}
        keyboardType={isFloat ? "decimal-pad" : "numeric"}
        style={{
          minWidth: 96,
          textAlign: "right",
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          color: colors.foreground,
          backgroundColor: colors.surface0,
          fontSize: 13,
        }}
      />
    </SettingsRow>
  );
});

export function OmSettingsScreen({ theme }: PluginSurfaceProps) {
  const { colors } = theme;
  const settings = useSettings(observationalMemorySettingsDefinition);
  const fetchModels = useRpc(omListModelsRpc);
  const toast = useToast();

  const [providers, setProviders] = useState<OmProviderOption[]>([]);
  const [models, setModels] = useState<OmModelOption[]>([]);
  const [testProvider, setTestProvider] = useState("codex");
  const [testModel, setTestModel] = useState("gpt-5.4");

  useEffect(() => {
    let mounted = true;
    void fetchModels({})
      .then((res) => {
        if (!mounted) return;
        setProviders(res.providers ?? []);
        setModels(res.models ?? []);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [fetchModels]);

  const values: ObservationalMemorySettings =
    settings.status === "ready" ? settings.values : OM_SETTINGS_DEFAULTS;
  const revision = settings.status === "ready" ? settings.revision : null;
  const { t } = useOmTranslation(values.uiLanguage);

  const commit = useCallback(
    (patch: Partial<ObservationalMemorySettings>) => {
      if (!revision) return;
      void settings.save({ ...values, ...patch }, revision);
    },
    [revision, settings, values],
  );

  const allProviderIds = useMemo(() => {
    const set = new Set<string>(DEFAULT_PROVIDERS);
    for (const p of providers) set.add(p.id);
    for (const p of values.enabledProviders) {
      if (p !== "*") set.add(p);
    }
    return [...set];
  }, [providers, values.enabledProviders]);

  const toggleProvider = useCallback(
    (providerId: string) => {
      const current = new Set(values.enabledProviders);
      if (current.has(providerId)) {
        current.delete(providerId);
      } else {
        current.add(providerId);
      }
      commit({ enabledProviders: [...current] });
    },
    [commit, values.enabledProviders],
  );

  const updateRule = useCallback(
    (index: number, patch: Partial<WorkerRouteRule>) => {
      const next = values.workerRoutes.map((rule, idx) =>
        idx === index ? { ...rule, ...patch } : rule,
      );
      commit({ workerRoutes: next });
    },
    [commit, values.workerRoutes],
  );

  const moveRule = useCallback(
    (index: number, delta: -1 | 1) => {
      const target = index + delta;
      if (target < 0 || target >= values.workerRoutes.length) return;
      const next = [...values.workerRoutes];
      const [moved] = next.splice(index, 1);
      if (!moved) return;
      next.splice(target, 0, moved);
      commit({ workerRoutes: next });
    },
    [commit, values.workerRoutes],
  );

  const removeRule = useCallback(
    (index: number) => {
      const next = values.workerRoutes.filter((_, idx) => idx !== index);
      commit({ workerRoutes: next });
    },
    [commit, values.workerRoutes],
  );

  const addRule = useCallback(
    (preset?: Partial<WorkerRouteRule>) => {
      const newRule: WorkerRouteRule = {
        id: makeRuleId(),
        enabled: true,
        matchProvider: preset?.matchProvider ?? "*",
        matchModelPattern: preset?.matchModelPattern ?? "*",
        observerTarget: preset?.observerTarget ?? "",
        reflectorTarget: preset?.reflectorTarget ?? "",
        thinkingOptionId: preset?.thinkingOptionId ?? "",
        fallbackTarget: preset?.fallbackTarget ?? "",
      };
      commit({ workerRoutes: [...values.workerRoutes, newRule] });
    },
    [commit, values.workerRoutes],
  );

  const testObserverRoute = useMemo(
    () => resolveWorkerRoute(values, testProvider.trim() || "codex", testModel.trim(), "observer"),
    [values, testProvider, testModel],
  );
  const testReflectorRoute = useMemo(
    () => resolveWorkerRoute(values, testProvider.trim() || "codex", testModel.trim(), "reflector"),
    [values, testProvider, testModel],
  );

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, gap: 20 }}>
      {settings.saveError ? (
        <View
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.statusDanger,
            backgroundColor: colors.surface1,
            padding: 12,
          }}
        >
          <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text>
        </View>
      ) : null}

      <SettingsSection title={t("settings.sectionCore")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.uiLanguageLabel")}
            hint={t("settings.uiLanguageHint")}
            value={values.uiLanguage}
            options={[
              { label: t("settings.uiLanguageAuto"), value: "auto" },
              { label: t("settings.uiLanguageZh"), value: "zh-CN" },
              { label: t("settings.uiLanguageEn"), value: "en" },
            ]}
            onValueChange={(uiLanguage) => commit({ uiLanguage })}
          />
          <SettingsSwitch
            label={t("settings.enabledLabel")}
            hint={t("settings.enabledHint")}
            value={values.enabled}
            onValueChange={(enabled) => commit({ enabled })}
          />
          <SettingsSwitch
            label={t("settings.passiveLabel")}
            hint={t("settings.passiveHint")}
            value={values.passive}
            onValueChange={(passive) => commit({ passive })}
            disabled={!values.enabled}
          />
          <SettingsSwitch
            label={t("settings.autoRolloverLabel")}
            hint={t("settings.autoRolloverHint")}
            value={values.autoRolloverEnabled}
            onValueChange={(autoRolloverEnabled) => commit({ autoRolloverEnabled })}
            disabled={!values.enabled || values.passive}
          />
          <SettingsSwitch
            label={t("settings.recallToolLabel")}
            hint={t("settings.recallToolHint")}
            value={values.enableRecallTool}
            onValueChange={(enableRecallTool) => commit({ enableRecallTool })}
            disabled={!values.enabled}
          />
          <SettingsSwitch
            label={t("settings.hookBridgeLabel")}
            hint={t("settings.hookBridgeHint")}
            value={values.enableExternalHookBridge}
            onValueChange={(enableExternalHookBridge) => commit({ enableExternalHookBridge })}
            disabled={!values.enabled}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionProviders")}>
        <SettingsCard>
          <View style={{ padding: 14, gap: 10 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {t("settings.providersHint")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {allProviderIds.map((pid) => {
                const active = values.enabledProviders.includes(pid);
                return (
                  <Pressable
                    key={pid}
                    onPress={() => toggleProvider(pid)}
                    style={{
                      borderWidth: 1,
                      borderColor: active ? colors.accent : colors.border,
                      backgroundColor: active ? colors.accent : colors.surface1,
                      borderRadius: 999,
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? colors.accentForeground : colors.foreground,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      {pid}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionRouting")}>
        <SettingsCard>
          <View style={{ padding: 14, gap: 14 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {t("settings.routingHint")}
            </Text>

            <ModelPickerField
              label={t("settings.defaultWorkerLabel")}
              hint={t("settings.defaultWorkerHint")}
              value={values.defaultWorkerTarget}
              placeholder={t("settings.defaultWorkerPlaceholder")}
              models={models}
              colors={colors}
              onChange={(defaultWorkerTarget) => commit({ defaultWorkerTarget })}
              t={t}
            />

            <ModelPickerField
              label={t("settings.fallbackWorkerLabel")}
              hint={t("settings.fallbackWorkerHint")}
              value={values.fallbackWorkerTarget}
              placeholder={t("settings.fallbackWorkerPlaceholder")}
              models={models}
              colors={colors}
              onChange={(fallbackWorkerTarget) => commit({ fallbackWorkerTarget })}
              t={t}
            />

            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {t("settings.defaultThinkingLabel")}
              </Text>
              <TextInput
                value={values.defaultThinkingOptionId}
                onChangeText={(defaultThinkingOptionId) => commit({ defaultThinkingOptionId })}
                placeholder={t("settings.defaultThinkingPlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  color: colors.foreground,
                  backgroundColor: colors.surface0,
                  fontSize: 13,
                }}
              />
            </View>

            <View style={{ height: 1, backgroundColor: colors.border }} />

            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
                {t("settings.rulesHeader", { count: values.workerRoutes.length })}
              </Text>
              <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                <Pressable
                  onPress={() => addRule()}
                  style={{
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    backgroundColor: colors.accent,
                  }}
                >
                  <Text
                    style={{
                      color: colors.accentForeground,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {t("settings.addRule")}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() =>
                    addRule({
                      matchProvider: "codex",
                      matchModelPattern: "*",
                      observerTarget: "codex/gpt-5.4-mini",
                    })
                  }
                  style={{
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    paddingHorizontal: 9,
                    paddingVertical: 6,
                    backgroundColor: colors.surface2,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 11 }}>
                    {t("settings.presetCodex")}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() =>
                    addRule({
                      matchProvider: "antigravity",
                      matchModelPattern: "*",
                      observerTarget: "antigravity/gemini-3-flash",
                    })
                  }
                  style={{
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    paddingHorizontal: 9,
                    paddingVertical: 6,
                    backgroundColor: colors.surface2,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 11 }}>
                    {t("settings.presetAgy")}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() =>
                    addRule({
                      matchProvider: "cursor",
                      matchModelPattern: "*",
                      observerTarget: "cursor",
                    })
                  }
                  style={{
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    paddingHorizontal: 9,
                    paddingVertical: 6,
                    backgroundColor: colors.surface2,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 11 }}>
                    {t("settings.presetCursor")}
                  </Text>
                </Pressable>
              </View>
            </View>

            {values.workerRoutes.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {t("settings.noRulesHint")}
              </Text>
            ) : (
              values.workerRoutes.map((rule, idx) => (
                <View
                  key={rule.id}
                  style={{
                    borderWidth: 1,
                    borderColor: rule.enabled ? colors.border : colors.surface2,
                    borderRadius: 10,
                    padding: 12,
                    backgroundColor: colors.surface1,
                    gap: 10,
                    opacity: rule.enabled ? 1 : 0.6,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
                      {t("settings.ruleTitle", {
                        index: idx + 1,
                        provider: rule.matchProvider || "*",
                        model: rule.matchModelPattern || "*",
                      })}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      <Pressable
                        onPress={() => updateRule(idx, { enabled: !rule.enabled })}
                        style={{
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: colors.border,
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          backgroundColor: rule.enabled ? colors.surface2 : colors.surface0,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: 11 }}>
                          {rule.enabled ? t("settings.ruleOn") : t("settings.ruleOff")}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => moveRule(idx, -1)}
                        disabled={idx === 0}
                        style={{
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: colors.border,
                          paddingHorizontal: 7,
                          paddingVertical: 3,
                          opacity: idx === 0 ? 0.4 : 1,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: 11 }}>↑</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => moveRule(idx, 1)}
                        disabled={idx === values.workerRoutes.length - 1}
                        style={{
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: colors.border,
                          paddingHorizontal: 7,
                          paddingVertical: 3,
                          opacity: idx === values.workerRoutes.length - 1 ? 0.4 : 1,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: 11 }}>↓</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => removeRule(idx)}
                        style={{
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: colors.statusDanger,
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                        }}
                      >
                        <Text style={{ color: colors.statusDanger, fontSize: 11 }}>
                          {t("settings.ruleDelete")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  <View style={{ flexDirection: "row", gap: 10 }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                        {t("settings.matchProviderLabel")}
                      </Text>
                      <TextInput
                        value={rule.matchProvider}
                        onChangeText={(matchProvider) => updateRule(idx, { matchProvider })}
                        placeholder={t("settings.matchProviderPlaceholder")}
                        placeholderTextColor={colors.foregroundMuted}
                        style={{
                          borderWidth: 1,
                          borderColor: colors.border,
                          borderRadius: 6,
                          paddingHorizontal: 8,
                          paddingVertical: 6,
                          color: colors.foreground,
                          backgroundColor: colors.surface0,
                          fontSize: 12,
                        }}
                      />
                    </View>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                        {t("settings.matchModelLabel")}
                      </Text>
                      <TextInput
                        value={rule.matchModelPattern}
                        onChangeText={(matchModelPattern) => updateRule(idx, { matchModelPattern })}
                        placeholder={t("settings.matchModelPlaceholder")}
                        placeholderTextColor={colors.foregroundMuted}
                        style={{
                          borderWidth: 1,
                          borderColor: colors.border,
                          borderRadius: 6,
                          paddingHorizontal: 8,
                          paddingVertical: 6,
                          color: colors.foreground,
                          backgroundColor: colors.surface0,
                          fontSize: 12,
                        }}
                      />
                    </View>
                  </View>

                  <ModelPickerField
                    label={t("settings.observerTargetLabel")}
                    value={rule.observerTarget}
                    placeholder={t("settings.observerTargetPlaceholder")}
                    models={models}
                    colors={colors}
                    onChange={(observerTarget) => updateRule(idx, { observerTarget })}
                    t={t}
                  />

                  <ModelPickerField
                    label={t("settings.reflectorTargetLabel")}
                    value={rule.reflectorTarget}
                    placeholder={t("settings.reflectorTargetPlaceholder")}
                    models={models}
                    colors={colors}
                    onChange={(reflectorTarget) => updateRule(idx, { reflectorTarget })}
                    t={t}
                  />

                  <View style={{ flexDirection: "row", gap: 10 }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                        {t("settings.thinkingOptionLabel")}
                      </Text>
                      <TextInput
                        value={rule.thinkingOptionId}
                        onChangeText={(thinkingOptionId) => updateRule(idx, { thinkingOptionId })}
                        placeholder={t("settings.thinkingOptionPlaceholder")}
                        placeholderTextColor={colors.foregroundMuted}
                        style={{
                          borderWidth: 1,
                          borderColor: colors.border,
                          borderRadius: 6,
                          paddingHorizontal: 8,
                          paddingVertical: 6,
                          color: colors.foreground,
                          backgroundColor: colors.surface0,
                          fontSize: 12,
                        }}
                      />
                    </View>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                        {t("settings.ruleFallbackLabel")}
                      </Text>
                      <TextInput
                        value={rule.fallbackTarget}
                        onChangeText={(fallbackTarget) => updateRule(idx, { fallbackTarget })}
                        placeholder={t("settings.ruleFallbackPlaceholder")}
                        placeholderTextColor={colors.foregroundMuted}
                        style={{
                          borderWidth: 1,
                          borderColor: colors.border,
                          borderRadius: 6,
                          paddingHorizontal: 8,
                          paddingVertical: 6,
                          color: colors.foreground,
                          backgroundColor: colors.surface0,
                          fontSize: 12,
                        }}
                      />
                    </View>
                  </View>
                </View>
              ))
            )}

            <View
              style={{
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 10,
                padding: 12,
                backgroundColor: colors.surface0,
                gap: 8,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
                {t("settings.testerTitle")}
              </Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <TextInput
                  value={testProvider}
                  onChangeText={setTestProvider}
                  placeholder={t("settings.testerProviderPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    flex: 1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    fontSize: 12,
                  }}
                />
                <TextInput
                  value={testModel}
                  onChangeText={setTestModel}
                  placeholder={t("settings.testerModelPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    flex: 2,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    fontSize: 12,
                  }}
                />
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {t("settings.testerObserverPrefix")}
                <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                  {testObserverRoute.target}
                </Text>{" "}
                ({t(`routeSource.${testObserverRoute.source}`)}
                {testObserverRoute.thinkingOptionId
                  ? t("settings.testerThinkingExtra", {
                      thinking: testObserverRoute.thinkingOptionId,
                    })
                  : ""}
                {testObserverRoute.fallbackTarget
                  ? t("settings.testerFallbackExtra", {
                      fallback: testObserverRoute.fallbackTarget,
                    })
                  : ""}
                )
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {t("settings.testerReflectorPrefix")}
                <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                  {testReflectorRoute.target}
                </Text>{" "}
                ({t(`routeSource.${testReflectorRoute.source}`)})
              </Text>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionThresholds")}>
        <SettingsCard>
          <NumericSettingRow
            label={t("settings.observeAfterLabel")}
            hint={t("settings.observeAfterHint")}
            value={values.observeAfterTokens}
            colors={colors}
            onCommit={(raw) =>
              commit({
                observeAfterTokens: parseIntField(raw, values.observeAfterTokens, 1_000, 500_000),
              })
            }
          />
          <NumericSettingRow
            label={t("settings.reflectAfterLabel")}
            hint={t("settings.reflectAfterHint")}
            value={values.reflectAfterTokens}
            colors={colors}
            onCommit={(raw) =>
              commit({
                reflectAfterTokens: parseIntField(raw, values.reflectAfterTokens, 1_000, 500_000),
              })
            }
          />
          <SettingsSelect
            label={t("settings.compactModeLabel")}
            hint={t("settings.compactModeHint")}
            value={values.compactAfterTokensMode}
            options={[
              { label: t("settings.compactModeCalibrated"), value: "calibrated" },
              { label: t("settings.compactModeRatio"), value: "ratio" },
            ]}
            onValueChange={(compactAfterTokensMode) => commit({ compactAfterTokensMode })}
          />
          {values.compactAfterTokensMode === "calibrated" ? (
            <NumericSettingRow
              label={t("settings.compactAfterLabel")}
              hint={t("settings.compactAfterHint")}
              value={values.compactAfterTokens}
              colors={colors}
              onCommit={(raw) =>
                commit({
                  compactAfterTokens: parseIntField(
                    raw,
                    values.compactAfterTokens,
                    10_000,
                    2_000_000,
                  ),
                })
              }
            />
          ) : (
            <NumericSettingRow
              label={t("settings.compactRatioLabel")}
              hint={t("settings.compactRatioHint")}
              value={values.compactAfterTokensRatio}
              colors={colors}
              isFloat
              onCommit={(raw) =>
                commit({
                  compactAfterTokensRatio: parseFloatField(
                    raw,
                    values.compactAfterTokensRatio,
                    0.2,
                    0.95,
                  ),
                })
              }
            />
          )}
          <NumericSettingRow
            label={t("settings.poolMaxLabel")}
            hint={t("settings.poolMaxHint")}
            value={values.observationsPoolMaxTokens}
            colors={colors}
            onCommit={(raw) =>
              commit({
                observationsPoolMaxTokens: parseIntField(
                  raw,
                  values.observationsPoolMaxTokens,
                  2_000,
                  200_000,
                ),
              })
            }
          />
          <NumericSettingRow
            label={t("settings.poolTargetLabel")}
            hint={t("settings.poolTargetHint")}
            value={values.observationsPoolTargetTokens}
            colors={colors}
            onCommit={(raw) =>
              commit({
                observationsPoolTargetTokens: parseIntField(
                  raw,
                  values.observationsPoolTargetTokens,
                  1_000,
                  200_000,
                ),
              })
            }
          />
          <NumericSettingRow
            label={t("settings.summaryMaxLabel")}
            hint={t("settings.summaryMaxHint")}
            value={values.compactionSummaryMaxTokens}
            colors={colors}
            onCommit={(raw) =>
              commit({
                compactionSummaryMaxTokens: parseIntField(
                  raw,
                  values.compactionSummaryMaxTokens,
                  0,
                  100_000,
                ),
              })
            }
          />
          <NumericSettingRow
            label={t("settings.recentTailLabel")}
            hint={t("settings.recentTailHint")}
            value={values.recentTailBudgetChars}
            colors={colors}
            onCommit={(raw) =>
              commit({
                recentTailBudgetChars: parseIntField(
                  raw,
                  values.recentTailBudgetChars,
                  0,
                  100_000,
                ),
              })
            }
          />
          <SettingsAction
            label={t("settings.resetSettingsLabel")}
            hint={t("settings.resetSettingsHint")}
            actionLabel={t("settings.resetSettingsAction")}
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) toast.show(t("settings.resetSettingsToast"), { variant: "info" });
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
