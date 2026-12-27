import React from "react";
import { useSettings } from "@getpaseo/plugin/client";
import { Alert, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { boardSettings, type BoardSettings } from "../shared/contracts.ts";
import {
  buildModelOptions,
  buildThinkingOptions,
  encodeModelValue,
  hasSubagentModels,
  parseModelValue,
  useModelCatalog,
} from "./model-picker.tsx";

const SUBAGENT_MODE_OPTIONS = [
  { value: "default", label: "默认填充（仅在继承父模型时生效）" },
  { value: "force", label: "强制锁定（覆盖子代理模型）" },
] as const;

export function BoardSettingsScreen() {
  const state = useSettings(boardSettings);
  const { catalog, loading: catalogLoading, error: catalogError } = useModelCatalog();

  if (state.status === "loading") return <Alert title="正在加载 Board & Bot 设置…" />;
  if (state.status !== "ready") return <Alert tone="error" title={state.error} />;

  const { values, revision, saving, saveError } = state;
  const savePatch = (patch: Partial<BoardSettings>) => {
    void state.save({ ...values, ...patch }, revision);
  };

  const botOptions = buildModelOptions(catalog, "full", "跟随 Paseo 默认", values.botModel);
  const botThinkingOptions = buildThinkingOptions(catalog, values.botModel, "full");
  const showBotThinking = Boolean(
    values.botModel && (botThinkingOptions.length > 1 || values.botModel.thinkingOptionId),
  );

  const workerOptions = buildModelOptions(catalog, "full", "跟随 Paseo 默认", values.defaultWorkerModel);
  const workerThinkingOptions = buildThinkingOptions(catalog, values.defaultWorkerModel, "full");
  const showWorkerThinking = Boolean(
    values.defaultWorkerModel && (workerThinkingOptions.length > 1 || values.defaultWorkerModel.thinkingOptionId),
  );

  const subagentOptions = buildModelOptions(catalog, "subagent", "继承父会话模型", values.defaultSubagentModel);
  const subagentThinkingOptions = buildThinkingOptions(catalog, values.defaultSubagentModel, "subagent");
  const showSubagentThinking = Boolean(
    values.defaultSubagentModel && (subagentThinkingOptions.length > 1 || values.defaultSubagentModel.thinkingOptionId),
  );
  const noSubagentModels = !catalogLoading && !catalogError && !hasSubagentModels(catalog);

  return <SettingsSection title="Board & Bot">
    {(saveError || catalogError) && <Alert tone="error" title={saveError || catalogError} />}

    <SettingsSelect
      label="Bot 模型"
      hint="用于看板协调 Bot 会话的默认模型"
      value={encodeModelValue(values.botModel)}
      options={botOptions}
      disabled={saving}
      onValueChange={next => {
        const parsed = parseModelValue(next);
        savePatch({
          botModel: parsed ? { ...parsed, thinkingOptionId: null } : null,
        });
      }}
    />
    {showBotThinking && values.botModel && (
      <SettingsSelect
        label="Bot 思考强度"
        value={values.botModel.thinkingOptionId ?? ""}
        options={botThinkingOptions}
        disabled={saving}
        onValueChange={next => {
          if (!values.botModel) return;
          savePatch({
            botModel: { ...values.botModel, thinkingOptionId: next || null },
          });
        }}
      />
    )}

    <SettingsSelect
      label="默认 Worker 模型"
      hint="新建或由 Bot 派发 Worker 会话时的全局默认模型，可在单个主题中覆盖"
      value={encodeModelValue(values.defaultWorkerModel)}
      options={workerOptions}
      disabled={saving}
      onValueChange={next => {
        const parsed = parseModelValue(next);
        savePatch({
          defaultWorkerModel: parsed ? { ...parsed, thinkingOptionId: null } : null,
        });
      }}
    />
    {showWorkerThinking && values.defaultWorkerModel && (
      <SettingsSelect
        label="默认 Worker 思考强度"
        value={values.defaultWorkerModel.thinkingOptionId ?? ""}
        options={workerThinkingOptions}
        disabled={saving}
        onValueChange={next => {
          if (!values.defaultWorkerModel) return;
          savePatch({
            defaultWorkerModel: { ...values.defaultWorkerModel, thinkingOptionId: next || null },
          });
        }}
      />
    )}

    {noSubagentModels && (
      <Alert
        title="暂无可选 Subagent 模型"
        description="Subagent 仅允许使用已配置 shownModels 白名单的 Provider 模型，请先在 Paseo Provider 设置中配置 shownModels。"
      />
    )}
    <SettingsSelect
      label="默认 Subagent 模型"
      hint="仅列出已配置 shownModels 白名单的模型，可在单个主题中覆盖"
      value={encodeModelValue(values.defaultSubagentModel)}
      options={subagentOptions}
      disabled={saving}
      onValueChange={next => {
        const parsed = parseModelValue(next);
        savePatch({
          defaultSubagentModel: parsed
            ? {
                ...parsed,
                thinkingOptionId: null,
                mode: values.defaultSubagentModel?.mode ?? "default",
              }
            : null,
        });
      }}
    />
    {showSubagentThinking && values.defaultSubagentModel && (
      <SettingsSelect
        label="默认 Subagent 思考强度"
        value={values.defaultSubagentModel.thinkingOptionId ?? ""}
        options={subagentThinkingOptions}
        disabled={saving}
        onValueChange={next => {
          if (!values.defaultSubagentModel) return;
          savePatch({
            defaultSubagentModel: { ...values.defaultSubagentModel, thinkingOptionId: next || null },
          });
        }}
      />
    )}
    {values.defaultSubagentModel && (
      <SettingsSelect<"default" | "force">
        label="Subagent 路由模式"
        hint="默认填充仅在子代理继承父模型时生效；强制锁定会覆盖子代理请求的模型"
        value={values.defaultSubagentModel.mode}
        options={SUBAGENT_MODE_OPTIONS}
        disabled={saving}
        onValueChange={next => {
          if (!values.defaultSubagentModel) return;
          savePatch({
            defaultSubagentModel: { ...values.defaultSubagentModel, mode: next },
          });
        }}
      />
    )}

    <SettingsSwitch
      label="Worker 完成自动挪列"
      hint="Bot 派发的 Worker 回合结束或需要确认时，自动将主题从「进行中」移至「待 Review」或「等待反馈」"
      value={values.autoMoveOnWorkerTurn}
      disabled={saving}
      onValueChange={next => savePatch({ autoMoveOnWorkerTurn: next })}
    />
  </SettingsSection>;
}
