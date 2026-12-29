# Desktop Guide and Sync

[← Back to README](../../README.en.md) | [简体中文](../desktop.md)

## Settings Entry Points

| Task | Default Native UI | AGY Lab enhanced UI |
| --- | --- | --- |
| Accounts, quota, adding and testing models | Sidebar **AGY Lab** (below **Customizations**) → **Accounts & Models** | **AGY Lab → Accounts & Models** |
| Proxy, external model idle timeout, subagent model policy, conversation/project & MCP sync, diagnostics, updates | Sidebar **AGY Lab → Environment & Tools** | **AGY Lab → Settings → AGY Lab** |

You can also open **Accounts & Model Connections…** (*账号与模型连接…*) from the AGY Lab menu, the Windows/Linux system tray, or the Linux application launcher context menu.

---

## Connecting Third-Party Models

1. Sign in with your Google account in the main window and open **Accounts & Models** (sections: **Google Accounts**, **ChatGPT Subscription**, **API Access**).
2. Choose a connection method:
   - **API Access**: Pick an API format (OpenAI Chat, OpenAI Responses, Claude / Anthropic Messages, or Google Gemini), enter the base URL and API key, and click **Fetch models** (*获取模型*); existing connections can reuse saved credentials. If the endpoint does not serve a model list, use **Add manually** (*手动添加*) to enter a model ID.
     - **To change an API key**, fetch models using the same base URL and the new key. Select the models to update and save. Check the host and models in the dialog, then choose **Replace and save**. Existing chats and Orchestrator tasks use the new key on their next request and keep their settings. Cancel to discard the entire batch.
     - **Protocol**: HTTPS is required. Plain HTTP is allowed only for localhost and private network addresses (`10.x`, `172.16–31.x`, `192.168.x`, `169.254.x`, IPv6 `fc00::/7` and `fe80::/10`, single-label hostnames, and `.local`, `.internal`, `.home.arpa` domains), where keys and conversations travel in plaintext over the local network.
     - **Wire Format & Testing**: Defaults to Chat Completions (`/chat/completions`); switch to Responses (`/responses`), Claude (`/v1/messages`), or Google Gemini (`/v1beta/models/...:streamGenerateContent`) while adding or in the list (takes effect on the next request). Entering an Anthropic or `generativelanguage.googleapis.com` base URL auto-detects the format. Official OpenAI and ChatGPT subscriptions select the format automatically. Use **Test Tools** (*测试工具*) to check tool-calling support.
     - **Orchestrator Only** (*仅编排*): Exposes the model only in Orchestrator planner/executor lists and hides it from the conversation model picker (restart required).
   - **ChatGPT Subscription (Experimental)**: Click **Sign in with ChatGPT**, approve authorization and subscription sharing in your browser, then click **Fetch models** in the same section. Availability depends on account eligibility, authorization, and server support; uses shared subscription quota and never automatically falls back to API billing.
3. Select models, click **Add selected** (*添加所选模型*), and **restart Lab** (adding or removing connections requires a restart). Models and reasoning levels appear in the native model picker and **Settings → Models → Orchestrator Settings**.

On desktop `2.38.0`–`2.40.0`, `2.41.1`–`2.41.2`, `2.42.0`, `2.43.0`, or `2.43.1`, restart Lab after enabling **Gemini API Key** in Settings. GPT and other Lab models remain available for ordinary local chats. Gemini uses the key in Settings. Lab models use their own connections. Switch models within the same conversation to retain its context. MCP and shell tools keep the current project's configuration and permissions.

**Orchestrator with a Gemini API key (experimental)** lets you use Gemini or a Lab model in either role on the local desktop. For example, open **Orchestrator**, select Gemini or another Lab model under **Orchestrator Model**, then choose GPT under **Executor Model**. Each role uses its own connection’s credentials and quota. Orchestrator-only models are available for both roles. Execution uses the connection’s Orchestrator context setting.

### Subscription Speed Variants (Fast / Ultra Fast)

