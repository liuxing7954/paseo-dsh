# DeepSeek Harness × Paseo（原生接入）

[中文](README.md) · [English](README.en.md)

把 [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) 作为 Paseo 的**一等公民 provider** 接进来：不 fork Paseo、不 fork DSH，全部走公开扩展点（Paseo 侧 direct provider 插件 + DSH 侧 profile bundle）。
这不是 ACP 接入——ACP 缺失的原生提问卡、计划模式、思考档位与权限开关，这里都是一等体验。

**一行安装：** `paseo plugin add npm:paseo-dsh` · [npm 包](https://www.npmjs.com/package/paseo-dsh) · [paseo.sh 目录](https://paseo.sh/plugins/liuxing7954/dsh-paseo) · [讨论帖](https://github.com/getpaseo/paseo/discussions/6375)

## 界面

**紧凑时间线、单轮汇总统计与 composer 控件**（点开看原图）：

![紧凑时间线、单轮汇总统计与 composer 控件](docs/assets/paseo-dsh-overview.png)

**聊天气泡、GenUI 原生块与输入框「对话 UI」快捷胶囊**（实验特性，默认关闭）：

![聊天气泡、GenUI 原生块与对话 UI 快捷胶囊](docs/assets/chat-bubbles-genui.png)

**子代理实时富卡片与详情面板**（原地抽屉 + 独立子代理面板）：

![子代理实时富卡片与详情面板](docs/assets/subagent-panel.png)

**多附件叠放徽章与全屏图片灯箱**：

![多附件叠放徽章与全屏图片灯箱](docs/assets/attachments-lightbox.png)

| 能力 | ACP 接入 | 本项目 |
| --- | --- | --- |
| `ask_user_question` 提问卡 | ❌ 模型看不到、无应答方 | ✅ 原生卡片，步进选择一次提交 |
| 计划模式 | ❌ 不承载 modes/plans | ✅ Build / Plan 开关，先展示再审批 |
| 思考强度 | ⚠️ 取决于模型 | ✅ 按模型**真实声明**的档位渲染 |
| 插话（steer） | — | ✅ 注入当前回合，不排到下一轮 |
| 图片（多模态） | ⚠️ 多数不承载 | ✅ 按路由模态投递（需声明图片输入） |
| 斜杠命令 / 技能 | ⚠️ 多为子集 | ✅ `/` 菜单列出 DSH 命令与技能 |
| 权限模式 | ❌ 无统一开关 | ✅ **Permissions** 下拉切沙箱预设 |
| 人设预设（Preset） | ❌ | ✅ 自带注册表与 `standard`，可扩展 |
| 会话恢复 / 导入 | ❌ 无历史 | ✅ 重开回放 + 导入 DSH 原生会话 |
| 对话 rewind | ❌ | ✅ 按边界 fork 回退，不动工作区文件 |
| DSH Plugins 页 | — | ✅ 侧边栏启停、安装、卸载、更新 bundle |
| 终止后续聊 | — | ✅ 只取消当前回合，会话保留 |

## 安装（推荐，一行）

```bash
paseo plugin add npm:paseo-dsh
```

> Paseo 会打印「Plugins are trusted, unsandboxed code...」安全提示，确认后安装。插件首次加载自动建好 DSH profile（`~/.dsh/profiles/paseo`）与内嵌 bridge，无需 clone 或 `install.sh`。更新用 `paseo plugin update` 后重启 daemon。

装完只差**填模型路由**，最简 3 步：

1. **模型路由**：用 `probe` 探测端点能力，把输出的 YAML **原样**填进 `~/.dsh/profiles/paseo/cordis.patch.yml`（已存在不覆盖），并补 `agent-default-model`：

   ```bash
   npx paseo-dsh probe --base-url https://your-gateway/v1 --api-key-env MY_GATEWAY_API_KEY --model your-model-id
   ```

   注意：网关拒绝 `developer` 角色需加 `compat.supportsDeveloperRole: false`；`off` 档位留空、`max` 显式列出；视觉模型声明 `defaultInput: [text, image]`。

2. **放 API key**：写进 `~/.dsh/.credentials.yaml`（**不要**写进任何会被提交的文件）：

   ```yaml
   version: 1
   refs:
     MY_GATEWAY_API_KEY: sk-xxxxxxxx
   ```

3. **自检并重启 daemon**：

   ```bash
   npx paseo-dsh doctor     # 只读检查 CLI / 版本 / profile / bridge / 路由 / key
   paseo daemon restart
   ```

全绿后在 Paseo 新建会话选 **DeepSeek Harness (native)**。
完整 YAML、权限模式放开、Preset 预设与离线安装见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)；完整走查与踩坑清单见 [docs/ADOPTION.md](docs/ADOPTION.md)。

## 🤖 复制这段给你的 AI Agent（推荐）

复制下面整段提示词给 Claude Code / Codex / Cursor 等能跑命令的 Agent（需读写 `~/.dsh/`、`~/.paseo/` 权限，建议先扫一眼内容）。

<details><summary>展开复制完整提示词</summary>

````text
你是一个部署助手，帮我把这台机器上的 Paseo 接上 DeepSeek Harness（DSH）。

仓库：https://github.com/liuxing7954/paseo-dsh
先完整读一遍 docs/ADOPTION.md 再动手。不要凭猜测改任何文件。

