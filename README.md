# AGY Lab

面向 macOS Apple Silicon、Windows x64 与 Linux x64（Ubuntu 22.04、24.04、26.04）的 Antigravity 本机实验副本，支持在原生模型选择器与 Orchestrator 中使用第三方模型，并可保存多个 ChatGPT 账号、手动切换当前账号；macOS 和 Windows 还支持 Google 多账号，Windows 构建可选支持 WSL 工作区（实验性）。Lab 使用独立的应用标识（`com.local.agy-lab`）、数据目录、系统凭据存储和 `agy-lab://` 登录回调，不覆盖原版配置或会话。

> **非官方项目。** AGY Lab 与 Google、Antigravity 或 OpenAI 无官方关联。仓库提供项目源码、本地构建脚本，以及通过 GitHub Actions 生成的实验性安装包；安装包内的上游组件仍受各自许可约束。也可使用自己合法取得的 Antigravity 安装包在本机生成副本。修改客户端或使用实验性订阅登录前，请自行确认适用的许可、服务条款和账号资格。

## 安装包与自动发布

每次 GitHub Release 提供 **6 个安装包**：Windows x64 安装程序、Linux amd64 DEB、macOS Apple Silicon DMG，各有基础版和增强版。基础版保留目前的界面；增强版额外内置中文界面及「上下文与用量面板」。两个版本使用相同的应用标识、安装目录和数据目录，二选一替换安装，共享配置、会话和凭据。自动发行固定使用 Antigravity **2.36.0**、Electron **44.9.1** 和 NSIS **3.13**，来源与校验信息登记在 `scripts/release-inputs.json`，不会随上游 `latest` 自动升级。AGY Lab 的发行版本来自 tag，与原版 Antigravity 版本分别记录。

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

**签名与校验：** Windows 安装程序没有发行证书签名；macOS 应用只有临时签名，未通过 Apple 公证，首次打开可能出现系统提示。请先确认下载来源，并用 `Get-FileHash -Algorithm SHA256`（Windows）、`sha256sum`（Linux）或 `shasum -a 256`（macOS）核对 `SHA256SUMS.txt`。`build-info.json` 记录提交 SHA、来源版本、架构、变体、外部项目提交 SHA、文件大小和哈希；不要关闭全局安全检查来绕过单个应用的提示。

### 构建与发布流程

完整客户端构建仅由 `v*` tag 推送或手动 `Native release` 工作流触发；普通 main 推送与 PR 继续只运行测试。工作流须先进入默认分支，才可从 Actions 页面手动运行；可选填 `version`，留空使用 `package.json` 的版本。手动运行只保存 `release-packages` 及验证日志，保留 14 天，不创建 Release。

tag 必须是 `vX.Y.Z`，可带 SemVer 预发布和构建后缀，例如 `v0.3.0-rc.1`；不合法的 `v*` tag 在下载前失败。以下为正式发布命令示例，请选择实际准备发布的版本：

```sh
git tag v0.3.0
git push origin v0.3.0
```

两个变体的三平台构建、安装与启动验证，以及三套 Ubuntu 的 DEB 验证全部成功后，工作流汇总六个安装包、`SHA256SUMS.txt` 和 `build-info.json`。仅发布 job 使用内置 `GITHUB_TOKEN` 的写权限；它核对远端 tag 的提交 SHA，先上传到草稿并验证完整资产，再公开 Release。预发布 tag 自动标为 Prerelease；失败不会公开半套安装包，重跑可补全草稿，但不会覆盖内容不同的已公开版本。

在对应原生平台也可运行同一发行入口：

```sh
npm ci
python scripts/release.py --version 0.3.0-rc.1 --output dist/release
```

入口自动下载、校验一次原包，并连续构建基础版和增强版，输出已存在时停止。本地未提交修改会记录为 `source_dirty: true`，不能汇总为可发布资产。增强版依赖的 `antigravity-zh` 与 `agy-context-speed` 每次跟随其默认分支：CI 在开始时解析一次最新提交，三个平台按同一组 SHA 检出。中文兼容性检查或 Lab 插件补丁无法干净应用时，整次发行失败；具体外部提交和补丁哈希写入每个增强包的构建记录。WSL 不纳入自动发行；以下可选中文界面和插件的本机构建方式继续可用。CI 的未登录启动冒烟不代表真实账号登录、Google/ChatGPT 切换或模型交接已经通过验收。

## 连接第三方模型

