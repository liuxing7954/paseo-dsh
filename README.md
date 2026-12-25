# DeepSeek Harness × Paseo（原生接入）

[中文](README.md) · [English](README.en.md)

把 [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) 作为 Paseo 的**一等公民 provider**
接进来。不 fork Paseo、不 fork DSH，全部走公开扩展点：Paseo 侧是 direct provider 插件，
DSH 侧是一个 profile bundle。

> 这不是 ACP 接入。ACP 缺三样东西，而 Paseo 的原生 provider 协议恰好都有。

**一行安装：** `paseo plugin add npm:paseo-dsh` · npm 包
[npmjs.com/package/paseo-dsh](https://www.npmjs.com/package/paseo-dsh) · 装完只差
[填模型路由](#安装推荐一行)，详见下方。

## 界面

一次完整会话（点开看原图）：每一步思考和每个工具调用都逐条可展开，答案下方是这一轮的
首字延迟、上下文占用与缓存命中，composer 里是**模型 / 思考档位 / Build·Plan / 权限预设**。

![Paseo 里的 DSH 会话：思考行、命令与看图工具、单轮统计，以及 composer 的模型与思考档位](docs/assets/paseo-dsh-overview.png)

| 能力 | ACP 接入 | 本项目 |
| --- | --- | --- |
| `ask_user_question` 提问卡片 | ❌ 模型看不到该工具，也没有应答方 | ✅ Paseo 原生卡片，步进式选项，一次提交 |
| 计划模式 | ❌ ACP 不承载 modes/plans | ✅ 编辑器里的 Build / Plan 开关，计划先展示再审批 |
| 思考强度 | ⚠️ 取决于模型 | ✅ 按每个模型**真实声明**的档位渲染 |
| 插话（steer） | — | ✅ 注入当前回合，而不是排到下一个 |
| 图片（多模态） | ⚠️ 多数不承载 | ✅ 附件入库后按路由模态投递（需在 profile 声明图片模态） |
| 斜杠命令 / 技能 | ⚠️ 多为命令子集 | ✅ `/` 菜单列出 DSH 命令与 user-invocable 技能；命令在运行时执行，技能按 `/name` 注入 |
| 权限模式（沙箱） | ❌ 无统一开关 | ✅ composer 里的 **Permissions** 下拉，切换 DSH 的沙箱 + 审批预设 |
| 人设预设（Preset） | ❌ | ✅ 装好就有 **Preset** 下拉（默认带 registry 与 `standard` 预设）；之后装的 bundle 或插件登记的预设自动出现（建会话时选、首回合后锁定） |
| 会话恢复 / 导入 | ❌ 无历史、无法导入 | ✅ 重开按 Paseo 的 `history: replay` 回放历史；**导入** DSH 原生会话（`session.list`，从 `~/.dsh/sessions` 列举） |
| 对话 rewind | ❌ | ✅ 在用户消息上回退对话；DSH 用 fork 保留该消息之前的事件，不改动工作区文件 |
| DSH Plugins 页 | — | ✅ 侧边栏页面列出 profile 的 bundle；启停、安装 registry 上声明 `dsh.bundle` 的包、卸载、检查更新；改动对新会话生效 |
| 终止后续聊 | — | ✅ 只取消当前回合，会话保留 |

## 🤖 复制这段给你的 AI Agent（推荐）

把下面整段复制进 Claude Code / Codex / Cursor / 任何能执行命令的 Agent。它会读文档、
探测你的模型、装好一切，**你只需要最后重启一次 Paseo**。

> 它需要读写 `~/.dsh/` 和 `~/.paseo/`、执行 shell 命令。给它这些权限，但**先自己扫一眼
> 下面的内容**——它做的事和你想让它做的事应该是一致的。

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

## 安装（推荐，一行）

用 Paseo 自己的插件安装器：

```bash
paseo plugin add npm:paseo-dsh
paseo plugin ls          # 确认 dsh-paseo 已装
```

插件**首次加载会自己准备好 DSH profile**（`~/.dsh/profiles/paseo`）和内嵌的 stdio
bridge——不用 clone、不用跑脚本。更新同样只走 Paseo 这一条链路：npm 源用
`paseo plugin update`，Git 源用 `git pull`，然后重启 daemon，profile 会随插件一起更新。

装完之后还差**一步：填模型路由**（这一步因人而异，没法自动）。分两小步：

### a) 告诉 DSH 去哪个端点、用哪些模型

编辑 `~/.dsh/profiles/paseo/cordis.patch.yml`。插件已生成一份带注释的模板，
**文件已存在时绝不覆盖**。一个完整例子（把 `my-gateway` / 端点 / 模型 id 换成你自己的）：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      my-gateway:                       # 路由名，随便取，下面要一致
        displayName: My Gateway
        apiKeyEnv: MY_GATEWAY_API_KEY   # 指向 .credentials.yaml 里的键名（见 b）
        api: openai-completions
        baseURL: https://your-gateway/v1
        # 网关只认 system 角色、拒绝 developer 角色时必须加，否则每个回合 422
        compat:
          supportsDeveloperRole: false
        # 网关支持视觉才写；不写默认 [text]，图片会被换成占位文本
        defaultInput: [text, image]
        models:
          - id: your-model-id           # 端点上的模型 id
            name: your-model-id
            reasoningEfforts:           # 支持推理才写；不支持写 false
              off:                      # 留空 = 不发参数（多数网关拒绝字面量 "off"）
              low: low
              medium: medium
              high: high
              max: max                  # max/xhigh 必须显式列出，缺键=不支持
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: my-gateway
    model: your-model-id
```

### b) 放 API key

写进 `~/.dsh/.credentials.yaml`（**不要**写进任何会被提交的文件）：

```yaml
version: 1
refs:
  MY_GATEWAY_API_KEY: sk-xxxxxxxx
```

### c) 自检 + 重启

```bash
npx paseo-dsh doctor
```

它会检查 `dsh`/`paseo` 版本、profile 是否就绪、bridge 是否落地、路由是否填好、
`apiKeyEnv` 对应的 key 是否存在——缺什么直接告诉你（只读，不改任何东西）。全绿后
**重启 Paseo daemon**（`paseo daemon restart`），在 Paseo 里新建会话时选
**DeepSeek Harness (native)** 这个 provider。

> **不确定端点支不支持推理 / thinking 档位 / vision？** 用同一个 CLI 探测你的端点，
> 它会直接打过去、把上面 a) 那段填好吐给你（同样不需要 clone）：
>
> ```bash
> npx paseo-dsh probe \
>   --base-url https://your-gateway/v1 \
>   --api-key-env MY_GATEWAY_API_KEY \
>   --model your-model-id
> ```
>
> 两个最容易卡住的点它会替你确认：网关拒绝 `developer` 角色 → 要加
> `compat.supportsDeveloperRole: false`；`off` 档位必须留空。

**完整走查与踩坑清单见 [docs/ADOPTION.md](docs/ADOPTION.md)。**

相关地址：npm 包 <https://www.npmjs.com/package/paseo-dsh> · Paseo 社区目录
<https://paseo.sh/plugins/liuxing7954/dsh-paseo> · 讨论帖
<https://github.com/getpaseo/paseo/discussions/6375>

## 本地开发 / 离线安装

改本仓库代码时，用 `install.sh` 把 checkout 作为**目录源**接入：它会建好 profile、
把 `dsh-bridge` 链进 profile，并替你注册插件。之后 `git pull` + 重启 daemon 即生效。

```bash
git clone https://github.com/liuxing7954/paseo-dsh && cd paseo-dsh
./install.sh --check     # 先看前提条件，不做改动
./install.sh             # 创建 profile + 链接 bridge + 注册插件
```

> 开发时改了 `dsh-bridge/`，记得跑 `node paseo-plugin/scripts/generate-bridge-assets.mjs`
> 重新内嵌 bridge（`npm publish` 也会自动跑），否则插件自举用的还是旧桥。

安装脚本不会覆盖你已有的模型配置，动到的每个文件都会先备份。

## 组成

```
paseo-dsh/
├── dsh-bridge/          # DSH 侧：stdio 桥接 bundle
│   ├── lib/index.js     #   插件入口：命令行、stdin 生命周期、提问桥接
│   ├── lib/transport.js #   自带 JSON-RPC 行传输（支持 server→client 请求）
│   ├── lib/server.js    #   会话/计划/思考档位/catalog 的实现
│   └── cordis.patch.yml #   bundle 补丁：往 dsh-base 上挂桥接与提问工具
├── paseo-plugin/        # Paseo 侧：provider 插件（direct provider 实现；npm 包 paseo-dsh）
│   ├── index.server.ts  #   registerProvider() + 首次加载时自举 DSH profile
│   ├── server/
│   │   ├── provider.ts  #   连接、catalog、会话生命周期、权限卡片
│   │   ├── session.ts   #   单会话：提问→卡片、计划、思考档位、用量
│   │   ├── dsh-process.ts # 一个会话一个 dsh 子进程
│   │   ├── timeline.ts  #   DSH 会话事件 → Paseo 时间线
│   │   ├── bootstrap.ts #   自举：写 profile 文件 + 把内嵌 bridge 落盘
│   │   └── bridge-assets.ts # 生成物：bridge 的 base64 内嵌副本
│   ├── lib/             #   doctor（自检）/ probe（能力探测）
│   └── bin/paseo-dsh.mjs#   npx paseo-dsh {doctor|probe}
├── tools/               # 探测工具的瘦启动器（实现在 paseo-plugin/lib 里）
├── templates/           # profile 配置模板（含必踩的坑的注释）
├── harness/             # 独立探针，不依赖 Paseo 即可验证桥接与插件
└── docs/                # 改造指南 + 实战缺陷记录
```

## 工作原理

```
模型调用 ask_user_question
   └─ dsh-tool-ask-user → ctx.userQuestions.ask()
        └─ dsh-bridge: ctx.on('user-questions/request')
             └─ transport.request('paseo/question')   ← server→client 请求
                  └─ paseo-plugin: session.permission (kind: 'question', input.questions[])
                       └─ Paseo 渲染一张卡片，步进式选完所有问题，一次提交
                  ← 返回 { behavior:'allow', updatedInput:{ answers: { <header>: "B" } } }
             ← 返回 { answers:[{id, selected:['canary']}] }
        ← 工具返回，模型继续
```

关键点：**DSH 官方两个自动化协议都没有「服务端主动问客户端」这条通道**——ACP 明确不
承载 elicitation，SDK 协议里传输层支持但服务端从不发送。所以桥接自带了传输层，
把这个能力补上。

每个 Paseo 会话对应一个独立的 `dsh --profile <name>` 子进程，通过 stdio 上的换行分隔
JSON-RPC 通信。会话之间进程隔离，一个崩了不会拖垮 daemon。

## 自测 / 本地验证（不需要 Paseo）

**先跑随包 CLI 自检**（只读，不改任何东西）：

```bash
npx paseo-dsh doctor          # 安装完整性：CLI/版本/profile/bridge/路由/key
npx paseo-dsh probe --base-url <端点> --api-key-env <变量名> --model <模型id>   # 端点能力
```

**再对协议层做断言**（界面不可信，事件流才可信）：

```bash
node harness/catalog.mjs      # 列出 provider / 模型 / 每个模型真实支持的思考档位
node harness/probe.mjs        # 端到端跑一轮提问往返
node harness/route-test.mjs   # 逐个路由测试可用性

# 插件层检查（断言事件形状，不看界面）
cd paseo-plugin
npx tsc --noEmit false --outDir .dbg --declaration false \
  --module commonjs --moduleResolution node
echo '{"type":"commonjs"}' > .dbg/package.json
cp ../harness/plugin-check.cjs .dbg/ && cd .dbg && node plugin-check.cjs
rm -rf ../.dbg
```

`plugin-check.cjs` 覆盖三件**曾经静默出错**的事：用量事件有没有真数字、非文本内容块
有没有被悄悄丢掉、未知输入是报失败还是谎报成功。这三类 bug 在界面上看不出来——
不报错，只是悄悄不对。

验证方法本身也值得一读——界面会乐观显示、会缓存、会骗你，所以断言要打在协议层。
[ADOPTION.md 第 5 节](docs/ADOPTION.md) 讲了具体做法，包括一些反直觉的坑
（比如 `waitFor` 会匹配到陈旧事件，导致误判）。

## 环境要求

- Paseo ≥ 0.16（需要 direct provider 插件 API 与 native child session 事件）
- DSH 已安装且 `dsh` 在 PATH 上
- Node ≥ 18（探测工具用了内建 `fetch`）

## 权限模式（放开沙箱）

DSH 默认是 **`workspace-write`**：只能改会话工作目录内的文件，越界操作要审批。会话建好后，
Paseo composer 里有一个 **Permissions** 下拉，可随时切换预设（等价于 `/permission <preset>`）：

- `read-only` —— 只读，任何改动都问
- `workspace-write` —— 可改工作区（默认）
- `danger-full-access` —— 不限目录、不审批（**完全放权**，谨慎）

想让**所有新会话默认就完全访问**，在你的 profile `~/.dsh/profiles/paseo/cordis.patch.yml`
里加这两段（与模型路由并存）：

```yaml
- id: sandbox-policy
  config:
    mode: danger-full-access
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: never
```

改回默认就把 `mode` 设回 `workspace-write`、`policy` 设回 `ask`。改完重启 daemon。

## 人设预设（Preset）

DSH 的 agent preset 能把"人设 + 一套能力"打包成一个选项。插件自带的 bridge 默认就挂好了
预设注册表（`agent-preset-registry`）和一个 **`standard`** 预设，所以装完插件，composer 里就有
**Preset** 下拉，不需要再手工配置。

语义和 DSH 一致：**建会话时选，首个回合后锁定**（之后再改会被拒绝并弹回）。

- `standard` 不额外挂任何插件：宿主层的全部工具和 `system-prompt` 的人设原样生效，
  默认会话的行为与没有预设时完全相同。
- 之后装进 profile 的 bundle（DSH Plugins 页安装，或写进 `package.json` 的 `dsh.profile.bundles`）
  只要 insert 一条 `@deepseek-ai/dsh-agent-preset` 行，新会话的 Preset 下拉就会多出这一项。
- 插件在进程启动后自己调用 `agentPresets.register()` 登记的预设，会在登记后的一秒内
  出现在**当前已打开会话**的下拉里，不用重开会话。

想自己加一个预设，在 profile 的 `cordis.patch.yml` 里 insert 一行（这是 DSH 官方的做法）：

```yaml
- insert:
    - id: preset-my-assistant
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: my-assistant        # 会话头里记录的预设 id，同名重复会登记失败
        name: My Assistant      # 可选：下拉里显示的名字
        description: 一句话说明   # 可选
        order: 2                # 可选：下拉排序
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a helpful assistant.
              # 注意：DSH 0.2.1 起只注册 provider/model 变量，{{cwd}} 会导致每回合失败
```

> 想让某个人设自带额外工具（例如挂一个领域工具插件），把它加进对应 preset 的 `plugins:` 即可——
> 插件对 preset 是"加法"：host 层的工具照常可用，preset 只负责人设与增量能力。
> 挂了 `dsh-persona` 的预设会**替换**掉宿主 `system-prompt` 的人设前缀与后缀（不是叠加），
> 所以只给需要换人设的预设挂它；`standard` 刻意不挂，就是为了保持默认行为不变。

> 换默认预设：给注册表写 `selectedDefault`。改 bridge 自带的两行也用同样的方式——
> profile 的 `cordis.patch.yml` 排在 bundle 之后，按 `id` 命中的条目会覆盖 bundle 里的那一行：

```yaml
- id: agent-preset-registry
  config:
    default: standard
    selectedDefault: my-assistant
```

> 不想要预设功能：把两行都关掉（只关注册表的话，`preset-standard` 会一直等它，DSH 每次启动
> 都会提示有一条条目未激活）：

```yaml
- id: agent-preset-registry
  disabled: true
- id: preset-standard
  disabled: true
```

`npx paseo-dsh doctor` 会报告注册表当前是开、是关，还是 bridge 版本太旧尚未带上它。

## 版本策略

插件的 `major.minor` **跟随它所适配的 DSH 线**：`0.2.x` 的插件对应 DSH `0.2.x`，
patch 位是插件自己的发布计数。

本次改动把这条对应关系放宽为：**同一份插件同时适配 DSH `0.2.x` 与 `0.3.x`**。
DSH `0.3.0` 换了底层框架（cordis 4.2），桥在运行时按能力分别处理两代，发布后装最新版本即可，
不必因为 daemon 上的 `dsh` 换线而换插件。

## 更新日志

按 npm 发布顺序记录每个 patch 的**用户可见变化**。`0.2.x` 的 minor 跟随它所适配的 DSH 线，
patch 是本插件自己的发布计数；完整提交记录见
[commits](https://github.com/liuxing7954/paseo-dsh/commits/main)。

| 版本 | 日期 | 更新内容 |
| --- | --- | --- |
| 0.2.31 | 2026-12-24 | **子代理富卡片**：时间线里的 `subagent` / `subagent_fork` / `workflow` 启动项默认渲染成实时富卡片——带状态色 Bot 图标、标题、实时动作（最近工具调用或最新回复）、工具次数与耗时；点击卡片主体或「展开详情」在原地展开抽屉看子代理的思考、工具调用和回复（数据从 `timeline_text` 分块拼回），点击「打开 ›」直接跳到 Paseo 原生 `paseo/subagent` 会话面板续聊。卡片独立于「时间线优化」总开关（显示设置里新增「子代理富卡片」开关，默认开启），只接管 DSH 自己的子代理，不抢 Antigravity / Claude 的专属卡片。 |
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

## 相关文档

- [docs/ADOPTION.md](docs/ADOPTION.md) — 改造指南：改动点、配置方法、踩坑清单
- [docs/FIELD-NOTES.md](docs/FIELD-NOTES.md) — 25 个真实缺陷的症状 → 根因 → 修法
- [AGENTS.md](AGENTS.md) — 给 AI Agent 的说明（Codex 等会自动读取）。不管你是被叫来
  装它、还是被叫来改它，先看这个

## 联系

用的时候卡住了、发现文档写错了、或者你用它接上了别的运行时——都欢迎直接发邮件：

**jixy · [467677527@qq.com](mailto:467677527@qq.com)**

提 issue 也行，但邮件我回得更快。

## 许可

MIT，见 [LICENSE](LICENSE)。

## 致谢

时间线里的工具类型图标、思考行的一行预览和逐字展开交互，参考了
[Better Paseo](https://github.com/RoundRedDot/better-paseo)（MIT，Copyright (c) 2026
ABorakati）。工具类型图标用 Paseo 宿主的 Lucide 图标集，shell 程序用黑白灰文字徽标，不是品牌彩色 SVG；这是一个参考交互和分类映射的精简实现，不是整个插件的 1:1 移植；Better Paseo 的完整 MIT 许可见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