Under **ChatGPT Subscription**, each added model can independently enable **Also offer Fast** (*同时提供 Fast 版*) and **Also offer Ultra Fast** (*同时提供 Ultra Fast 版*) (restart required; disabling and restarting hides the variant without changing the active selection).

- **Testing**: **Test Chat** (*测试对话*) uses Standard. **Test Fast** and **Test Ultra Fast** each send one request and report the returned `service_tier` (`fast` or `priority` for Fast, `ultrafast` for Ultra Fast).
- **Caveats**: The ChatGPT subscription backend may echo `default` even when acceleration is active—judge acceleration by actual output throughput. Faster tiers may consume more quota, and Lab never retries at another tier after a rejection.

### Context windows

Set these per connection in **Accounts & Models**, then restart Lab. **Ctx** applies to ordinary chats and Orchestrator planning. New models default to 512K, capped downward only when the provider's reported maximum context window is smaller; manual settings survive a refresh.

Leave **Orch Exec** blank to follow the planner in the current conversation. Switching planners from 512K to 800K also changes the external executor's window from 512K to 800K. Other conversations and the executor's ordinary chats keep their own settings. Automatic selection respects a lower capacity reported by the executor's provider. If the planner catalogue has no usable limit, Lab uses the executor's ordinary window.

Both fields accept 8K–10M. Enter a value in **Orch Exec** to fix the execution window. Clear it and move focus away to follow the planner again. For older connections, fetching and saving the model list again can fill in missing provider capacity data while preserving manual settings.

AGY controls handoffs and compaction. When both roles use the same model and reasoning level, AGY can keep the task with the planner. Both roles share the conversation history, so compaction during execution can shorten the history available to the planner when it resumes.

### Reasoning Levels

New models default to all reasoning levels genuinely supported by that model: provider-reported levels from `/models` take precedence, followed by built-in model-name recognition (GPT / o-series, Claude 3.7+, GLM 5+, DeepSeek V4 / Flash, Kimi K3, Qwen3.5+ / Qwen4, Doubao Seed 2.0+, MiniMax M3+, Grok 3 Mini / 4.3+, Tencent Hunyuan Hy4, Gemini 2.5+); unrecognized or non-reasoning models default to no `reasoning_effort` parameter. Refreshing the model list preserves existing selections. You can still toggle levels manually under **Reasoning** or choose **Auto-detect** to restore automatic selection.

- Selecting a level sends `reasoning_effort` in requests; **unchecking all levels** exposes the bare model without that parameter (useful for providers that reject it).
- Restart Lab to apply changes.

### Orchestrator & Per-Conversation Role Picker

- **Global Settings**: In account mode, open **Settings → Models → Orchestrator Settings**. Any native chat model available to your account and any added Lab model can serve as planner or executor. You can alternate between official and third-party models in the same session. File I/O, shell commands, and tool approvals remain handled by Antigravity.
- **Per-Conversation Picker**: In the model picker's **Orchestrator** menu, pick **Orchestrator Model** (planner) and **Executor Model** (executor) independently for the current conversation. In custom mode, the composer button and menu row show `Planner / Executor` (hover for full names). Picked roles persist per conversation across reopens and restarts; unpicked roles and new conversations follow **Orchestrator Settings**. **Default (Gemini Pro)** resets both roles to official defaults. Lab holds sending with a notice if settings are still loading or a selected model is unavailable.
- Orchestrator stores role choices as numbers. Lab assigns IDs in `M800–M1650`, keeps disabled variants’ IDs and avoids known official IDs. Picker choices take priority over execution contexts. When capacity runs out, each connection shows how many variants failed to load and how many lack some execution contexts. If you removed connections, hid levels or changed speeds in an older build, verify both saved roles after upgrading.
- **Model Selector Display**: The composer trigger hides the provider suffix (keeping the full name in its hover tooltip). Dropdown rows and the Orchestrator submenu also omit the provider suffix when there is no name collision while attaching the full name as a tooltip, preserving canonical labels underneath for Powertools attribution and pricing.
- **Scheduled Review Cadence**: Supported desktop builds (2.41.1, 2.41.2, 2.42.0, 2.43.0, 2.43.1) expose Orchestrator scheduled review under **AGY Lab → Environment & Tools** (**AGY Lab → Settings → AGY Lab** in Powertools mode). The interval counts executions from 30–60 (default 30, recommended 45). Applying restarts the language service; restart the remote language service separately for SSH.

