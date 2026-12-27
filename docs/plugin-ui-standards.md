# Paseo Plugin UI Standards & Review Checklist

本规范约束 `plugins/` 与 `packages/plugin-kit/` 下所有客户端 UI（Web CSS 与 RNW 宿主原语），目标是用结构化工程约束消除视觉扁平、悬停变暗、控件拉伸、列表裁切、动效闪烁与滚动跳动等重复缺陷。

---

## 1. 三层表面层次（Popover / Sheet / Modal / Card）

所有浮层、抽屉、弹窗与复合卡片必须采用清晰的「三层表面结构」，禁止把标题、正文、操作按钮平铺在单一 `surface-1` 背景里：

| 层级 | 背景令牌 | 边界与定位 | 职责 |
|---|---|---|---|
| **Header（顶栏）** | `--paseo-surface-1` | `flex-shrink: 0` + `border-bottom: 1px solid var(--paseo-border)` | 标题、单行等宽元信息（`--paseo-fg-subtle`）、右侧紧凑切换控件与关闭按钮 |
| **Body（凹槽滚动区）** | `--paseo-surface-sidebar` 或 `--paseo-surface-0` | `flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain` | 承载可滚动内容；独立候选/记录块使用抬起的 `--paseo-surface-1` + `1px var(--paseo-border)` + `var(--paseo-shadow-sm)` + `inset 0 1px var(--paseo-top-edge)` |
| **Footer（底栏）** | `--paseo-surface-1` | `flex-shrink: 0` + `border-top: 1px solid var(--paseo-border)` | 左侧次级配置/状态，右侧唯一主 CTA |

额外约束：
- **零幽灵节点**：没有正文时不渲染空 `<Response />`、空容器或孤立分割线；列表为空时通过 `:empty { display: none }` 或显式空态处理。
- **单主按钮原则**：同一视图内只保留一个视觉权重最高的 Primary 动作。例如已有改写候选结果后，主 CTA 属于卡片内的 `Use draft`，底栏 `Regenerate` 降级为次级按钮。
- **弹窗退场过渡**：`<Modal>` 必须常驻挂载并由 `open={state}` 驱动显示，禁止写 `{cond && <Modal open ...>}`（静态门禁 `scripts/check-all.mjs` 会拦截），否则会切断宿主 `AdaptiveModalSheet` 的关闭退场动效。若弹窗依赖选中项对象，将「目标对象」与「开关布尔值」拆开保存，保证退场期间内容不闪空。

---

## 2. 悬停极性与宽条交互（Hover Polarity & Spotlight）

宿主 `--paseo-surface-hover` 派生自 `surface-1 × 1.11`，在全部暗色主题中都 **等于或暗于** `--paseo-surface-2`（在 `lumenTwilight` 中 `#2a2d37` 明显暗于 `#2d3142`）。

- **严禁把 `--paseo-surface-hover` 用于 `surface-2` 控件**：静息底色为 `--paseo-surface-2` 的按钮、Chip、排序头，悬停必须抬升到 `--paseo-surface-3` 并配 `--paseo-border-strong`（静态门禁 `scripts/check-all.mjs` 会拦截同选择器的 `surface-2 → surface-hover` 倒挂）。
- **`--paseo-surface-hover` 仅用于透明 / `surface-0` / `surface-1` 元素**（如 Ghost 按钮、IconButton、列表轻行、输入框）；高密度表格行使用 `color-mix(in srgb, var(--paseo-fg) 4%, transparent)` 保持低噪。
- **宽条 / 整卡禁止全表面突然亮起**：跨列整宽条或看板主题卡片 hover 时保持底色稳定，改用鼠标跟随局部径向微光（通过指针事件直接写 `--*-mx / --*-my` CSS 变量，零 React 重渲染，`220–260px` radial-gradient）+ 边框提亮 + 图标/箭头轻微位移。
- **同级状态亮度一致**：同一时间线/列表内，所有已完成条目（`Read` / `Write` / `Tool` / `Think`）保持同一静息 `surface-1` 亮度，**仅当前活跃/流式输出项（`data-active="true"`）携带高亮强调**。

