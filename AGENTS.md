# 给 AI Agent 的说明

这个文件有两个用途，按你来的目的看对应那节。

---

## 一、如果你是被用户叫来"安装这个东西"的

完整的分步指令在 [README 的「复制这段给你的 AI Agent」](./README.md#-复制这段给你的-ai-agent推荐)
一节。照那份走，不要自己发明流程。

动手前必须先完整读 [docs/ADOPTION.md](./docs/ADOPTION.md)——它解释了架构和已知的坑，
跳过它几乎必然踩到配置里的两个陷阱。

三条最容易犯的错，先记住：

1. **不要自己编模型配置。** 用 `npx paseo-dsh probe` 探测出结果（仓库里的
   `tools/probe-provider.mjs` 是同一个实现的瘦启动器），原样采用。
2. **安装命令是 `paseo plugin add npm:paseo-dsh`。** 它会打印一条「Plugins are trusted,
   unsandboxed code...」安全提示——先把原文转述给用户并取得同意，再执行安装。
   插件首次加载会自己建好 DSH profile，**不需要再跑 `install.sh`**。
3. **不要把 API key 写进任何会被提交的文件**。它在 `~/.dsh/.credentials.yaml`。
4. **装完/改完配置后跑 `npx paseo-dsh doctor`** 确认全绿，再重启 daemon。

---

## 二、如果你是被叫来"改这个仓库"的

### 架构是三段，别搞混

```
Paseo  ⇄  paseo-plugin/（direct provider 插件，跑在 daemon 进程里）
              ⇄  dsh-bridge/（stdio JSON-RPC，每个会话一个子进程）
                 ⇄  DSH profile
```

- **Paseo 源码不需要改，DSH 也不需要 fork。** 两边都走公开扩展点。
- `paseo-plugin/server/*.ts` 是 Paseo 那一侧的契约实现；`dsh-bridge/lib/*.js` 是
  运行时的桥接。**中间那层协议是这个仓库自己定的**，改它要同时改两边。

### 改之前先读

- [docs/FIELD-NOTES.md](./docs/FIELD-NOTES.md) — 20 个真实缺陷。里面有整整一类错误叫
  **静默降级**（把不知道的东西当成成功、把不支持的能力悄悄丢掉）。改动前先看一遍，
  避免重新发明这些 bug。
- [docs/ADOPTION.md](./docs/ADOPTION.md) 第 4 节 — 教训按主题归纳。

### 硬性约束

| 约束 | 原因 |
|---|---|
| **不要自造协议形状** | Paseo 自己的 Codex / Claude 适配器就是权威协议文档。提问卡和计划卡的形状必须和它一致，否则界面会以奇怪的方式坏掉 |
| **能力声明要和数据源一致** | 声明了什么，UI 就长成什么样。漏声明 = 功能消失（不报错）；过度声明 = 用户选了却被丢弃（更糟） |
| **失败要响亮** | 不认识的输入类型发 `request.failed`，不要发 `request.completed`；翻译不了的内容块抛错，不要跳过 |
| **取消是取消回合，不是杀进程** | 杀进程会连会话一起报废 |
| **不要硬编码某个人的 provider/model** | 这个仓库是给别人用的。路由从 profile 读，读不到就带说明失败 |
| **改了 `dsh-bridge/` 必须重生成内嵌桥** | `paseo-plugin/server/bridge-assets.ts` 是桥的 base64 内嵌副本，供插件自举 profile（Paseo 安装插件不跑脚本）。跑 `node paseo-plugin/scripts/generate-bridge-assets.mjs`（`npm publish` 的 `prepack` 也会跑），并提交生成结果 |
| **用户可见文案必须中英双语** | 英文读者不该在英文界面看到「思考」，中文读者也不该看到 `Thought`。规范见 [docs/I18N.md](./docs/I18N.md)，改完跑 `node scripts/check-locales.mjs`。硬编码单语文案是缺陷，不是待办 |
| **客户端代码禁用 ES6 `class`** | Paseo 手机端（Hermes）用 `Function()` 直接执行 `clientBundle`，不经 Metro 转译；含 `class` 会在顶层抛错被静默丢弃（手机永远跑旧缓存插件），运行期错误边界出错还会导致 **iOS 闪退**。桌面端 V8 正常所以极易漏测。改用工厂函数闭包 / `Object.create(Component.prototype)` 原型错误边界 |

### 改完怎么验证

界面不可信，断言要打在协议层：

```bash
npx paseo-dsh doctor          # 一眼看安装是否完整：CLI/版本/profile/bridge/路由/key
node harness/catalog.mjs      # provider / 模型 / 每个模型的真实思考档位
node harness/probe.mjs        # 端到端提问往返
node harness/route-test.mjs   # 逐条路由跑真实回合
cd paseo-plugin && npx tsc --noEmit
cd paseo-plugin && node scripts/check-locales.mjs   # 双语键、占位符、复数、孤儿键
node --test paseo-plugin/test/client-bundle-hermes.test.cjs   # 强制检查客户端无 ES6 class（防 iOS 闪退/静默不加载）
```

**动了插件层（`paseo-plugin/server/*.ts`）就一定跑 `harness/plugin-check.cjs`**——
它断言的是事件形状，而事件形状错了界面不会报错，只会悄悄不对。运行步骤写在那个文件
的头部注释里（插件是 TS，要先编成 CJS 才能 require）。

**注意一个反直觉的坑**：`waitFor` 式的等待会匹配到上一条陈旧事件。换阶段时清空事件数组，
或按 `turnId` 过滤——有一次就是因为匹配到了被取消那一回合的事件，误判成"取消后对话
无法继续"，差点去改一段本来正确的代码。

### 提交前

- 跑一遍 `node --check` / `tsc --noEmit`
- 确认没有引入任何具体的 provider 名、模型 id、base URL、密钥
- 用户本机路径（`/Users/...`）不要出现在任何文件里

## 三、国际化（硬性）

这个仓库是双语项目：**任何新增的用户可见文案，都要同时有英文和简体中文，并且跟随 Paseo 的
应用语言显示**。新增功能、改文案、加工具行、加设置项，一律按 [docs/I18N.md](./docs/I18N.md) 做。

四条最容易犯的错，先记住：

1. **按绘制者分类**：插件自己画的 UI 走 `useTranslation(...).t()`；注册给宿主的持久标签
   （设置页标题、命令中心、斜杠命令描述）走 `messages.message(key)`——`t()` 的结果是快照，
   切换语言不会重算。
2. **daemon 不许猜语言**：`server/` 里不要往 RPC 输出塞句子，返回错误码让客户端出词；
   宿主必须原样显示的那一两句（preset 标记、时间线 notification）写成中英并列。
3. **新工具必须落进插件行样式**：认识的工具给它专属动词和图标，不认识的落到通用行（`Wrench` +
   工具名）。**不许**因为不认识就退回宿主的原样式，也不许悄悄不显示。
4. **`zh-CN` 可以少键，`en` 不行**：英文是键的权威来源；漏翻是回落，漏键是 bug。

## 四、发布流程（硬性）

**产物推送必须等用户本机测试通过并明确确认。** 本地改完可以先 commit / push 代码到仓库，
但 `npm publish`、`npm deprecate`、目录收录（paseo.cafe 等）、打 tag、发 Release 一律
等用户说"测试通过"之后再动。

顺序固定为：

1. 用户提需求
2. 本地改动 + 自测（见上面的验证命令）
3. 交回用户，在真实环境里测试
4. 用户明确确认
5. 才推产物到各平台

违反这条的代价很具体：0.2.8 修了 `{{cwd}}` 却漏了 DSH 0.2.1 的 catalog 异步物化，用户装到
一个"能装、模型列表却是空"的版本，比不发布更糟。已误发的坏版本用
`npm deprecate paseo-dsh@<ver> "..."` 兜底（registry 必须显式指向 npmjs，默认镜像发不了）。

## Paseo 插件开发铁律：客户端代码严禁使用 ES6 `class`（会导致 iOS 崩溃 / Hermes 静默失效）

适用于**所有 Paseo 插件项目**（`index.client.tsx`、`client/**`、`shared/**` 以及任何会被打进客户端 `clientBundle` 的代码和依赖）：

- **严禁写 ES6 `class` 声明或表达式**（`class Foo {}`、`class Foo extends Component {}`、`const X = class extends Component {}` 一律禁止）。也警惕第三方包把未降级的 `class` 打进 bundle。
- **原因**：Paseo 原生客户端（iOS / Android 的 Hermes 引擎）执行插件代码时**不经过 Metro / Babel 转译**，而是直接在运行时调用 `Function(...)` 解析 `clientBundle` 源码（见 Paseo `evaluatePluginSource`）。Hermes 的动态代码解析器不支持 ES6 `class`。
- **真实后果（已实测复现）**：
  1. 在桌面 Electron（Chrome/V8）上完全正常，所以自测时根本发现不了。
  2. 在手机上，bundle 顶层包含 `class` 时会在模块顶层执行阶段直接抛错（如 `SyntaxError: Invalid expression encountered` 或 `Cannot read property 'prototype' of undefined`），`contribute()` 根本执行不到；Paseo 捕获后把插件整份静默丢弃，手机上永远回退到缓存里唯一跑成功过的旧版本插件。
  3. 在某些场景下，运行期 `class`（尤其是手写 `extends Component` 的错误边界自身出错）会引发未捕获异常，**直接导致 iOS App 闪退（fatal crash）**。
- **正确写法**：
  - 普通类/Store：用工厂函数 + 闭包变量代替（`function createSubagentStore() { let map = new Map(); return { get, set }; }`），不要用 `new ClassName()` 的类字段 + 原型方法。
  - React 错误边界（Error Boundary）：**必须用 `Object.create(Component.prototype)` 的原型方式构造**（不能用 hooks，因为 React 错误边界只能由 class 组件充当）。可复用写法：
    ```ts
    function createErrorBoundary(Component: any, onError: (e: unknown) => void) {
      function Boundary(this: any, props: any) { Component.call(this, props); this.state = { failed: false }; }
      const proto = Object.create(Component.prototype);
      proto.constructor = Boundary;
      proto.render = function () { return this.state.failed ? this.props.fallback : this.props.children; };
      proto.componentDidCatch = function (e: unknown) { onError(e); };
      Boundary.prototype = proto;
      (Boundary as any).getDerivedStateFromError = () => ({ failed: true });
      return Boundary;
    }
    ```
  - `async`/`await`：daemon 编译时会转译成 generator（`target: es2020, supported: {"async-await": false}`），源码里可以正常写 `async/await`；但 **不要依赖 `Function` 解析 `class`**。可选链 `?.` 和空值合并 `??` 经 Hermes 实测可用。
- **交付前必做检查（硬门槛）**：
  1. 检查打包后的 `clientBundle` 字符串中（剔除字符串字面量后）不得匹配到 `/\bclass\s*(?:[A-Za-z_$]|extends|\{)/`。
  2. 本机有 Hermes 二进制时（如 Paseo/vividly 仓库内 `node_modules/react-native/sdks/hermesc/osx-bin/hermes`），必须用 Paseo 原版 `evaluatePluginSource` 方式（`Function("Function", "return (\n" + bundle + "\n);")(Function)`）跑一次 bundle 工厂函数，确认 `exports.default` 是函数并能成功执行 `contribute()` 注册转换器。
- **排查「手机端插件不更新但电脑端正常」的第一嫌疑**：如果桌面端正常、手机端怎么重装/重连都是旧版，**第一件事先检查客户端 bundle 里有没有 `class` 语法**（不要先去怀疑网络、密码或缓存）。

## Paseo 插件「手机端一直跑旧版、电脑端正常」排查经验（已实测踩坑，含归因修正）

### 1. 关于 `class` 语法的准确结论（不要混淆 Hermes 版本）
- **旧版 Hermes（如 RN 0.81 附带的 hermesc）**：`Function(...)` 动态执行 `class` 声明或表达式会抛 `SyntaxError: Invalid expression encountered` / `Cannot read property 'prototype' of undefined`（因为 Paseo 插件代码不经过 Metro/Babel 转译，直接运行时 `Function()` 解析）。团队历史踩过 iOS 闪退坑，因此**项目约定仍默认不用 ES6 `class`**（用工厂函数闭包、`Object.create(Component.prototype)` 写错误边界）。
- **新版 Hermes（Paseo 0.22.x 手机 App 用 RN 0.86，Hermes 已支持 `class`）**：`class` 本身能在手机上跑（实测手机上成功渲染过含 `class SubagentStore` 的 `dsh-paseo` 子代理卡片面板）。所以**不要看到 `class` 就断定是手机不更新的原因**，先验证实际下发/运行的 bundle。

### 2. 「手机代码已同步但某插件界面/转换器不生效」的真正排查法（2026-12-25 实测踩坑）
- **先看缓存哈希是否已一致（不要靠猜 metrics）**：`plugin.catalog.get.request` 会带 `cachedClientBundles`（手机本地已存的所有插件 `<id>@<hash>`），daemon 只回哈希变化的 bundle。用手机同样的方式走 `/ws` 拉一次对比哈希：若 `cachedClientBundles` 里的哈希与服务器一致，**说明代码早已同步到手机，改 IP、重连、重装插件、删主机重加、清缓存全都无关**。
- **区分「已同步但没授权执行」**：Paseo 客户端有独立的执行授权库 `pluginExecutionApprovals`（键是 `(serverId, pluginId)`，不随 bundle 哈希变）：
  - 弹窗「允许在此应用中运行此插件？」（「允许」/「不允许」）若被用户划掉或关闭（dismiss），会把队列里**剩余所有未点的插件全部记为 `declined`（已阻止）**。
  - 被记为 `declined` 的插件，服务端 `plugin.list` 显示 `running`（所以看起来主机上插件是好的），但客户端 `pluginRegistry.installPlugin` 里 `isAllowed=false` 直接跳过执行 `contribute()`——结果**只有它的界面行/转换器/设置不出现，其他已允许的插件（如 vividly）照常工作**。
  - **解决**：手机端进 **Paseo 设置 → 插件（title: 插件）** → 找到对应插件（如 `[DSH]` / `dsh-paseo`），若显示黄色「已阻止」徽章或右侧「⋯」菜单里有「在此设备上允许」（`allowAction`），点一下「在此设备上允许」立即生效，无需重装或清缓存。也可用 Paseo 全局开关 `bypass`（开启后允许所有插件执行）。
- **排查「手机插件不生效」的正确顺序**：① `plugin.catalog.get` 核对哈希是否已同步 → ② 设置 → 插件 看该插件是否「已阻止」→ ③ 抓 `plugin.rpc.invoke` 看该插件 `contribute()` 有没有执行（如 `dsh-paseo` 启动必发 `settings.timeline-style.read` 与 `settings.language.read`）→ ④ 最后才考虑缓存/网络。
- **抓包解码坑**：Paseo `binary_chunking_v1` 二进制帧是 4 字节头 `[0x31, 0x01, kind(0=text,1=bin), flags(START=1,END=2,ENCODED=4)]` + deflate-raw，**不是 `~` 分隔**；外层 WebSocket 帧还可能带 `permessage-deflate`（RSV1 位）。解析错会导致大批消息被当成乱码丢弃，误判「手机没发请求」。`ws_runtime_metrics` 的 Top-N 榜单同理只能参考。
