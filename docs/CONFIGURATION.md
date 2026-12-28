# 进阶配置与开发者指南 / Configuration & Development

[← 返回 README](../README.md) · [改造指南 ADOPTION.md](ADOPTION.md) · [实战缺陷记录 FIELD-NOTES.md](FIELD-NOTES.md)

本文承接 README 中下沉的进阶配置与开发者内容：模型路由、权限模式、人设预设（Preset）、
本地离线安装、仓库结构、桥接原理、协议层自测与版本策略。所有路径中的 `~` 均指当前用户主目录。

---

## 1. 模型路由配置（Model Route）

插件首次加载会自己准备好 DSH profile（`~/.dsh/profiles/paseo`）和内嵌的 stdio bridge。
编辑 `~/.dsh/profiles/paseo/cordis.patch.yml`：插件已生成一份带注释的模板，**文件已存在时绝不覆盖**。

一个完整例子（把 `my-gateway` / 端点 / 模型 id 换成你自己的）：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      my-gateway:                       # 路由名，随便取，下面要一致
        displayName: My Gateway
        apiKeyEnv: MY_GATEWAY_API_KEY   # 指向 .credentials.yaml 里的键名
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

关键细节：

- **`compat.supportsDeveloperRole: false`**：部分 OpenAI 兼容网关只接受 `system` 角色、拒绝
  `developer` 角色；不加这一项每个回合都会报 422。
- **`defaultInput`**：不写默认是 `[text]`。只有端点真的支持视觉才写 `[text, image]`，
  否则图片会被降级成占位文本。
- **`reasoningEfforts`**：模型不支持推理时写 `false`；支持时按需列出档位。
  - `off:` 必须留空（无值），含义是不向端点发送推理参数；多数网关会拒绝字面量 `"off"`。
  - `max` / `xhigh` 档位必须显式写出来，**缺键代表该模型不支持这一档**，界面就不会渲染它。

### 用 `probe` 自动探测端点能力

不确定端点是否支持推理、思考档位或视觉？不用手猜，直接探测：

```bash
npx paseo-dsh probe \
  --base-url https://your-gateway/v1 \
  --api-key-env MY_GATEWAY_API_KEY \
  --model your-model-id
```

它会真实请求端点并吐出可直接粘贴的 YAML 片段，同时告诉你两个最容易卡住的坑：
是否需要 `compat.supportsDeveloperRole: false`，以及 `off` 档位留空、`max` 显式声明。
**探测出的 YAML 原样采用，不要自己编配置。**

### 存放 API key 与自检

把 key 写进 `~/.dsh/.credentials.yaml`（**不要**写进任何会被提交的文件）：

```yaml
version: 1
refs:
  MY_GATEWAY_API_KEY: sk-xxxxxxxx
```

然后运行只读自检（不改任何文件）并重启 daemon：

```bash
npx paseo-dsh doctor
paseo daemon restart
```

`doctor` 会检查 `dsh`/`paseo` 版本、profile 是否就绪、bridge 是否落地、路由是否填好、
`apiKeyEnv` 对应的 key 是否存在，以及预设注册表当前状态。全绿后在 Paseo 新建会话时选
**DeepSeek Harness (native)**。完整走查与踩坑清单见 [ADOPTION.md](ADOPTION.md)。

---

## 2. 权限模式（Sandbox / Approval）

DSH 默认是 **`workspace-write`**：只能改会话工作目录内的文件，越界操作要审批。会话建好后，
Paseo composer 里有一个 **Permissions** 下拉，可随时切换预设（等价于 `/permission <preset>`）：

- `read-only` —— 只读，任何改动都问
- `workspace-write` —— 可改工作区（默认）
- `danger-full-access` —— 不限目录、不审批（**完全放权**，谨慎）

想让**所有新会话默认就完全访问**，在 `~/.dsh/profiles/paseo/cordis.patch.yml` 里加这两段
（与模型路由并存）：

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

---

## 3. 人设预设（Preset）

DSH 的 agent preset 把「人设 + 一套能力」打包成一个选项。插件自带的 bridge 默认挂好了
预设注册表（`agent-preset-registry`）和一个 **`standard`** 预设，装完插件 composer 里就有
**Preset** 下拉，无需手工配置。

