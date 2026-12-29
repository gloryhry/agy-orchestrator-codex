# 独立终端命令 agy-lab

[← 返回 README](../README.md) | [English](en/cli.md)

## 安装与更新

准备 [Google 官方 agy](https://github.com/google-antigravity/antigravity-cli/releases)（`1.5.25`–`1.5.32`、`1.6.3`–`1.6.4` 或 `1.5.16`）、Python 3.9+ 和 Node.js 22+。完整解压[独立 CLI 安装包](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip)，在含 `INSTALL-CLI.txt` 的目录运行：

| 系统 | 安装命令 |
| --- | --- |
| **macOS / Linux** | `python3 scripts/install_cli.py` |
| **Windows** | `py -3 scripts/install_cli.py` |

- **自定义来源**：官方 `agy` 不在 `PATH`，或下载的可执行文件名为 `antigravity`（Windows 为 `antigravity.exe`）时，传 `--source <程序路径>`。
- **便携安装**：加 `--output <空目录>` 生成便携版，运行其中的 `agy-lab`（Windows：`agy-lab.cmd`）。可移至同平台且装有 Node.js 22+ 的机器，也可在其他平台用 Windows 或 Linux 的 x64、ARM64 官方原件交叉构建便携版。Apple Silicon Mac 可用官方 `agy_cli_mac_x64.tar.gz` 解压出的 `antigravity` 构建 Intel 便携版。Intel Mac 交叉构建需 `1.5.32`、`1.6.3` 或 `1.6.4`；Linux x64 musl 交叉构建需 `1.5.32`（`1.6.3` 起不再提供 musl）。原地更新会保留安装架构。
- **更新**：`agy-lab update --check` 检查新版本，`agy-lab update` 安装更新。

配置、会话与工具状态默认保存在 `~/.agy-lab-cli/`，可通过环境变量 `AGY_LAB_CLI_HOME` 自定义。模型与订阅连接使用 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY`，不读取桌面 Lab 的代理设置。外部模型空闲等待默认 15 分钟，可在启动前用 `AGY_LAB_MODEL_IDLE_MINUTES`（3–15 的整数分钟，例如 `5`）缩短；ChatGPT 订阅的重放期限也受该空闲设置限制；空闲超时不自动重发。CLI 只读取环境变量与默认值，不读取桌面 Lab 的空闲设置。

---

## 快速开始与模型配置

1. 运行 `agy-lab init` 创建示例配置并打印路径（若终端找不到命令，请使用安装器打印的完整路径）。默认 `local` 模式使用 Lab 模型，无需登录 Google。
2. 编辑 `connections.json`，填入 `baseUrl`、`model` 与存放 API Key 的环境变量名 `apiKeyEnv`（本机免密钥服务可省略）。每个连接有独立 ID，支持以下可选字段：
   - `wireApi`：`chat`（OpenAI Chat Completions，默认）、`responses`（OpenAI Responses）、`anthropic`（Claude Anthropic Messages）或 `gemini`（Google Gemini REST API）
   - `contextTokens`：上下文上限
   - `effortOverride`：推理档位覆盖
   - `supportsImages: true`（Google 模式下仅对确认支持图片的模型设置）
3. 常用命令：

```sh
agy-lab models                                              # 查看可用模型
agy-lab models --refresh                                    # 刷新推理档位并补齐未设置的上下文
agy-lab discover <连接 ID>                                   # 列出服务商模型与推理档位
agy-lab discover <连接 ID> --add <模型>...                   # 按同一地址与密钥批量添加连接
agy-lab --model MODEL_ID                                    # 启动对话
agy-lab --continue --model MODEL_ID -p "继续上一次任务"      # 续聊
```

`local` 与 `google` 模式均按会话发送缓存路由标识（续聊沿用原标识），并与桌面版共用规划模式缓存处理；多个终端可并发使用同一配置目录并保留各自的工具推理状态。

---

## ChatGPT 订阅与速度档位

- **账号管理**：
  - `agy-lab chatgpt login`：浏览器授权（可重复执行添加多账号）
  - `agy-lab chatgpt`：列出已保存账号
  - `agy-lab chatgpt use <序号>`：切换账号
  - `agy-lab chatgpt logout <序号>`：移除账号
- **添加模型与查额度**：登录后运行 `agy-lab discover chatgpt --add <模型>`（或手动添加 `{"id": "...", "auth": "chatgpt", "model": "..."}`）。运行 `agy-lab chatgpt quota` 查看剩余额度及本机近 5 小时/7 天用量（支持读取本机 Codex 匹配账号，加 `--local` 只看 Lab 记录）。凭据以密文保存在配置目录，密钥存于系统钥匙串（macOS 钥匙串 / Windows DPAPI / Linux `secret-tool`），与桌面版互不相通。
- **速度档位**：用 `agy-lab fast <模型 ID> on|off|test` 或 `agy-lab ultra-fast <模型 ID> on|off|test` 独立开关或探测（省略末尾参数查看当前设置；`test` 会发起一次消耗订阅额度的请求并展示返回的 `service_tier`）。以 `luna` 为例，三个 High 档模型 ID 为 `agy-ext-luna-high`、`agy-ext-luna-fast-high`、`agy-ext-luna-ultrafast-high`，在 `local` / `google` 模式及 Orchestrator 规划与执行角色中均可独立选择。

---

## Google 登录模式与远控

- **模式切换**：运行 `agy-lab mode google` 开启（切回用 `agy-lab mode local`）。Google 模型与 Lab 模型出现在同一会话中，经本机分流代理转发（发往 Google 的请求逐字节原样转发）。
- **原生网页搜索**（WebSearch）由 AGY 执行。需要这项工具时，运行 `agy-lab mode google`，重新启动会话并登录 Google，仍可选择 GPT 等第三方模型。能否搜索取决于 AGY 在当前会话中提供的工具。`local` 模式不提供原生网页搜索，单独配置的 MCP 搜索工具不受影响。
- 首次使用 `google` 模式时，需在终端单独登录 Google。令牌保存在 `~/.agy-lab-cli/gemini/`，与原版 CLI 和桌面版分开。支持 macOS（Apple Silicon、Intel）、Windows（x64、ARM64，副本未签名）和 Linux（x64、ARM64，glibc 或 musl）。Intel Mac 需官方 agy `1.5.32`、`1.6.3` 或 `1.6.4`，Linux x64 musl 需官方 agy `1.5.32`，此前支持的旧版本在这两个平台仅可使用 `local`。Intel 版已通过 Rosetta 本地测试，Intel 真机及新版真实登录待验收。暂不支持企业（GCP）账号。
- **Orchestrator**：主模型与执行模型均可从当前账号普通对话模型及已添加 Lab 模型中选择（Gemini 规划 + 第三方执行已实测跑通）；终端版提供 `low` / `medium` / `high` / `xhigh` / `max` 五档推理强度。
- **手机或浏览器接管会话**：在 `google` 模式登录后运行 `agy-lab --remote-control`（可加 `--model MODEL_ID` 指定第三方模型），用同一 Google 账号打开终端显示的链接并选择该电脑。需保持电脑在线与终端开启；输入 `/remote-control off` 可断开远控并保留本地对话。网页中的 **Remote Conversations** 是 Google 托管的云端会话，不能使用 Lab 模型；`agy-lab` 也不接受 `--remote-agent`。详见[官方远控说明](https://antigravity.google/docs/remote-control/)。

---

## 导出请求清单与会话错误

```sh
# 导出云端请求清单（local 与 google 模式通用，在另一终端运行）
agy-lab requests                                            # 导出最近一次更新的运行为当前目录 JSON
agy-lab requests --list                                     # 查看运行 ID 与模式
agy-lab requests <运行ID>                                    # 导出指定运行
agy-lab requests --all --output 请求清单.json                # 导出全部保留记录

# 导出脱敏会话错误（近 7 天、最多 500 条；需 Node.js 22.13+ 内置 SQLite 模块）
agy-lab errors                                              # 导出最近出错的会话（含子会话）
agy-lab errors --list                                       # 列出有错误的会话
agy-lab errors <会话ID>                                      # 导出指定会话
agy-lab errors --all --output 错误报告.txt                   # 导出全部错误会话
```

- `request-inventories/` 保留所有运行中以及最近 10 次已结束且有请求记录的清单，包含路径、模型名、工具名、状态、缓存统计与逐次外部调用，不打包对话正文、配置或凭据文件。旧版 Google 清单也可导出。
- 错误导出直接读取 CLI 已保存会话，使用 Node.js 内置 [SQLite 模块](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html)。
