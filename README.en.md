# AGY Lab

[简体中文](README.md) | English

This fork prepares native release packages for Antigravity 2.43.1 on macOS Apple Silicon, Windows x64, and Linux amd64. It also carries upstream Windows ARM64 and Linux ARM64 support; that does not expand the fork installer architectures. The desktop app integrates third-party models in the native model picker and Orchestrator and can switch between saved Google and ChatGPT accounts. The desktop app has its own identifier (`com.local.agy-lab`), data directory, and `agy-lab://` sign-in callback. The CLI keeps its own model configuration, credentials, and sessions.

- **Native Third-Party Models**: Connect OpenAI-compatible APIs (Chat Completions / Responses), Claude (Anthropic Messages), Google Gemini REST API, and ChatGPT subscriptions (experimental) alongside official models in the same session, with reasoning levels, Fast / Ultra Fast speed variants, per-conversation Orchestrator picks, and a global subagent model policy.
- **Multi-Account & Quotas**: Save and manually switch between multiple Google and ChatGPT accounts, with quota views in settings and the native indicator.
- **Isolated by Default, Optional Sync**: Desktop Lab uses its own app ID (`com.local.agy-lab`), data directory, and `agy-lab://` callback; the CLI keeps its own config and sessions. Global rules and Skills are shared automatically, while conversations, projects, and global MCP can be synced optionally.

