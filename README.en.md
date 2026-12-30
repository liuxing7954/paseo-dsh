# DeepSeek Harness × Paseo (native)

English · [中文](README.md)

Bring [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) into Paseo as a **first-class provider**: no Paseo fork, no DSH fork, everything on public extension points (a direct-provider plugin on the Paseo side and a profile bundle on the DSH side).
This is not an ACP integration — the question cards, plan mode, thinking levels and permission controls ACP misses are native here.

**One-line install:** `paseo plugin add npm:paseo-dsh` · [npm](https://www.npmjs.com/package/paseo-dsh) · [paseo.sh directory](https://paseo.sh/plugins/liuxing7954/dsh-paseo) · [discussion](https://github.com/getpaseo/paseo/discussions/6375)

## What it looks like

**Compact timeline, one summary row per turn, and composer controls** (click for full size):

![Compact timeline, per-turn summary stats and composer controls](docs/assets/paseo-dsh-overview.png)

**Chat bubbles, native GenUI blocks and the composer "Chat UI" pill** (experimental, off by default):

![Chat bubbles, native GenUI blocks and Chat UI quick-toggle pill](docs/assets/chat-bubbles-genui.png)

**Live sub-agent cards and detail panel** (inline drawer + standalone sub-agent panel):

![Live sub-agent cards and detail panel](docs/assets/subagent-panel.png)

**Stacked multi-attachment chips and full-screen image lightbox**:

![Stacked multi-attachment chips and full-screen lightbox](docs/assets/attachments-lightbox.png)

| Capability | Over ACP | This project |
| --- | --- | --- |
| `ask_user_question` cards | ❌ invisible to model, no answerer | ✅ native card, step through, submit once |
| Plan mode | ❌ no modes/plans | ✅ Build / Plan switch, plan shown before approval |
| Thinking effort | ⚠️ model-dependent | ✅ rendered from each model's **declared** levels |
| Steering | — | ✅ injected into the current turn |
| Images (multimodal) | ⚠️ rarely carried | ✅ delivered by route modality (declare image input) |
| Slash commands / skills | ⚠️ often a subset | ✅ `/` menu lists DSH commands and skills |
| Permission modes | ❌ no shared switch | ✅ **Permissions** dropdown switches sandbox presets |
| Agent presets | ❌ | ✅ registry and `standard` built in, extensible |
| Session resume / import | ❌ no history | ✅ replay on reopen + import native DSH sessions |
| Conversation rewind | ❌ | ✅ forks at the boundary, workspace files untouched |
| DSH Plugins page | — | ✅ sidebar page to enable, install, remove, update bundles |
| Stop and keep chatting | — | ✅ cancels the current turn only |

## Install (one line)

```bash
paseo plugin add npm:paseo-dsh
```

> Paseo prints a "Plugins are trusted, unsandboxed code..." notice first; confirm to install. On first load the plugin provisions `~/.dsh/profiles/paseo` and the embedded bridge itself — no clone or `install.sh` needed. Update with `paseo plugin update` and restart the daemon.

One step remains — **the model route** — in 3 small steps:

1. **Model route**: probe the endpoint and paste its YAML **verbatim** into `~/.dsh/profiles/paseo/cordis.patch.yml` (never overwrites an existing file), plus an `agent-default-model` entry:

   ```bash
   npx paseo-dsh probe --base-url https://your-gateway/v1 --api-key-env MY_GATEWAY_API_KEY --model your-model-id
   ```

   Notes: gateways rejecting `developer` need `compat.supportsDeveloperRole: false`; keep `off` empty and list `max` explicitly; declare `defaultInput: [text, image]` only for vision models.

2. **Store the API key** in `~/.dsh/.credentials.yaml` (**never** in a file that could be committed):

   ```yaml
   version: 1
   refs:
     MY_GATEWAY_API_KEY: sk-xxxxxxxx
   ```

3. **Self-check and restart the daemon**:

   ```bash
   npx paseo-dsh doctor     # read-only check: CLIs / versions / profile / bridge / route / key
   paseo daemon restart
   ```

When green, pick **DeepSeek Harness (native)** in Paseo when creating a session.
Full YAML, sandbox presets, agent presets and offline install are in [docs/CONFIGURATION.md](docs/CONFIGURATION.md) (Chinese); the walkthrough and pitfall list are in [docs/ADOPTION.md](docs/ADOPTION.md).

## 🤖 Copy this to your AI agent (recommended)

Paste the whole prompt below into Claude Code / Codex / Cursor or any agent that can run commands (it needs access to `~/.dsh/` and `~/.paseo/`; read it first).

<details><summary>Expand to copy the full prompt</summary>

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

</details>

## Latest release (v0.2.32)

- **DSH 0.4 & backward compatibility**: `rewind()` uses `sessionData.create` + `agents.createFromData(..., { mode: 'create' })` with `agents.create` fallback for 0.2.x; sub-agent `prompt()` validates `receipt.messageId` and returns an explicit `disposition`.
- **Plugin compatibility & lock interop**: parses DSH 0.3/0.4 `allow-version` rejections with bilingual guidance; `inspectSpec` surfaces `engines.dsh` / `@deepseek-ai/dsh*` peer requirements; `setEnabled` pre-checks against DSH 0.4 rules and `<profile>/compatibility.json` exemptions; `package.json.lock` aligns with `.takeover-<sha256>` and `.plugin-manager/run.json` guards.
- **Diagnostics**: `paseo-dsh doctor` adds `0.4.x` to verified lines (`0.2.x, 0.3.x, and 0.4.x`) and continues warning on unverified lines.

Full notes and history: [CHANGELOG.md](CHANGELOG.md).

## Requirements

- Paseo ≥ 0.16 (direct-provider plugin API and native child-session events)
- DSH installed with `dsh` on PATH
- Node ≥ 18 (the probe tools use the built-in `fetch`)

## Documentation

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — model route YAML, sandbox presets, agent presets, offline install, internals and protocol tests (in Chinese)
- [docs/ADOPTION.md](docs/ADOPTION.md) — adoption guide: what changes, configuration, and the pitfall list
- [docs/FIELD-NOTES.md](docs/FIELD-NOTES.md) — 25 real defects: symptom → root cause → fix
- [AGENTS.md](AGENTS.md) — notes for AI agents (read whether installing or modifying; written in Chinese)
- [CHANGELOG.md](CHANGELOG.md) — full release notes and version history

## Contact

Stuck while using it, found a doc error, or connected it to another runtime? Email me (faster than an issue):

**jixy · [467677527@qq.com](mailto:467677527@qq.com)**

## License

MIT, see [LICENSE](LICENSE).

## Acknowledgements

The timeline tool-type icons, one-line thinking preview and progressive expansion interaction reference [Better Paseo](https://github.com/RoundRedDot/better-paseo) (MIT, Copyright (c) 2026 ABorakati). Tool-type icons use the Paseo host's Lucide icon set, and shell programs use monochrome text badges rather than brand-colored SVGs. This is a compact implementation of the interaction and category mapping, not a 1:1 port of the whole plugin; Better Paseo's full MIT license is in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
