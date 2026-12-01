import { useCallback } from "react";
import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";

const zhResources = {
  plugin: {
    settingsTitle: "观察记忆",
    panelTitle: "记忆",
    commandOpenTitle: "打开观察记忆",
    slashDescription: "查看或触发观察记忆（查看、观察、提炼、刷新上下文、重置）",
    slashHint: "[view|observe|reflect|rollover|reset]",
  },
  pill: {
    title: "观察记忆",
    idleEmpty: "记忆",
    idleCounts: "记忆 {{obs}}·{{ref}}",
    observing: "记忆 · 观察中…",
    reflecting: "记忆 · 提炼中…",
    dropping: "记忆 · 精简中…",
    rollingOver: "记忆 · 刷新中…",
  },
  activity: {
    idle: "空闲",
    observing: "观察中",
    reflecting: "提炼中",
    dropping: "精简中",
    rolling_over: "刷新上下文中",
    loading: "加载中",
  },
  contextSource: {
    provider: "模型实报",
    bridge: "Hook 实报",
    estimated: "估算",
  },
  routeSource: {
    rule: "规则匹配",
    default: "默认配置",
    session: "跟随会话",
  },
  relevance: {
    critical: "关键",
    high: "高",
    medium: "中",
    low: "低",
  },
  coverage: {
    none: "未提炼",
    partial: "部分覆盖",
    strong: "充分覆盖",
  },
  actions: {
    reset_done: "已清空当前会话的观察记忆账本。",
    sync_failed: "同步会话时间线失败：{{error}}",
    worker_in_flight: "当前会话已有后台观察记忆任务在执行，请稍候。",
    observe_started: "已在后台启动观察（{{target}}），完成后将自动更新。",
    observe_done: "已新增 {{count}} 条观察记录。",
    observe_done_via: "已通过 {{target}} 新增 {{count}} 条观察记录。",
    observe_empty: "当前没有尚未观察的新增对话。",
    observe_failed: "后台观察失败：{{error}}",
    reflect_started: "已在后台启动提炼精简（{{target}}），完成后将自动更新。",
    reflect_done: "已新增 {{reflections}} 条长期提炼，精简 {{dropped}} 条旧观察。",
    reflect_done_via: "已通过 {{target}} 新增 {{reflections}} 条长期提炼，精简 {{dropped}} 条旧观察。",
    reflect_empty: "当前没有可提炼的观察记录。",
    reflect_failed: "后台提炼精简失败：{{error}}",
    rollover_started: "已在后台启动 {{provider}} 会话刷新，完成后将自动更新。",
    rollover_api_unavailable: "Paseo SDK 尚未就绪，暂无法刷新会话。",
    rollover_no_meta: "尚未采集到该会话的元数据。",
    rollover_disabled: "已关闭自动刷新会话或当前处于被动模式。",
    rollover_in_flight: "会话刷新正在进行中。",
    rollover_below_threshold: "当前上下文尚未达到刷新阈值。",
    rollover_no_memories: "尚未记录任何观察或提炼内容。",
    rollover_agent_not_found: "未找到对应的 Agent 会话。",
    rollover_deferred_busy: "Agent 当前状态为 {{status}}，已排期在空闲后刷新会话。",
    rollover_deferred_subagents: "当前仍有后台子代理运行中，已排期在完成后刷新会话。",
    rollover_deferred_background_work: "当前仍有后台任务运行中，已排期在完成后刷新会话。",
    rollover_deferred_permissions: "当前有待处理的权限请求，已排期在空闲后刷新会话。",
    rollover_success: "已在 {{provider}} 上完成无感会话刷新并注入观察记忆。",
    rollover_failed: "会话刷新失败：{{error}}",
  },
  settings: {
    sectionCore: "核心流水线",
    uiLanguageLabel: "插件界面语言",
    uiLanguageHint: "默认跟随 Paseo 应用语言；也可以单独固定为简体中文或 English。",
    uiLanguageAuto: "跟随 Paseo（推荐）",
    uiLanguageZh: "简体中文",
    uiLanguageEn: "English",
    enabledLabel: "启用观察记忆",
    enabledHint: "在后台运行观察员、提炼员与精简员，并在会话刷新或切换模型时注入确定性记忆摘要。",
    passiveLabel: "被动模式",
    passiveHint: "只在后台记录观察与提炼，不自动触发同 Provider 会话上下文刷新。",
    autoRolloverLabel: "达到阈值自动刷新会话",
    autoRolloverHint: "会话空闲且上下文达到刷新阈值时，自动开启干净新会话并无感带入观察记忆。",
    recallToolLabel: "挂载 om_recall 回溯工具",
    recallToolHint: "允许 Agent 通过任意 12 位记忆 ID 按需查回原始对话消息与工具输出。",
    hookBridgeLabel: "启用外部 CLI Hook 桥接",
    hookBridgeHint: "向 Antigravity、Cursor、Codex 进程注入本地回环 IPC 环境变量（PASEO_OM_IPC）。",

    sectionProviders: "启用的 Provider",
    providersHint: "选择哪些 Provider 启用观察记忆；全部取消勾选表示对所有 Provider 生效。",

    sectionRouting: "后台 Worker 模型路由（按 Provider 与模型动态匹配）",
    routingHint:
      "按自上而下的顺序匹配当前会话的 (Provider, 模型)，命中第一条已启用规则即决定观察员与提炼/精简员使用的后台模型。目标留空表示跟随当前会话模型。",
    defaultWorkerLabel: "默认 Worker 模型",
    defaultWorkerHint: "未命中任何规则时使用；留空表示跟随当前会话的 Provider 与模型。",
    defaultWorkerPlaceholder: "例如 antigravity/gemini-3-flash 或 codex/gpt-5.4-mini",
    fallbackWorkerLabel: "全局兜底 Worker 模型",
    fallbackWorkerHint: "主路由模型调用失败时自动切换重试（可选）。",
    fallbackWorkerPlaceholder: "可选：provider/model",
    defaultThinkingLabel: "默认思考强度（Thinking Option）",
    defaultThinkingPlaceholder: "可选 thinkingOptionId，例如 low、minimal、off",

    rulesHeader: "路由规则（{{count}}）",
    addRule: "+ 新增规则",
    presetCodex: "+ Codex 预设",
    presetAgy: "+ Agy 预设",
    presetCursor: "+ Cursor 预设",
    noRulesHint: "尚未配置自定义规则，当前所有会话均使用默认 Worker 模型（或跟随会话本身）。",
    ruleTitle: "规则 #{{index}} · {{provider}} / {{model}}",
    ruleOn: "启用",
    ruleOff: "停用",
    ruleDelete: "删除",
    matchProviderLabel: "匹配 Provider（* 或逗号分隔）",
    matchProviderPlaceholder: "codex, antigravity, cursor, *",
    matchModelLabel: "匹配模型（支持 * 通配符）",
    matchModelPlaceholder: "gpt-5.4*, gemini-3*, *",
    observerTargetLabel: "观察员（Observer）模型",
    observerTargetPlaceholder: "provider/model（留空走默认或跟随会话）",
    reflectorTargetLabel: "提炼员 / 精简员（Reflector / Dropper）模型（可选）",
    reflectorTargetPlaceholder: "留空则复用观察员模型",
    thinkingOptionLabel: "思考强度（可选）",
    thinkingOptionPlaceholder: "例如 low",
    ruleFallbackLabel: "规则兜底模型（可选）",
    ruleFallbackPlaceholder: "provider/model",

    pick: "选择",
    hide: "收起",
    clear: "清空",
    filterModelsPlaceholder: "搜索 Provider 或模型名…",
    followSessionOption: "跟随当前会话 / 默认",
    noMatchingModels: "未找到匹配的 Paseo 模型，可直接在上方手动输入 provider/model。",

    testerTitle: "路由预览测试",
    testerProviderPlaceholder: "输入会话 Provider",
    testerModelPlaceholder: "输入会话模型",
    testerObserverPrefix: "观察员 → ",
    testerReflectorPrefix: "提炼 / 精简员 → ",
    testerThinkingExtra: "，思考={{thinking}}",
    testerFallbackExtra: "，兜底={{fallback}}",

    sectionThresholds: "V3 阈值与 Token 预算",
    observeAfterLabel: "观察触发阈值（Tokens）",
    observeAfterHint: "未观察的新增对话达到该 token 数后触发后台观察员（默认 10,000）。",
    reflectAfterLabel: "提炼触发阈值（Tokens）",
    reflectAfterHint: "距上次提炼的新增对话达到该 token 数后触发提炼员（默认 20,000）。",
    compactModeLabel: "刷新 / 压缩阈值模式",
    compactModeHint: "固定阈值使用校准后的固定 token 数；按比例则随模型上下文窗口动态缩放。",
    compactModeCalibrated: "固定阈值（Calibrated Tokens）",
    compactModeRatio: "按窗口比例（Ratio）",
    compactAfterLabel: "会话刷新触发阈值（Tokens）",
    compactAfterHint: "上下文使用量达到此值后在空闲时自动刷新会话（默认 81,000）。",
    compactRatioLabel: "会话刷新触发比例",
    compactRatioHint: "占上下文窗口比例（0.20–0.95，默认 0.68）。",
    poolMaxLabel: "观察池全量折叠上限（Tokens）",
    poolMaxHint: "活跃观察池超过该值后，下次刷新执行全量折叠以应用新提炼与精简（默认 20,000）。",
    poolTargetLabel: "观察池精简目标（Tokens）",
    poolTargetHint: "同轮产生新提炼且观察池超过此值时触发精简员（默认 10,000）。",
    summaryMaxLabel: "交接摘要预算（Tokens）",
    summaryMaxHint: "刷新会话时注入记忆的 token 上限，0 表示自动取窗口 12.5%（默认 8,000）。",
    recentTailLabel: "未观察尾部保留（字符数）",
    recentTailHint: "刷新会话时附带最近尚未完成观察的原文字符上限（默认 12,000）。",
    resetSettingsLabel: "恢复默认设置",
    resetSettingsHint: "将所有观察记忆阈值与路由规则恢复为出厂默认值。",
    resetSettingsAction: "恢复默认",
    resetSettingsToast: "已恢复观察记忆默认设置。",
  },
  panel: {
    title: "观察记忆",
    unknownProvider: "未知",
    stateActive: "已启用",
    statePassive: "被动模式",
    stateDisabled: "已停用",
    foldsBadge: "已折叠 {{count}} 次",
    statActiveObs: "活跃观察",
    statReflections: "长期提炼",
    statDropped: "已精简",
    statDrift: "待折叠增量",
    statDriftValue: "+{{obs}}观察 / +{{ref}}提炼 / -{{drops}}精简",
    statBridge: "Hook 桥接",
    bridgeReady: "已就绪",
    bridgeOff: "未开启",

    clockObserver: "观察进度（未观察 Tokens）",
    clockReflector: "提炼进度（距上次提炼 Tokens）",
    clockRollover: "上下文刷新进度",
    clockPool: "活跃观察池（目标 / 全量折叠上限）",
    clockPoolTarget: "目标 {{target}}",

    workerObserver: "观察员模型：",
    workerReflector: "提炼 / 精简模型：",

    actionObserve: "立即观察",
    actionReflect: "立即提炼精简",
    actionRollover: "立即刷新会话",
    actionReset: "清空记忆账本",
    actionWorking: "执行中…",

    modeFull: "完整账本",
    modeVisible: "当前已折叠",
    displayCards: "卡片视图",
    displayMarkdown: "注入原文",
    copySummary: "复制摘要",
    copySuccess: "已复制观察记忆摘要。",
    copyError: "复制摘要失败。",

    filterPlaceholder: "按关键词或 12 位 ID 筛选提炼与观察…",
    reflectionsHeading: "长期提炼（{{count}}）",
    reflectionsEmpty: "暂无长期提炼记录。",
    reflectionMeta: "[{{id}}] · 关联 {{supports}} 条观察 · 约 {{tokens}} tok",
    observationsHeading: "观察记录（{{count}}）",
    observationsEmpty:
      "暂无观察记录。新增对话超过观察阈值后会在后台自动生成，或点击上方「立即观察」手动触发。",
    observationMeta: "覆盖：{{coverage}} · 溯源：{{sources}} 条",
    renderedEmpty: "当前还没有可展示的观察记忆摘要。",
  },
  popover: {
    title: "观察记忆",
    summaryLine: "{{obs}} 条观察 · {{ref}} 条提炼 · {{drops}} 条已精简 · {{folds}} 次折叠",
    clockObserver: "观察进度",
    clockRollover: "刷新进度",
    workerLine: "后台模型：{{target}}",
    loading: "正在读取记忆状态…",
    btnObserve: "观察",
    btnReflect: "提炼",
    btnRollover: "刷新会话",
    btnOpenPanel: "打开详情",
  },
} as const;