> **Third-party models added in Lab are unavailable in Antigravity cloud sessions.** [Remote Agents](https://antigravity.google/docs/remote-agents/) run on Google's servers and cannot access the model connections on your computer.

> **Unofficial project.** AGY Lab is not officially affiliated with Google, Antigravity, or OpenAI. The repository provides source code, local build scripts, and experimental installers built by GitHub Actions. Bundled components remain subject to their respective licenses. You can also build your own copy using an Antigravity package you legitimately obtained. Before modifying the client or using experimental subscription sign-in, verify the applicable licenses, terms of service, and account eligibility.

## Detailed upstream documentation

| Topic | Guide |
| --- | --- |
| Desktop features and behavior | [docs/en/desktop.md](docs/en/desktop.md) |
| CLI usage and limitations | [docs/en/cli.md](docs/en/cli.md) |
| Build and compatibility | [docs/en/build.md](docs/en/build.md) |
| Remote features | [docs/en/remote.md](docs/en/remote.md) |

## Installers and releases

[Download this fork’s native installers](https://github.com/gloryhry/agy-orchestrator-codex/releases/latest)

Upstream’s v1.4.0 component installer and updater no longer offer standalone Chinese localization. This fork’s Enhanced edition still includes Powertools localization and Context & Speed. Legacy manual build code does not establish standalone localization support for current official inputs.

Each release includes a basic and an enhanced package for Windows x64, Ubuntu amd64, and macOS Apple Silicon. Both editions use the same installation and profile paths. The enhanced edition bundles [Agy Powertools 2.20.9](https://github.com/WhiteBr1ck/agy-powertools/releases/tag/v2.20.21) with Chinese localization and the Lab-adapted Context & Speed panel. Branch and tagged builds use the same addon commits pinned in `scripts/release-inputs.json`. Intel Macs are supported by the local builder.

| Platform | Basic | Enhanced |
| --- | --- | --- |
| Windows x64 | `agy-lab-<version>-windows-x64-setup.exe` | `agy-lab-<version>-enhanced-windows-x64-setup.exe` |
| Linux amd64 | `agy-lab-<version>-linux-amd64.deb` | `agy-lab-<version>-enhanced-linux-amd64.deb` |
| macOS Apple Silicon | `agy-lab-<version>-macos-arm64.dmg` | `agy-lab-<version>-enhanced-macos-arm64.dmg` |

Run the Windows installer for your user account, install the Linux package with `sudo apt install ./agy-lab-<version>-linux-amd64.deb`, or drag the macOS app from the DMG into Applications. Windows installers are unsigned. macOS packages are ad-hoc signed. Verify each platform's package checksums against its `SHA256SUMS-<platform>.txt` (`SHA256SUMS-linux.txt`, `SHA256SUMS-windows.txt`, or `SHA256SUMS-macos.txt`). To migrate from a user-installed Linux directory build, run that copy's `install.py --uninstall` before installing the DEB.

The **Native release** workflow uses the latest Antigravity version supported by all three release platforms, currently **2.43.1**, with Electron 44.9.1 and NSIS 3.13. Verified inputs are registered in `scripts/release-inputs.json`. A preflight check rejects stale release inputs when support for a newer shared version is added, preventing publication with an older Antigravity version. Linux, Windows, and macOS each build, verify, and publish their basic and enhanced packages (plus per-platform `build-info-<platform>.json` and `SHA256SUMS-<platform>.txt`) independently to the same version-tag release without waiting for other platforms. Manual workflow runs can target `all` or a single platform and retain the packages as Actions artifacts. A PR from a branch in this repository with a title starting with `[native-check]` can also run all three native builds and installation checks without publishing a Release. See the [release workflow details](README.md#构建与发布流程).

## Compatibility with upstream Antigravity

| Platform / Target | Supported Official Versions | Status |
| --- | --- | --- |
| **macOS Apple Silicon** | `2.35.1`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Verified on real hardware |
| **macOS Intel** | `2.36.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Build & Rosetta launch verified; post-login unverified |
| **Windows x64** | `2.35.1`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Build & signed-out launch verified; post-login unverified |
| **Windows ARM64** | `2.39.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Experimental (real-device verification pending) |
| **Windows WSL 2** | x64: `2.36.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1`; ARM64: `2.39.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Experimental (Standard / Google Import; ARM64 unverified on real hardware) |
| **Linux x64** | `2.36.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Experimental (build & Xvfb launch verified) |
| **Linux ARM64** | `2.39.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Experimental (real-device verification pending) |
| **SSH Remote Hosts** | Linux x64: `2.36.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1`; ARM64: `2.39.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`–`2.43.1` | Experimental (unverified on real hosts) |
| **Standalone CLI (`agy-lab`)** | `1.5.16`, `1.5.25`–`1.5.32`, `1.6.3`–`1.6.4` | Both `local` and `google` on macOS (Apple Silicon and Intel), Windows and Linux (x64 and ARM64). Google mode requires `1.5.32`, `1.6.3`, or `1.6.4` on Intel Macs and `1.5.32` on Linux x64 musl (`1.6.3` and `1.6.4` publish darwin/linux/win32 x64/ARM64 only; musl is no longer published). |

The existing hardware and launch verification in the status column applies to `2.39.0` or earlier. Patch verification for `2.40.0`, `2.41.1`, `2.41.2`, `2.42.0`, `2.43.0`, and `2.43.1` passes on all six targets. Real accounts, UI and device-specific behavior still need testing. The installer does not support `2.40.1` or `2.41.0`.

## Upstream source installers

| Installer | When to choose it |
| --- | --- |
| [Desktop Standard (ZIP)](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer.zip) | For WSL 2 or SSH. Supports SSH hosts and, on Windows, experimental WSL workspaces when the bundled server matches your Antigravity version. |
| [Desktop Google Import (ZIP)](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Google-Import.zip) | Standard plus Google account import from a refresh token or JSON backup. |
| [Desktop Lite (ZIP, about 5 MB)](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Lite.zip) | Recommended if you work only in local workspaces. Includes Google sign-in, ChatGPT subscriptions, and third-party APIs. No SSH, WSL, or Google refresh token (RT) import. |
| [Standalone CLI (ZIP)](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip) | For running `agy-lab` in a terminal. Requires the official agy CLI (`1.5.25`–`1.5.32`, `1.6.3`, or `1.5.16`) and installs independently of the desktop app. |

[Desktop setup](#one-click-standalone-installation) · [CLI setup and usage](#standalone-terminal-command-agy-lab)

## Standalone terminal command: agy-lab

Start with [Google's official agy](https://github.com/google-antigravity/antigravity-cli/releases) `1.5.32` (or `1.5.25`–`1.5.31` or `1.5.16`), Python 3.9+, and Node.js 22+. Extract the entire CLI installer ZIP from the table above. In the folder containing `INSTALL-CLI.txt`, run:

| System | Install command |
| --- | --- |
| macOS / Linux | `python3 scripts/install_cli.py` |
| Windows | `py -3 scripts/install_cli.py` |

Run `agy-lab init` to create a sample configuration and print its path. If your shell cannot find `agy-lab`, use the full path printed by the installer. The default `local` mode uses Lab models and needs no Google sign-in.

Open the `connections.json` path printed by `init`. Set the provider's `baseUrl` and `model`, and put the **name** of your API key environment variable in `apiKeyEnv`. Omit that field for a keyless local service. Each connection has its own ID and can specify `wireApi` (`chat` or `responses`), `contextTokens` and `effortOverride`. In Google sign-in mode, set `supportsImages: true` only for a model that accepts images. The CLI stores its configuration, conversations and tool state under `~/.agy-lab-cli/`. Override the directory with `AGY_LAB_CLI_HOME`.

```sh
agy-lab models
agy-lab --model MODEL_ID
agy-lab --continue --model MODEL_ID -p "Continue the previous task"
```

**Portable install:** Pass `--output <empty-directory>` to the installer, then run `agy-lab` (`agy-lab.cmd` on Windows) from that directory. You can move it to another machine on the same platform with Node.js 22+. Use `--source <executable>` if the official `agy` is not on your PATH or the downloaded executable is named `antigravity` (`antigravity.exe` on Windows). You can also supply the official Windows x64 or glibc-based Linux x64 executable to build a portable copy for that platform on another machine.

`agy-lab discover <connection ID>` lists the provider's models and reasoning levels; add `--add <model>...` to save new connections with the same address and key. `agy-lab models --refresh` updates reasoning levels of saved connections and fills in context sizes that are not set.

Both modes use per-conversation cache routing IDs. When a session ID is available, `prompt_cache_key` is also derived from the connection, model and conversation; `--continue` / `--resume` reuse it. The CLI uses the same plan-mode and system-instruction caching as the desktop: instruction updates are pinned at their history boundary and retries do not append duplicates; rewinds retain earlier verified checkpoints, while replaced histories or large instruction changes establish a new baseline. Plan workflows, regular tool conversations and tool-less auxiliary requests are isolated from one another. Prefix baselines and session tool snapshots persist in `native-prompt-sessions.json` (mode `0600`, up to 500 sessions for seven days) across restarts, without additionally storing user messages, tool results or API credentials. On upgrade, ambiguous legacy cache state is invalidated and may cause one cold cache; connection settings, tool catalogues and credentials are unaffected. Multiple terminals coordinate updates through a shared lock and retain their own saved reasoning state.

**Gateway cache profiles:** Both desktop **Accounts & Models** settings and CLI `connections.json` let API connections set `cacheProfile` (applies on the next request): `auto` (default; recognizes official OpenAI, xAI and OpenRouter Claude, and sends `prompt_cache_key` + `session-id` on third-party `responses` gateways without forcing OpenAI-only reasoning fields), `key-only` (send only `prompt_cache_key` and `session-id`, useful for Chat Completions relays), `openai` (send `prompt_cache_key` + `session-id`, and request encrypted reasoning with `developer` updates on Responses), `anthropic` (add message-block `cache_control` for supporting Chat Completions gateways), `xai` (send `x-grok-conv-id` through a proxy), or `off` (omit these optional fields/specialized headers; does not disable provider-side automatic caching). If a strict Responses gateway rejects `prompt_cache_key`, switch that connection to `off`. OpenRouter Claude Chat Completions receives cache breakpoints automatically; Anthropic's direct OpenAI compatibility layer does not support prompt caching, and this profile does not add a native Messages adapter.

ChatGPT subscription: `agy-lab chatgpt login` authorizes in the browser (repeat it to add more accounts), `agy-lab chatgpt` lists accounts, `use <number>` switches and `logout <number>` removes one. Then run `agy-lab discover chatgpt --add <model>`, or add `{"id": "...", "auth": "chatgpt", "model": "..."}` by hand. Credentials are stored encrypted in the configuration directory with the key in the system keychain (macOS Keychain, Windows DPAPI, Linux Secret Service via `secret-tool`), separate from desktop Lab's accounts.

Run `agy-lab chatgpt quota` to see recent local calls and remaining 5-hour and weekly subscription quota when available. Quota comes from ChatGPT response data or a local Codex CLI signed in to the same account. Add `--local` to skip the Codex lookup and show only data already recorded by Lab.

Run `agy-lab update --check` to check for a new Lab release or `agy-lab update` to install it.

**Subscription model speeds:** Run `agy-lab fast <model ID> on` or `agy-lab ultra-fast <model ID> on` to enable either speed independently. For a connection named `luna`, the three High variants are `agy-ext-luna-high`, `agy-ext-luna-fast-high`, and `agy-ext-luna-ultrafast-high`. New CLI sessions list enabled variants in `agy-lab models`; use `--model` to select one. Speed choices are available in `local` and `google` modes, and the Orchestrator planner and executor can each choose a speed in `google` mode. Both commands accept `off` to hide that speed, no action to show the current setting, or `test` to make one request using subscription quota to check whether the server accepts it and see the reported `service_tier`.

**Auto permission review model:** `agy-lab auto-review` (or `show`) displays the configuration; `agy-lab auto-review default` restores the original behavior. Use `agy-lab auto-review chatgpt [--account <number|active>] [--effort <level|default>]` to call `codex-auto-review` through an existing ChatGPT subscription account, following the active account by default or pinning a numbered account from `agy-lab chatgpt`. Use `agy-lab auto-review model <connection ID> [--effort <level|default>]` to select a saved third-party API connection (not a ChatGPT subscription connection). Omitting the effort, or choosing `default`, sends no effort parameter. API entries in `connections.json` may set `"reviewOnly": true` to keep the connection and credentials available for review without listing it in `agy-lab models`, conversation or Orchestrator pickers, or allocating model slots; catalogue placement takes effect in newly launched sessions. Review configuration changes apply to the next local review request in both `local` and `google` modes without restarting. Invalid configuration, unavailable accounts/connections and model failures return an error so Antigravity requests manual approval rather than silently falling back to Google. `agy-lab auto-review test` sends a `submit_verdict` protocol probe without executing the sample command, but may consume subscription quota or incur API charges. Whether existing SIWC authorization can call `codex-auto-review` depends on server support; live endpoint access has not been verified, and availability or free usage is not guaranteed.

Google sign-in mode (`agy-lab mode google`; switch back with `agy-lab mode local`): Google and Lab models appear in the same session through a local split proxy, as on the desktop, and requests to Google are forwarded byte for byte. Sign in to Google once inside the terminal; the token is kept under `~/.agy-lab-cli/gemini/` and the original CLI's and desktop's sign-ins are never read or written. Google mode supports the official agy 1.5.16 and 1.5.25–1.5.32 on supported targets. Intel Macs and Linux x64 musl require 1.5.32 for Google mode. Windows and Linux builds verify the official executable before giving the copy its own sign-in storage; the Windows Lab copy is unsigned. Enterprise (GCP) accounts use another endpoint and are not supported yet. Both Orchestrator roles offer the account’s regular chat models and any added Lab models. Planning with Gemini and executing with a third-party model has been verified. The terminal offers the low, medium, high, xhigh and max reasoning levels only.

**Export the CLI cloud request inventory:** Run `agy-lab requests` in another terminal to save the most recently updated run as a JSON file in the current directory. The command prints its path and works in both `local` and `google` modes. Use `agy-lab requests --list` to see run IDs and modes, `agy-lab requests ID` to export one run, or `agy-lab requests --all --output requests.json` to export all retained runs to a new file.

Each run includes request paths, models, CLI response statuses, cache statistics and recorded external calls. `local` records requests through its local model service; `google` records traffic through its split proxy. Reports include model and tool names. Conversation files, configuration and credentials are excluded. `request-inventories/` keeps active runs and the ten most recently finished runs with requests. Earlier Google inventories can also be exported. Local recording starts with the first CLI run after the update.

**Export CLI conversation errors:** Run `agy-lab errors` in your shell to save a redacted text report for the most recent conversation with an error, including its child conversations. The command prints the file’s path in the current directory. Use `agy-lab errors --list` to find conversation IDs, `agy-lab errors ID` to export one conversation, or `agy-lab errors --all --output errors.txt` to export all to a new file. Both modes read the CLI’s saved conversations, covering up to 500 errors from the past seven days. Export uses Node’s built-in [SQLite module](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html) (22.13 or later on the 22.x line).

**Control the current CLI session from a phone or browser:** In `google` mode, sign in and run `agy-lab --remote-control`. Add `--model MODEL_ID` to select a third-party model. Open the printed link with the same Google account and select the computer running Lab. Keep the computer online and its terminal open; enter `/remote-control off` to disconnect and keep working locally. The browser's **Remote Conversations** entry opens Google-hosted sessions, where models added in Lab are unavailable. The `agy-lab` CLI does not accept the cloud `--remote-agent` flag. [Official Remote Control guide](https://antigravity.google/docs/remote-control/)

## Desktop Settings

| Where | Accounts and models | Proxy, sync, diagnostics, and updates |
| --- | --- | --- |
| Default English or Chinese UI | **AGY Lab** below **Customizations** in the sidebar → **Accounts & Models** | **AGY Lab → Environment & Tools** |
| Agy Powertools | **Accounts & Models** | **Settings → AGY Lab** in Powertools |

In this fork, the unified **Accounts & Models** panel adds an **Auto Permission Review** card directly below **API Access**, and API model placement offers **Review only** (*仅审查*). Both are available in the basic edition (sidebar **AGY Lab**) and the enhanced edition (**Powertools → Accounts & Models**). **Accounts & Model Connections…** (*账号与模型连接…*) in the AGY Lab menu, system tray, or Linux application launcher still opens the standalone settings window with the same settings.

For desktop apps installed from upstream source, open **Diagnostics & Updates → Check for updates…** from the settings location above. The updater preserves your installed UI mode. This fork's native installers direct you to this fork's Releases page instead; install the same edition to update without replacing the native package with upstream source.

## Connecting Third-Party Models

1. Open AGY Lab and sign in with your Google account in the main window as usual. Open **Accounts & Models** using [Desktop Settings](#desktop-settings). It has three sections: **Google Accounts**, **ChatGPT Subscription**, and **API Access**.
2. Choose a connection method:
   - **API Access**: Enter the base URL and API key of an OpenAI-compatible service and click **Fetch models** (*获取模型*). The endpoint URL must use HTTPS; unencrypted HTTP is accepted only for localhost and private network addresses (`10.x`, `172.16–31.x`, `192.168.x`, `169.254.x`, IPv6 `fc00::/7` and `fe80::/10`, plus single-label hostnames and `.local`, `.internal`, `.home.arpa` domains), in which case keys and conversations are transmitted in plaintext over the local network. Existing connections can reuse saved credentials from the list. A service's catalog may include non-chat models; use **Test Tools** (*测试工具*) to check tool-calling compatibility. Connections use Chat Completions (`/chat/completions`) by default; if the provider supports it, switch the request format to Responses (`/responses`) in the list, effective from the next request. Official OpenAI and ChatGPT subscription connections pick the format automatically and have no such option. Any model can also be set to **Orchestrator only** (*仅编排*): it can be chosen as an Orchestrator planner or executor but is not listed in the conversation model picker, effective after restarting Lab. Third-party API connections can additionally use **Review only** (*仅审查*) for Auto permission review without appearing in conversation or Orchestrator pickers or consuming model slots.
   - **ChatGPT Subscription (Experimental)**: In the **ChatGPT Subscription** section, click **Sign in with ChatGPT**, finish authorization in your browser, and allow subscription sharing. Click **Fetch models** and choose the subscription models in that same section. Availability depends on account eligibility, authorization, and server-side support; this connection uses shared subscription quota and does not automatically fall back to API billing when limits are reached.
3. Select models and click **Add selected** (*添加所选模型*), then restart Lab. Adding or removing connections requires a restart to refresh the model list. Added models and their reasoning levels appear in the native model picker and in the role lists under **Settings → Models → Orchestrator Settings**.

Under **ChatGPT Subscription**, each added subscription model can independently enable **Also offer Fast** (*同时提供 Fast 版*) and **Also offer Ultra Fast** (*同时提供 Ultra Fast 版*). After restarting Lab, the model picker and both Orchestrator role lists show enabled speed variants alongside Standard, with the same reasoning levels. Enabling a speed does not change the current selection; disabling it and restarting hides that variant. **Test Chat** (*测试对话*) uses Standard. **Test Fast** and **Test Ultra Fast** each send one request to check whether the server accepts it and report the returned `service_tier`: `fast` or `priority` means Fast, and `ultrafast` means Ultra Fast. The ChatGPT subscription backend can echo `default` even when acceleration is active, so verify actual speed from output throughput. Acceleration depends on the account, model and server, and can consume more subscription quota. Lab does not automatically retry at another tier after a rejection.

**Auto permission review model:** In the **Auto Permission Review** card below **API Access** in **Accounts & Models** (or the standalone **Accounts & Model Connections** window), choose **Original default** (*原版默认*), **ChatGPT subscription · codex-auto-review** or a saved **third-party API model**. ChatGPT follows the active account by default or can be pinned to an existing signed-in account; both custom sources offer an optional reasoning effort (unspecified by default). **Test Review Model** (*测试审查模型*) validates the structured verdict protocol without executing the sample command; requests may incur API charges or consume subscription quota, and availability depends on account authorization and server-side model support. Saved review settings apply immediately to the next Auto permission review through the local proxy, without restarting. A removed account/connection, invalid configuration or failed call returns an error and requests manual approval rather than switching to Google's review model; normal conversation and Orchestrator selections are unaffected. Review content is sent to the selected provider, so check its data-handling policy before use. SSH forwarding also activates when only a review override is configured. **WSL retains its transport fallback:** when the local proxy is unreachable and NAT bridging is unavailable, it warns and returns to the official endpoint, where custom review routing does not apply. Desktop and CLI review settings and account stores remain separate.

Reasoning levels are determined in this order: levels you manually checked via **Reasoning** (*推理*) on the model’s row → levels reported by the service in its model list → built-in levels recognized by model name (GPT / o-series, GLM 5.2+, DeepSeek V4, Kimi K3, Qwen4-Max / Qwen3.8, Doubao Seed 2.1, MiniMax M3.1 Flash, Grok 4.5+, Gemini 2.5+). When a level is selected, Lab sends `reasoning_effort` in requests; unchecking all levels offers only the bare model without that parameter, which is useful for services that reject it. Changes take effect after restarting Lab, and **Reset to Auto** (*恢复自动识别*) reverts manual selections.

In **Orchestrator Settings**, you can choose any native chat model available to your account or any added Lab model as the planner or executor. You can also alternate between third-party and official models in the same session. Reading/writing files, running commands, and tool approvals are still handled by Antigravity.

Orchestrator saves role selections as numbers. Lab keeps numbers assigned to disabled model variants and avoids numbers it has seen in the official catalogue. If the range 1200–1650 is exhausted, new variants are marked as omitted. If you removed connections, hid reasoning levels, or changed speed options in an older build, check both saved roles after upgrading.

In the model picker's **Orchestrator** menu, you can pick both the planner (**Orchestrator Model**) and the executor (**Executor Model**) for the current conversation; in custom mode, the composer button and menu row display both as `Planner / Executor` (truncated when long, hover for full names). Any role you pick stays with that conversation when you reopen it or restart Lab, while unpicked roles and new conversations follow **Orchestrator Settings**. Choosing **Default (Gemini Pro)** in the menu uses the official defaults for both roles. If settings are still loading or a selected model is unavailable, Lab shows a message and holds the send.

### Request Routing and Diagnostics

- Only generation requests for a selected third-party model are routed to that provider. Lab reconstructs requests without copying Google headers or project metadata, though it **does send the conversation, code snippets, and tool results required for generation to the selected provider**. Google sign-in, quota checks, and requests for official models still go to Google; Lab only appends your local connections to the returned model catalog.
- **Plan mode and caching:** Lab pins instruction changes and tool restrictions at the turn where they take effect, sending unchanged rules only once between edits. Once both modes' tool definitions are known, subsequent switches can reuse the preceding request prefix. API and ChatGPT subscription connections keep session-level system baselines and tool snapshots, so other sessions' tools and seed-catalogue expiry do not change a live session's catalogue. A rewind reuses the portion that still matches the host's history; compaction that rewrites the opening starts a new prefix. Initial unavailable-tool notes become part of the opening baseline. Instruction updates are checkpointed at history boundaries and retries replace same-boundary updates instead of duplicating them. Tool-less requests use an isolated lane and never inherit tool declarations from the catalogue.
- Official OpenAI Responses uses `allowed_tools` to restrict callable tools. ChatGPT subscriptions and compatible APIs use availability notes and local screening, answering an unoffered call locally instead of passing it to Antigravity; subscriptions do not receive `allowed_tools`. A subscription gets one chance to correct the call; a second rejection stops the request.
- Tool calls use placeholder signatures in the conversation while provider reasoning state stays on this computer for replay. Desktop sessions use SQLite and Google-mode CLI sessions use a per-entry file index, migrating earlier signature records so unrelated conversations do not evict older state. Chat Completions asks for streamed usage, and cache statistics recognize standard, DeepSeek, and compatible read/write fields such as `cache_read_input_tokens` / `cache_creation_input_tokens`; missing usage is not proof of a miss. xAI requests carry `x-grok-conv-id` per conversation. Retention, account changes, and cache routing remain provider-controlled; stable prefixes do not guarantee cache hits.

- Signing in and fetching the subscription model list do not generate a response. Manually running **Test Chat** or a speed test requests one generation. A successful **Test Tools** requests two: one to call the tool and one to read the result. These settings-window tests are separate from the conversation request inventory.
- If **Best of N** model comparison is enabled, selecting a single subscription model still runs it in each configured branch. Include each branch's tool steps when reviewing usage. The subscription route does not accept `max_output_tokens`, so a host-side output limit cannot cap subscription usage. [OpenAI subscription API limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- ChatGPT subscriptions retry only when the request could not have been delivered, such as a failed DNS lookup or connection attempt. If the connection drops and delivery is uncertain, Lab reports it and stops. Other external connections still retry network errors before an HTTP response up to five times (after 1, 2, 4, 8, and 16 seconds). An HTTP error, an interrupted response, or cancellation ends the request.
- **Show Cloud Request Inventory** (*显示云端请求清单*): A user turn may involve several model calls. Under each external route, `recentCalls` lists the time, model, and session for each step. Each record counts generation attempts (including tool corrections) in `generations`, HTTP send attempts in `postAttempts`, and generations with reported usage in `usageReports`. Output includes reasoning. The cache hit rate uses only input for which the provider reported a cache count; `unreportedPromptTokens` records other known input, and a `null` rate means no eligible sample. The inventory does not log headers, credentials, conversation bodies, or file contents. Inspect model and tool names before sharing.
- **Export Error Information…** (*导出错误信息…*) saves a text report for the current conversation, another conversation ID, or all conversations. It includes failures from official models, ChatGPT subscriptions, and third-party APIs, with the cause, status code, and request ID when available. Subagent errors are grouped under the main conversation. Lab keeps up to 500 redacted failures on this device for seven days and prunes them at startup and hourly. After an SSH reconnect, Lab can recover recent conversations that still report a failure.

Electron `safeStorage` encrypts API keys, ChatGPT OAuth credentials, and saved Google account copies in Lab's user data directory. macOS uses Keychain, Windows uses DPAPI, and Linux requires an available GNOME Keyring or KWallet backend. The **Accounts & Model Connections…** window explains how to enable a keyring if one is unavailable. See [SECURITY.md](SECURITY.md) for details and vulnerability reporting.

## Network Proxy

Under **Network Proxy** in [Desktop Settings](#desktop-settings), Lab follows the system proxy by default. You can also choose **Custom proxy** and enter an unauthenticated HTTP, HTTPS, or SOCKS5 proxy, or choose **Direct**. Click **Apply & restart** to change modes or **Redetect** to refresh the current system proxy. Loopback stays direct, existing process proxy settings take precedence, and Lab does not silently fall back to a direct connection when proxy resolution or connection fails. This setting does not change the original app, OS settings, or WSL/SSH remote language server proxy configuration.

The local language server takes static proxy settings; it cannot execute arbitrary per-destination proxy scripts (PAC). When the system returns different routes for known language-server destinations, Lab reports the mismatch instead of choosing one route for all of them. The desktop updater can fetch build dependencies directly or through a single plain HTTP proxy. If the destinations require different routes, a SOCKS5 proxy, or an HTTPS proxy server, the updater stops and explains how to proceed manually; it does not silently switch to direct access.

The standalone CLI uses `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` for model and subscription requests. It does not read desktop Lab settings.

## Multiple Accounts

Both Google and ChatGPT allow keeping multiple accounts signed in, with one "current" account active at a time that you switch manually. In [Desktop Settings](#desktop-settings), open **Accounts & Models**.

### Google Accounts

- **Remember account**: After signing in through the main window, the account appears under **Google Accounts** (*Google 账号*) marked as current.
- **Add**: Click **Add Google Account** (*添加 Google 账号*); the main window becomes signed out (with the previous account saved), allowing you to sign in to another account in the main window.
- **Import RT / JSON** (*导入 RT / JSON…*): Paste a bare refresh token, a Cockpit-style email-and-RT record, or a complete personal Antigravity backup, or select a file. If a file contains multiple accounts, select each one individually. Complete backups are checked with Google using their `access_token`; for a bare RT or an expired access token, Lab renews it with the same grant's RT and checks the email, client, `aicode` permission, and expiry. An email in the file is only a cross-check. Importing encrypts and saves the account without switching; click **Switch** to use it. Missing or expiring target credentials are renewed first, and a failed renewal leaves the current account signed in.
- **Automatic renewal**: Lab checks saved, inactive Google sign-ins about 10 minutes before their access tokens expire, at startup, and when the computer wakes. When the native service confirms a working login but keeps the refreshed token in memory, Lab verifies the signed-in email and lets you switch back to that saved login for 45 minutes before checking again. After a temporary failure, Lab retries in 15 minutes; click **Switch** to retry sooner. If the row asks you to sign in again, use **Add Google account**.
- **Switch**: Click **Switch** (*切换*) on the target account's row. If that account is already being refreshed, Lab uses the same request. You can switch to a ready account while another one refreshes. The main window reloads and local conversation history is shared across accounts.
- **Remove**: Forgets the account locally only; it does not revoke Google authorization.

**Distribution configuration**: RT / JSON import is optional and disabled in default builds. To enable it, place the Google **installed** client JSON authorized for desktop redistribution at `build/source/google-oauth-client.json`, or point `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE` to it. It must match the client that issued the RT and the client used for native renewal. The build writes the configuration into the Lab copy; without it the interface hides **Import RT / JSON** and only **Add Google Account** native sign-in is available. `python3 scripts/package_installer.py` builds a package without import support unless `--google-import` is passed.

Do not use the main window's built-in sign-out button when switching accounts: it causes Google to invalidate that account's credentials, preventing you from switching back to it later.

The language server manages the current account's credentials. When switching accounts, Lab updates only its own login entry. macOS uses Keychain, and Windows uses Credential Manager. Linux account switching and import require a Secret Service provider offering the `login` collection and system Python 3 libsecret bindings (such as `python3-gi` and `gir1.2-secret-1` on Debian/Ubuntu). The language server can use Lab's isolated local file storage for single-account sign-in when Secret Service is unavailable. Lab encrypts other account copies via `safeStorage`. Upstream verified account switching with real accounts on macOS Apple Silicon. Switching on macOS Intel, Windows local workspaces, and Linux desktop remains unverified. WSL workspace logins are stored inside the distro and do not support switching.

### ChatGPT Accounts

- **Add**: Click **Sign in with ChatGPT** or **Add account** (*添加账号*) and authorize in your browser. Authorization applies to whichever ChatGPT account is currently signed in to that browser, so switch accounts in your browser first before adding another; the same account cannot be added twice.
- **Switch**: Click **Switch** (*切换*) on the target account's row. Starting with the next request, requests use that account's shared subscription quota with no restart needed. Adding an account does not switch to it automatically—only the first account becomes current automatically.
- **Remove**: Signs out that account and attempts to revoke authorization; if the removed account was current, Lab switches to the next one in the list.

For live 5-hour and weekly quota and reset times, click **Authorize quota** (*授权查额度*) on the ChatGPT account's row and approve access in your browser as that same account. Quota authorization is separate from model sign-in. **Disconnect quota** leaves model access signed in. Lab can also show quota from recent subscription responses or a local Codex CLI signed in to the same account. If quota is unavailable, Lab shows its own recorded usage when available.

Added subscription models are shared across all ChatGPT accounts. If accounts have different plans, a model may be unavailable on another account. Use **Fetch ChatGPT models** again while that account is active. The first request after switching accounts will not hit the prompt cache.

Open the native context and quota indicator next to the composer to see the **active ChatGPT account** under **Usage**. The popover shows each available 5-hour or weekly limit once a remaining percentage is available, along with the reset time when provided. The account management page shows quota and its source for each account.

## Rules and Skills Shared with the Original App

On startup, Lab links the global rules file `~/.gemini/GEMINI.md` and the global Skills directories to the original app's copies, so edits on either side show up in both. Conversations, projects, and global MCP are separate by default and can be synced as described below. Plugins and sign-ins stay separate. Put global Skills in `~/.gemini/config/skills/<name>/SKILL.md`: this is where the original Antigravity reads them (`~/.gemini/skills` is linked too, but the original app does not load Skills from it). If the original app has none of these yet, Lab moves its own rules or Skills there before linking, or creates an empty Skills directory. A previous Lab copy that conflicts with the original is kept under a `*.lab-local` name. Changes take effect after restarting Lab.

## Syncing Conversation History and Projects with the Original App (Optional)

Under **Conversations & Projects** (*对话记录与项目*) in [Desktop Settings](#desktop-settings), choose **Separate** (*独立*, the default) or **Shared** (*同步*), then restart Lab. If sync is already enabled, just restart after upgrading.

- **Shared**: Lab links its conversations, conversation artifacts (`brain`), annotations, chapter titles and conversation locks (`presence`) to the directories of the same names in the original app's `~/.gemini/antigravity/`, so both apps see the same conversations. Lab's previous history is kept under `*.lab-local` names and is not merged into the original app's. The conversation summary database and index stay separate; the language server rebuilds them from the conversations directory on startup. Each app keeps its own knowledge base and sign-in state.
- **Projects**: Both apps use `~/.gemini/config/projects/` for project menus, resources, permissions and setup scripts, including any saved “Not in Project” settings. When sync is enabled, Lab adds its existing projects by ID. Distinct projects with the same name are kept, with a numeric suffix on the Lab copy. For matching IDs, the original app's version is active; Lab keeps its pre-sync version in `config/projects.lab-local/`.
- **Separate**: Lab restores the conversations and projects it had before syncing. Anything created or edited while synced stays in the original app's directories.
- Do not run both apps at once while synced: they may overwrite each other's conversation list or project edits. If the original app is running when Lab opens, Lab asks you to quit it first.
- If Lab and the original app are signed in to different Google accounts, each will see the other account's conversations once synced. A third-party model conversation continued in Lab can only switch to one of the original app's models when opened there.
- WSL workspaces follow this setting too: when Lab connects to a distro, it syncs conversations and projects with the original app's `~/.gemini` inside that distro. The distro needs Python 3.7 or later. Windows and each distro keep their own records, so a WSL workspace shows only what the original app has in the same distro. SSH host history stays separate.

## One-click standalone installation

Start with a supported official Antigravity version. Extract the entire desktop installer ZIP to a writable folder. On macOS, double-click **Install.command**; on Windows x64, double-click **Install.cmd**. On Linux x64, run `sh Install.command` from the extracted folder. The installer identifies the original app, obtains and verifies the build materials, and builds a separate **Antigravity Lab** on your computer.

The default parent directories are `~/Applications` on macOS, `%LOCALAPPDATA%\Programs` on Windows, and `~/.local/opt` on Linux. When upgrading, the installer keeps your existing Lab app. To install the new version alongside it, choose another parent directory when prompted or pass `--install-dir`. Use `--source` to locate a custom Antigravity installation.

The first download needs internet access. On macOS, install Python 3.9 or later before running the installer; Apple's Command Line Tools are not required. Missing Node.js runtimes, and missing Python runtimes on Windows and Linux, are prepared locally in the extracted project. All three desktop installers offer the UI modes available for your Antigravity version: English (default), standalone Chinese localization (`antigravity-zh`), or **Agy Powertools (includes Chinese localization)**. Press Enter to keep English; non-interactive installs also default to English. Pass `--zh` or `--powertools` to select/override a checkout, or `--no-zh` / `--no-powertools` to skip bundled resources. See [Local Build](#local-build) for supported versions and SSH setup.

To package an installer, run `python3 scripts/package_installer.py` from the repository root. All three desktop packages embed both the Chinese UI resources (`agy汉化补丁` next to the repository, or `AGY_LAB_ZH_PROJECT` / `--zh-project`) and `Agy Powertools` (`build/source/agy-powertools` or `agy-powertools` next to the repo, or `AGY_LAB_POWERTOOLS_PROJECT` / `--powertools-project`; pass `--no-powertools` to omit). Standard and Google Import also embed the SSH language server and need `build/source/linux-server-2.42.0/language_server-linux-x64` (or `AGY_LAB_LINUX_SERVER` / `--linux-server`), verified against its registered hash. Pass `--no-ssh` for Lite. When packaging a release, pass the verified host versions to `--zh-compatible`; the installer and update manifest use the same list. RT import is independent of those resources; pass `--google-import` with a client at `build/source/google-oauth-client.json` or `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE`. For example:

```sh
python3 scripts/package_installer.py --output dist/installers/Antigravity-Lab-Installer.zip
python3 scripts/package_installer.py --google-import --output dist/installers/Antigravity-Lab-Installer-Google-Import.zip
python3 scripts/package_installer.py --no-ssh --output dist/installers/Antigravity-Lab-Installer-Lite.zip
python3 scripts/package_cli_installer.py --output dist/installers/Antigravity-Lab-CLI-Installer.zip
```

Release packages accept only Powertools sources with a registered digest. Desktop packages in the same release must all include or all omit Powertools. Local builds can still use a checkout of your choice with `--powertools <directory>`.

## Syncing Global MCP Configuration and Installing Plugins

Under **MCP & Plugins** in [Desktop Settings](#desktop-settings), select **Separate** (default) or **Shared**, then restart desktop Lab.

- **Shared**: At every launch, Lab copies the original app's global `~/.gemini/config/mcp_config.json` (accepting native empty files, JSONC comments, and trailing commas), including server settings, environment variables, headers, and any static credentials they contain. The original file is never changed. Edit the global configuration in the original app while syncing. If the source file is absent, Lab uses an empty global MCP configuration. Only sync commands and endpoints you trust.
- **WSL workspaces**: Follow the same setting. When connecting to a distro, Lab copies that distro's original `~/.gemini/config/mcp_config.json` one-way (requires Python 3.7+ in the distro and a desktop package with WSL support — Standard or Google Import). Windows local and per-distro configurations remain separate. This setting does not apply to CLI or SSH environments.
- **Separate**: Switch back and restart to restore your pre-sync Lab configuration. If both the backup and an edited synced copy exist, Lab will not overwrite the edits. Move the edited copy aside before restarting. In Separate mode, use **Import MCP JSON…** to preview a credential-free JSON or JSONC file and import selected servers into the local desktop configuration. Existing servers are preserved and the language server keeps running. WSL uses the per-distro sync described above.
- **Plugins, OAuth sign-ins, and tool approvals** stay separate. Install plugins and authorize services within Lab as needed.

## Local Build

Requires Python 3.9+, Node.js 22.12+, and `@electron/asar`.

1. Run `npm ci` at the repository root to install the locked build tools; alternatively, use a globally installed `asar` on `PATH`.
2. Download the Electron zip for your platform and `SHASUMS256.txt` from the [official Electron 44.9.1 release page](https://github.com/electron/electron/releases/tag/v44.9.1), place them in `build/source/`, and rename the checksum manifest to `electron-44.9.1-SHASUMS256.txt`.
3. Run the command for your platform below. Existing outputs are not overwritten; to build side-by-side, pass `--output` to specify another path under `dist/`.

### macOS

Requires Antigravity with a valid Google signature: Apple Silicon supports **2.35.1, 2.35.2, 2.36.0, 2.37.0, 2.38.0, and 2.39.0**; Intel supports **2.36.0, 2.37.0, 2.38.0, and 2.39.0**. Apple Silicon defaults to `/Applications/Antigravity.app`:

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app
```

Outputs to `dist/Antigravity Lab.app`. The build script verifies the original app's signature and the Electron archive, then locally signs the launcher and language server in the copy.

When building the Intel version, point `--source` to `Antigravity.app` from the official Intel dmg and place `electron-v44.9.1-darwin-x64.zip` in `build/source/`. The build script automatically chooses the Electron archive matching the source app's architecture; you can build the Intel version on Apple Silicon and vice versa.

Upstream built the Intel version on Apple Silicon, verified signatures, and started the patched language server under Rosetta. Native Intel Mac operation and post-login functionality remain unverified.

### Windows x64

Requires the installation directory of original Windows x64 Antigravity **2.35.1, 2.35.2, 2.36.0, 2.37.0, 2.38.0, 2.39.0, 2.40.0, 2.41.1, 2.41.2, or 2.42.0**. Outputs a portable directory `dist\Antigravity Lab\`. 2.36.0 has been built and launch-checked while signed out on Windows; post-login usage (including Google account switching) has not yet been verified on Windows:

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity"
```

Windows does not rely on the Authenticode status of installed executables: `Antigravity.exe` and `language_server.exe` in supported versions are `NotSigned` after installation, whereas the official NSIS installer itself carries a valid Google LLC signature. The build verifies `resources\app.asar` and `resources\bin\language_server.exe` under `--source` against registered version-specific hashes, along with a deterministic tree hash of relative file paths and contents under `resources\app.asar.unpacked`, and checks the version and patch anchors inside the ASAR. The build also aborts if any unregistered `.exe`, `.cmd`, `.bat`, `.ps1`, or `.js` file is present under `resources\bin\`. The Electron ZIP is verified using its accompanying official SHA-256 manifest, and the Electron version inside the archive is checked.

`--installer` is an optional extra provenance check. Only when explicitly passed does the script require the NSIS installer to have a valid Google LLC Authenticode signature and a product version matching the verified installation directory. The script does not search for an installer automatically:

```powershell
python scripts\build_app.py --source C:\path\to\antigravity --installer C:\path\to\Antigravity-x64.exe
```

If the language server copy has no PE certificate table, the build skips certificate cleanup; if a trailing certificate block is present that becomes invalid after patching, the build strips it from the copy and zeroes the PE checksum. The Windows copy uses a separate data directory, Windows credential isolation, the `agy-lab://` callback, a system tray entry, and the `com.local.agy-lab` AppUserModelID.

The Windows build uses only Python and `asar`, so you can also run the same command (without `--installer`) on macOS against an original Windows installation directory; input hashes compute identically on both platforms.

#### WSL Workspaces (Experimental)

Supports 2.36.0, 2.37.0, 2.38.0, and 2.39.0. The 2.36.0 build was verified on Windows + Ubuntu to install and launch the bundled Linux language server inside the distro; sign-in and third-party model handoff have not yet been verified.

WSL workspaces require bundling the matching version of the official Linux x64 language server at build time ([2.39.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-x64), [2.38.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64), [2.37.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64), [2.36.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64)). The build verifies it against the registered SHA-256, patches it, and bundles it with Lab:

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server C:\path\to\language_server-linux-x64
```

Use the **Desktop Standard** or **Google Import** installer with a matching Linux server for WSL 2 on Windows x64. Lite is for local workspaces. When a WSL workspace opens, Lab probes the Windows model proxy using the distro's `bash`. If the proxy cannot be reached directly, as with default NAT networking on **Windows 10**, Lab uses the distro's `python3` (3.7 or later) to start a local helper and carries model requests and desktop callbacks through `wsl.exe`. Keep the existing WSL network and internet proxy settings. If the helper cannot start, the session uses only official Google models. Check the distro's Python version and reopen the workspace to retry.

Lab uses separate `~/.agy-lab-server` and `~/.agy-lab` directories and links global rules and Skills to the distro's original `~/.gemini`. The NAT connection has been tested with local model streams, concurrent requests, cancellation and desktop callbacks. Sign-in and model handoff still need verification on a real Windows 10 installation.

### Linux x64

**Experimental**: builds and launches while signed out, though post-login functionality has not yet been verified on a real Linux desktop (see the end of this section). Supports official Linux x64 Antigravity **2.35.1, 2.35.2, 2.36.0, 2.37.0, 2.38.0, 2.39.0, 2.40.0, 2.41.1, 2.41.2, and 2.42.0**; the local builder also carries upstream Linux ARM64 support, and does not require installing or running the original app. Download the desktop archive ([2.39.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/linux-x64/Antigravity.tar.gz), [2.38.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/linux-x64/Antigravity.tar.gz), [2.37.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/linux-x64/Antigravity.tar.gz), [2.36.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/linux-x64/Antigravity.tar.gz)), the official `electron-v44.9.1-linux-x64.zip`, and its checksum manifest into `build/source/`, renaming the manifest as described above. After extracting, run from the repository root:

The fork targets Ubuntu 22.04, 24.04, and 26.04 x64.

```sh
python3 scripts/build_app.py --source /path/to/Antigravity-x64
python3 "dist/Antigravity Lab/install.py"
```

The build checks the original ASAR, unpacked resource tree, language server, and Electron archive against official inputs. The result is a directory build at `dist/Antigravity Lab/` with an `agy-lab` launcher. Pass `--zh /path/to/antigravity-zh` for the Chinese UI. The user installer creates the desktop launcher, the Connections action, and the `agy-lab://` handler. Uninstall using the installed copy's `install.py --uninstall`. The DEB installs the same launcher system-wide under `/opt/agy-lab`. Both uninstall methods preserve the Lab profile, which defaults to `~/.config/AGY Lab`.

The Linux installer supplies an AppArmor profile bound to the Lab executable for systems that restrict Chromium's user namespaces. The DEB installs the profile on hosts with AppArmor ABI4. Google account management requires the keyring and Python bindings listed above. See the Chinese README's Linux section for dependency and setup details.

The user installer or DEB package manages the Linux desktop entry, including Accounts & Model Connections, Show Cloud Request Inventory, Export Error Information, and Check for Updates. Re-run the directory installer after moving a directory build.

Lab and language server data reside by default in `~/.config/AGY Lab/` (or `AGY Lab/` under `$XDG_CONFIG_HOME` if set). As on other platforms, conversations, projects, and global MCP stay separate unless you turn on sync.

### SSH Remote Hosts (Experimental)

**Not yet verified against a real host or a real account.** Lab rewrites the original app's built-in SSH remote support: the host runs Lab's patched language server in Lab's own directories, fully isolated from the original app.

#### Building

macOS and Windows builds need the official Linux x64 language server (shared with WSL; [2.39.0 download](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-x64), [2.38.0 download](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64), [2.37.0 download](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64), [2.36.0 download](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64)); the build verifies its hash, patches it, and ships it with Lab. The Linux desktop build uses its own language server and does not need this option:

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app --linux-server /path/to/language_server-linux-x64
```

The `Antigravity-Lab-Installer.zip` and `Google-Import.zip` one-click packages embed this language server: on macOS and Windows, SSH is enabled automatically when the bundled server matches the original app version. For a different supported version, pass its matching official server with `--linux-server`. `Antigravity-Lab-Installer-Lite.zip` omits the bundled language server and installs with SSH and WSL disabled. To build any package without SSH, pass `--no-ssh` during installation (all three platforms): every SSH connection (new, `--ssh-host` on the command line, restored windows, automatic reconnects) is refused at the first step with an explanation; no forward is opened and no token is created. The SSH entry in the UI comes from the language server's built-in UI and still shows. On macOS, `--no-ssh` cannot be combined with `--linux-server`; on Windows, `--linux-server` is still used for WSL. Manual builds without `--linux-server` (and without `--no-ssh`) fail when connecting, at the step that uploads the language server.

#### Host Requirements

- Linux x64 with a POSIX `sh` and `gzip`; arm64 and Windows hosts are not supported.
- Antigravity 2.36.0, 2.37.0, 2.38.0, and 2.39.0.
- For third-party models, the host's sshd must allow TCP forwarding (`AllowTcpForwarding`), and the host needs `curl` or `wget`.

#### Known Limitations

- **The first connection uploads about 225 MB**: Lab always uploads its own language server from your computer and never downloads the original on the host; the same patch version is not uploaded again.
- **Third-party models depend on this computer**: once third-party connections are configured, all of the host's model requests (Google's included) go through the forward to this computer. After you disconnect, agents still running on the host cannot call any model; in the original app they keep working. Without third-party connections the host talks to Google directly, as in the original app.
- **No per-host opt-out**: as long as Lab has third-party connections, every SSH host uses the forward.
- **A remote server that is already running keeps its route**: a server started before you added third-party connections still talks to Google directly; use Stop Server in the remote window, then reconnect.
- **Connecting to an older server by alias**: if the server has no forwarding marker, Lab warns that it cannot confirm the forward. Connect once using the original address so aliases with the same configuration can reuse the forward, or stop the remote server and reconnect.
- **When the port is taken**: if a session from before sleep still holds the port, the server started this time uses Google models only; restart the remote server once the old session is gone. If another user's process holds it, Lab gives the host a new port and token and tells you; a remote server still running cannot call any model until it restarts.
- **Effect on commands the agents run on the host**: they inherit the uppercase `HTTP_PROXY`. curl, wget and apt ignore the uppercase variable and are unaffected; Go and Python tools fetching external plain `http://` URLs are refused (`https://` and local addresses are unaffected), so run such commands without `HTTP_PROXY`. These commands can also read the token; they already run as you.
- **Other**: the development variables `ANTIGRAVITY_SSH_LS_VERSION` / `ANTIGRAVITY_SSH_LS_REMOTE_PATH` have no effect in Lab. Remote windows may not show the Chinese UI. The usage plugin cannot read data on the host.

#### How It Works

- **Directories**: on the host, Lab installs into `~/.agy-lab-hub-server`, keeps its data in `~/.agy-lab/gemini`, and stores sign-in credentials only in Lab's own location; the original app's `~/.antigravity-hub-server`, `~/.gemini`, and the account signed in there are left untouched. Global rules and Skills are symlinked to the original app's `~/.gemini` copy on the host.
- **Token**: other users on the host can also reach the forwarded port, so each host has its own random token. The token lives only in the remote language server's `HTTP_PROXY` environment variable (readable only by you and root), never in command-line arguments; locally it is stored encrypted in `ssh-forwards.json` in Lab's data directory. This computer only accepts Cloud Code requests that carry a valid token.
- **Check**: each time the host starts a language server, it first runs a one-time check with `curl` or `wget` to confirm the port really leads to this computer; only then does the new server use the forward.

### Optional: Chinese UI

The Chinese UI comes from [antigravity-zh](https://github.com/Fanch-hui/antigravity-zh) (MIT license) by the same author. This repository contains only the integration code without bundling its source code or glossary—simply point the build to a checkout of it. The build executes code in that directory, so verify the source is trustworthy before using a copy from elsewhere:

```sh
git clone https://github.com/Fanch-hui/antigravity-zh.git /path/to/antigravity-zh
python3 scripts/build_app.py --source /Applications/Antigravity.app --zh /path/to/antigravity-zh
```

The one-click installer embeds the localization project's `src/`, `runtime/`, and `locales/` in the ZIP and offers a mutually-exclusive UI choice at install time (Chinese UI vs. Agy Powertools); no checkout is needed. Pass `--zh /path/to/antigravity-zh` to use your own checkout instead, or `--no-zh` to turn Chinese off. The build runs the localization project's UI compatibility check first and stops if it fails; after a new version of Antigravity is released, wait until `antigravity-zh` supports that version before building with the Chinese UI. The translation script runs only after the main UI document is ready, opens no debugging ports, and does not affect built-in browser tabs.

### Optional: Agy Powertools Enhanced UI

You can opt into integrating the open-source [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) project (MIT license) at install or build time for its built-in interface localization (including Chinese), compact layout, border beams, usage dashboard, session branching, and in-place message editing. Choose Powertools or the separate `--zh` localization patch:

```sh
git clone --branch v2.20.21 https://github.com/WhiteBr1ck/agy-powertools.git /path/to/agy-powertools
python3 scripts/build_app.py --source /Applications/Antigravity.app --powertools /path/to/agy-powertools
```

At build time, AGY Lab adapts Powertools to run over an in-process Electron IPC bridge without opening any CDP debugging port, scoped strictly to default-session Hub windows (never built-in browser tabs) and isolated inside AGY Lab's own profile directory so original `~/.gemini/antigravity`, `~/.codex`, and keychains are never touched. The build disables Powertools account switching and its keychain access, no-TUN proxy relaunch, standalone launchers and updates, usage tracking for the original CLI and external ACP clients, SSH and multi-device usage sync, external subagent MCP, and companion plugins. Lab manages accounts, models, and quota, and its updater preserves the Powertools variant across upgrades.

Features under **Experimental & Risky** are off by default and can be enabled individually: stage updates, parallel search and read, context targets, background Google quota refresh and manual forced refresh, auto-allow permission prompts, the side-question fork fallback for conversations with subagents, local HTML previews, online translation (reasoning, activity summaries, and sidebar titles), AI assistance, local safety-check usage, and WebDAV. Custom AI provider and WebDAV credentials are encrypted using system secure storage and used only in the main process. Local UI translation is unchanged.

In Powertools mode, open the dial next to the composer to see per-model generation speed and cache reuse. Use the **All** view for the subagent summary and context usage. The dial uses the same speed calculation as the extension below. The native Antigravity context and quota indicator is enabled by default in Lab, and a saved choice to turn it off is kept.

**Accounts & Models** shows the latest quota snapshot recorded while each saved Google account was active. Inactive accounts are not refreshed in the background. **Overview** separates usage from Google subscriptions, ChatGPT subscriptions, and external models. Its current weekly quota view defaults to Google subscription usage.

In **Powertools → Pricing**, choose **Standard** or **API promo** as the basis for cost estimates. Built-in rates are matched to the recorded Standard, Fast, or Ultra Fast tier where available. Use **Edit price** for a listed model or **Add model** and enter the model ID. Enter input and output prices in USD per million tokens, with optional cache read and write prices. Manual prices take precedence over the built-in rates. Use **Reset to default** to undo an override. The price table is for cost estimates and does not add a model connection, change subscription limits, or affect your provider's bill.

### Optional: Context & Usage Panel

The enhanced edition bundles the patched panel described below; basic edition users can install it manually.

Generation speed divides total output by total streaming time across up to 20 recent qualifying calls, excluding the wait for the first token. An end-to-end estimate is shown only if no streaming samples qualify.

[agy-context-speed](https://github.com/Fanch-hui/agy-context-speed) is an Antigravity side-panel extension by the same author that shows context usage, generation speed, cache hits, and usage statistics. Its install script targets the original app; because Lab's data directory is separate, this repository provides `plugins/agy-context-speed.lab.patch` so the extension reads only Lab's own sessions and adds third-party model statistics (equivalent API cost estimates, not subscription billing). The current session’s third-party costs appear under **All**; the separate third-party period view shows this week and this month only. The patch corresponds to upstream commit `d4344b1`:

```sh
git clone https://github.com/Fanch-hui/agy-context-speed.git
cd agy-context-speed
git switch --detach d4344b1
git apply -p1 /path/to/agy-lab/plugins/agy-context-speed.lab.patch
```

Then, with Lab completely quit, manually install it into Lab's data directory (`~/Library/Application Support/AGY Lab/gemini/config` on macOS, `%APPDATA%\AGY Lab\gemini\config` on Windows, or `~/.config/AGY Lab/gemini/config` by default on Linux):

1. Copy `plugin.json`, `sidecars/`, and `README.md` to `plugins/agy-context-speed/` inside that directory.
2. Add `"sidecars": { "agy-context-speed/monitor": { "enabled": true } }` to `config.json` in that directory (if `sidecars` already exists, add only that entry).

Do not run the extension's own install script on the patched copy—it installs to the original app's `~/.gemini`. After reopening Lab, open the panel from **⋮ → Extensions → Context & Speed** in the top-right corner of a conversation. Data from WSL sessions lives inside the distro and cannot be read by the panel.

### Verification & FAQ

- `npm test` runs the automated tests and does not require an Antigravity package or real accounts. The local HTTP server used in tests needs access to `127.0.0.1`. Real sign-in, UI behavior, and Orchestrator handoff require manual verification.
- `python -m unittest discover -s test -v` runs the Python unit tests, including PE/ELF patching and build input validation, without requiring a real installer or PowerShell.
- **Build fails after upgrading the original app**: This project validates against supported versions, input hashes, and patch anchors, and does not guarantee compatibility with newer versions. Use a supported version or wait for updates rather than bypassing verification.
- **macOS reports that the app cannot be verified**: Lab is a locally built, ad-hoc signed copy rather than a Google-signed or Apple-notarized release. Confirm you trust the source files and build process first, then follow the macOS prompts; do not disable system-wide security checks.

## Community

Join the [LINUX DO](https://linux.do) community to discuss usage, report issues, and share configurations.

## License

This project's own source code is licensed under the [MIT License](LICENSE). Antigravity, Electron, `antigravity-zh`, Agy Powertools, and `agy-context-speed` remain subject to their respective license terms.
