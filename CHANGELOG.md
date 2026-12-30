# 更新日志 / Changelog

按 npm 发布顺序记录每个版本的用户可见变化。`0.2.x` 的 minor 跟随所适配的 DSH 线，patch 是本插件自己的发布计数；完整提交记录见 [GitHub commits](https://github.com/liuxing7954/paseo-dsh/commits/main)。

[中文 README](README.md) · [English README](README.en.md)

## v0.2.32（2026-12-30）

本版包含 PR #35 的 DSH 0.4 兼容性修复与插件管理兼容加固，覆盖 **0.2.x / 0.3.x / 0.4.x** 三条支持线。

### DSH 0.4 兼容与向下兼容（0.2.x / 0.3.x / 0.4.x）

- **对话回退（`rewind()`）**：优先使用 `sessionData.create` + `agents.createFromData(..., { mode: 'create', ... })` 创建回退后的会话数据；在缺少该 API 的旧运行时（0.2.x）上自动回退至 `agents.create`。
- **子代理 `prompt()` 回执校验**：校验 `receipt.messageId` 并返回明确的 `disposition`，不再静默吞掉无效或缺失回执。

### 插件版本兼容与锁互操作

- **`allow-version` 拒绝解析与双语指引**：解析 DSH 0.3/0.4 安装/更新因版本兼容被拒时的 `allow-version` 输出，在界面中展示中英双语本地化指引。
- **依赖声明预览（`inspectSpec`）**：展示包声明的 `engines.dsh` 与 `@deepseek-ai/dsh*` peer 依赖要求，安装前即可识别潜在不兼容。
- **启用前兼容预检（`setEnabled`）**：启用已安装插件时，按 DSH 0.4 规则与 `<profile>/compatibility.json` 中的精确豁免项执行零依赖、无 ES6 `class` 的 SemVer 兼容预检。
- **原子锁与活进程守卫**：`package.json.lock` 对齐 `.takeover-<sha256>` 原子接管协议，并尊重 `.plugin-manager/run.json` 活进程守卫，避免并发修改损坏 manifest 或误删活跃锁。

### 诊断工具

- **`paseo-dsh doctor` 支持 0.4.x**：将 `0.4.x` 纳入已验证支持线，并使用自然英文列举格式（`0.2.x, 0.3.x, and 0.4.x`）；对未验证版本线（如 `0.5.x`）继续告警。

### English Summary

> Copy from here into the GitHub Release for `v0.2.32`.

## paseo-dsh v0.2.32 (2026-12-30)

This release ships PR #35, restoring DSH 0.4 compatibility and hardening plugin management across **0.2.x, 0.3.x, and 0.4.x**.

### DSH 0.4 & Backward Compatibility (0.2.x / 0.3.x / 0.4.x)
- **`rewind()`**: uses `sessionData.create` + `agents.createFromData(..., { mode: 'create', ... })` when available, and automatically falls back to `agents.create` on older runtimes (0.2.x).
- **Sub-agent `prompt()` receipts**: validates `receipt.messageId` and returns an explicit `disposition`.

### Plugin Compatibility & Lock Interoperability
- **`allow-version` rejection guidance**: parses DSH 0.3/0.4 `allow-version` install/update rejections and displays localized bilingual guidance.
- **`inspectSpec` requirement preview**: surfaces declared `engines.dsh` and `@deepseek-ai/dsh*` peer requirements before installing.
- **`setEnabled` compatibility pre-check**: checks installed bundles against DSH 0.4 rules and exact exemptions in `<profile>/compatibility.json` using a zero-dependency, class-free SemVer evaluator.
- **Lock takeover & live-process guard**: aligns `package.json.lock` with the `.takeover-<sha256>` atomic takeover protocol and honors `.plugin-manager/run.json` live-process guards.

### Diagnostics
- **`paseo-dsh doctor`**: adds `0.4.x` to the verified lines with natural English list formatting (`0.2.x, 0.3.x, and 0.4.x`), while continuing to warn on unverified lines (such as `0.5.x`).

---

## v0.2.31（2026-12-28）

本版包含自 v0.2.30 以来全部 **16 个提交**的用户可见变化：子代理实时富卡片与独立详情面板、实验性主对话气泡与 GenUI 原生渲染、紧凑附件徽章与全屏图片灯箱、composer「对话 UI」快捷开关，以及移动端 Hermes 兼容性与权限/中断状态收口修复。

### 子代理富卡片与详情面板

- **实时富卡片**：时间线中的 `subagent` / `subagent_fork` / `workflow` 启动项默认渲染为实时富卡片，展示状态色 Bot 图标、任务标题、实时动作（最近工具调用或最新回复）、工具调用次数与耗时。
- **原地抽屉与独立面板**：点击卡片主体或「详情」在原地展开抽屉，查看子代理的思考过程、工具调用与回复（由 `timeline_text` 分块拼回）；点击「打开面板 ›」进入独立子代理面板，支持 **全部 / 运行中 / 失败** 筛选、按名称或任务搜索、查看完整对话与模型/思考档位展示。
- **续聊与跳转**：子代理面板与抽屉均支持一键跳转 Paseo 原生会话（「原生会话 ›」/「仍在原生会话中打开 ›」）继续对话或插话。
- **独立开关与作用域**：显示设置新增「子代理富卡片」开关（默认开启），独立于「时间线优化」总开关；仅接管 DSH 自己的子代理，不影响 Antigravity / Claude 的专属卡片。
- **存储层加固**：修复子代理 `timeline_rows` 排序字段（改按 `seq_start` 排序，原排序列不存在），并重构加固子代理 SQLite / transcript / store 层。

### 主对话聊天气泡与 GenUI 原生渲染（实验特性）

- 显示设置新增「**主对话助手气泡（测试）**」开关（**默认关闭**），关闭时立即恢复 Paseo 原生行。
- 开启后，用户提问渲染为右对齐「任务」气泡，助手回复渲染为左对齐「回复」气泡，气泡内完整保留 Markdown 排版。
- 气泡内直接桥接渲染 `paseo-plugin-genui` 的 ```` ```ui ```` / ```` ```app ```` 块：通过 React Fiber 动态发现宿主的 genui 桥接，并捕获最外层 `PluginInstallationProvider` 的路由 RPC，无需硬编码 Metro 模块 ID；未安装 genui 或渲染异常时退回源码文本显示。

### 紧凑附件徽章、全屏图片灯箱与文件预览

- **原生紧凑徽章**：用户任务气泡中的图片与文件附件改为原生风格紧凑徽章；多附件自动聚合成带叠放预览的汇总徽章（如「N 个附件 / N 张图片」），可一键展开或收起附件列表。
- **全屏图片灯箱**：点击图片打开全屏灯箱，支持双指捏合缩放、双击放大/还原、放大后 360° 平移、多图左右切换、加载失败后点击重试，并适配移动端顶部安全区。
- **文本文件预览**：点击文本文件支持在线预览，提供截断提示与二进制文件不可预览提示，支持一键复制内容。

### 输入框「对话 UI」快捷开关胶囊

- composer 底部新增「**对话 UI**」快捷胶囊（全部关闭时显示「对话 UI · 关」），无需进入设置页即可实时开关 **时间线优化**、**聊天气泡**、**子代理卡片**，也可从胶囊面板一键直达显示设置页。

### 移动端（Hermes）兼容性加固

- 客户端打包产物全面移除 ES6 `class` 语法（改用工厂函数闭包与 `Object.create(Component.prototype)` 原型错误边界），避免 Hermes 未经转译直接 `Function()` 解析时顶层抛错导致插件被静默丢弃或 iOS 运行期闪退。
- 新增硬门禁测试 `client-bundle-hermes.test.cjs`，强制检查客户端 bundle 不含 `class` 并验证可正常执行 `contribute()`。

### 权限卡片与中断 / 回放状态收口

- **权限卡片 ID 退役**：已处理的权限卡片 ID 立即退役，避免历史回放或状态刷新时重复弹出或卡片状态错位。
- **中断 / 回放自动收口**：会话中断（abort）或历史回放（replay）时自动收口未关闭的工具调用，时间线不再留下悬空的「运行中」行。

### English Summary

> Copy from here into the GitHub Release for `v0.2.31`.

## paseo-dsh v0.2.31 (2026-12-28)

This release covers all **16 commits since v0.2.30**: rich sub-agent cards with a dedicated detail panel, experimental main-chat bubbles with native Generative UI rendering, compact attachment chips with a full-screen lightbox, a composer "Chat UI" quick-toggle pill, mobile Hermes hardening, and permission/abort state cleanup.

### Rich Sub-agent Cards & Detail Panel
- `subagent`, `subagent_fork` and `workflow` launch items in the timeline now render by default as live rich cards with a status-tinted Bot icon, task title, current activity, tool call count, and elapsed time.
- Click the card body or **Details** to expand an inline drawer showing the child's reasoning, tool calls, and replies (reassembled from `timeline_text` chunks), or click **Open panel ›** to open a standalone sub-agent panel with **All / Running / Failed** filters, search by name or task, full conversation view, and model / thinking-effort display.
- Jump directly into the native Paseo session (**Native session ›** / **Open in session ›**) to continue or steer the child conversation.
- Controlled by a dedicated **Rich sub-agent cards** toggle in Display settings (on by default, independent of the timeline optimization master switch), scoped strictly to DSH sub-agents.
- Sub-agent storage hardening: `timeline_rows` now orders by `seq_start` (fixing a nonexistent sort column), and the sub-agent SQLite / transcript / store layers have been refactored and hardened.

### Main-Chat Bubbles & Native GenUI Rendering (Experimental)
- New **Main-chat assistant bubbles (beta)** toggle in Display settings (**off by default**); turning it off immediately restores native Paseo rows.
- When enabled, user prompts render as right-aligned task bubbles and assistant replies as left-aligned bubbles with full Markdown support.
- ```` ```ui ```` and ```` ```app ```` blocks from `paseo-plugin-genui` render natively inside bubbles via a bridge discovered dynamically through React Fiber and routed through the outermost `PluginInstallationProvider` RPC (no hardcoded Metro module IDs). Without `genui` installed, blocks gracefully fall back to source text.

### Compact Attachment Chips, Lightbox & File Preview
- Image and file attachments in user task bubbles use compact native-style chips. Multiple attachments aggregate into a stacked-preview summary chip that expands into a full list.
- Tapping an image opens a full-screen lightbox with pinch-to-zoom, double-tap zoom/reset, 360° panning when zoomed, previous/next navigation, tap-to-retry on load failure, and mobile top safe-area padding.
- Tapping a text file opens an online preview with truncation and binary-file hints and one-tap content copy.

### Composer "Chat UI" Quick-Toggle Pill
- A **Chat UI** pill in the composer lets you toggle **Timeline optimization**, **Chat bubbles**, and **Sub-agent cards** on the fly without opening settings, and links straight to Display settings.

### Mobile (Hermes) Compatibility Hardening
- Removed all ES6 `class` syntax from the client bundle (using factory closures and `Object.create(Component.prototype)` error boundaries) so Hermes can evaluate the bundle via `Function()` without silent plugin drop or iOS crashes.
- Added a `client-bundle-hermes.test.cjs` gate test enforcing a class-free client bundle that executes `contribute()` cleanly.

### Permission Card & Abort / Replay State Cleanup
- Settled permission card IDs are retired immediately, preventing duplicate popups or mismatched card state during replay or refresh.
- Session abort and history replay now automatically settle unclosed tool calls so no dangling "running" rows remain.

---

## 历史版本（0.2.0 – 0.2.30）

| 版本 | 日期 | 更新内容 |
| --- | --- | --- |
| 0.2.30 | 2026-12-24 | **统计行只在回合结束出一行汇总**：中间「说一句话接着调工具」的步骤不再各自挂一行统计；只有最后那段回答下面是唯一的回合汇总（轮/步、首字、tok/s、上下文、缓存命中，点开展开末步 Tokens、会话累计 Tokens、路由与工具明细），并贴齐回合页脚。被取消或失败、以及最后一条回答后面又冒出工具调用的回合不画悬空统计行。**速度与首字对齐 DSH Web 公式**：原来只按正文文字帧算解码时间，把思考与工具参数生成时间都切掉了，速度会虚高到上千；现在与 DSH Web 的 `sessionStats` 一致——首 token 取 `step/start` 后第一个非空文本/思考/工具参数 delta，解码窗口为「首 token → `assistant/message` 落库」，速度 = 各步输出 tokens 总和 ÷ 各步解码耗时总和，首字为各步平均 TTFT。 |
| 0.2.29 | 2026-12-24 | **预设开箱可用**：插件首次建好的 profile 现在自带预设注册表和一个 `standard` 预设，装完插件 composer 里就有 **Preset** 下拉。此前 profile 不挂注册表，下拉不会出现，装进来的第三方预设包只能一直等一个不存在的注册表。`standard` 不挂任何插件，默认会话的工具与人设和以前完全一致。**新预设自动出现**：之后安装的 bundle 所声明的预设会进入新会话的下拉；插件在启动后自行登记的预设会在一秒内出现在已打开的会话里，不用重开会话。已经手工配置过注册表的 profile 不受影响，profile 里的同名条目仍然优先；不想要预设也可以关掉（见「人设预设」一节）。`paseo-dsh doctor` 新增一项注册表状态检查。**子代理行统一样式**：子代理启动行此前被白名单交给宿主的原生工具徽章，字号是宿主基准字号；现在和所有工具行一样由插件绘制（Bot 图标 + 本地化「子代理 / Sub-agent」+ 描述），详情抽屉显示 prompt 与结果；只有需要 Markdown 的计划卡保留宿主渲染。**时间线优化开关与 provider 筛选**：显示设置页新增总开关（`enabled`，关闭后注销转换器并退回 Paseo 原生行）与生效范围（全部 agent / 指定 provider 多选）；指定列表为空时同样注销转换器退回原生行，选中部分 provider 时受限于 Paseo 插件 API（转换器拿不到 agent 或 provider），未选中的 provider 退回标准卡片样式。旧版 v5 配置自动迁移。 |
| 0.2.28 | 2026-12-15 | **支持 DSH 0.3.0**：DSH 0.3.0 换了底层框架（cordis 4.2），上一版装上去会话根本起不来。现在同一份插件同时适配 DSH 0.2.x 与 0.3.x：桥按运行时能力选择根上下文与工具查询方式；MCP 服务器带来的工具在 0.3 上照常出现，而且不会被同名的人设工具悄悄顶掉；「关闭子会话」在没有可用接口时直接说明关不掉，不再报成功。**体检更准**：版本检查改为判断「插件实际验证过的 DSH 线」，装 0.3.0 不再提示只适配 0.2.x。**测试**：桥的两组测试在非 Windows 上也能真正运行（原来一律跳过）。感谢 @maddie 在 #34 的完整适配，以及 @knightcn1983 在 #31 的早期排查与修复。 |
| 0.2.27 | 2026-12-11 | **声明模式权限等级**：为 `build`（`moderate` / `Shield`）与 `plan`（`planning` / `ShieldEllipsis`）补齐 `permissionTier` 与 `colorTier` 元数据，修复 Paseo ≥ 0.20.1 中 DSH `build` 通过 MCP 创建受控子 agent 被拒的问题；开发 SDK 升至 0.20.1。感谢 @fidelix 在 #32 / #33 的报告与修复。**目录缓存更耐并发修改**：`loadCatalog()` 按完整配置输入键控；遇到外部工具并发改写配置时自动重读一次，仍变化则不缓存返回而非整次失败；桥接层等待默认路由物化后再返回模型列表。**快捷入口与插件归属**：DSH Plugins 页与命令中心新增跳转到显示设置的入口；`stream-stats` 行使用实际注册的插件 ID 标记。 |
| 0.2.26 | 2026-11-17 | **空闲回收前先问 DSH**：声明 `session.can_stop_runtime`，Paseo 一小时后回收会话前会先问 DSH；后台 shell、运行中的子代理、schedule 定时提醒还在跑时回答“不能停”，Paseo 保留运行时；桥查询 DSH 自己的 `workspace/session-activity`，查不到就失败而不是误报“可以停”。感谢 @eerraa 在 #23 的复现与修复。**问题回答不再丢结构**：Paseo 的问题卡只返回一个逗号拼接字符串，插件现在按题目自己的选项标签做最长匹配，选项标签放进 `selected`、手输文本放进 `custom`；含逗号的选项不再被拆开，模型收到的答案与用户实际选择一致。感谢 @eerraa 在 #25 的复现与修复。 |
| 0.2.25 | 2026-11-17 | **行间距合并**：工具行和正在输出的思考行原来各有一个间距配置，现在合并成一个「行之间的额外间距」，默认 -8（宿主固定 16px 之上保留约 8px），流式思考行不再比完成行多出一截空白；旧设置自动迁移。**插件界面语言**：设置页新增「界面语言」，默认跟随 Paseo，可强制 English / 简体中文，切换立即生效。**修复**：iOS 数字键盘现在能为该间距输入负值。 |
| 0.2.24 | 2026-11-17 | **原生端启动不再被模块加载拖垮**：客户端不再 `import * as react-native`（以及 `@getpaseo/plugin/client` 的 namespace 导入）。Paseo 为 Hermes 把插件 interop 副本变成 eager，namespace 导入会在 bundle 顶层读取模块的全部导出；iOS release 包缺少其中部分模块，Metro 把加载错误当 fatal 上报，绕过插件的所有 try/catch，app 在插件加载约 1 秒后退出。改成具名导入后，bundle 只读取实际用到的导出。感谢 @eerraa 在 #21 的定位与设备 A/B。 |
| 0.2.23 | 2026-11-17 | **原生端图标不再依赖外部库**：侧边栏与时间线样式页的图标改由插件用纯 React Native View 绘制，不再赌宿主打包了 `react-native-svg` 或图标表里有对应 Lucide 名——这类失败发生在宿主绘制侧边栏时，插件自己的错误边界接不住，release 包会直接 abort。**最后一道兜底**：插件额外接管 JS fatal handler，只吞掉标识为本插件的致命错误并记录，其他错误照旧交给宿主。 |
| 0.2.22 | 2026-11-17 | **DSH Plugins 管理页**：Paseo 左侧栏新增入口，列出 `paseo-dsh` 所驱动 profile 的 bundle；可启停、安装 npm registry 上声明 `dsh.bundle` 的包、卸载、检查更新与更新。安装/卸载/更新走 `dsh plugin`，启停只改 `dsh.profile.bundles`，复用 profile 的 `package.json.lock`；改动对新会话生效，正在运行的会话保持原样。带 DSH Web/Desktop 客户端界面的 bundle 会标注，界面不会出现在 Paseo。需要 Paseo ≥ 0.16。<br>**Native 端不会再被插件拖垮**：iOS/Android 上的文案改由插件自带的双语 catalog 解析，不再调用宿主的翻译 hook；插件注册给宿主的标题在 native 上传已解析的字符串，侧边栏图标改内联 SVG。时间线行、统计行、设置页和 DSH 插件页都包了错误边界，插件里的渲染、注册和异步错误都在插件内部消化，不会再让 Paseo 闪退。 |
| [0.2.21](https://www.npmjs.com/package/paseo-dsh/v/0.2.21) | 2026-11-16 | **跟着应用语言走**：时间线行、思考行、详情抽屉、每回合统计行和时间线样式页现在自带英文与简体中文两套文案，用词看 Paseo 的应用语言（设置 → 通用 → 语言），不再对所有 provider 的会话强推中文，切换语言不用重载插件。**daemon 侧不再猜语言**：读图失败的文案改走 RPC 错误码、由 app 出词；daemon 必须自己写的那两句（坏掉的 preset 标记、切换 preset 失败）直接带中英两种。**没样式的条目补齐**：`todo_write` 与 `ask_user_question` 不再退回宿主的原样式，任务行显示完成数、展开是勾选清单，提问行显示问题本身；不认识的工具统一落到通用行（扳手图标 + 工具名），不会再出现裸条目。需要 Paseo ≥ 0.13.0（插件翻译 API）。 |
| [0.2.20](https://www.npmjs.com/package/paseo-dsh/v/0.2.20) | 2026-11-16 | **注入的 MCP 真的到位**：Paseo 注入的会话级 MCP 服务、系统提示与工具策略现在一路送到 DSH——桥在会话根上挂载、随会话释放，命名空间冲突与不支持的传输（legacy SSE）直接让打开失败，而不是静默少几个工具。<br>**思考档位不再被悄悄丢掉**：模型与档位改走 DSH 原生 `agent.model` API，初始选择在 `initialize` 就下发；live 切到模型没有声明的档位会明确报错并保留原选择，原来是不吭声地丢弃。<br>**精确预批准**：`toolPolicy` 里点名的工具免确认，但拒绝与取消仍然生效，白名单不会越过拒绝。<br>**打开即组合**：agent 在 `initialize` 就组合完成，组合失败（含 preset 抢占 MCP 命名空间）算作打开失败，不会再留一个半开的会话。 |
| [0.2.19](https://www.npmjs.com/package/paseo-dsh/v/0.2.19) | 2026-11-16 | **时间线更紧凑**：工具行与思考行收成单行样式，动词列对齐、图标统一单色，间距压到接近宿主的固定行距；程序标记与读取输出更易读。<br>**详情抽屉**：点开工具或思考详情弹出半屏底部抽屉，桌面端可直接在行内展开；抽屉里可复制内容、切全屏，命令输出超出高度时在块内滚动。<br>**输出更可控**：代码块可切换换行；工具输出里的图片就地预览，超过软上限时先询问再加载。<br>**可配置**：Settings → Plugins →「时间线样式」可调工具行间距、内边距、最小高度、图标间距与命令块高度，默认值即本版的紧凑样式。 |
| [0.2.18](https://www.npmjs.com/package/paseo-dsh/v/0.2.18) | 2026-11-12 | **对话 rewind**：用户消息旁出现回退按钮；DSH 侧按事件边界 fork 新会话，Paseo 重开截断后的历史，工作区文件不动；只支持 conversation，`files` / `both` 会明确失败。<br>**DSH 0.2.2 子代理**：bridge 转发 `parentSessionId` / `origin` / `cwd`，Paseo 把 DSH subagent 作为子会话显示，带 `toolCallId`、回合状态、timeline 与 todo 状态；权限标签改用 DSH 显示名，取消的子回合标为 `canceled`。<br>需要 Paseo 0.15.x 与 DSH `0.2.2-rc.1`（Node ≥ 24.9）。 |
| [0.2.17](https://www.npmjs.com/package/paseo-dsh/v/0.2.17) | 2026-10-30 | **统计行重新贴合页脚**：按页脚实际绘制的位置测量并贴齐，原生皮肤下「最新回合」和「被新回合顶下去」两种状态都稳定在约 4.5px 间距；字号统一为页脚同款 13px。量不到、找不到页脚或间距超出合理范围时退回宿主间距，native 不补偿；第三方主题的位置仍由主题自己控制。 |
| [0.2.16](https://www.npmjs.com/package/paseo-dsh/v/0.2.16) | 2026-10-28 | **统计行回到默认位置**：移除 0.2.15 里的自动贴靠、DOM 测量与设置页，只保留内容显示（轮/步、首字、tok/s、上下文、缓存命中，点开展开明细）。位置交还给 Paseo 和主题，不再随展开/收起或换主题移动。`0.2.15` 已标记 deprecated。 |
| [0.2.15](https://www.npmjs.com/package/paseo-dsh/v/0.2.15) | 2026-10-28 | **统计行贴合回合页脚**：统计行与「复制 / 模型 / 时间 / 耗时」页脚的间距在默认主题和主题插件下保持一致；回合完成时给最后一行打 `final`，web 端实测页脚的实际位置再贴齐，native 用常量回退。<br>**可配置**：Settings → Plugins →「回答统计行」可调间距（0–24px，默认 6）与字号（10–16px，默认 13）；未保存设置时行为与之前完全一致。<br>**字号与数字**：默认对齐页脚的 13px，数字等宽不跳动。 |
| [0.2.14](https://www.npmjs.com/package/paseo-dsh/v/0.2.14) | 2026-10-28 | **统计行更直观**：收起行里的会话总 tokens 换成上下文占用百分比（如 `上下文 77%`），精确的 `已用 / 上限` 仍在展开详情里；其余计数与缓存命中口径不变。 |
| [0.2.13](https://www.npmjs.com/package/paseo-dsh/v/0.2.13) | 2026-10-28 | **统计行信息升级**：收起时常驻 `N 轮 N 步 · 首字 · tok/s · 总 tokens · 缓存命中`，口径与 DSH Web 一致（总量 = 未缓存输入 + 缓存读取 + 缓存写入 + 输出；命中 = 缓存读取 ÷ 输入侧总量）；恢复会话时会从历史日志重新累计轮/步/tokens。点开仍是上下文、Tokens、路由、工具详情。 |
| [0.2.12](https://www.npmjs.com/package/paseo-dsh/v/0.2.12) | 2026-10-28 | **回答真流式**：改订阅 DSH 的 `agent/assistant-stream` 瞬时帧（文本 + 推理），边生成边显示，不再等整段生成完再回放；首字出现的时刻就是模型吐出第一个字的时刻。<br>**回答统计行**：回答下方显示 `首字 xxx · xx tok/s`，点开可看上下文占用、输入/缓存/输出 tokens、路由与思考档位、工具次数与耗时；速度用 DSH 自己的 chunk 时间戳计算，整段突发的异常值直接丢弃。 |
| [0.2.11](https://www.npmjs.com/package/paseo-dsh/v/0.2.11) | 2026-10-28 | **上下文用量**：输入框旁显示 `已用 / 上限`。bridge 新增 `paseo/usage`，占用取 DSH 的 `contextPressure`（无采样时用 `tokenMeter.measure()`），容量取当前路由的 `resolveModelInfo()`；会话打开/恢复、回合结束、切模型、压缩后刷新，恢复旧会话不用新回合就有数。<br>**回答逐字出现**：按 DSH 的 `data.stream` 分片重放文本，不再整段蹦出；`turn/end` 等到重放结束，打断/新消息/进程退出立即落地。<br>**安装兼容 Paseo 0.9–0.11**：去掉 `@getpaseo/protocol` 的 type-only 导入（改成插件内 `JsonValue`），旧版安装器不再因解析不到类型而失败。 |
| [0.2.10](https://www.npmjs.com/package/paseo-dsh/v/0.2.10) | 2026-10-27 | **附件不再拖垮会话**：`uploaded_file`、review、GitHub/forge 附件降级成文本引用（文件名 / 类型 / 大小 / 路径，或 title / url / body），模型仍能读到；内容块转换移进 `try`，单条消息失败不再升级成 `session.runtime_failed`。<br>**目录概览**：补 `OVERVIEW.md` 与包描述，paseo.sh 的插件页能正确介绍能力与限制。 |
| [0.2.9](https://www.npmjs.com/package/paseo-dsh/v/0.2.9) | 2026-10-17 | **模型选择器不再为空**：DSH 0.2.1 的 catalog 异步物化，而 Paseo 的 catalog 探测不走 `initialize`；现在先预热默认路由，再短暂轮询（约 3s），等模型注册完再返回。 |
| [0.2.8](https://www.npmjs.com/package/paseo-dsh/v/0.2.8) | 2026-10-17 | **修复 DSH 0.2.1 每回合失败**：0.2.1-rc 只注册 `provider` / `model` 两个提示词变量，persona 里的 `{{cwd}}` 会让整个回合报 `unknown prompt variable`；移除它，cwd 改由运行时上下文提供。 |
| [0.2.7](https://www.npmjs.com/package/paseo-dsh/v/0.2.7) | 2026-10-14 | **导入列表可区分了**：每行显示会话标题和首条真实用户消息预览；并发读取日志前缀，40 个会话也能在 1 秒内列完。 |
| [0.2.6](https://www.npmjs.com/package/paseo-dsh/v/0.2.6) | 2026-10-14 | **中文说明**：npm 包页与 paseo.cafe 插件页同时展示中英文描述。 |
| [0.2.5](https://www.npmjs.com/package/paseo-dsh/v/0.2.5) | 2026-10-14 | **重开会话回放历史**：bridge 新增 `paseo/sessions` / `paseo/history`，按 DSH session id 读取日志并回放真实用户回合与工具项。<br>**导入 DSH 原生会话**：声明 `session.list`，从 `~/.dsh/sessions` 列举并导入。 |
| [0.2.4](https://www.npmjs.com/package/paseo-dsh/v/0.2.4) | 2026-10-09 | **插件重载 / daemon 重启后可恢复会话**：补上 `session.persistence` handle（`plugin:` 前缀），并用 `ctx.get()` 访问未注入的 `sessions` 服务，修掉重开时的两个连续报错。 |
| [0.2.3](https://www.npmjs.com/package/paseo-dsh/v/0.2.3) | 2026-10-09 | **Preset 下拉**：profile 挂了 `agent-preset-registry` 时，composer 里可选人设 + 能力包；建会话时选、首回合后锁定。<br>**profile 更耐升级**：`package.json` / `cordis.yml` / `pnpm-workspace.yaml` 已存在时不再覆盖。 |
| [0.2.2](https://www.npmjs.com/package/paseo-dsh/v/0.2.2) | 2026-10-09 | **Permissions 下拉**：在 composer 里直接切 DSH 的沙箱预设（`read-only` / `workspace-write` / `danger-full-access`），等价于 `/permission <preset>`；bridge 新增 `paseo/permission`。 |
| [0.2.1](https://www.npmjs.com/package/paseo-dsh/v/0.2.1) | 2026-10-09 | **自带 CLI**：`npx paseo-dsh doctor` 只读检查 CLI / profile / bridge / 路由 / key；`npx paseo-dsh probe` 探测端点真实能力。装完不用 clone 就能自检和探模型。<br>安装走查补上完整的模型路由示例。 |
| [0.2.0](https://www.npmjs.com/package/paseo-dsh/v/0.2.0) | 2026-10-09 | **首个公开版本**：DSH 作为 Paseo 原生 provider（不是 ACP）；`ask_user_question` 原生提问卡片、Build / Plan 模式、按模型真实声明的思考档位、插话、图片端到端、`/` 命令与技能菜单；插件首载自举 DSH profile，`paseo plugin add npm:paseo-dsh` 一行安装。 |

> `0.1.x` 只在本地开发，未发布 npm；`0.0.0-stage` 是首次发布前的占位版本。