语义与 DSH 一致：**建会话时选，首个回合后锁定**（之后再改会被拒绝并弹回）。

- `standard` 不额外挂任何插件：宿主层的全部工具和 `system-prompt` 的人设原样生效，
  默认会话行为与没有预设时完全相同。
- 之后装进 profile 的 bundle（DSH Plugins 页安装，或写进 `package.json` 的 `dsh.profile.bundles`）
  只要 insert 一条 `@deepseek-ai/dsh-agent-preset` 行，新会话的 Preset 下拉就会多出这一项。
- 插件在进程启动后自行调用 `agentPresets.register()` 登记的预设，会在登记后一秒内出现在
  **当前已打开会话**的下拉里，不用重开会话。
- 已经手工配置过注册表的 profile 不受影响，profile 里的同名条目优先于 bundle 自带行。

### 自定义预设

在 profile 的 `cordis.patch.yml` 里 insert 一行（DSH 官方做法）：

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

> 想让预设自带额外工具（例如领域工具插件），把它加进对应 preset 的 `plugins:` 即可。
> 插件对 preset 是「加法」：host 层工具照常可用，preset 只负责人设与增量能力。
> 挂了 `dsh-persona` 的预设会**替换**掉宿主 `system-prompt` 的人设前缀与后缀（不是叠加），
> 所以只给需要换人设的预设挂它；`standard` 刻意不挂，以保持默认行为不变。

### 换默认预设 / 关闭预设注册表

换默认预设：给注册表写 `selectedDefault`。profile 的 `cordis.patch.yml` 排在 bundle 之后，
按 `id` 命中的条目会覆盖 bundle 里的那一行：

```yaml
- id: agent-preset-registry
  config:
    default: standard
    selectedDefault: my-assistant
```

不想要预设功能：把两行都关掉（只关注册表的话，`preset-standard` 会一直等它，DSH 每次启动
都会提示有一条条目未激活）：

```yaml
- id: agent-preset-registry
  disabled: true
- id: preset-standard
  disabled: true
```

`npx paseo-dsh doctor` 会报告注册表当前是开、是关，还是 bridge 版本太旧尚未带上它。

---

## 4. 本地开发 / 离线安装

改本仓库代码时，用 `install.sh` 把 checkout 作为**目录源**接入：它会建好 profile、
把 `dsh-bridge` 链进 profile，并替你注册插件。之后 `git pull` + 重启 daemon 即生效。

```bash
git clone https://github.com/liuxing7954/paseo-dsh && cd paseo-dsh
./install.sh --check     # 先看前提条件，不做改动
./install.sh             # 创建 profile + 链接 bridge + 注册插件
```

- 安装脚本不会覆盖你已有的模型配置，动到的每个文件都会先备份。
- 改了 `dsh-bridge/` 后必须重新生成内嵌桥（`paseo-plugin/server/bridge-assets.ts` 是桥的
  base64 内嵌副本，供插件自举 profile 用，Paseo 安装插件时不跑脚本）：

```bash
node paseo-plugin/scripts/generate-bridge-assets.mjs
```

  `npm publish` 的 `prepack` 也会自动执行它。生成后记得提交该产物。

---

## 5. 仓库组成