### Subagent Model Policy

Configure globally allowed subagent models as needed under **Accounts & Models / Environment & Tools** (**AGY Lab → Environment & Tools** in native UI; **AGY Lab → Settings → AGY Lab** in Powertools mode).

- Off by default, preserving standard subagent behavior. When enabled, select at least one model (grouped into Official, ChatGPT Subscription, and API Access, with filtering) or enable **Allow inherit parent model** (*允许跟随主代理 (inherit)*).
- Saved to `subagent-models.json` in Lab’s data directory and applied immediately to subsequent requests at both request-build and experiment-flag layers without restarting Lab. Saved models that become unavailable show an **Unavailable** badge and are skipped on live requests until they return.

---

## Multiple Accounts

Both Google and ChatGPT support saving multiple accounts, with one active account at a time switched manually under **Accounts & Models**.

### Google Accounts

- **Remember & Add**: Signing in through the main window marks that account as current. Clicking **Add Google Account** (*添加 Google 账号*) saves the current account and signs out the main window so you can sign in to another.
- **Import RT / JSON** (Google Import build only): Paste or choose a file with a bare refresh token, a Cockpit-style email + RT entry, or a complete personal Antigravity backup (multi-account files allow per-account selection). Complete backups are verified via `access_token`; bare RTs or expired tokens are renewed with the same grant's RT and checked for email, client, `aicode` scope, and expiry. Importing encrypts and saves the account without switching.
- **Renewal method**. Accounts signed in through the main window use the native service. Builds with Google import use the import OAuth client for imported accounts. For older accounts of unknown origin, an explicit `unauthorized_client` response triggers a native renewal attempt. Lab remembers a successful native renewal without requiring account removal.
- **Background renewal**. Lab checks inactive accounts at startup, on wake and during use. It renews up to three at a time, starting with expired credentials and those closest to expiry. Renewal normally starts 15 minutes before expiry. If a renewed token has less than 30 minutes left, Lab waits until half that time has passed. Temporary failures retry after 30 seconds, then 1 minute, then 3 minutes and subsequently every 15 minutes. Revoked grants and missing desktop permissions pause automatic renewal across restarts. Sign in again or import a valid authorization.
- **Switching**. Click **Switch** to retry manually. If the native service refreshes credentials in memory only, Lab verifies the email and allows switching back for 45 minutes. Switching reloads the main window. Accounts share local conversations. A failed renewal keeps the current account signed in.
- **Quota & Removal**: The current account shows live quota; other accounts show their last recorded snapshot. **Remove** forgets the account locally without revoking Google authorization.

> [!CAUTION]
> **Do not use the main window's built-in sign-out button when switching accounts**: Google will invalidate that account's credentials and you will not be able to switch back to it.

- **Platform Credential Storage**: The active account stays managed by the language server (macOS Keychain, Windows Credential Manager); other saved copies use Lab's `safeStorage`. Linux multi-account switching requires a Secret Service provider with a `login` collection and system Python 3 libsecret bindings (e.g., `python3-gi` and `gir1.2-secret-1` on Debian/Ubuntu); without it, Lab falls back to isolated file storage (single account only). WSL workspace logins live inside the distro and do not support switching.

### ChatGPT Accounts

If your browser shows `3p_delegated_access_policy_denied`, your organization's access policy blocked the sign-in. If the browser stays on the error page, select **Cancel** in Lab and ask your workspace administrator to review third-party app permissions.

