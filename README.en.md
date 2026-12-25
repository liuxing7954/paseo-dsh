# DeepSeek Harness × Paseo (native)

English · [中文](README.md)

Bring [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) into Paseo as a
**first-class provider**. No Paseo fork, no DSH fork: everything goes through
public extension points — a direct-provider plugin on the Paseo side and a
profile bundle on the DSH side.

> This is not an ACP integration. ACP cannot carry three of the things below;
> Paseo's native provider protocol carries all of them.

**One-line install:** `paseo plugin add npm:paseo-dsh` · npm package
[npmjs.com/package/paseo-dsh](https://www.npmjs.com/package/paseo-dsh) · after
install the only step left is [your model route](#install-one-line), described
below.

## What it looks like

One complete session (click for full size): every thinking step and tool call expands
inline, the row under the answer carries this turn's first-token latency, context use and
cache hits, and the composer holds **model / thinking level / Build·Plan / permissions**.

![A DSH session in Paseo: thinking rows, a shell and an image tool, per-turn stats, and the model and thinking controls in the composer](docs/assets/paseo-dsh-overview.png)

| Capability | Over ACP | This project |
| --- | --- | --- |
| `ask_user_question` cards | ❌ the model never sees the tool and nothing can answer it | ✅ native Paseo card, step through every question, one submission |
| Plan mode | ❌ ACP carries no modes/plans | ✅ Build / Plan switch in the composer; the plan is shown before approval |
| Thinking effort | ⚠️ depends on the model | ✅ rendered from each model's **declared** levels |
| Steering | — | ✅ injected into the current turn instead of queued for the next |
| Images (multimodal) | ⚠️ usually not carried | ✅ attachments are admitted and delivered by route modality (the profile must declare image input) |
| Slash commands / skills | ⚠️ often a command subset | ✅ the `/` menu lists DSH commands and user-invocable skills; commands run in the runtime, skills are injected by `/name` |
| Permission modes (sandbox) | ❌ no shared switch | ✅ **Permissions** dropdown in the composer switches DSH's sandbox and approval presets |
| Agent presets | ❌ | ✅ the **Preset** dropdown is there from the start (the bridge ships the registry and a `standard` preset); presets from bundles installed later or registered by a plugin appear on their own (chosen at session creation, locked after the first turn) |
| DSH Plugins page | — | ✅ sidebar page lists the profile's bundles; enable, install registry bundles, remove and update them; changes apply to new sessions |
| Session resume / import | ❌ no history, no import | ✅ reopening replays history through Paseo's `history: replay`; **import** native DSH sessions (`session.list`, read from `~/.dsh/sessions`) |
| Stop and keep chatting | — | ✅ cancels the current turn only; the session survives |

## 🤖 Copy this to your AI agent (recommended)

Paste the whole block below into Claude Code / Codex / Cursor / any agent that
can run commands. It reads the docs, probes your models, and installs
everything — **you only restart Paseo at the end**.

> It needs read/write access to `~/.dsh/` and `~/.paseo/` and permission to run
> shell commands. Grant that, but **read the block yourself first** — what it
> does should match what you want it to do.

````text
You are a deployment assistant. Connect Paseo on this machine to DeepSeek
Harness (DSH).

Repository: https://github.com/liuxing7954/paseo-dsh
Read docs/ADOPTION.md completely before changing anything. Do not edit files by
guesswork.

■ Step 1: check prerequisites
Confirm that dsh, paseo and node are on PATH and that paseo is >= 0.16.0.
If anything is missing, stop and tell me; do not install it for me.

■ Step 2: pick the model route
First check whether I already have a DSH profile: ls ~/.dsh/profiles/
If one exists, read its cordis.patch.yml and 【reuse the provider I already
configured】 (baseURL, apiKeyEnv, model ids). Do not make me type it again.
Only if nothing exists, ask me these three things:
  1. the LLM endpoint baseURL
  2. which environment variable holds the API key (or let me give you the key)
  3. which model ids to use
Store the key under `refs` in ~/.dsh/.credentials.yaml.
Never put the key in a file that could be committed, and never echo it in the
terminal.

■ Step 3: probe model capabilities (critical, do not skip)
  npx paseo-dsh probe --base-url <endpoint> --api-key-env <VAR> --model <model-id>
Take its YAML output 【verbatim】. It also tells you about two traps:
  - if the developer role is rejected -> set compat.supportsDeveloperRole: false
  - the `off` reasoning level must stay empty (no value)
  - if it reports `max`, list it explicitly in the config
If the probe fails, paste the full error to me; do not invent a config.

■ Step 4: install
Translate Paseo's "Plugins are trusted, unsandboxed code..." security notice
【verbatim】and ask me whether to continue. Install only after I agree:
  paseo plugin add npm:paseo-dsh
(The plugin provisions the DSH profile on first load; no script is needed.)
Restart the Paseo daemon afterwards.

■ Step 5: write the config
Put the fragment from step 3 into ~/.dsh/profiles/paseo/cordis.patch.yml and add
an agent-default-model entry pointing at my main model.
If that file already has content, only append; never overwrite.

■ Step 6: verify (do not skip)
  npx paseo-dsh doctor
Require it to be green (dsh/paseo versions, profile, bridge, route, key). Fix
any problem and run it again.
Then restart the Paseo daemon.

■ Step 7: report
Tell me:
  - what must be restarted (the Paseo daemon)
  - which provider to pick in Paseo afterwards
  - anything you could not do or are unsure about

If you get stuck, stop and ask. Do not guess, do not skip verification, and do
not fake success to finish the flow.
````

## Install (one line)

Use Paseo's own plugin installer:

```bash
paseo plugin add npm:paseo-dsh
paseo plugin ls          # confirm dsh-paseo is installed
```

The plugin **provisions the DSH profile on first load**
(`~/.dsh/profiles/paseo`) together with the embedded stdio bridge — no clone, no
script. Updates use the same single path: `paseo plugin update` for the npm
source, `git pull` for a Git source, then restart the daemon; the profile moves
with the plugin.

After that, **one step remains: the model route** (it differs per setup and
cannot be automated). Two small steps:

### a) Tell DSH which endpoint and models to use

Edit `~/.dsh/profiles/paseo/cordis.patch.yml`. The plugin writes a commented
template and **never overwrites an existing file**. A complete example (replace
`my-gateway`, the endpoint and the model id with yours):

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      my-gateway:                       # route name, any value, keep it consistent below
        displayName: My Gateway
        apiKeyEnv: MY_GATEWAY_API_KEY   # key name in .credentials.yaml (see b)
        api: openai-completions
        baseURL: https://your-gateway/v1
        # Required when the gateway only accepts the system role and rejects
        # developer, otherwise every turn fails with 422.
        compat:
          supportsDeveloperRole: false
        # Only when the gateway supports vision; otherwise defaults to [text]
        # and images become placeholder text.
        defaultInput: [text, image]
        models:
          - id: your-model-id           # model id on the endpoint
            name: your-model-id
            reasoningEfforts:           # only with reasoning; otherwise false
              off:                      # empty = send nothing (most gateways reject the literal "off")
              low: low
              medium: medium
              high: high
              max: max                  # max/xhigh must be explicit; a missing key means unsupported
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: my-gateway
    model: your-model-id
```

### b) Store the API key

Write it to `~/.dsh/.credentials.yaml` (**never** into a file that could be
committed):

```yaml
version: 1
refs:
  MY_GATEWAY_API_KEY: sk-xxxxxxxx
```

### c) Self-check and restart

```bash
npx paseo-dsh doctor
```

It checks the `dsh`/`paseo` versions, that the profile is ready, that the bridge
landed, that the route is filled in and that the key for `apiKeyEnv` exists — and
names whatever is missing (read-only, changes nothing). When it is green,
**restart the Paseo daemon** (`paseo daemon restart`) and pick the
**DeepSeek Harness (native)** provider when you create a session.

> **Unsure whether the endpoint supports reasoning / thinking levels / vision?**
> Probe it with the same CLI; it calls the endpoint and prints the fragment for
> step a) (no clone needed either):
>
> ```bash
> npx paseo-dsh probe \
>   --base-url https://your-gateway/v1 \
>   --api-key-env MY_GATEWAY_API_KEY \
>   --model your-model-id
> ```
>
> It confirms the two most common traps: a gateway that rejects the `developer`
> role (add `compat.supportsDeveloperRole: false`) and the `off` level that must
> stay empty.

**The full walkthrough and pitfall list are in
[docs/ADOPTION.md](docs/ADOPTION.md).**

Links: npm package <https://www.npmjs.com/package/paseo-dsh> · Paseo community
directory <https://paseo.sh/plugins/liuxing7954/dsh-paseo> · discussion
<https://github.com/getpaseo/paseo/discussions/6375>

## Local development / offline install

When changing this repository, use `install.sh` to attach the checkout as a
**directory source**: it creates the profile, links `dsh-bridge` into it and
registers the plugin. After that, `git pull` + a daemon restart applies the
change.

```bash
git clone https://github.com/liuxing7954/paseo-dsh && cd paseo-dsh
./install.sh --check     # check prerequisites, change nothing
./install.sh             # create the profile, link the bridge, register the plugin
```

> After editing `dsh-bridge/`, run
> `node paseo-plugin/scripts/generate-bridge-assets.mjs` to re-embed the bridge
> (`npm publish` runs it too), or the plugin keeps bootstrapping from the old one.

The install script never overwrites an existing model configuration, and backs
up every file it touches.

## Layout

```
paseo-dsh/
├── dsh-bridge/          # DSH side: stdio bridge bundle
│   ├── lib/index.js     #   entry: command line, stdin lifecycle, question bridging
│   ├── lib/transport.js #   built-in JSON-RPC line transport (server→client requests)
│   ├── lib/server.js    #   sessions / plan / thinking levels / catalog
│   └── cordis.patch.yml #   bundle patch: mounts the bridge and question tool on dsh-base
├── paseo-plugin/        # Paseo side: provider plugin (direct provider; npm package paseo-dsh)
│   ├── index.server.ts  #   registerProvider() + profile bootstrap on first load
│   ├── server/
│   │   ├── provider.ts  #   connection, catalog, session lifecycle, permission cards
│   │   ├── session.ts   #   one session: prompts → cards, plan, thinking, usage
│   │   ├── dsh-process.ts # one dsh child process per session
│   │   ├── timeline.ts  #   DSH session events → Paseo timeline
│   │   ├── bootstrap.ts #   bootstrap: profile files + embedded bridge on disk
│   │   └── bridge-assets.ts # generated: base64 copy of the bridge
│   ├── lib/             #   doctor (self-check) / probe (capability discovery)
│   └── bin/paseo-dsh.mjs#   npx paseo-dsh {doctor|probe}
├── tools/               # thin launchers for the probe tools (implemented in paseo-plugin/lib)
├── templates/           # profile config template (with the traps commented)
├── harness/             # standalone probes; verify the bridge and plugin without Paseo
└── docs/                # adoption guide + real-world defect notes
```

## How it works

```
the model calls ask_user_question
   └─ dsh-tool-ask-user → ctx.userQuestions.ask()
        └─ dsh-bridge: ctx.on('user-questions/request')
             └─ transport.request('paseo/question')   ← server→client request
                  └─ paseo-plugin: session.permission (kind: 'question', input.questions[])
                       └─ Paseo renders one card, steps through every question, submits once
                  ← returns { behavior:'allow', updatedInput:{ answers: { <header>: "B" } } }
             ← returns { answers:[{id, selected:['canary']}] }
        ← the tool returns, the model continues
```

The key point: **neither of DSH's official automation protocols has a
"server asks the client" channel** — ACP explicitly does not carry elicitation,
and the SDK protocol supports it in transport but the server never sends it. So
the bridge ships its own transport and fills that gap.

Each Paseo session is an independent `dsh --profile <name>` child process,
talking newline-delimited JSON-RPC over stdio. Processes are isolated per
session, so one crash cannot take the daemon down.

## Self-test / local verification (no Paseo needed)

**Run the bundled CLI self-check first** (read-only, changes nothing):

```bash
npx paseo-dsh doctor          # install integrity: CLIs/versions/profile/bridge/route/key
npx paseo-dsh probe --base-url <endpoint> --api-key-env <VAR> --model <model-id>   # endpoint capabilities
```

**Then assert on the protocol layer** (the UI is not trustworthy; the event
stream is):

```bash
node harness/catalog.mjs      # providers / models / each model's real thinking levels
node harness/probe.mjs        # one end-to-end question round trip
node harness/route-test.mjs   # test every route

# plugin-layer check (asserts event shapes, ignores the UI)
cd paseo-plugin
npx tsc --noEmit false --outDir .dbg --declaration false \
  --module commonjs --moduleResolution node
echo '{"type":"commonjs"}' > .dbg/package.json
cp ../harness/plugin-check.cjs .dbg/ && cd .dbg && node plugin-check.cjs
rm -rf ../.dbg
```

`plugin-check.cjs` covers three things that **once failed silently**: whether
usage events carry real numbers, whether non-text content blocks were quietly
dropped, and whether an unknown input reports failure or lies about success.
None of those bugs are visible in the UI — nothing errors, it is just wrong.

The verification approach itself is worth reading: the UI is optimistic, cached
and can lie, so assertions belong on the protocol layer.
[ADOPTION.md section 5](docs/ADOPTION.md) explains how, including
counter-intuitive traps (such as `waitFor` matching a stale event and producing
a false diagnosis).

## Requirements

- Paseo ≥ 0.16 (needs the direct-provider plugin API and native child-session events)
- DSH installed with `dsh` on PATH
- Node ≥ 18 (the probe tools use the built-in `fetch`)

## Permission modes (opening the sandbox)

DSH defaults to **`workspace-write`**: it can only modify files inside the
session working directory, and anything else needs approval. Once a session
exists, the **Permissions** dropdown in the composer switches presets at any
time (equivalent to `/permission <preset>`):

- `read-only` — read only; ask for every change
- `workspace-write` — may modify the workspace (default)
- `danger-full-access` — no directory limit, no approval (**full trust**, use
  carefully)

To make **every new session start with full access**, add these two entries to
your profile `~/.dsh/profiles/paseo/cordis.patch.yml` (alongside the model
route):

```yaml
- id: sandbox-policy
  config:
    mode: danger-full-access
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: never
```

Set `mode` back to `workspace-write` and `policy` back to `ask` to restore the
defaults, then restart the daemon.

## Agent presets

A DSH agent preset packages a persona and a set of capabilities as one choice.
The bridge the plugin ships mounts the preset registry
(`agent-preset-registry`) and a **`standard`** preset by default, so the
**Preset** dropdown is there as soon as the plugin is installed; nothing has to
be configured by hand.

Semantics match DSH: **choose at session creation, locked after the first turn**
(a later change is rejected and snaps back).

- `standard` composes no plugins: every host-plane tool and the `system-prompt`
  persona apply as they are, so a default session behaves exactly as it did
  without presets.
- A bundle installed into the profile later (through the DSH Plugins page, or
  listed in `package.json` under `dsh.profile.bundles`) that inserts a
  `@deepseek-ai/dsh-agent-preset` row adds its entry to the dropdown of every
  new session.
- A preset that a plugin registers itself after startup, by calling
  `agentPresets.register()`, appears in the dropdown of the **already open**
  session within a second, without reopening it.

To add a preset of your own, insert a row in the profile's `cordis.patch.yml`
(this is how DSH itself does it):

```yaml
- insert:
    - id: preset-my-assistant
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: my-assistant        # recorded in the session header; a duplicate id fails to register
        name: My Assistant      # optional: the name shown in the dropdown
        description: One line.  # optional
        order: 2                # optional: position in the dropdown
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a helpful assistant.
              # Note: since DSH 0.2.1 only provider/model are registered
              # variables; {{cwd}} makes every turn fail.
```

> To give a preset extra tools (for example a domain plugin), add it to that
> preset's `plugins:`. Presets are additive: host tools stay available and a
> preset only owns the persona and incremental capabilities. A preset that
> mounts `dsh-persona` **replaces** the host `system-prompt` persona prefix and
> suffix for its sessions rather than adding to them, so mount it only on presets
> that are meant to change the persona; `standard` deliberately does not, which
> is what keeps the default unchanged.

> To change the default preset, set `selectedDefault` on the registry. The same
> technique edits either of the two rows the bridge ships: the profile's
> `cordis.patch.yml` is applied after the bundles, and an entry addressed by
> `id` replaces the bundle's row:

```yaml
- id: agent-preset-registry
  config:
    default: standard
    selectedDefault: my-assistant
```

> To turn presets off, disable both rows. Disabling only the registry leaves
> `preset-standard` waiting for it, and DSH reports a pending entry on every
> start:

```yaml
- id: agent-preset-registry
  disabled: true
- id: preset-standard
  disabled: true
```

`npx paseo-dsh doctor` reports whether the registry is on, off, or missing
because the installed bridge predates it.

## Version policy

The plugin's `major.minor` **follows the DSH line it targets**: a `0.2.x`
plugin targets DSH `0.2.x`, and the patch number is the plugin's own release
counter.

This change widens that relationship: **one plugin build supports both DSH
`0.2.x` and `0.3.x`**. DSH `0.3.0` moved to cordis 4.2; the bridge handles both
generations at runtime by capability, so after release you can keep the latest
version when your daemon's `dsh` changes line.

## Changelog

User-visible changes per patch, in npm release order. For `0.2.x` the minor
follows the DSH line and the patch is this plugin's own counter; the full commit
history is on
[commits](https://github.com/liuxing7954/paseo-dsh/commits/main).

| Version | Date | Changes |
| --- | --- | --- |
| 0.2.31 | 2026-12-24 | **Rich sub-agent cards**: `subagent`, `subagent_fork` and `workflow` launches now render by default as live cards showing a status-tinted Bot icon, title, current activity, tool count and duration. Clicking the card body or "Show details" expands an inline drawer with the child's reasoning, tool calls and replies (reassembled from `timeline_text` chunks), and "Open ›" opens the native Paseo `paseo/subagent` session panel to continue or steer. Controlled by an independent "Rich sub-agent cards" toggle in Display settings (on by default, independent of the timeline optimization master switch) and scoped strictly to DSH sub-agents so Antigravity and Claude cards keep their own renderers. |
| 0.2.30 | 2026-12-24 | **One summary stats row per turn, at turn end**: intermediate text answers followed by tool calls no longer each get their own stats line. A single summary row is drawn under the final answer (turns/steps, first token, tok/s, context, cache hit; expanding shows last-step tokens, session total tokens, route and tool details) and tucks under the turn footer. Cancelled or failed turns, or turns with tool calls after the last answer, draw no dangling row. **Speed and first-token latency match DSH Web**: previously decode time was measured only between visible text deltas, cutting out reasoning and tool-argument generation and inflating speed into the thousands. It now follows DSH Web's `sessionStats` formula: first token is the first non-empty text/reasoning/tool-argument delta after `step/start`, decode window is `first token → assistant/message` settlement, speed is summed output tokens divided by summed decode time, and first token is the mean TTFT across steps. |
| 0.2.29 | 2026-12-24 | **Presets work out of the box**: the profile the plugin provisions on first load now mounts the preset registry and a `standard` preset, so the **Preset** dropdown is in the composer as soon as the plugin is installed. Before, the profile mounted no registry, the dropdown never appeared, and third-party preset packages installed into it kept waiting for a registry that did not exist. `standard` composes no plugins, so a default session has exactly the tools and persona it had before. **New presets appear on their own**: presets declared by a bundle installed later show up in new sessions, and a preset a plugin registers after startup appears within a second in the session that is already open, without reopening it. A profile that already configures the registry by hand is unaffected, since its own rows still take precedence, and presets can be switched off (see "Agent presets"). `paseo-dsh doctor` gained a registry status check. **Sub-agent rows use the compact row too**: the launch row for a sub-agent used to be handed to Paseo's native tool badge and kept the host base font size; it is now drawn by the plugin like every other tool row (Bot icon, localized "Sub-agent / 子代理" verb, description as target) with the prompt and result in the drawer. Only the plan card, which renders Markdown, stays native. **Timeline optimization toggle and provider filter**: Display settings gained a master switch (`enabled`; turning it off detaches the transformers and restores Paseo's native rows) and a scope selector (all agents or selected providers). Leaving selected providers empty also detaches the transformers; when some providers are selected, unselected providers fall back to standard card rows because Paseo's timeline transformer API does not expose the agent or provider. Existing v5 settings migrate automatically. |
| 0.2.28 | 2026-12-15 | **DSH 0.3.0 support**: DSH 0.3.0 moved to cordis 4.2, and the previous release could not start a session. One build now supports both DSH 0.2.x and 0.3.x: the bridge chooses the root context and tool query path by runtime capability; MCP server tools appear on 0.3 and are not silently replaced by a same-named preset tool; "close child session" reports that it cannot close when no API is available instead of claiming success. **More accurate doctor**: the version check now asks which DSH line the plugin has actually been validated against, so 0.3.0 no longer warns that only 0.2.x is supported. **Tests**: the bridge test groups now run on non-Windows hosts too (they were always skipped before). Thanks to @maddie for #34 and @knightcn1983 for the earlier report and fix in #31. |
| 0.2.27 | 2026-12-11 | **Explicit mode permission tiers**: publish `permissionTier`, `colorTier`, and icons for `build` (`moderate` / `Shield`) and `plan` (`planning` / `ShieldEllipsis`) so a DSH `build` session can create supervised child agents from other providers via Paseo MCP on Paseo ≥ 0.20.1; bump dev SDK to 0.20.1. Thanks to @fidelix for #32 and #33. **Resilient catalog cache**: key catalog reads on all configuration inputs, retry once on concurrent external edits and return uncached instead of failing the read, and wait for the default route to materialize before settling. **Settings links & plugin ID tagging**: link display settings from the DSH Plugins page and Command Center, and tag `stream-stats` rows with the registering plugin's ID. |
| 0.2.26 | 2026-11-17 | **Ask DSH before idle cleanup**: the provider now declares `session.can_stop_runtime`, so Paseo asks before releasing a session after an hour of inactivity. A background shell, a running subagent or an active schedule keeps the runtime; the bridge answers from DSH's own `workspace/session-activity` waterfall and fails rather than reporting "nothing runs" when it cannot tell. Thanks to @eerraa for the reproduction and fix in #23. **Typed question answers keep their shape**: Paseo's question card returns one comma-joined string per question; the provider now matches the question's own option labels (longest first) and puts labels in `selected` and typed text in `custom`, so a label containing a comma is no longer split and the model sees what the user actually chose. Thanks to @eerraa for the reproduction and fix in #25. |
| 0.2.25 | 2026-11-17 | **One row-spacing setting**: tool rows and the streaming thinking row used to have separate spacing controls; they now share one "Extra spacing between rows" setting, default -8 (about 8px on top of the host's fixed 16px), so the live thought no longer sits in an extra empty band. Existing settings migrate automatically. **Plugin language**: the settings screen now offers a Language choice that follows Paseo by default and can force English or Simplified Chinese, switching immediately. **Fix**: the iOS numeric keyboard can now enter a negative value for this spacing. |
| 0.2.24 | 2026-11-17 | **Native startup no longer dies in module loading**: the client no longer uses `import * as react-native` (or namespace imports of `@getpaseo/plugin/client`). Paseo makes plugin interop copies eager for Hermes, so a namespace import reads every export of the module at bundle top level; the iOS release build does not carry some of them, Metro reports the load error as fatal through ErrorUtils, and it bypasses every plugin try/catch — the app quit about one second after the plugin loaded. Named imports read only what the code uses. Thanks to @eerraa for the diagnosis and the device A/B in #21. |
| 0.2.23 | 2026-11-17 | **Native icons no longer depend on external libraries**: the sidebar and timeline-style settings icons are drawn with plain React Native views instead of betting that the host bundles `react-native-svg` or ships the matching Lucide name. Those failures happen while the host draws the sidebar, outside every plugin boundary, and abort a release build. **Last-resort guard**: the plugin also wraps the JS fatal handler, swallows only fatal errors identified as its own, logs them, and passes everything else to the previous handler. |
| 0.2.22 | 2026-11-17 | **DSH Plugins page**: a new entry in Paseo's sidebar lists the bundles in the profile `paseo-dsh` drives; enable or disable them, install registry packages that declare `dsh.bundle`, remove them, and check for updates. Install, remove and update go through `dsh plugin`; enable/disable only edits `dsh.profile.bundles` under the profile's `package.json.lock`, so changes apply to new sessions and running sessions keep their current bundles. Bundles that ship a DSH Web/Desktop client UI are marked, because that UI does not appear in Paseo. Requires Paseo ≥ 0.16.<br>**Native clients can no longer be taken down by the plugin**: on iOS and Android the wording comes from the plugin's own bilingual catalogs instead of the host translation hook; labels registered with the host are plain strings there, and the sidebar icon is inline SVG. Every timeline row, the stats row, the settings screen and the DSH plugins page are wrapped in an error boundary, so render, registration and async failures stay inside the plugin instead of aborting Paseo. |
| [0.2.21](https://www.npmjs.com/package/paseo-dsh/v/0.2.21) | 2026-11-16 | **Follows the app language**: timeline rows, the thinking row, the detail sheet, the per-turn stats line and the timeline style screen ship English and Simplified Chinese catalogs and take their wording from the Paseo app language (Settings → General → Language) instead of forcing Chinese on every provider's sessions, and a language switch re-words them without a reload. **The unstyled rows are gone**: `todo_write` and `ask_user_question` no longer fall back to the host's own styling; the task row shows the done count and expands to the checklist, and the question row shows the question itself. A tool the plugin does not recognize lands on the generic row (wrench icon and tool name) instead of showing up bare. Requires Paseo ≥ 0.13.0 for the plugin translation API. |
| [0.2.20](https://www.npmjs.com/package/paseo-dsh/v/0.2.20) | 2026-11-16 | **Injected MCP servers arrive**. The per-session MCP servers, system prompt and tool policy Paseo injects now reach DSH: the bridge mounts them at the session root and disposes them with it, and a namespace collision or an unsupported transport (legacy SSE) fails the open instead of quietly running with fewer tools.<br>**Thinking levels stop disappearing**. Model and effort go through DSH's native `agent.model` API, with the initial choice carried in `initialize`; a live switch to a level the model does not declare now fails loudly and keeps the previous choice, where it used to be dropped without a word.<br>**Exact preapprovals**. Tools named in `toolPolicy` stop asking, while denials and cancellations still win; the allowlist never overrides a refusal.<br>**Compose on open**. The agent is composed during `initialize`, so a composition failure, including a preset shadowing an MCP namespace, is an open failure rather than a half-open session. |
| [0.2.19](https://www.npmjs.com/package/paseo-dsh/v/0.2.19) | 2026-11-16 | **Tighter timeline**: tool and reasoning rows collapse into a single line, the verb column lines up, icons stay monochrome and spacing tightens toward the host's fixed row gap; program marks and read output are easier to scan.<br>**Detail drawer**: tapping a tool or thought opens a half-height bottom sheet, and desktop can expand details inline; the sheet copies its content and toggles fullscreen, with long command output scrolling inside the block.<br>**More controllable output**: code blocks toggle line wrapping; images inside tool output preview in place, and files above the soft limit ask before they load.<br>**Configurable**: Settings → Plugins → "Timeline style" adjusts tool-row spacing, padding, minimum height, icon gap and command block height; the defaults are the compact style shipped here. |
| [0.2.18](https://www.npmjs.com/package/paseo-dsh/v/0.2.18) | 2026-11-12 | **Conversation rewind**: a rewind button next to user messages forks a new DSH session at the message boundary, Paseo reopens the truncated history and workspace files are untouched; only `conversation` is supported, `files` / `both` fail loudly.<br>**DSH 0.2.2 subagents**: the bridge forwards `parentSessionId` / `origin` / `cwd`, and Paseo shows DSH subagents as child sessions with `toolCallId`, turn state, timeline and todo status; permission labels use DSH's display names and canceled child turns report `canceled`.<br>Requires Paseo 0.15.x and DSH `0.2.2-rc.1` (Node ≥ 24.9). |
| [0.2.17](https://www.npmjs.com/package/paseo-dsh/v/0.2.17) | 2026-10-30 | **The stats row tucks under the footer again**: it measures where the footer was actually painted, so both the newest turn and a turn pushed down by a newer one settle at about a 4.5px gap under the default theme, and the row adopts the footer's 13px type. When the footer cannot be measured, found, or the gap is implausible, the row keeps the host spacing; native never compensates, and theme placement stays with the theme. |
| [0.2.16](https://www.npmjs.com/package/paseo-dsh/v/0.2.16) | 2026-10-28 | **The stats row returns to its default position**: the automatic tucking, DOM measurement and settings page from 0.2.15 are gone. The row only carries content (turns/steps, first token, tok/s, context, cache hit; tap to expand details) and leaves placement to Paseo and the theme, so it no longer moves when expanded, collapsed or under a theme. `0.2.15` is deprecated. |
| [0.2.15](https://www.npmjs.com/package/paseo-dsh/v/0.2.15) | 2026-10-28 | **The stats row sits with the turn footer**: the gap to the copy / model / time footer stays the same under the default theme and theme plugins. A completed turn flags its last row `final`; on web the row measures where the footer actually painted and tucks under it, native keeps a constant fallback.<br>**Configurable**: Settings → Plugins → "回答统计行" adjusts the gap (0–24px, default 6) and font size (10–16px, default 13); with no saved settings nothing changes.<br>**Type**: defaults to the footer's 13px with tabular numbers. |
| [0.2.14](https://www.npmjs.com/package/paseo-dsh/v/0.2.14) | 2026-10-28 | **Clearer stats line**: the session token total in the collapsed line became a context percentage (for example `上下文 77%`); the exact `used / limit` stays in the expanded details. Counts and cache-hit semantics are unchanged. |
| [0.2.13](https://www.npmjs.com/package/paseo-dsh/v/0.2.13) | 2026-10-28 | **Richer stats line**: the collapsed line always shows `N turns N steps · first token · tok/s · total tokens · cache hit`, matching DSH Web's accounting (total = uncached input + cache read + cache write + output; hit = cache read ÷ prompt-side total). Turns, steps and tokens are rebuilt from the session log on resume. Expanding still shows context, token buckets, route and tool details. |
| [0.2.12](https://www.npmjs.com/package/paseo-dsh/v/0.2.12) | 2026-10-28 | **Real streaming**: subscribes to DSH's live `agent/assistant-stream` frames (text and reasoning) and renders while the model writes instead of replaying after the step; the first character appears when the model emits it.<br>**Answer stats row**: `first token · tok/s` under each answer, expandable to context, input/cache/output tokens, route and thinking level, tool count and time; speed uses DSH's own chunk timestamps and drops burst artifacts. |
| [0.2.11](https://www.npmjs.com/package/paseo-dsh/v/0.2.11) | 2026-10-28 | **Context usage**: shows `used / limit` next to the composer. The bridge gained `paseo/usage`, reading occupancy from DSH's `contextPressure` (falling back to `tokenMeter.measure()`) and capacity from `resolveModelInfo()` for the current route; refreshes on open/resume, turn end, model switch and compaction, so a resumed session has numbers without a new turn.<br>**Progressive answers** (first version): replayed DSH's `data.stream` chunks after the step.<br>**Install compatibility with Paseo 0.9–0.11**: dropped the `@getpaseo/protocol` type-only import (local `JsonValue`) so older installers stop failing to resolve it. |
| [0.2.10](https://www.npmjs.com/package/paseo-dsh/v/0.2.10) | 2026-10-27 | **Attachments no longer kill the session**: `uploaded_file`, review and GitHub/forge attachments become text references (name, type, size, path, or title/url/body) the model can still read; content conversion moved inside `try`, so one bad message no longer escalates to `session.runtime_failed`.<br>**Registry overview**: added `OVERVIEW.md` and a package description for the paseo.sh listing. |
| [0.2.9](https://www.npmjs.com/package/paseo-dsh/v/0.2.9) | 2026-10-17 | **Model picker no longer empty**: DSH 0.2.1 materializes its catalog asynchronously while Paseo's probe skips `initialize`; the catalog now warms the default route and polls briefly (about 3s) until models register. |
| [0.2.8](https://www.npmjs.com/package/paseo-dsh/v/0.2.8) | 2026-10-17 | **Fix every turn failing on DSH 0.2.1**: 0.2.1-rc registers only `provider` and `model` prompt variables, so `{{cwd}}` in the persona failed each turn with `unknown prompt variable`; removed it and left cwd to the runtime context. |
| [0.2.7](https://www.npmjs.com/package/paseo-dsh/v/0.2.7) | 2026-10-14 | **Distinguishable import list**: each row shows the session title and the first real user message; log prefixes are read concurrently so 40 sessions list in under a second. |
| [0.2.6](https://www.npmjs.com/package/paseo-dsh/v/0.2.6) | 2026-10-14 | **Chinese text**: the npm page and the paseo.cafe listing show Chinese and English descriptions together. |
| [0.2.5](https://www.npmjs.com/package/paseo-dsh/v/0.2.5) | 2026-10-14 | **Reopen replays history**: the bridge gained `paseo/sessions` and `paseo/history`, reading the log by DSH session id and replaying real user turns and tool items.<br>**Import native DSH sessions**: declares `session.list` and lists sessions from `~/.dsh/sessions`. |
| [0.2.4](https://www.npmjs.com/package/paseo-dsh/v/0.2.4) | 2026-10-09 | **Sessions survive a plugin reload or daemon restart**: added a `session.persistence` handle (`plugin:` prefix) and reached the uninjected `sessions` service through `ctx.get()`, fixing two consecutive errors on reopen. |
| [0.2.3](https://www.npmjs.com/package/paseo-dsh/v/0.2.3) | 2026-10-09 | **Preset dropdown**: when the profile mounts `agent-preset-registry`, the composer offers persona plus capability bundles; chosen at creation, locked after the first turn.<br>**More upgrade-tolerant profile**: existing `package.json`, `cordis.yml` and `pnpm-workspace.yaml` are no longer overwritten. |
| [0.2.2](https://www.npmjs.com/package/paseo-dsh/v/0.2.2) | 2026-10-09 | **Permissions dropdown**: switch DSH sandbox presets (`read-only`, `workspace-write`, `danger-full-access`) from the composer, equivalent to `/permission <preset>`; the bridge gained `paseo/permission`. |
| [0.2.1](https://www.npmjs.com/package/paseo-dsh/v/0.2.1) | 2026-10-09 | **Bundled CLI**: `npx paseo-dsh doctor` read-only checks the CLIs, profile, bridge, route and key; `npx paseo-dsh probe` discovers real endpoint capabilities. No clone needed to self-check and probe models after install.<br>The walkthrough gained a complete model-route example. |
| [0.2.0](https://www.npmjs.com/package/paseo-dsh/v/0.2.0) | 2026-10-09 | **First public release**: DSH as a native Paseo provider (not ACP); native `ask_user_question` cards, Build / Plan modes, thinking levels from each model's real declaration, steering, end-to-end images, `/` command and skill menu; the plugin bootstraps the DSH profile on first load, so `paseo plugin add npm:paseo-dsh` is the whole install. |

> `0.1.x` was local-only and never published to npm; `0.0.0-stage` was a placeholder before the first release.

## Documentation

- [docs/ADOPTION.md](docs/ADOPTION.md) — adoption guide: what changes, how to configure it, the pitfall list
- [docs/FIELD-NOTES.md](docs/FIELD-NOTES.md) — 25 real defects: symptom → root cause → fix
- [AGENTS.md](AGENTS.md) — notes for AI agents (Codex and others read it automatically). Read it first whether you were asked to install or to change this repository (written in Chinese)

## Contact

Stuck while using it, found a doc error, or connected it to another runtime? Email
me:

**jixy · [467677527@qq.com](mailto:467677527@qq.com)**

Issues work too, but email is faster.

## License

MIT, see [LICENSE](LICENSE).
