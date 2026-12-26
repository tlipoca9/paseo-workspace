import { useEffect, useState } from "react";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Alert, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { btwSettings, modelsRpc, type Catalog, type Settings } from "../shared/contracts.ts";

export function useCatalog() {
  const load = useRpc(modelsRpc);
  const [catalog, setCatalog] = useState<Catalog>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void load({}).then(result => {
      if (!live) return;
      if (result.ok) setCatalog(result.data);
      else setError(result.error);
    }).catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [load]);
  return { catalog, error };
}

type Option = { label: string; value: string };

function distinct(options: Option[]) {
  return Array.from(new Map(options.map(item => [item.value, item])).values());
}

export function choices(catalog: Catalog, target: string, main?: { provider: string | null; model: string | null }) {
  const providers = catalog.filter(p => target ? target.startsWith(p.provider + "/") : !main || main.provider === p.provider);
  const models = providers.flatMap(p => p.models.filter(m =>
    target ? target === p.provider + "/" + m.id : !main?.model || main.model === m.id));
  return {
    targets: [
      { label: "Follow main model", value: "" },
      ...catalog.flatMap(p => p.models.map(m => ({ label: p.provider + " · " + m.label, value: p.provider + "/" + m.id }))),
    ],
    modes: distinct([
      { label: "Follow main mode", value: "" }, { label: "Chat only", value: "chat-only" },
      ...providers.flatMap(p => p.modes.map(m => ({ label: m.label, value: m.id }))),
    ]),
    thinking: distinct([
      { label: "Fastest", value: "" }, { label: "Follow main thinking", value: "follow" },
      ...models.flatMap(m => m.thinkingOptions.map(t => ({ label: t.label, value: t.id }))),
    ]),
  };
}

export function SettingsScreen() {
  const state = useSettings(btwSettings);
  const { catalog, error } = useCatalog();
  if (state.status === "loading") return <Alert title="Loading settings…" />;
  if (state.status !== "ready") return <Alert tone="error" title={state.error} />;
  const { values, revision } = state;
  const { targets, modes, thinking } = choices(catalog, values.defaultTarget);
  function row(label: string, key: keyof Settings, options: Option[]) {
    const value = String(values[key]);
    if (!options.some(item => item.value === value)) options = [...options, { label: value, value }];
    return <SettingsSelect label={label} options={options} value={value} disabled={state.saving}
      onValueChange={next => {
        const updated = { ...values, [key]: typeof values[key] === "number" ? Number(next) : next };
        if (key === "defaultTarget") {
          updated.defaultThinking = "";
          updated.defaultMode = "";
        }
        void state.save(updated, revision);
      }} />;
  }
  const amounts = (numbers: number[]) => numbers.map(n => ({ label: String(n), value: String(n) }));
  return <SettingsSection title="BTW & Prompt Assist">
    {(state.saveError || error) && <Alert tone="error" title={state.saveError || error} />}
    {row("Model", "defaultTarget", targets)}
    {row("Side question mode", "defaultMode", modes)}
    {row("Thinking", "defaultThinking", thinking)}
    {row("Recent turns", "contextTurns", amounts([2, 4, 6, 10, 16, 24]))}
    {row("Archive after idle minutes", "idleArchiveMinutes", amounts([1, 5, 10, 15, 30, 60, 120]))}
  </SettingsSection>;
}