1. 打开 AGY Lab，照常使用 Google 账号登录主窗口，再打开 **AGY Lab → 账号与模型连接…**。在 Windows 上，这些入口位于系统托盘菜单；Linux 同时提供应用菜单和托盘入口，桌面没有托盘时按 Alt 显示应用菜单。
2. 选择连接方式：
   - **API Key**：输入 OpenAI 兼容服务的接口根地址和 Key，点 **获取模型**。已有连接可从列表复用凭据。同一服务的目录可能包括不支持聊天的模型，可用 **测试工具** 检查工具调用兼容性。
   - **ChatGPT 订阅（实验性）**：点 **Sign in with ChatGPT**，在浏览器完成授权并允许订阅共享，再点 **获取订阅模型**。可用性取决于账号资格、授权和服务端支持；该连接使用订阅共享额度，达到上限后不会自动切到 API 计费。
3. 选中模型并点 **添加所选模型**，然后重启 Lab。新增或删除连接都要重启才会更新模型列表。模型与推理档位会出现在原生模型选择器及 **Settings → Models → Orchestrator Settings** 的角色列表中。

第三方模型可以与官方模型在同一会话中交替使用，也可以担任 Orchestrator 的规划者或执行者。读写文件、运行命令和工具审批仍由 Antigravity 处理。

### 请求去向与诊断

- 只有选中第三方模型的生成请求会转给对应服务。Lab 重建请求，不复制 Google 的请求头或项目元数据，但**会将生成所需的对话、代码片段及工具结果发给选定服务商**。Google 登录、额度和官方模型请求仍发往 Google；Lab 只在返回的模型目录中追加本地连接。
- 第三方工具调用以占位签名写入会话，服务商的推理状态由 Lab 在本机保留，供同一服务后续请求使用。针对官方 OpenAI 的 API Key Responses 请求，Lab 会在适用时保持工具列表和系统提示的可缓存前缀稳定，并用增量消息表达提示的变化。缓存命中不作保证。
- 如果外部请求在收到 HTTP 响应前因网络错误失败（如连接被重置、DNS 解析失败），最多重试 3 次（间隔 1、2、4 秒）；拒绝重定向等确定性错误不重试；收到错误状态、响应开始后失败或用户取消时不重试。最终错误会显示模型、服务商及可用的失败原因（如网络错误码），不会自动换用其他模型。
- **显示云端请求清单**查看路径、状态码及请求结构统计；清单不记录请求头、令牌、对话正文或文件内容。**导出模型诊断**可查看语言服务给界面的模型列表。分享诊断文件前请先检查其中的模型名、工具名和其他环境信息。

API Key、ChatGPT OAuth 凭据和已保存的 Google 账号副本由 Electron `safeStorage` 加密后保存在 Lab 用户数据目录；macOS 使用系统钥匙串，Windows 使用 DPAPI；Linux 使用 GNOME Keyring / KWallet，缺少安全后端时拒绝保存凭据。更多边界说明和漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 多账号

Google 和 ChatGPT 都可以保留多个账号的登录，同一时间各只使用一个「当前」账号，由你手动切换。入口都在 **账号与模型连接…** 窗口。

### Google 账号

- **记住账号**：在主窗口登录后，该账号会出现在「Google 账号」一栏并标为当前。
- **添加**：点 **添加 Google 账号**，主窗口变为未登录（原账号已保存），再在主窗口登录另一个账号。
- **切换**：在目标账号一行点 **切换**，语言服务会重启，主窗口重新加载后即为该账号。本地的历史对话所有账号共用。
- **移除**：只在本机忘记该账号，不会撤销 Google 授权。

换账号时不要使用主窗口自带的退出登录：它会让 Google 作废该账号的凭据，之后无法再切回。

当前账号的凭据仍由语言服务存放在系统凭据存储中（macOS 钥匙串、Windows 凭据管理器），Lab 只在切换时改写这一项；其他账号的副本加密保存在 Lab 数据目录。macOS 已用真实账号验收；Windows 本地工作区已实现，但尚未在真实 Windows 上运行过。WSL 工作区的登录保存在发行版内，不支持切换。Linux 暂不支持保存和切换 Google 账号。

### ChatGPT 账号

- **添加**：点 **添加 ChatGPT 账号**，在浏览器授权。授权的是浏览器当前登录的 ChatGPT 账号，添加另一个账号前请先在浏览器里切换；同一账号不能重复添加。
- **切换**：在目标账号一行点 **切换**，下一次请求起使用该账号的订阅共享额度，无需重启。添加账号不会自动切换，只有第一个账号会自动成为当前。
- **移除**：退出该账号并尝试撤销授权；移除的是当前账号时，改用列表中的下一个。