- **Add & Switch**: Click **Sign in with ChatGPT** / **Add account** (*添加账号*) and authorize in your browser (switch accounts in your browser first before adding another; duplicates are rejected). Clicking **Switch** (*切换*) takes effect on the next request with no restart; only the first account becomes current automatically.
- **Quota**: Click **Authorize quota** (*授权查额度*) on an account row to view 5-hour and weekly remaining quota and reset times (**Disconnect quota** leaves model access intact). Lab can also show quota from recent subscription responses or a local Codex CLI signed in to the same account, and identifies the source when you hover over a remaining percentage. The native context & quota indicator next to the composer also displays the **active ChatGPT account** under **Usage**.
- **Sharing & Removal**: Added subscription models are shared across all ChatGPT accounts (re-run **Fetch models** if plans differ). The first request after switching does not hit the prompt cache. **Remove** signs out and attempts to revoke authorization, switching to the next account if the active one was removed.

---

## Network Proxy

Open **Network Proxy** from [Settings Entry Points](#settings-entry-points):

- **Desktop**: Follows the **system proxy** by default, or switch to **Direct** or an unauthenticated HTTP / HTTPS / SOCKS5 **Custom proxy** without needing TUN. Click **Apply & restart** to switch modes or **Redetect** after changing system proxy settings. Loopback stays direct, existing process proxy env vars take precedence, and proxy errors never silently fall back to direct. Does not modify OS, original app, or WSL/SSH remote language server proxy settings.
- **PAC & Updater Limits**: The local language server requires static proxy settings and cannot execute per-destination PAC scripts (mismatched routes are reported instead of guessing one route). Desktop updater dependency downloads support only direct connections or a single plain HTTP proxy; if a manual update fails to connect through a Lab custom proxy or the build cannot use it, you can retry once using system settings (possibly direct). Background checks never switch automatically. Account and model proxy settings stay unchanged.
- **Standalone CLI**: Reads `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` directly and ignores desktop Lab settings.

## External Model Idle Timeout

Select **3–15 minutes** (default 15 minutes) directly below Network Proxy in [Settings Entry Points](#settings-entry-points); no restart is required. Changes apply to the next request while in-flight requests keep their original timeout. A valid startup `AGY_LAB_MODEL_IDLE_MINUTES` environment variable takes precedence and locks this setting. The standalone CLI ignores desktop settings and reads only the startup environment variable or the default.

---

## Request Routing, Caching, and Diagnostics

- **Request Isolation**: Only generation requests for a selected third-party model go to that provider. Lab reconstructs requests without copying Google headers or project metadata, though it **does send the conversation, code snippets, and tool results required for generation**. Google sign-in, quota checks, and official model requests go unmodified to Google.
- **Credential Storage**: API keys, ChatGPT OAuth tokens, and saved Google copies are stored in Lab's user data directory via Electron `safeStorage` (macOS Keychain, Windows DPAPI, Linux system keyring; `basic_text` on Linux triggers an explicit weak-protection warning). See [SECURITY.md](../../SECURITY.md) for security boundaries and vulnerability reporting.
- **Diagnostics** (via [Settings Entry Points](#settings-entry-points) or system menus):
  - **Show Cloud Request Inventory** (*显示云端请求清单*): Inspect per-route models, statuses, cache hit rates, and third-party `recentCalls`. Excludes headers, tokens, conversation bodies, and file contents (review model and tool names before sharing). The `phaseTools` counters show which requests to enter or exit planning and edit files Lab allowed or blocked. They do not confirm whether the host ran those tools.
  - **Export Error Information…** (*导出错误信息…*): Saves redacted failure reports (official models, ChatGPT subscriptions, third-party APIs) for the current conversation, a chosen ID, or all conversations, including cause, status code, and request ID, with subagent errors grouped under the main conversation. Keeps up to 500 records for 7 days (pruned at startup and hourly); recovers failed SSH sessions after reconnect.

### Plan-Mode Caching, Retries, and Inventory Fields

- **Plan Mode & Prefix Caching**: Lab keeps instruction changes and tool restrictions at the turn where they took effect; unchanged rules between two edits appear once. Once both modes' tools are known, switching reuses the preceding prefix. Tool catalogs are isolated per conversation for all external models, with canonical JSON key ordering for tool arguments and results. Rewinds reuse the matching prefix; compaction rewriting the opening starts a new prefix.
- **Tool Enforcement & Provider Details**: Official OpenAI Responses uses `allowed_tools`. Lab checks returned calls against the current tool list. Plan mode changes require an explicit offer. Valid calls in the same batch can proceed. When a compatible API or subscription uses a cached tool list and returns only unavailable calls, Lab can request a correction (once for subscriptions). In sessions without plan tools, small changes to Skills, plugins, or rules stay at the turn where they took effect; large non-plan rewrites rebuild the opening prompt. Third-party tool calls use placeholder signatures in session history while reasoning state stays local. Compatible Chat requests ask for streamed usage (including DeepSeek cache hits) and replay `reasoning_content` across tool continuations; xAI sends `x-grok-conv-id` per conversation. `recentCalls` also records redacted outbound wire prefix diagnostics (`prefixChanges`, `truncated`) without storing request bodies or auth headers.
- **Test Calls & Best of N**: Sign-in and fetching models do not generate completions. **Test Chat** and speed tests each trigger 1 generation; **Test Tools** triggers 2 (call tool + read result), separate from the conversation inventory. With **Best of N** enabled, a single selected subscription model runs in every configured branch; subscriptions do not accept `max_output_tokens`, so host output caps cannot bound subscription usage (see [OpenAI subscription API limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)).
- **Retries** allow up to five retries for definite delivery failures. Before Lab forwards any output, each generation has two retries for transient disconnects after possible delivery. An empty reply may use one of these retries. ChatGPT subscriptions allow automatic replay only within **5 minutes** of the request's start (or the configured idle timeout if shorter); after that, a broken stream returns 400 with a manual-retry hint instead of a 503 that keeps triggering host replays. If two or more pre-header `ECONNRESET` failures each take at least 90 seconds during one generation, Lab stops before sending a third expensive POST and suggests lowering reasoning effort or checking the proxy. After output begins, Lab can signal the host to resubmit an interrupted request. Retries can consume allowance. Lab does not retry HTTP errors or user cancellations. In Powertools, progress for a recognized conversation ID shows the actual header-reset retry count while native tool, approval, and retry states remain authoritative.
- **Idle timeout** Each external-model or ChatGPT subscription request stops when response headers or meaningful progress (reasoning, text, refusal or tool-argument output, or increasing output usage) have been absent beyond the configured duration (default 15 minutes; set 3–15 integer minutes under Environment & Tools or with `AGY_LAB_MODEL_IDLE_MINUTES` before starting Lab). Total request time is unlimited; host keepalive heartbeats and empty upstream heartbeats do not renew the wait. Errors report the actual minutes for that request. Idle timeouts are not retried automatically.
- **Inventory fields** include `generations` for generation attempts including tool corrections, `postAttempts` for HTTP attempts including failed connections, and `usageReports` for attempts that returned usage. Output includes reasoning. Cache hit rates exclude `unreportedPromptTokens`, the known input without cache counts. A rate of `null` means no eligible sample.
- **Native model caching** appears in **Show Cloud Request Inventory** under `/v1internal:streamGenerateContent`. The latest 200 samples in `nativeCacheCalls` distinguish an explicit zero (`cacheStatus: zero`) from an omitted cache count (`unreported`). `firstChangedContent` is the one-based index of the first changed or missing history item. `checkpointObserved` only indicates a checkpoint request. Sampling skips oversized requests and those without session identifiers. These records cannot establish billing.
- **Subscription diagnostics** stay in `subscription-usage/` in the desktop Lab data directory for seven UTC dates, with up to two 2 MiB files per day. Records include the model, short session and prefix hashes, retry reasons and usage. They omit accounts, credentials, message bodies and tool arguments; `failures` additionally keeps only bounded `elapsedMs` and the allowlisted `ECONNRESET` code to distinguish slow first-byte failures from stream breaks. For multiple attempts, `attemptUsage` lists only those that reported usage. The fields `recoveredTerminal` and `recoveredToolCalls` identify recovered terminal replies and tool calls. Check your account for actual allowance usage.

---

## Isolation and Sync with Original App

| Data Category | Default | Where to Configure / Notes |
| --- | --- | --- |
| **Global Rules & Skills** | Shared automatically | Linked on startup; edits appear on both sides |
| **Conversations & Projects** | Separate (optional sync) | [Settings Entry Points](#settings-entry-points) → **Conversations & Projects**, restart required |
| **Global MCP Config** | Separate (optional one-way sync) | [Settings Entry Points](#settings-entry-points) → **MCP & Plugins**, restart required |
| **Logins, Plugins, Knowledge Base, OAuth** | **Always separate** | Sign in and install/authorize inside Lab independently |

### Global Rules and Skills (Shared Automatically)

On startup, Lab links `~/.gemini/GEMINI.md` and global Skills directories to the original app. Place global Skills at `~/.gemini/config/skills/<name>/SKILL.md` (where original Antigravity reads them; `~/.gemini/skills` is also linked though the original app does not load from it). If absent in the original app, Lab moves its own copies or creates an empty directory; conflicting Lab files are preserved as `*.lab-local`. Changes take effect after restarting Lab.

### Conversations and Projects (Optional Sync)

Under **Conversations & Projects**, choose **Shared** or **Separate** (default) and restart Lab (existing sync users just restart after upgrading):

- **Shared**: Links conversations, artifacts (`brain`), annotations, chapter titles, and locks (`presence`) to the original app's `~/.gemini/antigravity/`. Previous Lab history is kept as `*.lab-local` without merging. Summary databases, indexes (rebuilt on startup), knowledge bases, and logins stay separate.
- **Projects**: Shares `~/.gemini/config/projects/` (menus, resources, permissions, setup scripts, and "Not in Project" settings). Lab adds its own projects by ID, preserving same-name distinct projects with a numeric suffix; for matching IDs the original takes precedence and Lab's pre-sync version is saved in `config/projects.lab-local/`.
- **Separate**: Restores Lab's pre-sync conversations and projects; anything created or edited while synced remains in the original app.
- **Caveats**: **Do not run both apps simultaneously while synced** (Lab prompts you to quit the original app if it is running). Different Google accounts will see each other's synced conversations, and third-party sessions opened in the original app must switch to an official model. WSL workspaces sync with the original app's `~/.gemini` inside that distro (requires Python 3.7+ in the distro), isolated from Windows and other distros; SSH host history remains separate.

### Global MCP and Plugins (Optional One-Way Sync)

Under **MCP & Plugins**, set **Global MCP with Original Antigravity** to **Shared** or **Separate** (default) and restart Lab:

- **Shared (One-Way)**: Copies the original app's `~/.gemini/config/mcp_config.json` on every launch (accepts empty files, JSONC comments, and trailing commas, including env vars, headers, and static credentials) without ever modifying the original file. Edit global MCP in the original app while synced, and sync only trusted servers/commands.
- **WSL Workspaces**: Follow the same setting per distro (requires Python 3.7+ in the distro and Standard or Google Import package). Does not apply to CLI or SSH.
- **Separate & Import**: Restores pre-sync Lab config on restart (won't overwrite an edited synced copy—move it aside first). Separate mode includes **Import MCP JSON…** to preview and import credential-free JSON/JSONC servers without overwriting existing entries or restarting the language server.
- **Plugins & OAuth**: Plugins, OAuth logins, and tool approvals remain separate.

---

## UI Modes and Optional Extensions

Desktop installers and local builds offer two UI modes:

| UI Mode | Installer Option | Local Build Flag | Highlights |
| --- | --- | --- | --- |
| **Native UI** | Default (press Enter) | None | Original native UI with built-in official 30-language i18n and automatic system language detection |
| **AGY Lab enhanced UI** | Interactive choice | `--powertools <dir>` | Reuses official 30-language i18n (including System default) plus compact layout, usage/speed dial, session branching, cost estimates, etc. |

### AGY Lab Enhanced UI

Integrates [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) (MIT license) for official 30-language switching & auto-detection, compact layout, border beams, usage dashboard, session branching, and in-place message editing. Componentized installers download and verify the standalone Powertools component on demand (reusing verified local caches); for local builds:

```sh
git clone --branch v2.20.21 https://github.com/WhiteBr1ck/agy-powertools.git /path/to/agy-powertools
python3 scripts/build_app.py --source /Applications/Antigravity.app --powertools /path/to/agy-powertools
```

- **Lab Isolation & Security**: Adapted at build time to an in-process Electron IPC bridge with **no CDP debugging port**, scoped strictly to default-session Hub windows (never built-in browser tabs) and isolated inside Lab's data directory (original `~/.gemini/antigravity`, `~/.codex`, and keychains are untouched). Upstream account switching, no-TUN relaunch, standalone launchers/updaters, original CLI & external ACP tracking, upstream SSH and multi-device sync, external subagent MCP, and companion plugins are disabled. Lab reads [SSH usage](remote.md#ssh-usage) via the connected language server. Lab's updater preserves the Powertools variant. Powertools no longer overrides host DOM translation; its language selector directly uses the official 30-language controller and System default, staying in sync with official settings.
- **Experimental & Risky (Off by Default)**: Stage updates, parallel search/read, context targets, background Google quota refresh & manual forced refresh, auto-allow permission prompts, side-question fork fallback for subagent sessions, local HTML previews, online translation (reasoning, activity summaries, sidebar titles) & AI assistance, local safety-check usage, and WebDAV sync are all off by default and opted in individually (local UI translation is unaffected). Custom AI provider and WebDAV credentials are encrypted via system secure storage and used only in the main process.
- **Usage, Speed Dial & Indicator**: **Overview** separates Google subscription, ChatGPT subscription, and external model usage (weekly quota defaults to Google subscription); **Accounts & Models** shows each saved Google account's last active snapshot without refreshing inactive accounts in the background. Open the dial next to the composer for per-model generation speed and cache reuse, and **All** for subagent summary and context usage; external models distinguish tool prep, thinking, and generation. No separate side-panel extension is needed, and the native context/quota indicator is enabled by default (preserving manual opt-outs).
- **Pricing Estimates (`AGY Lab → Pricing`)**: Switch between **Standard** and **API promo** rates matched to Standard / Fast / Ultra Fast tiers where available. Use **Edit price** or **Add model** (USD per million tokens, optional cache read/write prices; manual overrides take precedence) and **Reset to default** to revert. Estimates only—never affects connections, quotas, or provider bills.

### Context & Usage Side-Panel Extension (`agy-context-speed`)

[agy-context-speed](https://github.com/Fanch-hui/agy-context-speed) is a side-panel extension by the same author (not needed in Powertools mode) showing context usage, generation speed (arithmetic mean of per-request speed, output ÷ streaming time excluding TTFT, across up to 20 qualifying streaming samples from the last 40 ordinary requests; when none qualify, the median end-to-end speed of up to 20 recent requests in that window), cache hits, and equivalent third-party API cost estimates (session costs under **All**; period view shows this week and this month only). This repository includes `plugins/agy-context-speed.lab.patch` targeting upstream commit `d4344b1`:

```sh
git clone https://github.com/Fanch-hui/agy-context-speed.git
cd agy-context-speed
git switch --detach d4344b1
git apply -p1 /path/to/agy-lab/plugins/agy-context-speed.lab.patch
```

**With Lab completely quit**, install manually into Lab's config directory (`~/Library/Application Support/AGY Lab/gemini/config` on macOS, `%APPDATA%\AGY Lab\gemini\config` on Windows, or `~/.config/AGY Lab/gemini/config` by default on Linux):

1. Copy `plugin.json`, `sidecars/`, and `README.md` into `plugins/agy-context-speed/` inside that directory.
2. Add `"sidecars": { "agy-context-speed/monitor": { "enabled": true } }` to `config.json` in that directory (merge into existing `sidecars` if present).

Do not run the extension's own install script on the patched copy (it targets the original `~/.gemini`). After reopening Lab, open **⋮ → Extensions → Context & Speed** in the top-right corner of a conversation. WSL session data lives inside the distro and cannot be read by the panel.