---

## 3. `<Markdown>` 容器防裁切

Web 端 `react-native-enriched-markdown` 使用 `list-style-position: outside`，有序列表标号（`1. 2. 3.`、`10.`）绘制在 `<li>` 内容盒左侧；在等宽 UI 字体下更容易向左溢出。

- 宿主已按字号缩放 Web 端 `list.marginLeft`（`>= Math.max(24, Math.ceil(fontSize * 1.9))`）。
- 插件侧仍必须遵守：**严禁将 `<Markdown>` 直接裸放在 `padding-inline: 0` 的 `overflow: auto / hidden` 滚动容器中**。务必将其放入具备 `>= 12px–14px` 水平内边距的独立内容盒内，并确保容器带 `min-width: 0; overflow-wrap: anywhere;`。

---

## 4. 控件不拉伸与对齐契约

- **`<SegmentedControl>` / `<Tabs>` / `.paseo-seg` 默认内容宽度**：宿主已统一通过 `width: fit-content; max-width: 100%` 保证在 `flex-direction: column` 中不被 `align-items: stretch` 拉满全宽，同时在 `flex-direction: row; align-items: center` 工具栏中保持垂直居中。
- 仅在控件明确作为整张面板顶部全宽分页器时传 `fill`。
- 禁止在横向居中工具栏中给子控件硬写 `align-self: flex-start`，避免控件顶到上边缘破坏垂直对齐。

---

## 5. 展开/收起动效、滚动锚定与 Retina 防频闪

- **尊重宿主 `paseo:hold-row` 首帧锚定**：时间线卡片展开禁止使用 `grid-template-rows: 0fr -> 1fr`（首帧高度为 0 会让宿主滚动策略误判仍在底部并强行跳底）。展开必须在第 1 帧同步挂载真实布局高度，再用严格单调递增延迟（如前 16 项由慢到快、17+ 项封顶同一延迟）做纯 GPU 级联入场；收起采用视口封顶加速收起（`min(height, 68vh)`）或底部收起时的轻淡出 + `scrollIntoView`。
- **单一边框归属与禁止裁剪动画层**：外框由唯一外层容器绘制，内部分隔线写在展开体 `border-top`。禁止在包含 `transform` 动画子元素的圆角祖先上加 `overflow: hidden`（macOS Retina 屏会在动效起止时切换圆角 GPU 裁剪层导致 1px 边框频闪）。
- **低噪收起条**：长展开卡片底部提供贴底全宽、居中的轻量收起条（`^ 收起`），禁止在正文下方悬空放置高对比胶囊按钮；短列表（如 1–3 步）不与子卡片收起条双叠。

---

## 6. 发版与热重载前视觉复检清单

每次新增或改动插件客户端 UI，在 `npm run typecheck`、`npm test` 与 `node scripts/check-all.mjs` 通过后，按以下真实内容逐项复检：

1. **真实富文本**：含 `1. 2. 3.` 与 `10.` 有序列表、嵌套无序列表、长连续路径/标识符、代码块——确认左侧标号零裁切、无横向溢出。
2. **完整交互态**：检查默认态、hover（确认无变暗、无宽条闪白）、active、focus-visible（键盘聚焦有 ring、鼠标点击不留刺眼蓝框）、disabled（使用 disabled 令牌而非低 opacity）与已应用/完成态（如 `Applied` + `Undo`）。
3. **布局边界**：验证 1280px 宽屏与 375px 窄屏；确认无 `fill` 的 `<SegmentedControl>` 不拉伸、横向工具栏内控件垂直居中。
4. **动效与滚动**：确认 Modal/Popover 关闭有退场动画；时间线卡片展开不跳底、不频闪、新追加步骤有平滑入场。
5. **真实数据密度**：看板/列表卡片至少验证 0 项、1 项、3+ 项、长标题与多状态并发场景，无冗余重复字段。
