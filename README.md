# AGY Lab

简体中文 | [English](README.en.md)

AGY Lab 提供 Antigravity 桌面版和独立终端命令 `agy-lab`。本次原生发行目标为 Antigravity 2.43.1；桌面发行包支持 macOS Apple Silicon、Windows x64 和 Linux amd64。项目也包含上游 Windows ARM64 和 Linux ARM64 支持，但这不扩大本 fork 的安装包架构范围。桌面版可在原生模型选择器和 Orchestrator 中使用第三方模型，也可保存、切换多个 Google 和 ChatGPT 账号。桌面 Lab 使用独立的应用标识（`com.local.agy-lab`）、数据目录和 `agy-lab://` 登录回调。终端 Lab 也有自己的模型配置、凭据和会话。

- **原生接入第三方模型**：支持 OpenAI 兼容 API（Chat Completions / Responses）、Claude（Anthropic Messages）、Google Gemini REST API 与 ChatGPT 订阅（实验性），可与官方模型同会话交替使用，支持推理档位、Fast / Ultra Fast 加速、单会话编排选择与全局子代理模型限制。
- **多账号与额度**：保存并手动切换多个 Google 和 ChatGPT 账号，在管理页及原生配额圆环查看额度。
- **隔离运行、按需同步**：桌面版拥有独立标识（`com.local.agy-lab`）、数据目录与 `agy-lab://` 回调，CLI 独立存放配置与会话；全局规则和 Skills 默认共享，对话、项目与全局 MCP 可按需开启同步。