已添加的订阅模型由所有 ChatGPT 账号共用。账号套餐不同时，某个模型可能在另一个账号上不可用，可用该账号重新 **获取订阅模型**。切换后首轮请求不会命中提示缓存。

## 本地构建

需要 Python 3.10+、Node.js 22.12+ 和 `@electron/asar`。macOS 构建还需要 Xcode Command Line Tools。

1. 在仓库根目录运行 `npm ci` 安装已锁定的构建工具；也可使用已全局安装并在 `PATH` 中的 `asar`。
2. 从 [Electron 44.9.1 官方发行页](https://github.com/electron/electron/releases/tag/v44.9.1)获取对应平台的 Electron zip 和 `SHASUMS256.txt`，放进 `build/source/`，将校验清单改名为 `electron-44.9.1-SHASUMS256.txt`。
3. 按平台运行下方命令。已有成品不会被覆盖；需要并排构建时，可用 `--output` 指定 `dist/` 下的其他输出路径。

### macOS Apple Silicon

需要 `/Applications/Antigravity.app` 中带有效 Google 签名的 Antigravity **2.35.1、2.35.2 或 2.36.0**：

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app
```

输出为 `dist/Antigravity Lab.app`。构建脚本校验原版应用签名和 Electron 压缩包，再对副本中的启动器及语言服务进行本地签名。

### Windows x64

需要 Windows x64 原版 Antigravity **2.35.1、2.35.2 或 2.36.0** 的安装目录。输出为免安装目录 `dist\Antigravity Lab\`。2.36.0 已在 Windows 上完成构建和未登录状态下的启动检查；登录后的使用（包括 Google 账号切换）尚未在 Windows 上验收：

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

目前只支持 2.36.0。带 WSL 的构建已在 Windows + Ubuntu 上确认可以把随包的 Linux 语言服务安装到发行版并启动；登录和第三方模型交接尚未验收。

WSL 工作区需要在构建时加入同版本官方 Linux x64 语言服务；2.36.0 文件发布于 <https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64>，构建会按登记的 SHA-256 核验并补丁后随 Lab 携带：

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --wsl-server C:\path\to\language_server-linux-x64
```

WSL 里的语言服务还需要能访问 Windows 上的 Lab 模型代理：在 `%UserProfile%\.wslconfig` 的 `[wsl2]` 下加入 `networkingMode=mirrored`（Windows 11 22H2+），执行 `wsl --shutdown` 后重新打开 Lab。Lab 启动 WSL 会话时会从发行版内探测代理（需要发行版里有 `bash`）；探测不通时 WSL 会话仍可使用，但只走 Google 官方模型，Lab 会提示第三方模型不可用。未带 `--wsl-server` 的构建不能连接 WSL。Lab 在发行版内使用独立的 `~/.agy-lab-server` 和 `~/.agy-lab`；与 Windows 一样，全局规则和 Skills 会链接到发行版内原版应用的 `~/.gemini` 副本。SSH 远程工作区仍不支持。

### Linux x86_64（Ubuntu 22.04、24.04、26.04）

支持 Antigravity **App 2.35.1、2.35.2、2.36.0**，Electron 固定为 **44.9.1**。构建使用系统 Python 3.10+ 和另行安装的 Node.js 22.12+；成品运行不需要 Node.js，安装脚本需要 Python。其他发行版、ARM64 和远程工作区尚未纳入验证。

从 [官方历史版本页面](https://antigravity.google/releases)取得对应的 **App Linux x64 tar.gz** 并解压。准备 `electron-v44.9.1-linux-x64.zip` 和前述官方校验清单后运行：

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

自定义安装位置时，卸载也需传入相同 `--prefix`。Lab 延续全局 `GEMINI.md` 和 Skills 的共享链接行为，其他会话及凭据独立。

**系统依赖：** Ubuntu 22.04 常用包为 `libgtk-3-0 libnss3 libnspr4 libatk-bridge2.0-0 libgbm1 libasound2 libsecret-1-0 gnome-keyring dbus-user-session xdg-utils`；Ubuntu 24.04/26.04 使用对应的 `libgtk-3-0t64 libatk-bridge2.0-0t64 libasound2t64`，其余包名相同。可用 `ldd "dist/Antigravity Lab/agy-lab-bin"` 和 `ldd "dist/Antigravity Lab/resources/bin/language_server"` 检查缺少的动态库。KDE 可使用已解锁的 KWallet。

**沙箱：** 保持 Chromium 沙箱开启。Ubuntu 24.04/26.04 若出现 user namespace / AppArmor 拒绝，安装器会给出仅绑定当前 Lab 可执行文件路径的 `agy-lab.apparmor` 及两条管理员安装命令。审阅后执行即可；移动安装目录后重新生成并加载。不要通过 `--no-sandbox` 或关闭全局 AppArmor 解决。卸载时按脚本提示移除已安装的 Lab AppArmor 配置。

**密钥环：** 在正常桌面 D-Bus 会话中启动应用并解锁 GNOME Keyring / KWallet。`basic_text`、未知后端或密钥环不可用时不会保存 API Key / OAuth 凭据。可选中文界面沿用 `--zh /path/to/antigravity-zh`。

### 可选：中文界面

增强版已内置中文界面。单独构建中文目录版时，中文界面来自同一作者的 [antigravity-zh](https://github.com/Fanch-hui/antigravity-zh) 项目（MIT 许可证）。本仓库只包含集成代码，不附带它的源码或词库，构建时指向一份它的检出目录即可。构建会执行该目录中的代码，如果使用其他来源的副本，请先确认来源可信：

```sh
git clone https://github.com/Fanch-hui/antigravity-zh.git /path/to/antigravity-zh
python3 scripts/build_app.py --source /Applications/Antigravity.app --zh /path/to/antigravity-zh
```

构建先运行汉化项目的界面兼容性检查，不通过即停止；Antigravity 出新版本后，需要等 antigravity-zh 适配该版本才能带中文界面构建。翻译脚本只在应用主界面文档准备就绪后运行，不开启调试端口，也不作用于内置浏览器标签页。

### 可选：上下文与用量面板

增强版已内置 Lab 适配的面板，以下步骤供基础版用户手动安装。[agy-context-speed](https://github.com/Fanch-hui/agy-context-speed) 是同一作者的 Antigravity 侧边面板插件，显示上下文占用、生成速度、缓存命中和用量。它的安装脚本面向原版应用；Lab 的数据目录是独立的，所以本仓库提供一份补丁 `plugins/agy-context-speed.lab.patch`，让插件只读取 Lab 自己的会话，并增加第三方模型的统计（本会话、本周、本月的用量和等价 API 费用估算，不是订阅账单）。补丁对应上游提交 `58ea9dd`：

```sh
git clone https://github.com/Fanch-hui/agy-context-speed.git
cd agy-context-speed
git apply -p1 /path/to/agy-lab/plugins/agy-context-speed.lab.patch
```

然后在 Lab 完全退出的状态下手动安装到 Lab 的数据目录（macOS 为 `~/Library/Application Support/AGY Lab/gemini/config`，Windows 为 `%APPDATA%\AGY Lab\gemini\config`）：

1. 把 `plugin.json`、`sidecars/` 和 `README.md` 复制到该目录下的 `plugins/agy-context-speed/`。
2. 在该目录的 `config.json` 里加入 `"sidecars": { "agy-context-speed/monitor": { "enabled": true } }`（已有 `sidecars` 时只添加这一项）。

不要对打过补丁的副本运行插件自带的安装脚本，它会装到原版应用的 `~/.gemini`。重新打开 Lab 后，在对话右上角的 **⋮ → Extensions → Context & Speed** 打开面板。WSL 会话的数据在发行版里，面板读不到。

### 验证与常见问题

Linux 本次构建、桌面实测和待验收项目见 [Linux 验证记录](docs/verification/linux-2026-11-28.md)。

- `npm test` 运行自动化测试，不需要 Antigravity 安装包或真实账号。测试中的本地 HTTP 服务需要能访问 `127.0.0.1`。真实登录、界面和 Orchestrator 交接需手动验收。
- `python -m unittest discover -s test -v` 运行仓库中的 Python 单元测试，不需要真实安装包；Windows 专属编译与 PowerShell 检查在原生 runner 执行。发行流程另运行各平台安装包与未登录启动验收，日志随 Actions 产物保存。
- **升级原版后构建失败**：本项目按受支持的版本、输入哈希及补丁锚点检查，不保证新版兼容。请使用支持的版本或等待对应适配，不要跳过校验。
- **macOS 提示应用无法验证**：本地构建与自动发行的 Lab 目前均为临时签名副本，不是 Google 签名或 Apple 公证的应用。先确认源文件和构建过程可信，再按 macOS 提示处理；不要关闭全局安全检查。

## 社区

欢迎到 [LINUX DO](https://linux.do) 社区交流使用体验、反馈问题和分享配置。

## 许可证

本项目自有源码采用 [MIT 许可证](LICENSE)。Antigravity、Electron、antigravity-zh 和 agy-context-speed 不因本仓库的许可而改变各自的授权条款。