■ 第一步：检查前提
确认 dsh、paseo、node 都在 PATH 上，且 paseo 版本 >= 0.16.0。
缺任何一样就停下来告诉我，不要替我安装它们。

■ 第二步：确定用哪个模型
先看我已经有没有 DSH profile：ls ~/.dsh/profiles/
如果已有，读它的 cordis.patch.yml，【复用我已经配好的 provider】
（baseURL、apiKeyEnv、模型 id），不要让我重新输一遍。
如果确实没有，再问我这三件事：
  1. LLM 端点 baseURL 是什么
  2. API key 放在哪个环境变量里（或者我直接给你 key）
  3. 要用哪些模型 id
拿到 key 后写进 ~/.dsh/.credentials.yaml 的 refs 段。
不要把 key 写进任何会被提交的文件，也不要在终端回显它。

■ 第三步：探测模型能力（关键，不许跳过）
  npx paseo-dsh probe --base-url <端点> --api-key-env <变量名> --model <模型id>
它输出的 YAML 片段【原样采用】。它会顺便告诉你两个必须处理的坑：
  - 如果 developer 角色被拒 -> 配置里必须有 compat.supportsDeveloperRole: false
  - reasoningEfforts 里的 off 必须留空（不写值）
  - 如果探测出 max，必须显式写进配置
如果探测工具报错，把完整错误贴给我，不要自己编一个配置。

■ 第四步：安装
把 Paseo 会打印的那段「Plugins are trusted, unsandboxed code...」安全提示
【原文转述给我】，并明确问我是否继续。得到我同意之后再装：
  paseo plugin add npm:paseo-dsh
（插件首次加载会自己准备好 DSH profile，不需要跑任何脚本。）
装完重启 Paseo daemon。

■ 第五步：写配置
把第三步探测出的片段填进 ~/.dsh/profiles/paseo/cordis.patch.yml，
并补一段 agent-default-model 指向我选的主模型。
如果那个文件里已经有内容，只做补充，不要覆盖。

■ 第六步：验证（不许跳）
  npx paseo-dsh doctor
确认全绿（dsh/paseo 版本、profile、bridge、路由、key）。有问题就修，修完再跑一次。
然后重启 Paseo daemon。

■ 第七步：汇报
告诉我：
  - 需要重启什么（Paseo daemon）
  - 重启后我在 Paseo 里该选哪个 provider
  - 任何你没做到、或者不确定的地方

全程卡住就停下来问我。不要猜，不要跳过验证，不要为了让流程走完而伪造成功。
````

</details>

## 最新更新（v0.2.32）

- **DSH 0.4 兼容与向下兼容**：`rewind()` 优先走 `sessionData.create` + `agents.createFromData(..., { mode: 'create' })`，旧运行时（0.2.x）自动回退 `agents.create`；子代理 `prompt()` 校验 `receipt.messageId` 并返回明确 `disposition`。
- **插件版本兼容与锁互操作**：解析 DSH 0.3/0.4 `allow-version` 拒绝输出并展示双语指引；`inspectSpec` 展示 `engines.dsh` / `@deepseek-ai/dsh*` peer 要求；`setEnabled` 按 DSH 0.4 与 `<profile>/compatibility.json` 精确豁免预检；`package.json.lock` 对齐 `.takeover-<sha256>` 协议与 `.plugin-manager/run.json` 活进程守卫。
- **诊断工具**：`paseo-dsh doctor` 将 `0.4.x` 纳入已验证支持线（`0.2.x, 0.3.x, and 0.4.x`），对未验证版本线继续告警。

完整说明与历史版本见 [CHANGELOG.md](CHANGELOG.md)。

## 环境要求

- Paseo ≥ 0.16（需 direct provider 插件 API 与 native child session 事件）
- DSH 已安装且 `dsh` 在 PATH 上
- Node ≥ 18（探测工具使用内建 `fetch`）

## 文档导航

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — 模型路由 YAML、权限放开、Preset 预设、离线安装、原理与协议层自测
- [docs/ADOPTION.md](docs/ADOPTION.md) — 改造指南：改动点、配置方法与踩坑清单
- [docs/FIELD-NOTES.md](docs/FIELD-NOTES.md) — 25 个真实缺陷的症状 → 根因 → 修法
- [AGENTS.md](AGENTS.md) — 给 AI Agent 的说明（装它或改它都先读，Codex 等会自动读取）
- [CHANGELOG.md](CHANGELOG.md) — 完整更新日志与历史版本

## 联系

卡住了、发现文档写错、或用它接上了别的运行时，欢迎发邮件（比 issue 回得快）：
**jixy · [467677527@qq.com](mailto:467677527@qq.com)**

## 许可

MIT，见 [LICENSE](LICENSE)。

## 致谢

时间线里的工具类型图标、思考行的一行预览和逐字展开交互，参考了
[Better Paseo](https://github.com/RoundRedDot/better-paseo)（MIT，Copyright (c) 2026
ABorakati）。工具类型图标用 Paseo 宿主的 Lucide 图标集，shell 程序用黑白灰文字徽标，不是品牌彩色 SVG；这是一个参考交互和分类映射的精简实现，不是整个插件的 1:1 移植；Better Paseo 的完整 MIT 许可见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