> **云端会话不能使用 Lab 添加的第三方模型。** Antigravity 的 [Remote Agents](https://antigravity.google/docs/remote-agents/) 在 Google 的服务器上运行，无法访问本机的模型连接。

> **非官方项目。** AGY Lab 与 Google、Antigravity 或 OpenAI 无官方关联。仓库提供项目源码、本地构建脚本，以及通过 GitHub Actions 生成的实验性安装包；安装包内的上游组件仍受各自许可约束。也可使用自己合法取得的 Antigravity 安装包在本机生成副本。修改客户端或使用实验性订阅登录前，请自行确认适用的许可、服务条款和账号资格。

## 上游详细文档

| 主题 | 文档 |
| --- | --- |
| 桌面功能与行为 | [docs/desktop.md](docs/desktop.md) |
| CLI 使用与限制 | [docs/cli.md](docs/cli.md) |
| 构建与支持范围 | [docs/build.md](docs/build.md) |
| 远程功能 | [docs/remote.md](docs/remote.md) |

## 安装包与自动发布

[下载本 fork 的原生安装包](https://github.com/gloryhry/agy-orchestrator-codex/releases/latest)

v1.4.0 的上游组件安装与更新不再提供独立汉化。fork 的增强版仍内置 Powertools 汉化及 Context & Speed；旧版手动构建兼容代码不代表新版本原包支持独立汉化。

每次 GitHub Release 提供 **6 个安装包**：Windows x64 安装程序、Linux amd64 DEB、macOS Apple Silicon DMG，各有基础版和增强版。基础版保留目前的界面；增强版额外内置 Agy Powertools（带汉化）及 Context & Speed 面板。两个版本使用相同的应用标识、安装目录和数据目录，二选一替换安装，共享配置、会话和凭据。自动发行使用仓库三平台共同支持的最新 Antigravity 版本，当前为 **2.43.1**；Electron **44.9.1** 和 NSIS **3.13** 的来源与校验信息也登记在 `scripts/release-inputs.json`。构建前检查发行输入是否匹配最新共同支持版本；新增版本支持后若未同步更新输入，工作流立即失败，阻止继续发布旧版。AGY Lab 的发行版本来自 tag，与原版 Antigravity 版本分别记录。

| 平台 | 基础版 | 增强版 |
| --- | --- | --- |
| Windows x64 | `agy-lab-<version>-windows-x64-setup.exe` | `agy-lab-<version>-enhanced-windows-x64-setup.exe` |
| Linux amd64 | `agy-lab-<version>-linux-amd64.deb` | `agy-lab-<version>-enhanced-linux-amd64.deb` |
| macOS Apple Silicon | `agy-lab-<version>-macos-arm64.dmg` | `agy-lab-<version>-enhanced-macos-arm64.dmg` |

增强版首次启动将 Lab 适配后的面板部署到当前用户的 Lab 数据目录，仅在该扩展没有配置时默认启用；不会自动展开，入口为对话右上角 **⋮ → Extensions → Context & Speed**。用户之后关闭面板，升级和重启不会重新启用。已有插件文件与配置保留，不强制更新用户的插件副本。换回基础版时也保留插件和启用项，因此之前安装的面板可以继续工作；干净安装基础版不会部署面板。面板复用随应用打包的 Electron Node 运行时，无需额外安装系统 Node.js。

- **Windows：** 运行 `agy-lab-<version>-windows-x64-setup.exe`，按当前用户安装到 `%LOCALAPPDATA%\Programs\AGY Lab`，不需要管理员权限。安装器注册开始菜单、`agy-lab://` 和卸载入口；支持 `/S` 静默安装与卸载。升级前退出 Lab；未知目录、被修改的受管文件或仍在运行的应用会使安装停止，不会强制结束应用。卸载保留配置、会话、凭据和非安装器所有的文件。
- **Ubuntu 22.04 / 24.04 / 26.04 amd64：** 使用下方命令安装 DEB；应用位于 `/opt/agy-lab`。安装器注册系统桌面入口和协议处理器，不修改用户的默认协议设置；支持 ABI4 的 AppArmor 主机自动加载仅绑定 Lab 可执行文件的独立策略，不关闭 Chromium 沙箱或全局安全设置。`apt remove` / `apt purge` 均保留用户配置与凭据。
- **macOS Apple Silicon：** 打开 `agy-lab-<version>-macos-arm64.dmg`，将 `Antigravity Lab.app` 拖入 Applications。替换旧应用前先退出 Lab。

```sh
sudo apt install ./agy-lab-<version>-linux-amd64.deb
# 同一版本切换为增强版（换回基础版时使用对应基础版文件名）
sudo apt install --reinstall ./agy-lab-<version>-enhanced-linux-amd64.deb
sudo apt remove agy-lab
```

若从 Linux 用户级目录版迁移，请先运行原目录版的 `install.py --uninstall`；否则 `~/.local/bin/agy-lab` 或用户桌面入口可能优先于系统包。该卸载操作保留用户数据；DEB 不会自动删除已有用户级安装。

**签名与校验：** Windows 安装程序没有发行证书签名；macOS 应用只有临时签名，未通过 Apple 公证，首次打开可能出现系统提示。请先确认下载来源，并用 `Get-FileHash -Algorithm SHA256`（Windows）、`sha256sum`（Linux）或 `shasum -a 256`（macOS）核对对应平台的 `SHA256SUMS-<platform>.txt`（如 `SHA256SUMS-linux.txt`、`SHA256SUMS-windows.txt`、`SHA256SUMS-macos.txt`）。对应平台的 `build-info-<platform>.json` 记录提交 SHA、来源版本、架构、变体、外部项目提交 SHA、文件大小和哈希；不要关闭全局安全检查来绕过单个应用的提示。

### 构建与发布流程

完整客户端构建由 `v*` tag、手动 `Native release` 工作流，或标题以 `[native-check]` 开头的本仓库分支 PR 触发；普通 main 推送与其他 PR 只运行测试。PR 验收执行三平台构建和安装检查，仅保存 Actions 产物，不创建 Release。工作流须先进入默认分支，才可从 Actions 页面手动运行；可选填 `version`（留空使用 `package.json` 的版本）和目标平台 `platform`（`all`、`linux`、`windows`、`macos`，默认 `all`）。手动运行只保存对应平台的 `release-packages-<platform>` 及验证日志，保留 14 天，不创建 Release。

tag 必须是 `vX.Y.Z`，可带 SemVer 预发布和构建后缀，例如 `v0.3.0-rc.1`；不合法的 `v*` tag 在下载前失败。以下为正式发布命令示例，请选择实际准备发布的版本：

```sh
git tag v0.3.0
git push origin v0.3.0
```

Linux、Windows 和 macOS 三个平台各自独立构建、验收并分别发布到同一个 tag Release，互不阻塞，不再要求三个平台全部编译完成才公开：

- **Linux**：基础版与增强版 DEB 构建并完成三套 Ubuntu（22.04 / 24.04 / 26.04）安装与启动验收后，立即发布 2 个 DEB、`build-info-linux.json` 和 `SHA256SUMS-linux.txt`。
- **Windows**：基础版与增强版安装器构建并完成安装验收后，立即发布 2 个 EXE、`build-info-windows.json` 和 `SHA256SUMS-windows.txt`。
- **macOS**：基础版与增强版 DMG 构建并完成 DMG 与启动验收后，立即发布 2 个 DMG、`build-info-macos.json` 和 `SHA256SUMS-macos.txt`。

仅各平台的发布 job 使用内置 `GITHUB_TOKEN` 的写权限；它们会核对远端 tag 的提交 SHA：首个完成发布的平台先经草稿上传并校验完整资产再公开 Release，其余平台完成后直接校验并追加到同一 Release（不会覆盖内容不同的已公开资产）。预发布 tag 自动标为 Prerelease；单个平台因托管运行器排队或其他原因失败时，其余平台不受影响，后续在 Actions 中重跑失败任务即可自动补齐缺失平台的安装包。

在对应原生平台也可运行同一发行入口：

```sh
npm ci
python scripts/release.py --version 0.3.0-rc.1 --output dist/release
```

入口自动下载、校验一次原包，并连续构建基础版和增强版，输出已存在时停止。本地未提交修改会记录为 `source_dirty: true`，不能汇总为可发布资产。增强版固定使用 [Agy Powertools 2.20.9](https://github.com/WhiteBr1ck/agy-powertools/releases/tag/v2.20.21)（带汉化）和 Lab 适配的 Context & Speed。CI 从 `scripts/release-inputs.json` 读取两个固定提交，在测试构建、三个平台和正式发布间复用；Powertools 文件校验、界面适配或 Context & Speed 补丁失败即停止。两个提交、Powertools 版本和补丁哈希均写入增强版构建记录。WSL 不纳入自动发行；以下可选中文界面和插件的本机构建方式继续可用。CI 的未登录启动冒烟不代表真实账号登录、Google/ChatGPT 切换或模型交接已经通过验收。

## 上游官方原版兼容性

| 平台 / 形态 | 支持的官方原版版本 | 状态 |
| --- | --- | --- |
| **macOS Apple Silicon** | `2.35.1`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 已实机验收 |
| **macOS Intel** | `2.36.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 已验构建与 Rosetta 启动，登录待实机验收 |
| **Windows x64** | `2.35.1`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 已验构建与未登录启动，登录后待验收 |
| **Windows ARM64** | `2.39.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 实验性（待真机验收） |
| **Windows WSL 2** | x64：`2.36.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1`；ARM64：`2.39.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 实验性（标准版 / Google 导入版，ARM64 待真机验收） |
| **Linux x64** | `2.36.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 实验性（已验构建与无头启动） |
| **Linux ARM64** | `2.39.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 实验性（待真机验收） |
| **SSH 远程主机** | Linux x64：`2.36.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1`；ARM64：`2.39.0`–`2.40.0`、`2.41.1`–`2.41.2`、`2.42.0`、`2.43.0`–`2.43.1` | 实验性（待真机验收） |
| **独立 CLI `agy-lab`** | `1.5.16`、`1.5.25`–`1.5.32`、`1.6.3`–`1.6.4` | macOS（Apple Silicon、Intel）、Windows 和 Linux（x64、ARM64）均支持 `local` 和 `google`。Intel Mac 的 `google` 模式需 `1.5.32`、`1.6.3` 或 `1.6.4`；Linux x64 musl 的 `google` 模式需 `1.5.32`（`1.6.3`、`1.6.4` 仅提供 darwin/linux/win32 的 x64/ARM64 原件，不再发布 musl） |

状态栏所述既有实机和启动验证来自 `2.39.0` 或更早版本。`2.40.0`、`2.41.1`、`2.41.2`、`2.42.0`、`2.43.0` 和 `2.43.1` 已完成六个平台的补丁验证，真实账号、界面及各平台功能仍待用户验收。安装器暂不支持 `2.40.1` 和 `2.41.0`。

## 上游源码安装器

| 安装包 | 怎么选 |
| --- | --- |
| [桌面标准版（ZIP）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer.zip) | 需要 WSL 2 或 SSH 时选用。原版与包内语言服务版本一致时，可用 SSH 远程主机；Windows 还可用实验性 WSL 工作区。 |
| [桌面 Google 导入版（ZIP）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Google-Import.zip) | 在标准版基础上，增加从 Refresh Token 或 JSON 备份导入 Google 账号。 |
| [桌面精简版 Lite（ZIP，约 5 MB）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Lite.zip) | 只用本机工作区。纯本地工作的首选，保留 Google 登录、ChatGPT 订阅和第三方 API；不含 SSH、WSL、RT导入。 |
| [独立 CLI 安装包（ZIP）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip) | 在终端里使用 `agy-lab`。需要官方 agy `1.5.25`–`1.5.32`、`1.6.3` 或 `1.5.16`，可独立于桌面版安装。 |


[桌面安装](#一键安装独立版) · [CLI 安装与用法](#独立终端命令-agy-lab)

## 一键安装独立版

先准备受支持版本的官方 Antigravity，再将选好的桌面 ZIP **完整解压**到可写目录：

| 系统 | 启动安装器 | 默认安装位置 |
| --- | --- | --- |
| macOS | 双击 `Install.command` | `~/Applications/Antigravity Lab.app` |
| Windows x64 | 双击 `Install.cmd` | `%LOCALAPPDATA%\Programs\Antigravity Lab` |
| Linux x64 | 在解压目录运行 `sh Install.command` | `~/.local/opt/Antigravity Lab` |

安装器识别原版、下载并校验缺少的构建材料，在本机生成独立应用；构建完成后即可打开安装位置中的 **Antigravity Lab**，不必保留安装器。macOS 需要已安装的 Python 3.9 或更高版本，不要求安装 Apple 命令行工具。Windows 和 Linux 缺少合适的 Python 时会在解压目录内准备，缺少 Node.js 时各平台也会在此准备。首次下载需要联网。

自定义位置的原版可通过 `--source` 指定。升级时安装器会保留已有的 Lab；要并排安装新版，可按提示选择另一个父目录，或传入 `--install-dir`。三个桌面安装包都会根据原版版本提供可用的界面选项：原版英文（默认）、独立汉化（antigravity-zh）或 **Agy Powertools（带汉化）**。非交互安装默认英文。可用 `--zh` 或 `--powertools` 指定对应检出目录，或用 `--no-zh` / `--no-powertools` 关闭内置项。支持的原版版本和 SSH 配置见[本地构建](#本地构建)。

上游源码安装的桌面版可在菜单中点 **检查更新…**，更新时会保留界面模式。本 fork 的原生安装包会引导至本 fork 的 Releases 下载页，请选择相同版别安装；不会用上游源码替换当前原生包。独立 CLI 用 `agy-lab update --check` 检查版本，用 `agy-lab update` 安装。

制作安装器 ZIP：在仓库根目录运行 `python3 scripts/package_installer.py`。三个桌面包默认内嵌中文资源和 `Agy Powertools` 资源，需要仓库旁有 `agy汉化补丁`（或 `AGY_LAB_ZH_PROJECT` / `--zh-project`）以及 `build/source/agy-powertools`（或仓库旁 `agy-powertools`、`AGY_LAB_POWERTOOLS_PROJECT` / `--powertools-project`，可加 `--no-powertools` 省略）。标准版和 Google 导入版还内嵌 SSH 语言服务，需要 `build/source/linux-server-2.42.0/language_server-linux-x64`（或用 `AGY_LAB_LINUX_SERVER` / `--linux-server` 指定），脚本会按登记的哈希核验；生成精简版加 `--no-ssh`。发布打包时，用 `--zh-compatible` 列出已验证能使用独立汉化的原版版本；安装器和更新清单共用这份列表。RT 导入独立于上述资源，加 `--google-import` 并把客户端配置放在 `build/source/google-oauth-client.json` 或 `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE`。例：

```sh
python3 scripts/package_installer.py --output dist/installers/Antigravity-Lab-Installer.zip
python3 scripts/package_installer.py --google-import --output dist/installers/Antigravity-Lab-Installer-Google-Import.zip
python3 scripts/package_installer.py --no-ssh --output dist/installers/Antigravity-Lab-Installer-Lite.zip
python3 scripts/package_cli_installer.py --output dist/installers/Antigravity-Lab-CLI-Installer.zip
```

发布包仅接受已登记摘要的 Powertools 源码；同次发布的桌面包必须统一内嵌或省略 Powertools。本地 `--powertools <目录>` 构建仍可使用自选检出目录。

## 独立终端命令 agy-lab

准备 [Google 官方 agy](https://github.com/google-antigravity/antigravity-cli/releases) `1.5.32`（也支持 `1.5.25`–`1.5.31` 和 `1.5.16`）、Python 3.9+ 和 Node.js 22+。完整解压上方的 CLI 安装包，在含有 `INSTALL-CLI.txt` 的目录运行：

| 系统 | 安装命令 |
| --- | --- |
| macOS / Linux | `python3 scripts/install_cli.py` |
| Windows | `py -3 scripts/install_cli.py` |

安装后运行 `agy-lab init`，它会创建示例配置并打印路径。若终端找不到 `agy-lab`，请用安装器打印的完整路径。默认的 `local` 模式使用 Lab 模型，无需登录 Google。

编辑 `init` 打印的 `connections.json`，把示例中的 `baseUrl` 和 `model` 换成服务商地址及模型名，`apiKeyEnv` 填保存 API Key 的环境变量名。本机免密钥服务可省略该项。每个连接有独立 ID，可选 `wireApi`（`chat` 或 `responses`）、`contextTokens` 和 `effortOverride`。Google 登录模式下，确认模型支持图片后可设 `supportsImages: true`。配置、会话和工具状态保存在 `~/.agy-lab-cli/`，也可用 `AGY_LAB_CLI_HOME` 指定目录。

```sh
agy-lab models
agy-lab --model MODEL_ID
agy-lab --continue --model MODEL_ID -p "继续上一次任务"
```

**便携安装：** 安装时加 `--output <空目录>`，之后运行该目录下的 `agy-lab`（Windows：`agy-lab.cmd`）。可将它移到有 Node.js 22+ 的同平台机器。官方 `agy` 不在 PATH，或下载的可执行文件名为 `antigravity`（Windows 为 `antigravity.exe`）时，用 `--source <程序路径>` 指定；用 Windows x64 或 Linux x64（glibc）的官方程序作输入，也可在其他平台为它构建便携版。

`agy-lab discover <连接 ID>` 列出该服务商提供的模型及推理档位，加 `--add <模型>...` 按同一地址和密钥写入新连接；`agy-lab models --refresh` 从服务商更新已有连接的推理档位，并只补充未设置的上下文。

两种模式都按会话发送缓存路由标识，`prompt_cache_key` 在能识别会话 ID 时也按连接、模型和会话派生，`--continue` / `--resume` 沿用原标识。CLI 与桌面版使用相同的规划模式与系统提示缓存处理：指令更新固定在其生效的历史边界，重试不会重复追加；历史回退时保留仍可验证的较早检查点，历史被替换或指令大幅变化时重建基线。规划模式、普通工具会话和无工具辅助请求相互隔离。前缀基线与本会话工具快照保存在 `native-prompt-sessions.json`（权限 `0600`，最多 500 个会话、7 天保留），重启后可恢复；不额外保存用户消息、工具结果或 API 凭据。升级时无法可靠识别用途的旧缓存状态会失效并重新建立基线，可能造成一次冷缓存；连接配置、工具目录和凭据不受影响。多个终端可共用配置目录并通过锁协调更新，各自的工具调用推理记录也会保留。

**网关缓存配置：** 桌面端「账号与模型」设置和 CLI `connections.json` 均可为 API 连接配置 `cacheProfile`（下一次请求生效）：`auto`（默认，识别官方 OpenAI、xAI 和 OpenRouter Claude；且对使用 `responses` 接口的第三方网关默认发送 `prompt_cache_key` 与 `session-id` 头，不附加 OpenAI 专用推理参数）、`key-only`（仅发送 `prompt_cache_key` 与 `session-id` 头，适用于 Chat Completions 兼容中转）、`openai`（发送缓存键，Responses 同时请求加密推理并使用 `developer` 角色更新）、`anthropic`（向确认支持的 Chat Completions 网关注入消息块 `cache_control`）、`xai`（为中转发送 `x-grok-conv-id`）或 `off`（不注入这些可选缓存字段/专用头，不关闭服务商自动缓存）。若极少数严格 Responses 网关拒收 `prompt_cache_key`，可为该连接切到 `off`。OpenRouter 的 Claude Chat Completions 自动启用缓存断点；Anthropic 直接 OpenAI 兼容层不支持提示缓存，不能靠该配置补足原生 Messages 接口能力。

ChatGPT 订阅：`agy-lab chatgpt login` 在浏览器中授权（可重复执行以添加多个账号），`agy-lab chatgpt` 查看账号，`use <序号>` 切换，`logout <序号>` 移除。登录后运行 `agy-lab discover chatgpt --add <模型>`，或手动添加 `{"id": "...", "auth": "chatgpt", "model": "..."}`。凭据以密文保存在配置目录，密钥存放在系统钥匙串（macOS 钥匙串、Windows DPAPI、Linux Secret Service 的 `secret-tool`），与桌面 Lab 的账号互不相通。

运行 `agy-lab chatgpt quota` 可查看各账号可用的剩余额度，以及本机近 5 小时和 7 天的用量。它可查询本机 Codex 中匹配的账号；加 `--local` 只看 Lab 已记录的数据。

**订阅模型的速度档位**：用 `agy-lab fast <模型 ID> on` 或 `agy-lab ultra-fast <模型 ID> on` 独立启用 Fast 或 Ultra Fast。以 `luna` 为例，三个 High 版的模型 ID 分别是 `agy-ext-luna-high`、`agy-ext-luna-fast-high` 和 `agy-ext-luna-ultrafast-high`。新启动的 CLI 会话可用 `agy-lab models` 查看选项，并用 `--model` 选择。`local` 和 `google` 模式均可选择；Google 模式下，Orchestrator 的规划者和执行者也可各选各的速度。两个命令都支持 `off` 隐藏相应档位，省略最后一项查看设置，或用 `test` 发起一次消耗订阅额度的请求，检查服务端是否接受并查看返回的档位字段。

**Auto 权限审查模型：** `agy-lab auto-review`（或 `show`）查看配置，`agy-lab auto-review default` 恢复原版默认；`agy-lab auto-review chatgpt [--account <序号|active>] [--effort <档位|default>]` 使用现有 ChatGPT 订阅账号调用 `codex-auto-review`，默认跟随当前活动账号，也可按 `agy-lab chatgpt` 的账号序号固定绑定；`agy-lab auto-review model <连接ID> [--effort <档位|default>]` 引用已有第三方 API 连接（不接受 ChatGPT 订阅连接）。省略推理档位或使用 `default` 时不传该参数。API 连接可在 `connections.json` 设置 `"reviewOnly": true`，保留审查用途与凭据，但不出现在 `agy-lab models`、对话或 Orchestrator 模型列表中，也不占用模型槽位；目录变化在新启动的会话中生效。审查配置保存后，在 `local` 和 `google` 模式的下一次本地审查请求中立即生效，无需重启；配置损坏、账号/连接失效或模型请求失败时返回错误，让 Antigravity 请求手动确认，不静默回退到 Google。`agy-lab auto-review test` 发送一次 `submit_verdict` 协议探针，不执行样例命令，但可能消耗订阅额度或产生 API 费用。`codex-auto-review` 是否可通过现有 SIWC 授权调用取决于服务端支持，尚未做真实端点验证，不保证可用性或免费。

Google 登录模式（`agy-lab mode google`，切回用 `agy-lab mode local`）：Google 模型与 Lab 模型出现在同一个会话里，和桌面版一样经本机分流代理，发往 Google 的请求逐字节原样转发。首次运行需要在终端里单独登录一次 Google，令牌保存在 `~/.agy-lab-cli/gemini/` 下，不读写原版 CLI 和桌面版的登录。Google 模式支持官方 agy 1.5.16 和 1.5.25–1.5.32 的受支持平台。Intel Mac 与 Linux x64 musl 的 Google 模式要求 1.5.32。Windows / Linux 构建会核对官方可执行文件后为副本分配独立的登录存储，Windows 成品是本地构建的未签名副本。企业（GCP）账号使用的服务端点不同，暂不支持。Orchestrator 的主模型和执行模型都可从当前账号的普通对话模型及已添加的 Lab 模型中选择。Gemini 规划、第三方模型执行已实测跑通；终端版只提供 low / medium / high / xhigh / max 五档推理强度。

**导出 CLI 云端请求清单：** 在另一个终端运行 `agy-lab requests`，会把最近更新的一次运行导出为当前目录下的 JSON，并打印文件路径。`local` 和 `google` 用同一条命令。用 `agy-lab requests --list` 查看运行 ID 和模式，`agy-lab requests 运行ID` 导出其中一次，或用 `agy-lab requests --all --output 请求清单.json` 将全部保留记录写入指定的新文件。

每次运行单独列出请求路径、模型、CLI 收到的状态、缓存统计和已记录的逐次外部调用。`local` 记录经本机模型服务的请求，`google` 记录经分流代理的请求。清单包含模型名和工具名，不打包对话、配置或凭据文件。`request-inventories/` 保留所有正在运行的清单，以及最近 10 次已结束且有请求记录的清单。旧版 Google 清单也可导出；`local` 从更新后新启动的 CLI 开始记录。

**导出 CLI 会话错误：** 在终端运行 `agy-lab errors`，会把最近出错的会话（含子会话）导出为当前目录下的脱敏文本，并打印文件路径。`agy-lab errors --list` 列出有错误的会话；`agy-lab errors 会话ID` 导出指定会话，`agy-lab errors --all --output 错误报告.txt` 导出全部会话到指定的新文件。两个模式都直接读取 CLI 已保存的会话，范围为最近 7 天、最多 500 条错误。导出使用 Node.js 内置的 [SQLite 模块](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html)（22.x 系列需 22.13 或更新版）。

**手机或浏览器接管当前 CLI 会话：** 在 `google` 模式登录后，运行 `agy-lab --remote-control`；可加 `--model MODEL_ID` 指定第三方模型。用同一 Google 账号打开终端显示的链接，选择运行 Lab 的电脑。保持电脑在线、终端开启；输入 `/remote-control off` 可断开远控并保留本地对话。网页中的 **Remote Conversations** 是 Google 托管的云端会话，不能用 Lab 添加的模型；`agy-lab` 也不接受云端启动参数 `--remote-agent`。[官方远控说明](https://antigravity.google/docs/remote-control/)

## 桌面管理入口

| 要做什么 | 原版英文或独立汉化界面 | Powertools（带汉化） |
| --- | --- | --- |
| 管理账号、查看额度、添加和测试模型 | 侧边栏 **AGY Lab → 账号与模型** | **Powertools → 账号与模型** |
| 设置代理、同步对话或全局 MCP、检查更新 | **AGY Lab → 环境与工具** | **Powertools → 设置 → AGY Lab** |

本 fork 在统一管理面板的 **账号与模型** 页 **API 接入** 分区下方加入 **Auto 权限审查模型** 卡片，并在 API 模型的显示位置中提供 **仅审查**；基础版（侧边栏 **AGY Lab**）和增强版（**Powertools → 账号与模型**）都可使用。系统菜单或托盘 **账号与模型连接…** 仍会打开包含相同配置的独立设置窗口；没有托盘的 Linux 桌面可右键应用启动器中的 **Antigravity Lab** 打开它。

## 连接第三方模型

1. 使用 Google 账号登录主窗口，打开上表中的 **账号与模型** 页。页面按 **Google 账号**、**ChatGPT 订阅** 和 **API 接入** 分区。
2. 选择连接方式：
   - **API 接入**：在同名分区直接输入 OpenAI 兼容服务的接口根地址和 Key，点 **获取模型**。接口地址需使用 HTTPS；未加密的 HTTP 仅接受本机和内网地址（`10.x`、`172.16–31.x`、`192.168.x`、`169.254.x`、IPv6 的 `fc00::/7` 与 `fe80::/10`，以及不带点的主机名和 `.local`、`.internal`、`.home.arpa` 域名），此时 Key 和对话在内网中明文传输。已有连接可从列表复用凭据。同一服务的目录可能包括不支持聊天的模型，可用 **测试工具** 检查工具调用兼容性。连接默认使用 Chat Completions（`/chat/completions`），服务商支持时可在列表中把接口格式切到 Responses（`/responses`），下一次请求生效；官方 OpenAI 和 ChatGPT 订阅由 Lab 自动选择，不提供此选项。每个模型还可设为 **仅编排**：只在 Orchestrator 的规划者和执行者中可选，不出现在对话的模型选择器里；第三方 API 连接还可设为 **仅审查**，用于 Auto 权限审查，不出现在对话与 Orchestrator 选择器中，也不占用模型槽位。这些显示位置变更在重启 Lab 后生效。
   - **ChatGPT 订阅（实验性）**：点 **Sign in with ChatGPT**，在浏览器完成授权并允许订阅共享，再点 **获取订阅模型**，在同一区域选取模型。可用性取决于账号资格、授权和服务端支持；该连接使用订阅共享额度，达到上限后不会自动切到 API 计费。
3. 选中模型并点 **添加所选模型**，然后重启 Lab。新增或删除连接都要重启才会更新模型列表。模型与推理档位会出现在原生模型选择器及 **Settings → Models → Orchestrator Settings** 的角色列表中。

在「ChatGPT 订阅」区，已添加的订阅模型可独立勾选 **同时提供 Fast 版** 和 **同时提供 Ultra Fast 版**。重启 Lab 后，模型选择器和 Orchestrator 的两个角色列表会在普通版旁显示已启用的版本，推理档位不变。勾选不会切换当前模型；取消勾选并重启会隐藏对应版本。**测试对话** 使用普通版；**测试 Fast** 和 **测试 Ultra Fast** 各发送一次加速请求，检查服务端是否接受并显示响应里的 `service_tier` 字段：`fast` 或 `priority` 表示 Fast，`ultrafast` 表示 Ultra Fast；ChatGPT 订阅后端即使实际已提速，响应也可能回显 `default`，是否提速请以实际输出速度为准。加速是否可用取决于当前账号、模型和服务端，可能消耗更多订阅额度；如果被拒绝，Lab 不会自动改用另一档重试。

**Auto 权限审查模型：** 在 **账号与模型** 页 **API 接入** 下方的同名卡片（或独立的「账号与模型连接」窗口）中选择 **原版默认**、**ChatGPT 订阅 · codex-auto-review** 或已有的 **第三方 API 指定模型**。ChatGPT 模式复用当前活动账号，也可固定指定某个已登录账号；两种自定义来源均可选择推理档位（默认不指定）。**测试审查模型** 仅检查结构化判决协议，不执行样例命令；请求可能产生 API 费用或消耗订阅额度，实际可用性取决于账号授权和服务端模型支持。审查配置保存后，下次经本地代理的 Auto 权限审查立即生效，无需重启。选定账号或连接被移除、配置损坏或调用失败时，本地路由返回错误并请求手动确认，不自动换用 Google 审查模型；普通对话和编排模型选择不受影响。审查内容会发送给选定的服务商，使用前请确认其数据处理方式。SSH 即使只有审查覆写配置也会启用转发；**WSL 仍保留传输级降级**：本地代理不可达且 NAT 桥接不可用时，告警后回到官方端点，此时自定义审查路由不生效。桌面和 CLI 的审查配置、账号存储仍互相独立。

推理档位按以下顺序确定：你在对应模型一行通过 **推理** 手动勾选的档位 → 服务在模型列表中上报的档位 → 按模型名识别的内置档位（GPT / o 系列、GLM 5.2+、DeepSeek V4、Kimi K3、Qwen4-Max / Qwen3.8、豆包 Seed 2.1、MiniMax M3.1 Flash、Grok 4.5+、Gemini 2.5+）。选中某个档位时，Lab 在请求里带上 `reasoning_effort`；全部取消勾选则只提供不带该参数的模型本身，适用于不接受这个参数的服务。修改后重启 Lab 生效，**恢复自动识别** 可撤销手动选择。

在 **Orchestrator Settings** 里，当前账号可用的原生对话模型和已添加的 Lab 模型都可以选作主模型或执行模型。第三方模型也可以与官方模型在同一会话中交替使用。读写文件、运行命令和工具审批仍由 Antigravity 处理。

Orchestrator 用数字保存角色选择。Lab 会为停用的模型档位保留原编号，也会避开已见过的官方编号。1200–1650 的编号用完时，新档位会显示「目录已满」。如果在旧版中曾删除连接、隐藏推理档位或调整加速选项，升级后请核对一次规划者和执行者的当前选择。

在模型选择器的 **Orchestrator** 菜单中，可以为当前会话分别点选规划模型（**Orchestrator Model**）和执行模型（**Executor Model**），自定义模式下底栏按钮与菜单行会同时展示「主模型 / 执行模型」（过长自动截断，悬停可看全名）。已点选的角色会随当前会话保存，重新打开会话或重启 Lab 都会恢复；未点选的角色以及新会话仍跟随 **Orchestrator Settings**。菜单里的 **Default (Gemini Pro)** 会让两个角色都使用官方默认值。设置尚未加载或所选模型不可用时，Lab 会提示并暂停发送。

### 请求去向与诊断

- 只有选中第三方模型的生成请求会转给对应服务。Lab 重建请求，不复制 Google 的请求头或项目元数据，但**会将生成所需的对话、代码片段及工具结果发给选定服务商**。Google 登录、额度和官方模型请求仍发往 Google；Lab 只在返回的模型目录中追加本地连接。
- **规划模式与缓存**：在同一会话进出规划模式时，Lab 把变更的指令和工具限制留在生效那一轮，两处变更之间未变的规则只发送一次；两种模式的工具定义都已见过后，来回切换可复用此前的请求前缀。API 和 ChatGPT 订阅使用会话级系统提示基线与工具快照，其他会话新增工具或种子目录到期不会修改当前会话目录。回退时复用仍与宿主历史一致的部分；压缩改写了历史起点时重新建立前缀。首轮已有的不可用工具说明固定在开头基线；指令更新固定在生效的历史边界，同一边界的重试会替换而不是重复追加。无工具请求使用独立通道，不会从工具目录继承工具定义。
- 官方 OpenAI Responses 用 `allowed_tools` 限定本轮工具；ChatGPT 订阅和兼容服务采用不可用工具说明与本机拦截，不把违规调用交给 Antigravity，也不向订阅发送 `allowed_tools`。订阅最多让模型纠正一次，再次违规即停止。
- 第三方工具调用以占位签名写入会话，服务商推理状态在本机持久化保存供续接使用；桌面使用 SQLite，Google 模式 CLI 使用分文件索引，并兼容迁移原有签名记录，避免其他会话挤掉旧会话状态。Chat Completions 请求要求流式用量，缓存统计识别标准字段、DeepSeek 字段及兼容服务的 `cache_read_input_tokens` / `cache_creation_input_tokens` 等读写字段；服务未上报不能视为确定未命中。xAI 按会话发送 `x-grok-conv-id`。服务端缓存保留时间、账号切换和路由由服务商管理，稳定请求前缀不保证缓存命中。

- 登录和获取订阅模型列表不会生成回答。手动点 **测试对话** 或测试速度档位会发起一次生成；**测试工具** 成功跑完会发起两次：先让模型调用工具，再让它读取工具结果。这些是设置窗口里的测试，独立于会话请求清单。
- 如果启用了 **Best of N** 模型对比，只选一个订阅模型也会按设定的分支数分别运行。查看用量时应计入各个分支中的工具步骤。订阅接口不接受 `max_output_tokens`，因此也不能用宿主设置的单次输出上限推算订阅额度。[OpenAI 订阅接口限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- ChatGPT 订阅只在明确未送达时自动重试，例如 DNS 查询失败、无法建立连接。请求发出后断线且送达状态不明时，Lab 会提示并停止重发。其他外部连接遇到响应前网络错误时仍最多重试 5 次（间隔 1、2、4、8、16 秒）。收到 HTTP 错误、响应中断或用户取消时均停止。
- **显示云端请求清单**：一次用户对话可以触发多次模型调用。在第三方路径的 `recentCalls` 中，可按时间、模型和会话查看每一步。`generations` 是生成尝试数（含工具纠正），`postAttempts` 是 HTTP 发送尝试数，`usageReports` 是返回用量的生成次数。输出总数已经包含推理。缓存命中率只用服务端报告了缓存读数的输入计算；`unreportedPromptTokens` 是其余已知输入量，命中率为 `null` 表示没有可计算的样本。清单不记录请求头、令牌、对话正文或文件内容。分享前请检查其中的模型名、工具名和其他环境信息。
- **导出错误信息…** 保存官方模型、ChatGPT 订阅和其他 API 的会话错误。默认选中当前会话，也可按会话 ID 选择其他会话或全部，保存为文本。报告保留实际取得的错误原因、状态码和请求编号，子代理错误归入主会话。本机只保留最近 7 天、最多 500 条已脱敏的失败记录，启动时和每小时清理。SSH 断开期间发生的错误，重连时可补查仍显示失败的会话。

API Key、ChatGPT OAuth 凭据和已保存的 Google 账号副本由 Electron `safeStorage` 加密后保存在 Lab 用户数据目录。macOS 使用系统钥匙串，Windows 使用 DPAPI，Linux 需要已解锁的 GNOME Keyring 或 KWallet。没有可用密钥环时，**账号与模型连接…** 窗口会提示如何启用。更多说明和漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 网络代理

从[桌面管理入口](#桌面管理入口)打开 **网络代理**。Lab 默认跟随系统代理。使用已配置的系统代理，或填写无需认证的 HTTP、HTTPS、SOCKS5 代理，不需要额外开启 TUN。系统代理改动后可点 **重新探测**，让本机语言服务刷新配置。回环服务保持直连；已有的进程代理环境变量优先，代理解析或连接失败时不会自动切到直连。此设置不改系统、原版或 WSL/SSH 远端语言服务的代理配置。

本机语言服务只支持静态代理环境，不能执行任意按目标变化的系统代理脚本（PAC）。系统代理若对语言服务的已知出网目标返回不同线路，Lab 会提示无法应用，不会替它选一条。桌面内置更新的构建依赖下载只支持直连或一条统一的普通 HTTP 代理；配置为 SOCKS5、HTTPS 代理服务器或不同目标走不同线路时，更新会提示手动处理，不会自动直连。

独立终端的模型及订阅连接使用 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY`，不读取桌面 Lab 的设置。

## 多账号

Google 和 ChatGPT 都可以保留多个账号的登录，同一时间各只使用一个「当前」账号，由你手动切换。从[桌面管理入口](#桌面管理入口)打开 **账号与模型**。

### Google 账号

- **记住账号**：在主窗口登录后，该账号会出现在「Google 账号」一栏并标为当前。
- **添加**：在 Google 区点 **添加账号**，主窗口变为未登录（原账号已保存），再在主窗口登录另一个账号。
- **导入 RT / JSON**：选择文件或粘贴单独的 Refresh Token、Cockpit 风格的「邮箱 + RT」记录，或完整的 Antigravity 个人账号备份。文件有多个账号时可逐个勾选。完整备份会先用 `access_token` 向 Google 核对；只有 RT、或 `access_token` 已过期时，Lab 会用同一授权的 RT 换取新访问令牌，并核对邮箱、客户端、`aicode` 权限和期限。文件里的邮箱只作交叉核对。导入只加密保存，不切换当前账号；点账号旁的 **切换** 才会用于主窗口，目标凭据缺失或即将过期时会先续期，续期失败不会退出当前账号。
- **自动续期**：Lab 运行时会在已保存的备用账号登录凭证到期前约 10 分钟处理续期，启动和电脑唤醒时也会检查。如果原生服务确认登录可用但没有写回新凭证，Lab 会核对实际登录的邮箱，允许在 45 分钟内切回这份登录。临时失败会在 15 分钟后重试，也可以点 **切换** 重试；如果账号旁提示重新登录，通过 Google 区的 **添加账号** 完成授权。
- **切换**：在目标账号一行点 **切换**。已续期的账号可直接切换。若该账号正在续期，Lab 会接着完成同一次请求；其他账号的后台续期不挡住切换。切换时主窗口会重新加载，本地历史对话由所有账号共用。
- **额度**：当前账号使用最新取得的数据，其他账号展示上次使用时的额度快照。未记录过额度的账号可在切换后查看。
- **移除**：只在本机忘记该账号，不会撤销 Google 授权。

**发行版配置**：RT / JSON 导入是可选功能，默认构建不启用。需要时，将获准随桌面应用分发的 Google **installed** 客户端 JSON 放在 `build/source/google-oauth-client.json`，或用 `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE` 指定位置；客户端须与 RT 的签发和原生续期一致。构建会把配置写入 Lab 副本；没有配置时界面不显示「导入 RT / JSON…」，只能使用「添加 Google 账号」原生登录。`python3 scripts/package_installer.py` 默认生成不带导入功能的安装包，加 `--google-import` 才会把配置打进 ZIP。

换账号时不要使用主窗口自带的退出登录：它会让 Google 作废该账号的凭据，之后无法再切回。

当前账号的凭据仍由语言服务管理，Lab 切换账号时只改写自己的登录条目。macOS 使用钥匙串，Windows 使用凭据管理器。Linux 多账号切换和导入需要提供 `login` 密钥集合的 Secret Service，以及系统 Python 3 的 libsecret 绑定（例如 Debian/Ubuntu 的 `python3-gi`、`gir1.2-secret-1`）。没有 Secret Service 时，语言服务可用 Lab 独立的本地文件存储登录单个账号。其余账号的副本由 Lab 的 `safeStorage` 加密保存。上游已在 macOS Apple Silicon 上用真实账号验证切换，macOS Intel、Windows 本地工作区与 Linux 桌面上的账号切换尚未验收。WSL 工作区的登录保存在发行版内，不支持切换。

### ChatGPT 账号

- **添加**：在 ChatGPT 区点 **Sign in with ChatGPT**（已有账号时显示 **添加账号**），在浏览器授权。授权的是浏览器当前登录的 ChatGPT 账号，添加另一个账号前请先在浏览器里切换；同一账号不能重复添加。
- **切换**：在目标账号一行点 **切换**，下一次请求起使用该账号的订阅共享额度，无需重启。添加账号不会自动切换，只有第一个账号会自动成为当前。
- **额度**：在目标账号旁点 **授权查额度**，在浏览器用同一账号授权，即可查看 5 小时和每周的剩余额度及重置时间。可随时点 **断开额度**，保留订阅模型登录。开启 **读取本机 Codex 剩余额度** 后，也可读取本机 Codex 中匹配账号的额度。卡片会注明数据来源；订阅响应提供额度时也会显示；本机调用量与订阅剩余百分比分开显示。
- **移除**：退出该账号并尝试撤销授权；移除的是当前账号时，改用列表中的下一个。

已添加的订阅模型由所有 ChatGPT 账号共用。账号套餐不同时，某个模型可能在另一个账号上不可用，可用该账号重新 **获取订阅模型**。切换后首轮请求不会命中提示缓存。

在对话输入框旁打开原生上下文与配额圆环，也能在「用量」下查看**当前 ChatGPT 账号**的订阅额度。取得剩余百分比后才会显示相应的 5 小时或每周限额；有重置时间时会一并显示。管理页仍可查看各个账号的额度和数据来源。

## 与原版共享的规则和 Skills

Lab 启动时把全局规则 `~/.gemini/GEMINI.md` 和全局 Skills 目录链接到原版应用的同名位置，两边编辑互通；对话、项目和全局 MCP 默认独立，可按下文分别开启同步。插件和登录状态始终独立。全局 Skills 放在 `~/.gemini/config/skills/<名字>/SKILL.md`（原版 Antigravity 读取这里；`~/.gemini/skills` 也会同步，但原版不从那里加载 Skills）。原版还没有这些位置时，Lab 会把自己已有的规则或 Skills 搬过去再链接，没有则建一个空的 Skills 目录。之前的 Lab 副本与原版冲突时，改名为 `*.lab-local` 保留。修改在重启 Lab 后生效。

## 与原版同步对话记录和项目（可选）

从[桌面管理入口](#桌面管理入口)打开 **对话记录与项目**，选择 **独立**（默认）或 **同步**，重启 Lab 后生效。已开启同步的用户升级后重启即可。

- **同步**：Lab 把对话、对话产物（`brain`）、批注、章节标题和对话锁（`presence`）链接到原版 `~/.gemini/antigravity/` 下的同名目录，两边看到同一份对话。Lab 原有的记录改名为 `*.lab-local` 保留，不与原版合并。对话摘要库和对话索引仍各自保存，语言服务启动时会根据对话目录重新整理。知识库和登录状态各自保存。
- **项目**：两边共用 `~/.gemini/config/projects/`，项目菜单、资源、权限和启动脚本都随项目同步，包括已保存的「Not in Project」设置。开启同步时按项目 ID 补入 Lab 已建项目；同名不同 ID 的项目都保留，重名的 Lab 项目用数字后缀区分。同一 ID 以原版为准，Lab 开启同步前的版本保存在 `config/projects.lab-local/`。
- **独立**：恢复 Lab 开启同步前的对话记录和项目；同步期间新建或修改的内容保留在原版目录。
- 同步时不要同时运行两个应用：两边可能互相覆盖对话列表或项目修改。打开 Lab 时如果检测到原版正在运行，会提示先退出原版。
- Lab 和原版登录不同的 Google 账号时，同步后两边会看到对方账号下的对话。在 Lab 里继续的第三方模型对话，在原版中打开后只能换用原版的模型。
- WSL 工作区同样遵循此设置：连接发行版时，Lab 与该发行版内原版的 `~/.gemini` 同步对话和项目，需要发行版内有 Python 3.7 或更高版本。Windows 本机和各发行版的记录彼此独立，WSL 里只会看到原版在同一发行版中的对话和项目。SSH 远程主机的记录仍然独立。

## 同步全局 MCP 与安装插件

从[桌面管理入口](#桌面管理入口)打开 **MCP 与插件**，为 **全局 MCP 与原版 Antigravity** 选择 **独立**（默认）或 **同步**，重启桌面 Lab 后生效。

- **同步**：Lab 每次启动时从原版复制全局 `~/.gemini/config/mcp_config.json`（兼容原生支持的空文件、注释与尾逗号 JSONC），保留服务配置、环境变量和请求头，包括其中的静态凭据。原版文件不会被修改。同步期间请在原版维护这份配置；未找到原版文件时，Lab 使用空的全局 MCP 配置。仅同步你信任的命令和服务。
- **WSL 工作区**：同样遵循此设置。连接发行版时，Lab 会从该发行版内原版的 `~/.gemini/config/mcp_config.json` 单向复制全局 MCP 配置，需要发行版内有 Python 3.7 或更高版本以及带 WSL 支持的安装包（桌面标准版或 Google 导入版）。Windows 本机和各发行版的配置彼此独立。此设置不影响 CLI 或 SSH 环境。
- **独立**：切回并重启，恢复 Lab 开启同步前的配置。若同步副本与原有备份都存在，且同步副本被编辑，Lab 不会覆盖它；请先移走修改后的副本再重启。独立模式可将已去除凭据的 JSON 或 JSONC 文件预览并导入本机桌面配置；不会覆盖同名服务或主动重启语言服务。WSL 发行版内的配置按上一项同步。
- **插件、OAuth 登录和工具授权**仍然独立。请在 Lab 内单独安装和授权，原版已连接的服务不一定能免登录使用。

## 本地构建

需要 Python 3.9+、Node.js 22.12+ 和 `@electron/asar`。

1. 在仓库根目录运行 `npm ci` 按锁定版本安装构建工具；也可使用已全局安装并在 `PATH` 中的 `asar`。
2. 从 [Electron 44.9.1 官方发行页](https://github.com/electron/electron/releases/tag/v44.9.1)获取对应平台的 Electron zip 和 `SHASUMS256.txt`，放进 `build/source/`，将校验清单改名为 `electron-44.9.1-SHASUMS256.txt`。
3. 按平台运行下方命令。已有成品不会被覆盖；需要并排构建时，可用 `--output` 指定 `dist/` 下的其他输出路径。

### macOS

需要带有效 Google 签名的 Antigravity：Apple Silicon 支持 **2.35.1、2.35.2、2.36.0、2.37.0、2.38.0 和 2.39.0**，Intel 支持 **2.36.0、2.37.0、2.38.0 和 2.39.0**。Apple Silicon 默认使用 `/Applications/Antigravity.app`：

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app
```

输出为 `dist/Antigravity Lab.app`。构建脚本校验原版应用签名和 Electron 压缩包，再对副本中的启动器及语言服务进行本地签名。

构建 Intel 版时，`--source` 指向来自官方 Intel dmg 的 `Antigravity.app`，并将 `electron-v44.9.1-darwin-x64.zip` 放入 `build/source/`。构建脚本按源应用架构自动选择 Electron 压缩包；Apple Silicon 上也能构建 Intel 版，反之亦然。

上游已在 Apple Silicon 上构建 Intel 版并验证签名，补丁后的语言服务可在 Rosetta 下启动。Intel Mac 原生运行和登录后功能尚未验收。

### Windows x64

需要 Windows x64 原版 Antigravity **2.35.1、2.35.2、2.36.0、2.37.0、2.38.0、2.39.0、2.40.0 或 2.41.1** 的安装目录。输出为免安装目录 `dist\Antigravity Lab\`。2.36.0 已在 Windows 上完成构建和未登录状态下的启动检查；登录后的使用（包括 Google 账号切换）尚未在 Windows 上验收：

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity"
```

Windows 不依赖已安装可执行文件的 Authenticode 状态：受支持版本的 `Antigravity.exe` 和 `language_server.exe` 在安装后是 `NotSigned`，但官方 NSIS 安装包本身具有有效 Google LLC 签名。构建会用版本对应的已登记哈希核验 `--source` 下的 `resources\app.asar`、`resources\bin\language_server.exe`，以及 `resources\app.asar.unpacked` 下文件相对路径和内容的确定性树哈希；并核验 ASAR 内的版本和补丁锚点。`resources\bin\` 下若出现未登记的 `.exe`、`.cmd`、`.bat`、`.ps1` 或 `.js`，构建也会停止。Electron ZIP 则使用随附的官方 SHA-256 清单核验，并检查归档内的 Electron 版本。

`--installer` 是可选的额外来源校验。只有显式传入时，脚本才会要求该 NSIS 安装包具有有效 Google LLC Authenticode 签名，且产品版本与已核验的安装目录一致。脚本不会自动寻找安装包：

```powershell
python scripts\build_app.py --source C:\path\to\antigravity --installer C:\path\to\Antigravity-x64.exe
```

如果语言服务副本没有 PE 证书表，构建会跳过证书清理；如果存在补丁后失效的尾部证书块，构建会从副本移除它并清零 PE 校验和。Windows 副本使用独立数据目录、Windows 凭据隔离、`agy-lab://` 回调、系统托盘入口及 `com.local.agy-lab` AppUserModelID。

Windows 构建只用到 Python 和 `asar`，也可以在 macOS 上对一份原版 Windows 安装目录运行同一命令（不带 `--installer`）；输入哈希在两个平台上的计算结果相同。

#### WSL 工作区（实验性）

Windows x64 上的 WSL 2 工作区支持原版 2.36.0、2.37.0、2.38.0 和 2.39.0。请选择带匹配版本 Linux 语言服务的**桌面标准版**或 **Google 导入版**；只用本机工作区可选 Lite。

WSL 工作区需要在构建时加入与原版一致的官方 Linux x64 语言服务（[2.39.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-x64)、[2.38.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64)、[2.37.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64)、[2.36.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64)），构建会按登记的 SHA-256 核验并补丁后随 Lab 携带：

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server C:\path\to\language_server-linux-x64
```

打开 WSL 工作区时，Lab 先用发行版内的 `bash` 探测能否直接连接 Windows 模型代理。连不上时（例如 **Windows 10 默认 NAT 网络**），Lab 会用发行版内的 `python3`（3.7 或更高版本）启动本地助手，通过 `wsl.exe` 转发模型请求和桌面回调。保留现有 WSL 网络和上网代理设置即可。若助手无法启动，本次会话只可使用 Google 官方模型；确认发行版里有合适版本的 Python，再重新打开工作区。

Lab 在发行版内使用独立的 `~/.agy-lab-server` 和 `~/.agy-lab`；全局规则和 Skills 链接到发行版内原版应用的 `~/.gemini`。2.36.0 已在 Windows + Ubuntu 上验证语言服务安装和启动。NAT 通道已用临时模型服务验证流式回复、并发、取消和桌面回调，真实 Win10 机器上的登录及模型交接仍待验收。

### Linux x86_64（Ubuntu 22.04、24.04、26.04）

**实验性**：可以构建并在未登录状态下启动，登录后的功能尚未在真实 Linux 桌面上验收（详见本节末尾）。支持官方 Linux x64 Antigravity **2.35.1、2.35.2、2.36.0、2.37.0、2.38.0、2.39.0、2.40.0 和 2.41.1**；本地构建器还包含 Linux ARM64 支持，无需安装或启动原版。下载官方桌面包（[2.39.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/linux-x64/Antigravity.tar.gz)、[2.38.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/linux-x64/Antigravity.tar.gz)、[2.37.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/linux-x64/Antigravity.tar.gz)、[2.36.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/linux-x64/Antigravity.tar.gz)） 和官方 `electron-v44.9.1-linux-x64.zip` 及校验清单到 `build/source/`，按前文重命名清单。解压后从仓库根目录运行：

支持 Ubuntu 22.04、24.04 和 26.04 x64；使用 Python 3.10+ 和 Node.js 22.12+ 构建。

```sh
python3 scripts/build_app.py --source /path/to/Antigravity-x64
python3 "dist/Antigravity Lab/install.py"
```

省略 `--source` 时，脚本解析 PATH 中 `antigravity` 的符号链接，并要求它指向有效 App 目录。本机原版若已经被汉化或其他工具修改，请改用干净的官方归档；脚本核验 ASAR、语言服务和 unpacked 目录哈希，未知版本或补丁不匹配会停止。Linux 各版本的来源及哈希见 `scripts/linux_versions.json`。

输出目录内的 `agy-lab` 可直接启动。安装脚本默认复制到 `${XDG_DATA_HOME:-~/.local/share}/agy-lab`，注册 `~/.local/bin/agy-lab`、应用菜单和 `agy-lab://` 登录回调；请将 `~/.local/bin` 加入 PATH。也可用 `--prefix /absolute/path` 指定安装目录。安装后不要直接移动目录，应重新安装以更新桌面入口及协议路径。

普通安装不使用 sudo。重复执行安装会更新本项目管理的文件；发现被替换的入口或安装目录中新增、修改的文件时会停止，请先保存这些文件。卸载保留 `${XDG_CONFIG_HOME:-~/.config}/AGY Lab` 中的配置、会话和凭据：

```sh
python3 "${XDG_DATA_HOME:-$HOME/.local/share}/agy-lab/install.py" --uninstall
```

自定义安装位置时，卸载也需传入相同 `--prefix`。Lab 延续全局 `GEMINI.md` 和 Skills 的共享链接行为。对话记录默认为独立模式，凭据保存在 Lab 自己的配置中。

**系统依赖：** Ubuntu 22.04 常用包为 `libgtk-3-0 libnss3 libnspr4 libatk-bridge2.0-0 libgbm1 libasound2 libsecret-1-0 gnome-keyring dbus-user-session xdg-utils`；Ubuntu 24.04/26.04 使用对应的 `libgtk-3-0t64 libatk-bridge2.0-0t64 libasound2t64`，其余包名相同。可用 `ldd "dist/Antigravity Lab/agy-lab-bin"` 和 `ldd "dist/Antigravity Lab/resources/bin/language_server"` 检查缺少的动态库。KDE 可使用已解锁的 KWallet。

Linux 桌面入口由用户级安装脚本或 DEB 包管理，包含「账号与模型连接…」「显示云端请求清单」、「导出错误信息…」和「检查更新…」四个快捷操作。移动目录版后重新运行其安装脚本更新入口。

**沙箱：** 保持 Chromium 沙箱开启。Ubuntu 24.04/26.04 若出现 user namespace / AppArmor 拒绝，安装器会给出仅绑定当前 Lab 可执行文件路径的 `agy-lab.apparmor` 及两条管理员安装命令。审阅后执行即可；移动安装目录后重新生成并加载。不要通过 `--no-sandbox` 或关闭全局 AppArmor 解决。卸载时按脚本提示移除已安装的 Lab AppArmor 配置。

Lab 与语言服务的数据默认位于 `~/.config/AGY Lab/`（配置了 `XDG_CONFIG_HOME` 时使用其下的 `AGY Lab/`）。与其他平台一样，对话、项目和全局 MCP 默认独立，只有主动开启同步才会跟随原版。

**密钥环：** 在正常桌面 D-Bus 会话中启动应用并解锁 GNOME Keyring / KWallet。Linux Google 多账号还需要 Secret Service 的 `login` 集合以及 `python3-gi`、`gir1.2-secret-1`。可用 `--zh /path/to/antigravity-zh` 构建中文目录版。

### SSH 远程主机（实验性）

**尚未用真实主机和真实账号验收。** 原版自带的 SSH 远程功能在 Lab 中经过改写：远端运行 Lab 打过补丁的语言服务，使用 Lab 自己的目录，与原版完全隔离。

#### 构建

macOS 和 Windows 构建需要加入官方 Linux x64 语言服务（与 WSL 共用，[2.39.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-x64)、[2.38.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64)、[2.37.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64)、[2.36.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64)），构建会核验哈希并打补丁后随 Lab 携带。Linux 桌面版直接使用自带的语言服务，不需要这个参数：

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app --linux-server /path/to/language_server-linux-x64
```

一键安装包中的 `Antigravity-Lab-Installer.zip` 和 `Google-Import.zip` 已内嵌这份语言服务：macOS / Windows 上，原版与包内服务版本一致时自动启用 SSH。版本不一致时，可用 `--linux-server` 指定匹配的官方服务。`Antigravity-Lab-Installer-Lite.zip` 是精简版，不内嵌语言服务，安装时自动构建为不支持 SSH 的版本（约 5 MB）。不需要 SSH 时也可在任意包安装时传 `--no-ssh`（三个平台都支持）：所有 SSH 连接（新建、命令行 `--ssh-host`、恢复上次的窗口、自动重连）在第一步就被拒绝并给出提示，不会开启转发，也不会生成令牌。界面里的 SSH 入口来自语言服务内置的界面，仍会显示。macOS 上 `--no-ssh` 不能和 `--linux-server` 同时使用；Windows 上 `--linux-server` 仍用于 WSL。自行构建且不带 `--linux-server`（也没有 `--no-ssh`）时，连接会在上传语言服务这一步报错。

#### 主机要求

- Linux x64，有 POSIX `sh` 和 `gzip`；不支持 arm64 和 Windows 主机。
- 支持 Antigravity 2.36.0、2.37.0、2.38.0 和 2.39.0。
- 使用第三方模型时，主机的 sshd 要允许 TCP 转发（`AllowTcpForwarding`），并且有 `curl` 或 `wget`。

#### 已知限制

- **首次连接要上传约 225 MB**：Lab 总是从本机上传自己的语言服务，从不在主机上下载原版；同一补丁版本之后不再重复上传。
- **第三方模型依赖这台电脑**：配置了第三方连接后，远端的全部模型请求（包括 Google）都经过本机转发。断开连接后，远端后台继续运行的代理无法调用任何模型；原版的设计是断开后照样能运行。没有第三方连接时，远端直连 Google，和原版一样。
- **不能按主机单独关闭转发**：只要 Lab 里有第三方连接，所有 SSH 主机都走转发。
- **已运行的远端服务不会切换线路**：在添加第三方连接之前启动的远端服务仍然直连 Google，要在远端窗口停止服务器后重新连接。
- **用别名连接旧版远端服务**：如果服务缺少转发标识，Lab 会提示无法确认转发。使用原地址连接一次后，相同配置的别名即可共用转发；也可以停止远端服务后重新连接。
- **端口被占用时**：如果端口还被睡眠前的旧会话占着，这次新启动的服务只用 Google 模型，等旧会话结束后重启远端服务即可。如果被其他用户的进程占用，Lab 会为该主机更换端口和令牌并提示；仍在运行的远端服务在重启前无法调用任何模型。
- **影响代理在远端执行的命令**：这些命令会继承大写的 `HTTP_PROXY`。curl、wget、apt 不读大写变量，不受影响；Go、Python 等工具访问外部 `http://` 明文地址会被拒绝（`https://` 和本机地址不受影响），需要去掉 `HTTP_PROXY` 再运行。这些命令也能读到令牌，它们本来就以你的身份运行。
- **其他**：开发用环境变量 `ANTIGRAVITY_SSH_LS_VERSION` / `ANTIGRAVITY_SSH_LS_REMOTE_PATH` 在 Lab 中无效。远端窗口可能不显示中文界面。用量插件读不到主机上的数据。

#### 工作方式

- **目录**：远端安装在 `~/.agy-lab-hub-server`，数据在 `~/.agy-lab/gemini`，登录凭据只存在 Lab 自己的位置；原版的 `~/.antigravity-hub-server`、`~/.gemini` 和其中登录的账号都不受影响。全局规则和 Skills 会链接到主机上原版的 `~/.gemini` 副本。
- **令牌**：主机上的其他用户也能连到转发端口，所以每台主机有独立的随机令牌。令牌只放在远端语言服务的 `HTTP_PROXY` 环境变量里（只有你本人和 root 能读），不出现在命令行参数中；本机加密保存在 Lab 数据目录的 `ssh-forwards.json`。本机只放行带有效令牌、发往 Cloud Code 的请求。
- **检查**：远端每次启动语言服务前，会用 `curl` 或 `wget` 做一次性检查，确认端口确实通到这台电脑，通过后才让新服务走转发。

### 可选：中文界面

增强版已内置中文界面。单独构建中文目录版时，中文界面来自同一作者的 [antigravity-zh](https://github.com/Fanch-hui/antigravity-zh) 项目（MIT 许可证）。本仓库只包含集成代码，不附带它的源码或词库，构建时指向一份它的检出目录即可。构建会执行该目录中的代码，如果使用其他来源的副本，请先确认来源可信：

```sh
git clone https://github.com/Fanch-hui/antigravity-zh.git /path/to/antigravity-zh
python3 scripts/build_app.py --source /Applications/Antigravity.app --zh /path/to/antigravity-zh
```

一键安装器已把汉化项目的 `src/`、`runtime/`、`locales/` 内嵌进 ZIP，安装时交互选择界面模式（与 Agy Powertools 互斥，只能二选一），无需自己检出；传入 `--zh /path/to/antigravity-zh` 则改用指定的检出目录，`--no-zh` 明确关闭。构建先运行汉化项目的界面兼容性检查，不通过即停止；Antigravity 出新版本后，需要等 antigravity-zh 适配该版本才能带中文界面构建。翻译脚本只在应用主界面文档准备就绪后运行，不开启调试端口，也不作用于内置浏览器标签页。

### 可选：Agy Powertools 增强界面（与中文界面互斥）

支持在安装或构建时集成第三方开源项目 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)（MIT 许可证），提供内置 13 语言界面翻译、紧凑排版、流光动效、用量统计面板、会话分支、消息原位编辑等功能。由于其自带界面翻译，与 `--zh` 中文补丁冲突，构建与安装时只能二选一：

```sh
git clone --branch v2.20.21 https://github.com/WhiteBr1ck/agy-powertools.git /path/to/agy-powertools
python3 scripts/build_app.py --source /Applications/Antigravity.app --powertools /path/to/agy-powertools
```

AGY Lab 在构建期将 Powertools 适配为无调试端口（无 CDP）的内建 Electron IPC 桥接，仅作用于默认会话的主界面窗口（不影响内置浏览器标签页），并将数据目录与会话读取严格隔离在 AGY Lab 独立目录内，不读取原版 `~/.gemini/antigravity`、`~/.codex` 或原版钥匙串。构建时停用 Powertools 多账号切换及其钥匙串访问、免 TUN 代理重启、独立启动器和自更新、原版 CLI 与外部 ACP 用量采集、SSH 与多设备用量同步、外部子智能体 MCP 及伴生插件。账号、模型和额度由 Lab 管理，内置更新器升级时会保留 Powertools 变体。

「实验与风险」中的功能默认关闭，可逐项开启：阶段汇报、并行检索、上下文目标、后台刷新及手动强制刷新 Google 额度、自动允许权限审批、子智能体会话的 side question 分支回退、本地 HTML 预览、联网翻译（思维过程、活动摘要和侧栏标题）与 AI 辅助、本地安全检查用量及 WebDAV。自定义 AI 供应商和 WebDAV 凭据通过系统安全存储加密，仅在主进程使用。本地界面翻译不受影响。

Powertools 的「概览」按 Google 订阅、ChatGPT 订阅和外接模型分别显示用量。点输入框旁的速度表可按模型查看生成速度和缓存复用；子智能体汇总及上下文在「全部」视图里查看。外接模型运行时会区分准备工具、思考和生成回复。无需另外安装侧边面板。发送按钮旁另有 AGY 原生上下文与配额圆环，Lab 默认开启；已手动关闭的设置会保留。

在 **Powertools → 价格** 可选择 **正式标准价** 或 **含 API 优惠** 作为费用估算口径；内置费率按有记录的 Standard、Fast、Ultra Fast 档位分别匹配。点模型旁的 **编辑价格** 可覆盖参考单价，未列出的模型用 **添加模型** 填写模型 ID。编辑时按美元／百万 token 填写输入和输出单价，缓存读取和写入单价可选。手动价格优先于内置费率；**恢复默认** 可撤销覆盖。价格表只用于估算费用，不会添加模型连接、变更订阅额度或影响服务商账单。

### 可选：上下文与用量面板

增强版已内置 Lab 适配的面板，以下步骤供基础版用户手动安装。

生成速度按最近 20 次合格流式调用的总输出量 ÷ 总流式耗时计算，不含首字等待；没有合格流式样本时，才显示端到端估算。

[agy-context-speed](https://github.com/Fanch-hui/agy-context-speed) 是同一作者的 Antigravity 侧边面板插件，显示上下文占用、生成速度、缓存命中和用量。它的安装脚本面向原版应用；Lab 的数据目录是独立的，所以本仓库提供一份补丁 `plugins/agy-context-speed.lab.patch`，让插件只读取 Lab 自己的会话，并增加第三方模型的统计（等价 API 费用估算，不是订阅账单）。本会话的第三方费用在「全部」中查看；第三方周期区只展示本周和本月。补丁对应上游提交 `d4344b1`：

```sh
git clone https://github.com/Fanch-hui/agy-context-speed.git
cd agy-context-speed
git switch --detach d4344b1
git apply -p1 /path/to/agy-lab/plugins/agy-context-speed.lab.patch
```

然后在 Lab 完全退出的状态下手动安装到 Lab 的数据目录（macOS 为 `~/Library/Application Support/AGY Lab/gemini/config`，Windows 为 `%APPDATA%\AGY Lab\gemini\config`，Linux 默认为 `~/.config/AGY Lab/gemini/config`）：

1. 把 `plugin.json`、`sidecars/` 和 `README.md` 复制到该目录下的 `plugins/agy-context-speed/`。
2. 在该目录的 `config.json` 里加入 `"sidecars": { "agy-context-speed/monitor": { "enabled": true } }`（已有 `sidecars` 时只添加这一项）。

不要对打过补丁的副本运行插件自带的安装脚本，它会装到原版应用的 `~/.gemini`。重新打开 Lab 后，在对话右上角的 **⋮ → Extensions → Context & Speed** 打开面板。WSL 会话的数据在发行版里，面板读不到。

### 验证与常见问题

Linux 本次构建、桌面实测和待验收项目见 [Linux 验证记录](docs/verification/linux-2026-11-28.md)。

- `npm test` 运行自动化测试，不需要 Antigravity 安装包或真实账号。测试中的本地 HTTP 服务需要能访问 `127.0.0.1`。真实登录、界面和 Orchestrator 交接需手动验收。
- `python -m unittest discover -s test -v` 运行仓库中的 Python 单元测试，包括 PE / ELF 补丁和构建输入验证。发行流程另运行各平台安装包与未登录启动验收，日志随 Actions 产物保存。
- **升级原版后构建失败**：本项目按受支持的版本、输入哈希及补丁锚点检查，不保证新版兼容。请使用支持的版本或等待对应适配，不要跳过校验。
- **macOS 提示应用无法验证**：本地构建与自动发行的 Lab 目前均为临时签名副本，不是 Google 签名或 Apple 公证的应用。先确认源文件和构建过程可信，再按 macOS 提示处理；不要关闭全局安全检查。

## 社区

欢迎到 [LINUX DO](https://linux.do) 社区交流使用体验、反馈问题和分享配置。

## 许可证

本项目自有源码采用 [MIT 许可证](LICENSE)。Antigravity、Electron、antigravity-zh、Agy Powertools 和 agy-context-speed 不因本仓库的许可而改变各自的授权条款。