```
paseo-dsh/
├── dsh-bridge/          # DSH 侧：stdio 桥接 bundle
│   ├── lib/index.js     #   插件入口：命令行、stdin 生命周期、提问桥接
│   ├── lib/transport.js #   自带 JSON-RPC 行传输（支持 server→client 请求）
│   ├── lib/server.js    #   会话/计划/思考档位/catalog 的实现
│   └── cordis.patch.yml #   bundle 补丁：往 dsh-base 上挂桥接与提问工具
├── paseo-plugin/        # Paseo 侧：provider 插件（direct provider 实现；npm 包 paseo-dsh）
│   ├── index.server.ts  #   registerProvider() + 首次加载时自举 DSH profile
│   ├── index.client.tsx #   客户端入口：时间线、卡片、面板、气泡与设置页注册
│   ├── client/          #   客户端 UI：紧凑时间线、子代理卡片/面板、聊天气泡、GenUI 桥接等
│   ├── server/
│   │   ├── provider.ts  #   连接、catalog、会话生命周期、权限卡片
│   │   ├── session.ts   #   单会话：提问→卡片、计划、思考档位、用量
│   │   ├── dsh-process.ts # 一个会话一个 dsh 子进程
│   │   ├── timeline.ts  #   DSH 会话事件 → Paseo 时间线
│   │   ├── bootstrap.ts #   自举：写 profile 文件 + 把内嵌 bridge 落盘
│   │   └── bridge-assets.ts # 生成物：bridge 的 base64 内嵌副本
│   ├── lib/             #   doctor（自检）/ probe（能力探测）
│   ├── scripts/         #   generate-bridge-assets.mjs / check-locales.mjs
│   ├── test/            #   插件单元与协议测试（含 client-bundle-hermes 门禁）
│   └── bin/paseo-dsh.mjs#   npx paseo-dsh {doctor|probe}
├── tools/               # 探测工具的瘦启动器（实现在 paseo-plugin/lib 里）
├── templates/           # profile 配置模板（含必踩的坑的注释）
├── harness/             # 独立探针，不依赖 Paseo 即可验证桥接与插件
└── docs/                # 配置说明 + 改造指南 + 实战缺陷记录
```

客户端代码还有一条硬规矩：**严禁 ES6 `class` 语法**（Paseo 手机端 Hermes 直接 `Function()`
执行 `clientBundle` 不经过 Metro 转译），详见 [AGENTS.md](../AGENTS.md)。

---

## 6. 工作原理：`ask_user_question` 桥接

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
JSON-RPC 通信。会话之间进程隔离，一个崩了不会拖垮 daemon。取消操作只取消当前回合，
不会杀掉进程或报废会话。

---

## 7. 自测与协议层验证

**先跑随包 CLI 自检**（只读，不改任何东西）：

```bash
npx paseo-dsh doctor          # 安装完整性：CLI/版本/profile/bridge/路由/key/预设注册表
npx paseo-dsh probe --base-url <端点> --api-key-env <变量名> --model <模型id>   # 端点能力
```

**再对协议层做断言**（界面会乐观显示、会缓存，事件流才可信）：

```bash
node harness/catalog.mjs      # 列出 provider / 模型 / 每个模型真实支持的思考档位
node harness/probe.mjs        # 端到端跑一轮提问往返
node harness/route-test.mjs   # 逐个路由测试可用性

# 插件层检查（断言事件形状，不看界面；插件是 TS，先编成 CJS 再 require）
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

**类型、双语与客户端 Hermes 门禁**（在仓库根目录执行）：

```bash
cd paseo-plugin && npx tsc --noEmit
node paseo-plugin/scripts/check-locales.mjs   # 或 cd paseo-plugin && node scripts/check-locales.mjs
node --test paseo-plugin/test/client-bundle-hermes.test.cjs
```

> 一个反直觉的坑：`waitFor` 式的等待会匹配到上一条陈旧事件。换阶段时清空事件数组，
> 或按 `turnId` 过滤——曾因匹配到被取消那一回合的事件，误判成「取消后对话无法继续」。
> 详见 [ADOPTION.md 第 5 节](ADOPTION.md) 与 [FIELD-NOTES.md](FIELD-NOTES.md)。

---

## 8. 版本策略

插件的 `major.minor` 原本**跟随它所适配的 DSH 线**：`0.2.x` 的插件对应 DSH `0.2.x`，
patch 位是插件自己的发布计数。

自 0.2.28 起这条关系放宽为：**同一份插件同时适配 DSH `0.2.x` 与 `0.3.x`**。
DSH `0.3.0` 换了底层框架（cordis 4.2），桥在运行时按能力分别处理两代（根上下文、
工具查询方式、MCP 工具合并与子会话关闭能力探测），`doctor` 也会按插件实际验证过的
DSH 线判断版本兼容性。装最新版本即可，不必因为 daemon 上的 `dsh` 换线而换插件。

各版本完整变更记录见 [CHANGELOG.md](../CHANGELOG.md)。