const enResources = {
  plugin: {
    settingsTitle: "Observational Memory",
    panelTitle: "Memory",
    commandOpenTitle: "Open Observational Memory",
    slashDescription: "Inspect or trigger Observational Memory (view, observe, reflect, rollover, reset)",
    slashHint: "[view|observe|reflect|rollover|reset]",
  },
  pill: {
    title: "Observational Memory",
    idleEmpty: "OM",
    idleCounts: "OM {{obs}}·{{ref}}",
    observing: "OM · observing…",
    reflecting: "OM · reflecting…",
    dropping: "OM · pruning…",
    rollingOver: "OM · rollover…",
  },
  activity: {
    idle: "Idle",
    observing: "Observing",
    reflecting: "Reflecting",
    dropping: "Pruning",
    rolling_over: "Rolling over",
    loading: "Loading",
  },
  contextSource: {
    provider: "provider",
    bridge: "bridge",
    estimated: "estimated",
  },
  routeSource: {
    rule: "rule",
    default: "default",
    session: "session",
  },
  relevance: {
    critical: "critical",
    high: "high",
    medium: "medium",
    low: "low",
  },
  coverage: {
    none: "none",
    partial: "partial",
    strong: "strong",
  },
  actions: {
    reset_done: "Cleared Observational Memory ledger for this agent.",
    sync_failed: "Failed to sync timeline: {{error}}",
    worker_in_flight: "A background Observational Memory task is already running for this agent.",
    observe_started: "Started background Observer ({{target}}); panel will update when done.",
    observe_done: "Observed {{count}} new observation(s).",
    observe_done_via: "Observed {{count}} new observation(s) via {{target}}.",
    observe_empty: "No unobserved timeline entries available.",
    observe_failed: "Observer failed: {{error}}",
    reflect_started: "Started background Reflector ({{target}}); panel will update when done.",
    reflect_done: "Recorded {{reflections}} reflection(s), dropped {{dropped}} observation(s).",
    reflect_done_via:
      "Recorded {{reflections}} reflection(s), dropped {{dropped}} observation(s) via {{target}}.",
    reflect_empty: "No observations available to reflect on.",
    reflect_failed: "Reflector failed: {{error}}",
    rollover_started: "Started background session rollover on {{provider}}.",
    rollover_api_unavailable: "Paseo SDK not bound yet.",
    rollover_no_meta: "Agent metadata unavailable.",
    rollover_disabled: "Auto-rollover is disabled or passive mode is active.",
    rollover_in_flight: "Rollover is already in progress.",
    rollover_below_threshold: "Context below compaction threshold.",
    rollover_no_memories: "No observations or reflections recorded yet.",
    rollover_agent_not_found: "Agent not found.",
    rollover_deferred_busy: "Agent is currently {{status}}; deferred rollover.",
    rollover_deferred_subagents: "Background subagents are still running; deferred rollover.",
    rollover_deferred_background_work: "Background work is still running; deferred rollover.",
    rollover_deferred_permissions: "Pending permission requests must be resolved first; deferred rollover.",
    rollover_success: "Session rolled over on {{provider}}.",
    rollover_failed: "Rollover failed: {{error}}",
  },
  settings: {
    sectionCore: "Core Pipeline",
    uiLanguageLabel: "Plugin UI Language",
    uiLanguageHint: "Follows Paseo app language by default, or pin to Simplified Chinese / English.",
    uiLanguageAuto: "Follow Paseo (Recommended)",
    uiLanguageZh: "简体中文",
    uiLanguageEn: "English",
    enabledLabel: "Enable Observational Memory",
    enabledHint:
      "Run background Observer, Reflector, and Dropper workers and supply deterministic rollover handoffs.",
    passiveLabel: "Passive Mode",
    passiveHint:
      "Record observations and reflections without automatically triggering same-provider rollovers.",
    autoRolloverLabel: "Automatic Same-Provider Rollover",
    autoRolloverHint:
      "Refresh the session cleanly on idle when context reaches the compaction threshold.",
    recallToolLabel: "Attach om_recall Agent Tool",
    recallToolHint:
      "Let agents recover exact source messages/tool outputs from any 12-char observation or reflection id.",
    hookBridgeLabel: "External CLI Hook Bridge",
    hookBridgeHint:
      "Expose loopback IPC env vars (PASEO_OM_IPC) to Antigravity, Cursor, and Codex hooks.",

    sectionProviders: "Enabled Providers",
    providersHint:
      "Select which Paseo providers run Observational Memory. Leave none selected to enable all providers.",

    sectionRouting: "Worker Model Routing (Dynamic by Provider & Model)",
    routingHint:
      "Rules are evaluated top-to-bottom against the active session's (provider, model). The first matching enabled rule determines the Observer and Reflector/Dropper worker models. Leave a target empty to follow the active session model.",
    defaultWorkerLabel: "Default Worker Target",
    defaultWorkerHint: "Used when no routing rule matches. Empty = follow session provider/model.",
    defaultWorkerPlaceholder: "e.g. antigravity/gemini-3-flash or codex/gpt-5.4-mini",
    fallbackWorkerLabel: "Global Fallback Worker Target",
    fallbackWorkerHint: "Used automatically if the primary routed worker fails.",
    fallbackWorkerPlaceholder: "Optional fallback provider/model",
    defaultThinkingLabel: "Default Worker Thinking Option",
    defaultThinkingPlaceholder: "Optional thinkingOptionId (e.g. low, minimal, off)",

    rulesHeader: "Routing Rules ({{count}})",
    addRule: "+ Add Rule",
    presetCodex: "+ Codex Preset",
    presetAgy: "+ Agy Preset",
    presetCursor: "+ Cursor Preset",
    noRulesHint:
      "No custom routing rules configured yet. All sessions use the Default Worker Target (or follow their own provider/model).",
    ruleTitle: "Rule #{{index}} · {{provider}} / {{model}}",
    ruleOn: "On",
    ruleOff: "Off",
    ruleDelete: "Delete",
    matchProviderLabel: "Match Provider (* or comma list)",
    matchProviderPlaceholder: "codex, antigravity, cursor, *",
    matchModelLabel: "Match Model Pattern (* glob)",
    matchModelPlaceholder: "gpt-5.4*, gemini-3*, *",
    observerTargetLabel: "Observer Target",
    observerTargetPlaceholder: "provider/model (blank = default or session)",
    reflectorTargetLabel: "Reflector & Dropper Target (optional)",
    reflectorTargetPlaceholder: "Blank = reuse Observer Target",
    thinkingOptionLabel: "Thinking Option (optional)",
    thinkingOptionPlaceholder: "e.g. low",
    ruleFallbackLabel: "Rule Fallback Target (optional)",
    ruleFallbackPlaceholder: "provider/model",

    pick: "Pick",
    hide: "Hide",
    clear: "Clear",
    filterModelsPlaceholder: "Filter provider or model...",
    followSessionOption: "Follow session / default",
    noMatchingModels: "No matching Paseo models. You can type provider/model directly above.",

    testerTitle: "Route Preview Tester",
    testerProviderPlaceholder: "Session provider",
    testerModelPlaceholder: "Session model",
    testerObserverPrefix: "Observer → ",
    testerReflectorPrefix: "Reflector / Dropper → ",
    testerThinkingExtra: ", thinking={{thinking}}",
    testerFallbackExtra: ", fallback={{fallback}}",

    sectionThresholds: "V3 Thresholds & Token Budgets",
    observeAfterLabel: "Observe After Tokens",
    observeAfterHint: "Unobserved source tokens before background Observer runs (default 10,000).",
    reflectAfterLabel: "Reflect After Tokens",
    reflectAfterHint: "Raw source tokens since last reflection before Reflector runs (default 20,000).",
    compactModeLabel: "Compaction Threshold Mode",
    compactModeHint:
      "Calibrated uses a fixed token threshold; Ratio scales with the model context window.",
    compactModeCalibrated: "Calibrated (fixed tokens)",
    compactModeRatio: "Ratio (% of context window)",
    compactAfterLabel: "Compact / Rollover After Tokens",
    compactAfterHint: "Context usage threshold for idle same-provider rollover (default 81,000).",
    compactRatioLabel: "Compact / Rollover Ratio",
    compactRatioHint: "Fraction of context window triggering rollover (0.20–0.95, default 0.68).",
    poolMaxLabel: "Observation Pool Max Tokens",
    poolMaxHint: "Active observation tokens before rollover forces a full fold (default 20,000).",
    poolTargetLabel: "Observation Pool Target Tokens",
    poolTargetHint: "Dropper target size after non-empty reflection (default 10,000).",
    summaryMaxLabel: "Compaction Summary Max Tokens",
    summaryMaxHint: "Handoff summary budget (0 = auto 12.5% of context window; default 8,000).",
    recentTailLabel: "Recent Unobserved Tail Chars",
    recentTailHint: "Max chars of recent unobserved turns preserved at rollover (default 12,000).",
    resetSettingsLabel: "Reset All Settings",
    resetSettingsHint: "Restore default Observational Memory thresholds and routing configuration.",
    resetSettingsAction: "Reset",
    resetSettingsToast: "Observational Memory settings reset.",
  },
  panel: {
    title: "Observational Memory",
    unknownProvider: "unknown",
    stateActive: "Active",
    statePassive: "Passive",
    stateDisabled: "Disabled",
    foldsBadge: "Folds: {{count}}",
    statActiveObs: "Active Obs",
    statReflections: "Reflections",
    statDropped: "Dropped",
    statDrift: "Unfolded Drift",
    statDriftValue: "+{{obs}}o / +{{ref}}r / -{{drops}}d",
    statBridge: "Hook Bridge",
    bridgeReady: "Ready",
    bridgeOff: "Off",

    clockObserver: "Observer Clock (unobserved tokens)",
    clockReflector: "Reflector Clock (raw tokens since reflection)",
    clockRollover: "Rollover / Compaction Clock",
    clockPool: "Active Observation Pool (target / full-fold max)",
    clockPoolTarget: "target {{target}}",

    workerObserver: "Observer Worker: ",
    workerReflector: "Reflector / Dropper: ",

    actionObserve: "Observe Now",
    actionReflect: "Reflect & Drop",
    actionRollover: "Roll Over Session",
    actionReset: "Reset Ledger",
    actionWorking: "Working...",

    modeFull: "Full Ledger",
    modeVisible: "Visible Fold",
    displayCards: "Cards",
    displayMarkdown: "Prompt Text",
    copySummary: "Copy Summary",
    copySuccess: "Copied Observational Memory summary.",
    copyError: "Failed to copy summary.",

    filterPlaceholder: "Filter reflections & observations by keyword or id...",
    reflectionsHeading: "Reflections ({{count}})",
    reflectionsEmpty: "No reflections recorded yet.",
    reflectionMeta: "[{{id}}] · supports {{supports}} obs · ~{{tokens}} tok",
    observationsHeading: "Observations ({{count}})",
    observationsEmpty:
      "No observations recorded yet. Observations appear automatically once unobserved tokens cross the Observer threshold, or when you click Observe Now.",
    observationMeta: "cov:{{coverage}} · src:{{sources}}",
    renderedEmpty: "No Observational Memory rendered yet.",
  },
  popover: {
    title: "Observational Memory",
    summaryLine: "{{obs}} obs · {{ref}} ref · {{drops}} dropped · {{folds}} folds",
    clockObserver: "Observer",
    clockRollover: "Rollover",
    workerLine: "Worker: {{target}}",
    loading: "Loading status...",
    btnObserve: "Observe",
    btnReflect: "Reflect",
    btnRollover: "Rollover",
    btnOpenPanel: "Open Panel",
  },
} as const;

