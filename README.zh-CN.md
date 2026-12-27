[English](README.md) | 简体中文 | [更新日志](CHANGELOG.zh-CN.md)

# Antigravity Account Switcher（Antigravity 多账号切换插件）

[![CI](https://github.com/moon16u/antigravity-account-switcher/actions/workflows/ci.yml/badge.svg)](https://github.com/moon16u/antigravity-account-switcher/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D%2018-339933)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen)

适用于 **Google Antigravity 2.0** 的跨平台原生侧栏插件（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`），采用**低风险、本地优先架构**：官方原生 Google 登录、AES-256-GCM 本地加密存储、本地配额快照与重置倒计时推算，以及面向 Windows、WSL2、Linux 与 macOS 的安全切号重启守护。基于 **Node.js >= 18** 开发，**零外部 npm 依赖**、**零远端 Google API 请求**、**零空闲后台轮询**。

> [!IMPORTANT]
> **旧版升级提醒（`v0.2.x / v0.3.x` → `v0.4.0`）**：`v0.4.0` 已切换为本地优先的低风险架构（移除远端接口直连、二进制提取与 60 秒后台轮询）。如果你此前安装过旧版本，建议尽快在插件目录执行 `git pull` 并重启 Antigravity。
>
> **使用须知**：作者本人日常也在使用本插件，截至目前尚未遇到因使用本插件导致的账号异常或封禁（如后续出现相关情况，也会第一时间同步说明）。不过同设备多账号切换本身仍存在一定的平台风控边界，建议合理控制切换频率、主力账号按需谨慎使用。本项目为独立开源工具，按 MIT 协议提供，请结合自身情况评估使用（详见[风险提示与免责声明](#风险提示与免责声明)）。

| 悬浮「查看用量」与系统凭据库 | 按余量切换 | 高级设置与硬权限门禁 |
| :---: | :---: | :---: |
| <img src="assets/screenshots/overview-usage-zh.png" alt="账号列表、悬浮查看用量卡片与系统凭据库页脚" width="280" /> | <img src="assets/screenshots/smart-switch-zh.png" alt="按余量切换原生确认弹窗与本地重置推算" width="280" /> | <img src="assets/screenshots/advanced-settings-zh.png" alt="高级设置原生滑动开关与中风险提示气泡" width="280" /> |

## 支持平台

| 平台 | 运行时 | 宿主桌面端与 Language Server | 验证状态 |
| --- | --- | --- | --- |
| **Windows 原生** | `win32` | Windows 桌面端应用 + `language_server.exe` | 已真机端到端实测 + CI 验证（`windows-latest`） |
| **WSL2 + Windows 宿主** | `wsl` | WSL2 Linux `language_server` + Windows 桌面端宿主 | 已 WSL2 + Windows 双端真机实测 |
| **Linux 桌面** | `linux` | 原生 Linux 桌面端应用 + `language_server` | 已通过 CI 验证（`ubuntu-latest`） |
| **macOS** | `darwin` | `Antigravity.app`（Intel 与 Apple Silicon） | 已通过 CI 验证（`macos-latest`）；欢迎真机反馈 |

## 核心特性

- **本地优先、低风险设计**：
  - 全程**不向 Google 发起任何远端 API 调用**，**不做二进制 OAuth 提取或自建浏览器 OAuth 回调**，**不运行后台定时轮询**。
  - 唯一的网络通信是向本机回环地址（`localhost` / `127.0.0.1` / `::1`）的 Antigravity `language_server` 发起带宿主 CSRF 校验的本地 RPC。
- **官方原生登录添加账号（`+ 添加账号`）**：
  - 点击「**+ 添加账号**」会自动同步备份当前账号、安全清除当前登录态并重启桌面端应用进入官方 Google 登录页。
  - 完成登录后，回到侧栏点击「**保存当前账号**」即可加密加入切换列表。
  - 在 **Windows 原生**下，打开或刷新侧栏不启动任何子进程；仅在点击「**保存当前账号**」或切号前自动备份时，按需从 Windows 凭据管理器读取 `gemini:antigravity`（优先通过 Python `ctypes` 调用 Win32 `CredReadW`，不可用时回退至无隐藏参数的 `pwsh` / `powershell.exe`）。
- **本地配额快照、常驻行内余量、悬浮「查看用量」与「按余量切换」**：
  - **常驻行内 Gemini 余量与自动同步**：打开侧栏即可从本地快照直接展示全部已有快照账号的 Gemini 周 / 5 小时余量（**零额外 RPC**），首屏仅对当前活跃号静默刷新一次；常开侧栏通过 `POST /api/quota/events` 订阅 Sidecar 本地更新（零 LS RPC、零远端请求，侧栏隐藏自动暂停），后台对话刷新或 MCP 更新快照后页面自动同步最新数字。
  - **当前活跃账号**：按需向本地 `language_server` 查询实时配额（内置 `30 秒` 缓存与过期桶/跨休眠自动穿透复核），并在每次切走前自动采集一次终态快照。
  - **非活跃账号**：直接读取本地快照（`quota-snapshots.json`），**零 RPC、零网络请求**；已过重置时间的配额桶按 100% 推算并标注「**预计已重置** / **预计 100%**」，超过 24 小时的快照显示温和提示，切入后自动校准。
  - **原生悬浮「查看用量」卡片**：悬停或点击每张账号卡底部的「**查看用量**」，以 Antigravity 原生风格悬浮卡片展示分组额度与圆环进度，零页面位移且支持原地刷新。
  - **「按余量切换」**：完全基于本地配额快照与重置倒计时推算挑选余量最充裕的备用号（无快照时回退至最久未用备用号，零远端请求），并在确认弹窗中预览推荐账号与预计余量。
  - 邮箱默认脱敏展示，顶部支持一键显示/隐藏完整邮箱与 **`中 / EN`** 实时切换。
- **系统凭据库 + AES-256-GCM 信封加密（无备份文件堆积）**：
  - 使用 256 位随机 AES-GCM 主密钥加密保存账号库（`vault.enc.json`）、切号前安全备份（`last-token.enc.json`）及一次性切号任务（`jobs/job-<uuid>.enc.json`）；在 **Windows（凭据管理器）**、**macOS（钥匙串）** 与 **桌面 Linux / 带 D-Bus 的 WSL2（Secret Service）** 下，主密钥自动托管于操作系统原生凭据库（支持老版本 `vault.key` 强校验自动迁移），无 Keyring 环境（如默认 WSL2）自动安全回退至 `0600` 本地密钥文件。
  - 每次切号会按邮箱原地更新 `vault.enc.json` 中的最新凭证（绝不生成重复账号条目），原子覆盖唯一的 `last-token.enc.json`，一次性任务文件被读取后立即删除，反复切号也不会堆积冗余备份文件。
- **自适应优雅重启与活跃任务护栏**：
  - 通过脱离进程树的独立执行器（Windows 原生纯 Node 双派生 `--detach-worker`；Linux/WSL2 优先 `systemd-run --user --scope`）与跨进程 `switch.lock` 执行切号，确保关闭桌面端应用时不会中断切换流程。
  - 自动适配 Windows/WSL2 的 *Keep In Menu Bar*（`runInBackground`）托盘模式：先温和关闭可见主窗口，再清理托盘残留进程并等待 `language_server` 落盘退出；Windows 原生经 `cmdkey.exe` 清理旧凭据后以文件交接给桌面端重新导入；重启前支持随机 **`3–8 秒` 切号自然停顿**（`naturalPauseEnabled`，默认开启）。
  - **切号前活跃任务护栏**：自动检测运行中的对话、后台任务、活跃终端与用户子进程，有任务运行时暂停并给出「重新检查并切换」「取消」与记入审计日志（`FORCE_SWITCH_REQUESTED`）的「仍要强制切换」。
- **事件驱动低额度提醒、MCP 工具与「Agent 自主切号」硬权限门禁**：
  - **随对话周期触发**：`PostInvocation` Hook（`hooks.json` → `scripts/quota-hook.mjs`）写入节流触发文件，Sidecar 通过 `fs.watch` 监听并结合跨休眠首刷与预警前强刷复核更新 `quota-alert.json`，空闲挂机严格零请求。`PreInvocation` Hook 毫秒级读取本地快照，按 `resetTime` 实时剔除已过重置点的过期桶后分级去重注入提醒（**`soft`** 软性收尾提醒 → **`hard`** 硬下限提醒）。
  - **内置零依赖 stdio MCP 服务（`0.8.7`）与 `/switch-account` 技能**：提供 `get_switcher_status`、`list_accounts`、`get_quota`（活跃账号实时本地 RPC，非活跃账号本地快照推算）与 `switch_account`（`pickBest: true` 基于本地快照挑选最优备用号，无快照时回退至最久未用备用号）。
  - **「Agent 自主切号」硬权限开关（默认关闭）**：
    - **关闭时**：Agent 仅具备**只读权限**（查询状态、额度与提醒）；MCP 服务层对 `switch_account` 执行 fail-closed 硬拒绝并返回 `AGENT_SWITCH_DISABLED`，「**动态阈值区间**」与「**切号后自动续跑**」同步置灰，手动提醒严格按所选「**低额度提醒阈值**」触发。
    - **开启时**：授权 Agent 在低额度硬下限或用户指令下自主切号（仍受活跃任务护栏约束），并可独立开启会话动态浮动阈值（`dynamicThresholdEnabled`）与「**切号后自动续跑**」（新后端就绪后自动唤醒当前会话，若检测到 Antigravity 原生重启续跑已接管则跳过补发，避免双触发）。
  - **宿主风格原生界面、「高级设置」与纯手动版本更新**：对齐 Antigravity 桌面端设计语言（扁平细分割线账号列表与行内 Gemini 余量摘要、白底细边框药丸按钮、平滑滑动开关、离线内置 **Google Sans** 字体、原生悬浮「查看用量」卡片、零位移原生 `<dialog>` 确认窗与原生 Popover `ⓘ` 说明气泡），配备独立 `25 次/分` 设置冷却保护、「**低额度提醒阈值**」（`10%–50%`）、可选「**跳过重复条款弹窗**」（`skipOnboardingPrompt`，默认关闭）、可折叠「**重启附加参数**」（`relaunchArgs`，切号或更新重启时跨平台透传自定义启动参数，如 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`；若使用自定义 `.vbs` 启动脚本需自行转发 `WScript.Arguments`；日志、预警与 MCP 均不暴露明文），以及底部纯手动「**版本更新**」行（默认零后台联网，同时兼容 `.git` 快进与纯 Node 校验的 `.tar.gz` 原子覆盖，更新后提供不改凭证的受保护重启入口）。

## 使用边界与已知说明

1. **仅支持个人 Google 账号**：仅支持个人消费者账号（`auth_method: "consumer"`），企业版 / Google Workspace SSO 凭据会被拒绝。
2. **切号需重启桌面端应用**：Antigravity 的登录态常驻于运行中的 `language_server` 进程内，且自 `2.40.0` 起宿主启用了 Sidecar 作用域 RPC 权限拦截（不再向 Sidecar 开放 `AuthLogout` 等重载接口），因此插件默认通过关闭桌面端应用、等待 `language_server` 落盘退出、替换凭据并重开客户端完成切换（原免重启切号与内存监控代码已在仓库中保留休眠，待未来宿主开放官方接口后再评估启用）。
3. **非活跃账号用量为本地推算**：非活跃账号展示上次活跃时采集的本地快照与重置倒计时推算，切入该账号后自动校准为实时值；插件刻意不发起任何远端配额轮询。
4. **仅通过官方原生登录添加账号**：不提供自建浏览器 OAuth 或运行时二进制提取。
5. **外层标签页标题为静态英文**：Antigravity 插件清单目前仅支持静态字符串，插件列表与侧栏标签统一显示为 **`Account Switcher`**，面板内全部文案支持一键切换 **`中 / EN`**。
6. **平台验证范围**：Windows 原生与 WSL2 + Windows 宿主已完成真机端到端验证；Linux 与 macOS 通过全部 CI 矩阵测试，欢迎 macOS 真机用户反馈。

## 风险提示与免责声明

- **作者自用状态**：作者本人日常在 Windows 与 WSL2 环境下也在使用本插件，截至目前未因此遇到账号受限或封禁；如果后续真的出现相关情况，会第一时间如实更新到这里供大家参考。
- **理性使用建议**：即便 `v0.4.0` 已彻底移除远端请求与后台轮询，同设备、同网络下轮换多个账号仍属于平台策略层面的固有风控边界。建议合理控制单机挂载的账号数量与每日切换频次，重要主力账号建议保持「Agent 自主切号」关闭、仅按需手动切换。
- **免责声明**：本项目为独立社区开源插件，与 Google 无隶属或合作关系，按 [MIT 协议](LICENSE) 以「现状（AS IS）」提供；所有账号凭证仅以加密形式保存在你的本地设备中。使用前请了解并遵守 Google / Antigravity 相关服务条款，结合自身情况自主评估；因平台策略调整或使用本插件产生的任何账号受限、配额变化或其他后果，均需由使用者自行承担。

## 运行要求

- **Node.js >= 18**（需位于 Antigravity `language_server` 可见的 `PATH` 中）。
- **零外部依赖**：无需执行 `npm install`。

> **Unix（WSL2 / macOS / Linux）`PATH` 提示：**
>
> `language_server` 通常在非交互环境下启动，可能不会加载 `~/.bashrc`、`~/.zshrc` 或 `nvm`。请将 `node` 安装或软链至系统标准 `PATH`（如 `/usr/local/bin/node` 或 `/opt/homebrew/bin/node`）。Windows 下请确保 `node.exe` 位于用户或系统 `PATH`（Hook 在缺失时会自动回退至 `%APPDATA%\Antigravity\bin\agy-node.cmd`）。

## 安装与启用

### 方式一：直接克隆至全局插件目录（推荐）

- **Unix（WSL2 / macOS / Linux）**：

  ```bash
  git clone https://github.com/moon16u/antigravity-account-switcher.git ~/.gemini/config/plugins/antigravity-account-switcher
  ```

- **Windows（PowerShell）**：

  ```powershell
  git clone https://github.com/moon16u/antigravity-account-switcher.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-account-switcher"
  ```

### 方式二：克隆至自定义目录并通过 `plugins.json` 注册

1. 将仓库克隆至任意目录（例如 `/path/to/antigravity-plugins/antigravity-account-switcher`）。
2. 在 `~/.gemini/config/plugins.json`（Unix）或 `%USERPROFILE%\.gemini\config\plugins.json`（Windows）中注册其**上级目录**，并指定 `"include_only": ["antigravity-account-switcher"]`：

   ```json
   {
     "entries": [
       {
         "path": "/path/to/antigravity-plugins",
         "include_only": [
           "antigravity-account-switcher"
         ]
       }
     ]
   }
   ```

3. **重启 Antigravity**，在右侧辅助栏打开「**Account Switcher**」标签页（或在 **Plugins** 页面启用）即可使用。

## 可选环境变量

| 环境变量 | 说明 |
| --- | --- |
| `ANTIGRAVITY_SWITCHER_RELAUNCH_EXE` | 自定义切号后重启桌面端应用的可执行文件路径（Windows/WSL2 下同时支持 `.vbs` 启动脚本）。 |
| `ANTIGRAVITY_AGENTAPI_EXE` | 覆盖本地 RPC、自动续跑及 macOS `.app` 定位使用的 `language_server` / `agentapi` 路径。 |
| `ANTIGRAVITY_APP_STORAGE_PATH` | 覆盖 `app_storage.json` 路径（用于读取 `runInBackground` 及可选引导记录同步）。 |
| `ANTIGRAVITY_WIN_APPDATA` / `ANTIGRAVITY_WIN_LOCALAPPDATA` | 在非标准 WSL2 环境下覆盖 Windows `%APPDATA%` / `%LOCALAPPDATA%` 路径解析。 |
| `ANTIGRAVITY_GEMINI_DIR` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR` | 覆盖 `~/.gemini` 与 Sidecar 运行时加密数据目录。 |
| `SWITCHER_KEY_STORE` | 设为 `file` 可强制使用本地 `0600` `vault.key` 文件存储，禁用系统凭据库主密钥托管。 |

## 运行时数据目录

运行时数据与插件源码完全隔离，默认位于 `~/.gemini/antigravity/sidecar_data/antigravity-account-switcher/switcher/data/`（Windows 为 `%USERPROFILE%\.gemini\antigravity\sidecar_data\antigravity-account-switcher\switcher\data\`；独立运行回退至 `~/.gemini/antigravity/plugin_data/antigravity-account-switcher/`）：

- `vault.key` — 回退用 256 位随机 AES 主密钥（Unix 下 `0600`；仅在无系统凭据库环境如默认 WSL2 或无头 Linux 下使用；在 Windows / macOS / 桌面 Linux 下会自动校验迁移进系统凭据库并覆写删除）
- `vault.enc.json` — AES-256-GCM 加密账号库，按邮箱原地更新去重（Unix 下 `0600`）
- `last-token.enc.json` — 切号前活跃凭证单文件紧急备份，每次原子覆盖不堆积（Unix 下 `0600`）
- `jobs/job-<uuid>.enc.json` — 一次性加密切号任务，执行器读取后立即删除
- `switch.log` — 脱敏审计与诊断日志（仅记脱敏邮箱与状态码，永不记录令牌）
- `switch.lock` — 跨进程原子切号互斥锁（支持死进程残留自动清理）
- `settings.json` — 高级设置配置（Unix 下 `0600`）
- `quota-snapshots.json` — 本地分账号配额快照，用于非活跃账号重置推算（Unix 下 `0600`）
- `quota-alert.json` — 脱敏的活跃账号低额度预警快照与推荐备用号
- `quota-refresh-trigger.json` — 由 `PostInvocation` 写入、`fs.watch` 监听的节流触发文件
- `hook-alert-state.json` — `PreInvocation` 按会话与级别去重的状态记录

## 安全架构

- **鉴权与分级限流**：所有接口强制校验宿主注入的 `ANTIGRAVITY_SIDECAR_UI_TOKEN`（缺失时 `403` 拒绝），启用基于单调时钟的滑动窗口限流（读 `60 次/分`、本地额度事件订阅 `120 次/分`、用量 `30 次/分`、高级设置 `25 次/分` 并返回 `Retry-After`、重型写操作 `10 次/分`）与跨进程 `switch.lock` 切号互斥锁。
- **严格 CSP 与无注入前端**：附带严格 `Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer` 与 `Permissions-Policy` 响应头；前端全部使用 `textContent` 与标准 DOM API 构建，零 `innerHTML`、零 `eval`、零内联脚本与样式。
- **OS Keyring 信封加密与本地威胁边界**：每条密文使用 AES-256-GCM 配合唯一 12 字节随机 IV 与 16 字节认证标签，任何篡改直接拒绝解密。在 Windows、macOS 与带 D-Bus 的桌面 Linux 下，256 位主密钥托管于系统原生凭据库（`antigravity-account-switcher:vault-key`）而非与 `vault.enc.json` 同目录明文落盘；密钥写入全程经 `stdin` 传递（绝不进入命令行参数），单进程内做内存缓存，老用户迁移强制回读比对一致后才覆写清理旧 `vault.key`。Windows 用户可在 **控制面板 → 凭据管理器 → Windows 凭据 → 普通凭据 → `antigravity-account-switcher:vault-key`** 查看条目（或运行 `cmdkey /list:antigravity-account-switcher:vault-key`），macOS 用户可在 **钥匙串访问 → 登录 → `antigravity-account-switcher`** 查看。这可有效防范目录打包泄露、云盘误同步与跨用户读取；不过与所有免主密码的桌面凭据库一样，无法抵御已在本机获得同用户完整执行权限的恶意软件。由于 `vault.enc.json` 与本机系统凭据库中的主密钥绑定，更换电脑或重装系统后若仅拷贝旧数据目录，会出现无法解密提示（`VAULT_DECRYPT_FAILED`），此时只需删除旧的 `vault.enc.json` 并通过官方原生登录重新保存账号即可。无系统凭据库环境（如默认 WSL2）自动安全回退至 `0600` `vault.key` 文件。
- **自动续跑防提示词注入加固**：MCP `switch_account` 不接受 Agent 传入任意自定义续跑文本；开启「切号后自动续跑」时始终使用内置固定良性唤醒语，防止间接 Prompt 注入借切号重启在新账号会话中持久化执行指令。
- **文件系统与进程加固**：拒绝敏感路径符号链接（`lstatSync`）、校验目录边界（`assertInsideDir`）、临时文件 + `renameSync` 原子写入、过滤原型链污染键；子进程调用一律使用参数数组（禁用 `shell: true`），活跃子进程提示仅显示可执行文件名与 PID，不泄露命令行参数。
- **Windows 原生凭据读写与清理**：按需通过 Python `ctypes` 调用 `CredReadW` / `CredDeleteW`，不可用时依次回退至普通 `pwsh` / `powershell.exe -Command`（绝不使用 `-WindowStyle Hidden` 或 `-EncodedCommand`）与 4 目标 `cmdkey.exe`；若备份读取失败会在重启前中止操作。
- **双槽位凭据自动路由（旧槽位 vs `unified` 新槽位）**：Antigravity `2.39.0+` / `2.40.0+` 对传统登录态（`gemini:antigravity` / `jetski-standalone-oauth-token`）与统一登录态（带 `unified: true`，`gemini:antigravity-unified` / `jetski-standalone-oauth-token-unified`）使用两套独立的 OAuth `client_id`。本插件切号时会按目标账号自身的凭证类型自动选槽，并同步创建或清理对应的 `*-unified-session` 标记文件，因此已保存的旧槽账号与新登录的 `unified` 账号可无缝互切、无需强制重登。**若未来 Antigravity 彻底停用旧槽位**，切入旧槽保存的账号时宿主会弹出一次官方原生浏览器登录页；完成登录并在侧栏点击「保存当前账号」覆盖更新该账号后，即可自动升级为 `unified` 新槽位凭证，后续继续正常无感切换。
- **额度预警提示词加固**：系统消息不再拼入账号标签、邮箱或账号 ID（仅保留经范围裁剪的备用号纯数字余量）；会话 ID 统一经 `/^[A-Za-z0-9_.:-]{4,128}$/` 校验（拦截 `..` 与原型链键），百分比严格限制在有效范围内。
- **最小化外网边界**：账号、凭据与额度链路全程严格本地化（仅本机回环 `language_server` RPC + 宿主 CSRF 校验，默认零后台外网请求）；仅在用户手动点击「检查更新 / 立即更新」时访问官方 GitHub Release 页面与归档包。

## 仓库结构

- `plugin.json` — 插件清单（`antigravity-account-switcher`，`0.8.7`）
- `mcp_config.json` / `scripts/mcp-server.mjs` — 内置零依赖 stdio MCP 服务（`0.8.7`）
- `hooks.json` / `scripts/quota-hook.mjs` — 轻量事件驱动 `PreInvocation` / `PostInvocation` Hook
- `skills/switch-account/SKILL.md` — 面向 Agent 的 `/switch-account` 技能工作流
- `sidecars/switcher/main.mjs` — Sidecar HTTP 服务、`fs.watch` 触发刷新、安全门禁与限流
- `sidecars/switcher/memory-monitor.mjs` — 按需跨平台 Antigravity 总内存采样器（默认随免重启切号一并休眠保留）
- `sidecars/switcher/quota-snapshots.mjs` — 本地配额快照存储、活跃账号本地查询与重置推算
- `sidecars/switcher/quota-guard.mjs` — 软/硬阈值判定、动态抖动、自然停顿、备用号排序与活跃 Hub 探测
- `sidecars/switcher/key-store.mjs` — 系统凭据库主密钥托管（Windows 凭据管理器、macOS 钥匙串、Linux Secret Service）、stdin 写入、回读校验迁移与文件回退
- `sidecars/switcher/vault.mjs` — AES-256-GCM 凭据库、跨进程切号锁、原子写入与切号任务构造
- `sidecars/switcher/token-store.mjs` — 跨平台凭据读写层（macOS Keychain、Linux Secret Service、Windows 按需读取与 `cmdkey.exe` 交接、WSL2 文件存储）
- `sidecars/switcher/platform.mjs` — 运行时检测、路径转换、桌面端重启与可选引导同步
- `sidecars/switcher/active-work.mjs` — 切号前回环 RPC 与用户子进程检测护栏
- `sidecars/switcher/switcher-worker.mjs` — 脱离进程树的独立切号、原生登录与自动续跑执行器（含休眠保留的原地重载路径）
- `sidecars/switcher/updater.mjs` — 纯手动 GitHub Release 检查与更新模块（支持 Git 快进与纯 Node USTAR/PAX 归档校验、白名单重定向及原子写入）
- `sidecars/switcher/public/` — 侧栏 Web UI（`index.html`、`app.js`、`styles.css` 及离线 `fonts/GoogleSans-Latin.woff2`，`OFL-1.1`）
- `sidecars/switcher/test/` — 全隔离单元与集成测试套件（共 `227` 项，覆盖 `in-place-and-memory.test.mjs`、`keyring-relaunch-and-hardening.test.mjs`、`mcp-and-hook.test.mjs`、`quota-events.test.mjs`、`quota-freshness.test.mjs`、`relaunch-args.test.mjs`、`switcher.test.mjs`、`ui-persistent-usage.test.mjs` 与 `updater-and-resume.test.mjs`）
- `CHANGELOG.md` / `CHANGELOG.zh-CN.md` — 中英文双语更新日志

## 运行测试

```bash
node --test sidecars/switcher/test/*.test.mjs
```

```bash
for f in scripts/*.mjs sidecars/switcher/*.mjs sidecars/switcher/test/*.mjs sidecars/switcher/public/app.js; do node --check "$f"; done
```

## 开源许可

[MIT](LICENSE)