export const omMessages = defineTranslations({
  resources: {
    en: enResources,
    zh: zhResources,
    "zh-CN": zhResources,
  },
});

function lookupStatic(
  bundle: Record<string, Record<string, string>>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const [ns, name] = key.split(".");
  const raw = (ns && name ? bundle[ns]?.[name] : undefined) ?? key;
  if (!params) return raw;
  return raw.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, k: string) =>
    params[k] !== undefined ? String(params[k]) : `{{${k}}}`,
  );
}

export type OmUiLanguage = "auto" | "zh-CN" | "en";

export function useOmTranslation(uiLanguage: OmUiLanguage = "auto") {
  const native = useTranslation(omMessages);

  const t = useCallback(
    (key: string, params?: Record<string, string | number>): string => {
      if (uiLanguage === "zh-CN") {
        return lookupStatic(
          zhResources as unknown as Record<string, Record<string, string>>,
          key,
          params,
        );
      }
      if (uiLanguage === "en") {
        return lookupStatic(
          enResources as unknown as Record<string, Record<string, string>>,
          key,
          params,
        );
      }
      // "auto": follow Paseo app locale via official plugin translation runtime.
      return (native.t as (k: string, opts?: Record<string, string | number>) => string)(
        key,
        params,
      );
    },
    [native, uiLanguage],
  );

  return {
    locale: uiLanguage === "auto" ? native.locale : uiLanguage,
    t,
  };
}

export function formatActionToast(
  t: (key: string, params?: Record<string, string | number>) => string,
  res: {
    message: string;
    actionCode?: string;
    actionParams?: Record<string, string | number>;
  },
): string {
  if (!res.actionCode) return res.message;
  const key = `actions.${res.actionCode}`;
  const translated = t(key, res.actionParams);
  return translated === key ? res.message : translated;
}
