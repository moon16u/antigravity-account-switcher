[English](CHANGELOG.md) | 简体中文

# 更新日志

本文档记录 **Antigravity Account Switcher** 的主要版本变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本（Semantic Versioning）](https://semver.org/lang/zh-CN/)。

## [0.8.9] - 2027-01-01

### 修复

- **Windows 凭据管理器读取异步非阻塞化与辅助解释器路径缓存**（`sidecars/switcher/token-store.mjs`、`sidecars/switcher/vault.mjs`、`sidecars/switcher/main.mjs`、`scripts/mcp-server.mjs`）：
  - 新增带进程内缓存的异步 `PATH` 解析（`resolveWindowsHelperExecutableAsync`）与基于 `execFile` 的异步凭据读取（`readWindowsKeyringEntryAsync`、`captureCurrentAccountAsync`、`prepareSwitchJobAsync`），并在 `await` 凭据返回后再读取 `vault`，彻底消除 Windows 下保存当前账号、切号前备份与进入官方新登录对 Sidecar 长轮询及 MCP 事件循环的同步阻塞。
- **陈旧 `daemon/hub_*.json` 快速探测跳过、MCP 活跃 Hub 缓存与自动续跑 RPC 去重**（`sidecars/switcher/quota-guard.mjs`、`scripts/mcp-server.mjs`、`sidecars/switcher/switcher-worker.mjs`）：
  - `discoverLiveHub` 回退扫描 `daemon/hub_*.json` 时改为单候选限时探测（快速跳过失效陈旧端口，末尾保留剩余预算兜底慢候选）；MCP 进程内缓存上次已验证存活的 Hub 地址（派发切号任务时自动失效）；切号重启自动续跑与免重启重拉直接复用 `discoverLiveHub` 已获取的 `GetUserStatus` 结果，省去重复状态请求。
- **「查看用量」交互浮窗语义分离、全链路键盘焦点保持与窄侧栏细节打磨**（`sidecars/switcher/public/app.js`、`sidecars/switcher/public/index.html`、`sidecars/switcher/public/styles.css`）：
  - 将带交互按钮的「查看用量」浮窗由 `popover="hint"` + `interestfor` 改为 `popover="auto"`（保留 `180ms` 鼠标悬停预览、点击固定展开与 `Esc` 关闭归焦，只读 `ⓘ` 说明气泡维持 `popover="hint"` 不变），彻底消除键盘 `Tab` 路过账号行时自动弹窗与误发配额请求。
  - 补齐行内重命名（点击编辑自动聚焦选中、`Esc` 取消并归焦编辑按钮）、后台推送重绘列表（保留当前焦点控件与输入光标选区）、关闭 `#notice` / 切号结果横幅及 `<dialog>` 确认窗（含删号后原按钮消失的自动兜底归焦）的键盘焦点链路，并按语言缓存 `Intl.DateTimeFormat`。
  - 通过 `@container (max-width: 340px)` 为窄侧栏补齐自适应换行（常规宽度排版、字号与宿主风格极细分割线保持不变），修复文本输入框与贴边用量条的 `:focus-visible` 焦点环，微调浅色模式 `.btn-danger` 文字对比度，补齐语言切换按钮 `lang` 与匹配 `aria-label`，将 `#notice` 移入 `<main>` 内并支持手动关闭，确认弹窗标题升级为 `<h2>`。

### CI、安全加固与测试

- **GitHub Actions 锁定 commit SHA 并收口 `Node.js >= 20` 运行基线**（`.github/workflows/ci.yml`、`.github/workflows/release.yml`、`README.md`、`README.zh-CN.md`）：
  - 将 `actions/checkout` 与 `actions/setup-node` 锁定至固定 commit SHA 且显式设置 `persist-credentials: false`；中英文 `README` 最低环境要求统一对齐 CI 实测矩阵为 `Node.js >= 20`。
- 全隔离回归测试由 227 项扩充至 **240 项**（WSL2 常规 / `--use-env-proxy` 双模式及 Windows 原生 Node.js 均全绿）。

## [0.8.8] - 2026-12-31

### 修复

- **修复 Node 20 长轮询定时器提前释放与 macOS 文件监听测试启动竞态**（`sidecars/switcher/main.mjs`、`sidecars/switcher/test/quota-events.test.mjs`、`sidecars/switcher/test/switcher.test.mjs`）：
  - 保留 `POST /api/quota/events` 在途长轮询超时定时器的事件循环引用（该定时器在唤醒、驱逐、超时与 `close()` 时均会立即清理），修复 Node 20 运行内存 Sidecar 测试时事件循环提前退出导致的失败。
  - 修复 `quota-events.test.mjs` 中 `withTimeout` 定时器的清理逻辑，并在 `switcher.test.mjs` 首次写触发文件前补充短暂的 watcher 注册缓冲，消除 macOS FSEvents 启动竞态。

### CI 与发版流程

- **新增 CI 门禁自动发布工作流**（`.github/workflows/ci.yml`、`.github/workflows/release.yml`）：
  - 为 `ci.yml` 开放 `workflow_call` 复用，并新增由 `v*` 标签触发的 `release.yml`：自动校验标签格式、提交是否属于 `origin/main`、`plugin.json` 与 `scripts/mcp-server.mjs` 版本一致性及双语更新日志章节，**必须等 6 矩阵全套 CI（`ubuntu` / `windows` / `macos` × Node `20` / `24` 含 `--use-env-proxy`）全部绿灯通过后**，才自动发布正式 GitHub Release，彻底避免未过 CI 的版本提前流出。

## [0.8.7] - 2026-12-27

### 新增

- **侧栏账号行常驻显示 Gemini 余量摘要**（`sidecars/switcher/main.mjs`、`sidecars/switcher/public/app.js`）：
  - `POST /api/state` 直接附带基于本地 `quota-snapshots.json` 推算的 `usageSnapshots`（**零额外 LS RPC、零远端请求**），打开侧栏即可在每张账号卡底部直接看到全部已有快照账号的 Gemini 周 / 5 小时余量，无需逐一鼠标悬停。
  - 侧栏首次加载时仅对当前活跃账号静默补拉一次实时额度（原地无闪烁更新，绝不查询非活跃账号）；点击右上角「刷新」按钮会同步强刷当前活跃账号，自动与已展开的用量浮层去重，并可在首屏普通请求仍在途时无缝升级为强刷。
- **常开侧栏自动订阅 Sidecar 最新额度推送（`POST /api/quota/events`）**（`sidecars/switcher/main.mjs`、`sidecars/switcher/public/app.js`）：
  - 新增兼容 `sidecar_sdk` 的挂起式长轮询端点 `POST /api/quota/events`（受 `X-Sidecar-Token` 与独立 `120 次/分` 限流保护，**严格 0 LS RPC、0 远端请求**），内置实例标识 `quotaEventEpoch` 与单调递增 `quotaEventVersion`。
  - 每当后台 `PostInvocation` 对话守护、实时用量查询、设置保存、保存/移除账号，或外部进程（如 MCP `get_quota`）更新 `quota-snapshots.json`（经防符号链接 `O_NOFOLLOW` + `sha256` 内容指纹识别，且支持 `fs.watch` 报错自动退避重建与本地哈希兜底）时，常开侧栏毫秒级收到最新本地投影，仅局部刷新行内摘要与已打开浮层，不整页重绘、不抢夺抽屉或输入框焦点。
  - 侧栏隐藏（`visibilitychange`）或切号中自动暂停并中止在途请求，切回可见自动续上；Sidecar 重启时凭 `quotaEventEpoch` 自动重置游标，同实例慢速低版本 `/api/state` 回包不会覆盖已收到的新推送，服务退出时立即释放所有等待连接。

### 修复

- **三层防线彻底修复跨休眠 / 过期 `language_server` 缓存导致的假低额度预警与误切号**（`sidecars/switcher/quota-snapshots.mjs`、`sidecars/switcher/main.mjs`、`sidecars/switcher/quota-guard.mjs`、`scripts/quota-hook.mjs`）：
  - **过期配额桶自动穿透（`quota-snapshots.mjs`）**：自动识别 `resetTime <= now` 且仍有消耗（`remainingFraction < 1`）的过期桶（`hasExpiredQuotaBucket`），自动补发 `forceRefresh: true` 复核（强刷超时放宽至 `5000ms`，普通本地缓存读维持 `2500ms`）；分离强制/非强制并发去重并加入请求序号与代际校验，仅在强刷仍返回过期桶时启用 `30 秒` 时钟偏移冷却，复核失败绝不缓存、落盘或返回过期数据。
  - **统一预警前复核（Confirm-Before-Alert）与跨休眠首刷（`main.mjs`）**：将 `hook_trigger`、高级设置保存与 `/api/accounts/usage` 活跃号读取统一收口至 `executeConfirmedQuotaRefresh`。检测跨休眠 / 长静默（墙钟间隔 `≥ 30 分钟`、墙钟相对单调钟漂移 `≥ 60 秒` 或墙钟回拨）及请求中跨休眠；命中低额度预警前自动强刷复核，复核通过前暂缓落盘快照、异常空桶响应立即驱逐缓存；复核期间删号/切号即时中止绝不回写旧号告警；高风险可疑数据复核失败直接跳过不续命，连续正常活跃且窗口未过期时遇偶发网络抖动则保留同窗口预警不漏报。
  - **Hook 终审重置时间与时钟回拨护栏（`quota-guard.mjs`、`scripts/quota-hook.mjs`）**：`quota-alert.json` 同步记录 `weeklyResetTime`、`fiveHourResetTime`、`hardBuckets` 与 `softBuckets`（完全兼容旧快照）。零依赖 `PreInvocation` Hook 拦截时钟回拨后的未来时间戳告警，读取时实时剔除已过重置点的触发桶，双桶混级时若仅 `hard` 桶到期则平滑降级保留 `soft` 提醒，全部恢复后自动静默并清理去重状态。
  - Sidecar API 滑动窗口限流器改用单调时钟，避免系统时钟回拨锁死接口。

### 测试与 CI

- 新增 `sidecars/switcher/test/quota-freshness.test.mjs`（25 项）、`sidecars/switcher/test/ui-persistent-usage.test.mjs`（13 项）与 `sidecars/switcher/test/quota-events.test.mjs`（17 项），并全部纳入 `.github/workflows/ci.yml` 必跑清单；调高 `in-place-and-memory.test.mjs` 中 Darwin `ps` 测试夹具 PID，避免低 PID 容器环境冲突。
- 全隔离回归测试由 172 项扩充至 **227 项**（WSL2 常规 / `--use-env-proxy` 双模式及 Windows 原生 Node.js 均全绿）。

## [0.8.6] - 2026-12-27

### 新增

- **高级设置新增跨平台「重启附加参数」（`relaunchArgs`）配置项**（修复 [#5](https://github.com/moon16u/antigravity-account-switcher/issues/5)）：
  - 在「高级设置」中新增默认收起为单行的「**重启附加参数**」行（已配置时展示轻巧的 `已配置` 标签，点击「编辑」展开输入框与保存按钮，支持 `Enter` 保存、`Esc` 取消还原草稿，完整适配中英文），用于保留切号或更新重启 Antigravity 时需要的自定义启动参数（如 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`）。
  - 全平台统一经参数数组透传（`sidecars/switcher/platform.mjs`、`switcher-worker.mjs`）：覆盖 Windows / WSL2 直接拉起 `Antigravity.exe`、`launch-env-proxy.vbs` 及 `skipVbs` 自动回退、自定义可执行文件 / `.vbs` 启动器（需 `.vbs` 脚本自身转发 `WScript.Arguments`）、macOS `open -a <app> --args ...` 与 Linux 桌面端。
  - 保存时执行严格校验（`parseRelaunchArgs` / `normalizeRelaunchArgs`）：要求首项以 `-` 开头、支持单/双引号分组（保留引号内 Windows 路径反斜杠 `\`）、拒绝未闭合引号、独立 `//` 开头参数（防止 Windows `wscript.exe` 宿主开关注入）、ASCII/C1 控制字符及 Unicode 行分隔符，上限 `32` 项 / `512` 字符；读取磁盘配置时自动容错降级为空，不影响启动与切号。

### 安全加固

- **全链路脱敏 `relaunchArgs`，防止敏感参数泄漏**（`sidecars/switcher/switcher-worker.mjs`、`quota-guard.mjs`、`scripts/mcp-server.mjs`）：
  - `switch.log` 仅记录参数条数（`RELAUNCH_ARGS count=<N>`），`quota-alert.json` 不落盘原始 `relaunchArgs`，MCP `get_switcher_status` 仅返回脱敏后的 `relaunchArgsConfigured` 与 `relaunchArgsCount`，避免代理账密等参数进入日志或 Agent 对话上下文。

### 测试与文档

- 新增 `sidecars/switcher/test/relaunch-args.test.mjs` 并纳入 `.github/workflows/ci.yml` 必跑清单，同时隔离了 `switcher.test.mjs` 中一条老单测在 Windows 真机运行时的弹窗副作用；全隔离回归测试扩充至 **172 项**（WSL2 常规 / `--use-env-proxy` 及 Windows 原生均全绿）。
- 同步更新中英文 README 文档与「高级设置」高清截图（`advanced-settings-zh.png` / `advanced-settings-en.png`）。

## [0.8.5] - 2026-12-24

### 安全加固

- **加固 Windows Keyring 辅助脚本防 CWD 劫持并缓存解释器探测**（`sidecars/switcher/token-store.mjs`、`key-store.mjs`）：
  - 将 `powershell.exe` 固定为 `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`，`python` / `py` / `python3` / `pwsh` 仅从安全的绝对 `PATH` 目录解析（严格跳过空项、`.`、相对路径、当前工作目录与符号链接）。
  - 所有 Windows 凭据辅助子进程统一传安全工作目录（`System32` / `tmpdir`）并注入 `NoDefaultCurrentDirectoryInExePath=1`，同时在内存中缓存已命中的解释器，避免切号时反复试探多个解释器。
- **收紧更新包过滤、Onboarding 文件权限与 CI 权限范围**（`sidecars/switcher/updater.mjs`、`platform.mjs`、`.github/workflows/ci.yml`）：
  - `parseTarArchive` 过滤 `.git` 与 `.github` 时改为大小写不敏感，防止大小写不敏感文件系统漏放 `.GIT` / `.GITHUB`。
  - `syncOnboardingLastLoginUsername` 写入临时文件时锁定 `0600` 权限，避免沿用默认 umask 放宽权限。
  - 为 `.github/workflows/ci.yml` 显式声明最小权限 `permissions: contents: read`。

### 修复

- **Windows 保存与切前备份改为优先读取凭据管理器，再兜底磁盘文件**（`sidecars/switcher/token-store.mjs`）：
  - 修复 Windows 下曾用插件切过号（磁盘残留兜底文件）后，又在 Antigravity 原生界面登录新账号时，`readActiveTokenRaw` 误先读旧兜底文件导致重复保存旧号或切号时丢失原生新会话的问题；日常轮询仍维持纯文件零弹窗。
- **修复 WSL2 独立切换进程丢失 Windows `APPDATA` / `LOCALAPPDATA` 上下文**（`sidecars/switcher/switcher-worker.mjs`、`platform.mjs`）：
  - 独立 worker 恢复任务上下文时同步写入 `ANTIGRAVITY_WIN_APPDATA` / `ANTIGRAVITY_WIN_LOCALAPPDATA`，并在 `resolveWindowsDirs(..., 'wsl')` 中兜底识别 `APPDATA` / `LOCALAPPDATA`，确保 `PATH` 缺失 Windows AppData 项时仍能正常完成 `credential-user-scope` 清理、条款同步与桌面重拉。
- **macOS / Linux 钥匙串读取异步化（含短缓存）与清理失败如实上报**（`sidecars/switcher/token-store.mjs`、`vault.mjs`、`main.mjs`、`scripts/mcp-server.mjs`）：
  - 新增基于 `execFile` 的异步读取 `readActiveTokenRawAsync` 与 `5 秒` 内存缓存（写/删凭据自动失效），接入 Sidecar HTTP 与 MCP 主路径，避免系统钥匙串缓慢或锁定时阻塞事件循环。
  - `removeFromKeyringBackend` 改为准确区分 `cleared` / `absent` / `failed`，不再把 macOS / Linux 清理失败静默掩盖为 `na`。
- **Antigravity `2.42.0+` Hub 发现兼容、性能去重与轻量无障碍补强**（`sidecars/switcher/quota-guard.mjs`、`quota-snapshots.mjs`、`main.mjs`、`updater.mjs`、`scripts/mcp-server.mjs`、`public/`）：
  - `readDaemonHubCandidates` 过滤非 `hub` 的 `subclientType` 条目，适配 Antigravity `2.42.0+` 的 `daemon/hub_*.json` 字段。
  - 消除 30 秒配额缓存命中时的无效磁盘重写、MCP `get_quota` 的重复 vault 解密与快照重读、`/api/settings/update` 的重复 RPC 与解密、未激活账号悬停绕过冷却限制，以及插件更新时同步 `git` / `gunzip` 造成的事件循环阻塞。
  - 补齐零视觉改动的实用无障碍细节：Windows 高对比度（`forced-colors`）下的开关可见性、用量触发器 `aria-expanded` 同步、日志区键盘聚焦滚动及确认弹窗关闭后还原焦点。

### 测试与 CI

- 修复 `.github/workflows/ci.yml` 自动发现并运行全部 `sidecars/switcher/test/*.test.mjs`（补回此前漏跑的 `keyring-relaunch-and-hardening.test.mjs`），并在 CI 中增加 manifest JSON 校验与 `plugin.json ↔ scripts/mcp-server.mjs` 版本一致性检查。
- 全隔离回归测试扩充至 **165 项**（常规与 `--use-env-proxy` 双模式均全绿）。

## [0.8.4] - 2026-12-18

### 修复

- **改为按目标凭证自身类型（`unified` vs `legacy`）自动选槽并同步维护 `*-unified-session` 标记**（`sidecars/switcher/token-store.mjs`）：
  - Antigravity `2.39.0+` / `2.40.0+` 的旧槽位与统一登录新槽位（`unified: true`）采用两套不同的 Google OAuth `client_id`，两套 `refresh_token` 不可混用。此前若磁盘上已存在 `*-unified-session` 标记，切往以前保存的旧槽账号时会误将旧 `refresh_token` 写入新槽并贴上 `unified: true`，导致刷新被拒、每次都被踢回浏览器重登。
  - `writeActiveTokenRaw` 现改为直接按目标凭证自身判定（`isUnifiedTokenPayload`）：
    - **新槽目标账号（`unified: true`）**：写入统一槽位（`gemini:antigravity-unified` / `jetski-standalone-oauth-token-unified`）、清理旧槽残留，并按平台补齐对应标记文件（Windows/macOS/桌面 Linux 为 `antigravity-unified-session`，WSL/文件模式为 `jetski-standalone-oauth-token-unified-session`）。
    - **旧槽目标账号（无 `unified: true`）**：原样写入旧槽（绝不伪造 `unified: true`）、清理新槽残留，并删除两个 `*-unified-session` 标记文件，使新老账号可在 `2.41+` 下无缝互切、无需逐个重登。
  - `removeActiveTokenRaw`（`+ 添加账号` / `new-login`）同步清理两个 `*-unified-session` 标记，确保原生登录从干净状态开始。
  - **旧槽位停用说明**：若未来 Antigravity 彻底下线旧槽位，切入旧槽保存的账号时宿主会弹出一次官方原生浏览器登录页；完成登录并在侧栏点击「保存当前账号」覆盖更新后，该账号即升级为 `unified` 新槽位凭证，后续继续正常无感切换（已同步写入中英文 README）。

### 测试

- 更新并扩充双槽位回归测试（`keyring-relaunch-and-hardening.test.mjs`、`switcher.test.mjs`），完整覆盖 Windows / macOS / WSL 下 `unified ↔ legacy` 跨槽互切、标记文件增删与 `new-login` 清理（**148 项**全隔离测试在常规与 `--use-env-proxy` 模式下均全绿）。

## [0.8.3] - 2026-12-18

### 修复

- **合入 Antigravity `2.40.0+` 统一凭据编码与 `credential-user-scope` 指针清理增强**（[#3](https://github.com/moon16u/antigravity-account-switcher/pull/3)，感谢 [@tujj99](https://github.com/tujj99)）：
  - **清理 `credential-user-scope` 指针缓存**（`sidecars/switcher/platform.mjs`、`switcher-worker.mjs`）：在 `switch` 与 `new-login` 路径中自动清理 Antigravity 应用目录下的陈旧 `credential-user-scope` 指针文件（带符号链接防护与 `ANTIGRAVITY_GEMINI_DIR` 沙盒隔离），确保重启后桌面端稳定加载目标账号。
  - **保留统一槽位元数据与 macOS 原生 `go-keyring-base64:` 编码**（`sidecars/switcher/token-store.mjs`）：将老槽位备份的账号切入统一槽位时，经 `mergeUnifiedPayload` 保留 `unified` 与 `writer_id` 元数据（同时覆盖 OS Keyring 与文件交接）；macOS Keychain 写入改为原生 `go-keyring-base64:` 编码（`encodeGoKeyringSecret`），Linux `secret-tool` 读取同步支持解码，并兼容无标记文件但 Keyring 已存 `antigravity-unified` 的兜底路由。
  - **双槽独立容错清理**：抽离 `removeFromKeyringBackend`，清理单槽异常时不再跳过另一槽位。

### 测试

- 整合 PR #3 用例，全隔离测试增至 **148 项**（常规与 `--use-env-proxy` 模式均全绿）。

## [0.8.2] - 2026-12-18

### 修复

- **加固 Windows 凭据管理器清理并兼容 Antigravity `2.39.0+` 双槽位登录态**（`sidecars/switcher/token-store.mjs`、`vault.mjs`、`key-store.mjs`、`platform.mjs`、`switcher-worker.mjs`）：
  - 将 Windows 切号清旧凭据升级为优先调用 Win32 `advapi32.dll` `CredDeleteW`（Python `ctypes` → 非隐藏 `pwsh` / `powershell.exe`，禁用 `-WindowStyle Hidden` 与 `-EncodedCommand`），精准区分已清除（`cleared`）、本就为空（`1168` / `absent`）与真实失败（`failed`），并在不可用或部分失败时回退 4 目标全量 `cmdkey.exe /delete`，根治旧凭据残留导致重启后被顶回旧号的问题。
  - 完整兼容 Antigravity `2.39.0+` 引入的 `slottedTokenStorage` 双槽位（`gemini:antigravity` / `jetski-standalone-oauth-token` 与 `gemini:antigravity-unified` / `jetski-standalone-oauth-token-unified`，按 `antigravity-unified-session` 标记优先读写当前激活槽位，切号与新增登录时同步清理非激活槽残留）。
  - 拆分 `resolvePaths` 与 `spawnDetachedWorker` 中的 `useTokenKeyring` 与 `useVaultKeyring`，避免 `SWITCHER_KEY_STORE=file` 或 `dataDir` 参数误关 OAuth 凭据的 Windows Keyring 清理。
- **VBS 重拉探活自动回退与切号失败持久化提示**（`sidecars/switcher/platform.mjs`、`switcher-worker.mjs`、`vault.mjs`、`main.mjs`、`scripts/mcp-server.mjs`、`public/`）：
  - Windows / WSL 走 `launch-env-proxy.vbs`（或自定义 `.vbs`）重拉后，后台 Worker 新增 `Antigravity.exe` 进程探活（`RELAUNCH_VERIFIED source=vbs`）；若超时未见进程，自动跳过 VBS 直接拉起 `Antigravity.exe`（`skipVbs: true`）并二次确认，彻底避免 VBS 被安全软件拦截后静默关闭无响应。
  - 每次切号结束落盘脱敏的 `last-switch-result.json`（`0600`），将 `KEYRING_CLEAR_FAILED`、`RELAUNCH_FAILED`、`LS_STILL_RUNNING` 等异常直接展示在侧栏可关闭告警横幅（`POST /api/switch-result/dismiss`）与 MCP `get_switcher_status` 中；Windows 下若双重重拉均失败则额外触发轻量非阻塞原生提示。
- **收紧 `skipOnboardingPrompt` 对 GCP ToS 的保护并优化换机解密失败提示**（`sidecars/switcher/platform.mjs`、`vault.mjs`、`main.mjs`、`README.md`、`README.zh-CN.md`）：
  - `syncOnboardingLastLoginUsername` 检测到宿主已有 GCP/Workspace 条款标记（`lastLoginIsGcpTos` 为 `true`/`'true'`）时原样跳过不改写 `app_storage.json`（`GCP_TOS_PRESERVED`），非 GCP 场景保留既有键值而不再无条件覆写。
  - 将密钥库解密失败细化为专属 `VAULT_DECRYPT_FAILED` 提示并补充中英文 README 说明，明确指引换机或重装系统后删除旧 `vault.enc.json` 并通过官方登录重新保存即可。

### 测试

- 新增 `sidecars/switcher/test/keyring-relaunch-and-hardening.test.mjs` 并扩充回归用例，全隔离测试增至 **147 项**（常规与 `--use-env-proxy` 模式均全绿）。

## [0.8.1] - 2026-12-12

### 变更

- **适配 Antigravity `2.40.0+` Sidecar 权限收紧：默认休眠并隐藏「免重启切号」与「内存占用上限」**（`sidecars/switcher/quota-guard.mjs`、`main.mjs`、`scripts/mcp-server.mjs`、`public/`）：
  - Antigravity `2.40.0` 起启用了 Sidecar 作用域令牌的 RPC 白名单强制校验（`principal="sidecar"`，`enforcement_enabled=true`），不再允许 Sidecar 进程调用 `AuthLogout` 等高权限登出/重载接口（且 `sandbox.allowed_rpcs` 尚未在当前宿主版本开放）。
  - 为尊重宿主权限边界并避免用户反复撞到回退与无意义的后台内存采样，本版本新增内部特性开关 `IN_PLACE_SWITCH_FEATURE_ENABLED = false`，将「免重启切号」降级为默认关闭并在高级设置面板中隐藏「免重启切号」与「内存占用上限」两行；即使本地已升级自 `v0.8.0` 且 `settings.json` 存有 `inPlaceSwitchEnabled: true`，Sidecar 与 MCP 也会统一走稳妥的完整重启路径且零内存采样开销。
  - 原有免重启切号、按需内存采样模块及全套回归测试均原样保留并持续受 CI 校验（全隔离测试增至 **139 项**），待未来宿主官方开放对应 Sidecar RPC 声明能力后再按需重新启用。
  - 同步刷新中英文 README 文档与 6 张高清界面截图（`v0.8.1`）。

## [0.8.0] - 2026-12-12

### 新增

- **「免重启切号」与「内存占用上限」自动回退**（`sidecars/switcher/switcher-worker.mjs`、`memory-monitor.mjs`、`quota-guard.mjs`、`main.mjs`、`scripts/mcp-server.mjs`）：
  - 默认开启「**免重启切号**」（`inPlaceSwitchEnabled: true`）：切号与「`+ 添加账号`」无需关闭 Antigravity 桌面窗口——先通过本地 `AuthLogout` 清理旧会话并执行自然停顿，写入新凭证后仅原地重载本地 `language_server`（优先调用 `Restart`，不支持时优雅回退 `Exit` 与进程信号，由宿主自动将当前窗口切至新端口）；若宿主触发高频重启上限或后端未能拉起，自动无损回退为完整重启。
  - 新增纯按需采样的跨平台「**内存占用上限**」（`memoryMaxMb`，默认 `4 GB`，可选 `2 GB – 16 GB`，`sidecars/switcher/memory-monitor.mjs`：Windows `tasklist` + WSL2 `/proc` 联合汇总、macOS `ps`、Linux `/proc`，内置 `30 秒` 缓存与并发去重，零后台轮询，并在设置行实时显示当前占用）：开启「免重启切号」后，一旦切号时总内存达到上限（含 MCP 等待本轮对话结束后的二次复核），自动回退为完整重启以释放累积的渲染与 WebView 内存。
  - 加固新后端实例识别：改为通过 `daemon/hub_<port>.json` 文件快照指纹（`snapshotDaemonHubKeys`）结合 Linux `/proc/<pid>/stat` 启动时间校验新老进程，同时兼容「Electron 原地重拉复用同一会话 `ANTIGRAVITY_SERVER_CSRF_TOKEN`」与「操作系统回收复用历史陈旧 `hub_*.json` 中的旧 PID」，并在检测到新 Hub 进程后单独留出账号状态水合窗口。

### 优化

- **重排「高级设置」层级与三组父子联动**（`sidecars/switcher/public/`、`quota-guard.mjs`）：
  - 将 12 项高级设置按使用逻辑重新归组（保持齐左无缩进）：顶部依次为「监控 Gemini 周额度」「监控 Gemini 5 小时额度」，其下为「低额度实时提醒」→「**低额度提醒阈值**」（由原「触发阈值」更名，关闭提醒时自动置灰）、「免重启切号」→「**内存占用上限**」（关闭免重启时置灰）、常规切号辅助项，以及「Agent 自主切号」→「**动态阈值区间**」与「**切号后自动续跑**」。
  - 将「动态阈值区间」改为与「Agent 自主切号」联动：未开启自主切号时，手动提醒严格按所选「低额度提醒阈值」触发，同时保留 `settings.json` 中原有的动态区间开关偏好；精简气泡说明文案，去除「内存占用上限」「切号自然停顿」「动态阈值区间」等纯本地辅助项上的冗余风险前缀。
- **跨进程原子切号锁**（`vault.mjs`、`main.mjs`、`mcp-server.mjs`、`switcher-worker.mjs`）：新增带令牌移交与死进程自动回收的 `switch.lock`，防止侧栏 UI 与 MCP `switch_account` 并发触发切号竞态。

### 修复

- **修复 Antigravity 2.38.0 / 2.39.0 下 `PreInvocation` 低额度提醒被宿主吞没的问题**（`scripts/quota-hook.mjs`）：移除 `HookSystemMessage` 中的 `metadata` 字段，避开新版 `language_server` 在 `proto_utils.go`（`ScrubInternalFields`）处理 `map<string, string>` 时的类型 panic，恢复会话内实时软/硬低额度预警注入。
- **实时用量查看同步刷新本地预警快照**（`sidecars/switcher/main.mjs`）：在侧栏查看当前活跃账号实时用量（`POST /api/accounts/usage`）时，零额外 RPC 同步更新 `quota-alert.json`，并将触发文件刷新节流从 `90 秒` 收紧至 `55 秒` 以对齐 `PostInvocation` 的 `60 秒` 节拍。

### 文档与测试

- **刷新中英文 README 截图与扩充全隔离测试**：重拍全部 6 张中英文高清界面截图；新增 `sidecars/switcher/test/in-place-and-memory.test.mjs` 并更新 `.github/workflows/ci.yml`，全量单元与集成测试扩充至 **138 项**。

## [0.7.3] - 2026-12-04

### 安全加固

- **额度预警提示词防注入加固与统一 `conversationId` 校验**（借鉴自 [@ARC4991](https://github.com/ARC4991) 的 [fork](https://github.com/ARC4991/antigravity-account-switcher) 安全加固实践）：
  - `PreInvocation` 系统提醒不再拼入账号标签、脱敏邮箱、账号 ID 或套餐名等不可信自由文本，同时保留经数值边界裁剪的备用号纯数字余量（周 / 5 小时余量及本地快照/预计重置说明）。
  - `scripts/quota-hook.mjs` 的会话去重状态表改用零原型对象（`Object.create(null)`），百分比与阈值做严格范围收敛（额度 `0–100%`、阈值 `1–65%`），`conversationId` 经 `JSON.stringify` 安全转义；会话标识缺失或非法时自动降级为提醒用户手动切换。
  - 在 `vault.mjs`、`mcp-server.mjs`、`switcher-worker.mjs` 与 `quota-hook.mjs` 中统一 `isValidConversationId()`（匹配 `/^[A-Za-z0-9_.:-]{4,128}$/`，拦截 `..` 路径穿越与 `Object.prototype` 属性名）。

### 新增

- **纯手动 GitHub Release 更新器与不改凭证的安全重启**（`sidecars/switcher/updater.mjs`、`main.mjs`、`vault.mjs`、`switcher-worker.mjs`、`public/`）：
  - 在「高级设置」底部新增紧凑的「**版本更新**」单行（`检查更新` → `立即更新` → `重启应用`），**默认零后台联网**，仅在用户主动点击时访问官方 GitHub Release。
  - 通过 `HEAD /releases/latest`（`redirect: 'manual'`）解析最新标签，避开 GitHub API 速率限制；Sidecar 启动时缓存运行态 `pluginVersion`，更新完未重启前仍准确显示当前运行版本。
  - 同时兼容 `.git` 安装（校验工作区干净后执行 `git fetch --tags` 与快进合并 / detached tag 检出）与压缩包安装（内置零依赖纯 Node `gunzipSync` + USTAR/PAX 解析器，落盘前拦截符号链接/硬链接、重定向严格白名单限定 `github.com` / `codeload.github.com`、流式增量限制下载体积、校验 `plugin.json` 名称与版本并原子替换文件且最后写入 `plugin.json`）。
  - 新增 `mode: 'restart'`（`POST /api/app/restart`），跳过切号自然停顿（`relaunchPauseMs: 0`），复用现有确认弹窗与 `ACTIVE_WORK_RUNNING` 活跃任务护栏，全程不改动当前登录凭证。
- **兼容 Antigravity 2.38.0+ 原生重启续跑的双触发去重**：`resumeConversationAfterRelaunch` 在调用 `agentapi send-message` 前，先向已就绪的新 Hub 查询一次 `GetAllCascadeTrajectories`；若目标会话已处于 `RUNNING` 或 `BUSY` 状态，则记录 `AUTO_RESUME_SKIPPED_ALREADY_RUNNING` 并跳过补发（探测失败时 fail-open 照常补发）。

### 优化与测试

- **刷新中英文 README 截图**：重拍全部 6 张中英文高清截图，同步展示扁平分割线账号列表、行内 Gemini 余量摘要、去重纯额度确认窗以及高级设置底部的「版本更新」行。
- **扩充全隔离测试与 CI 覆盖**：新增 `sidecars/switcher/test/updater-and-resume.test.mjs`，更新 `.github/workflows/ci.yml` 在 Ubuntu / Windows / macOS（Node 20 与 Node 24，含 `--use-env-proxy`）全量运行全部 **102 项测试**。

## [0.7.2] - 2026-11-30

### 优化

- **扁平账号列表与排版层级收敛**：去除账号卡片的嵌套边框与大面积淡蓝底色，改为统一卡片容器内的细分割线列表，由带柔和光晕的绿色圆点与「当前使用」标识突出活跃账号；收拢全界面字号为 3 档基准并统一 `tabular-nums` 等宽数字，保持零伪粗体（`font-weight: 400`）与窄侧栏下的标题防溢出截断。
- **行内 Gemini 余量摘要**：查看过账号用量后，在「查看用量」触发栏右侧直接展示带状态色点的周额度与 5 小时额度摘要（零额外后台请求，本地预计已重置诚实标为 `~100%`），在窄侧栏下同样保持可见，便于横向对比。
- **「按余量切换」确认弹窗去重**：正文仅说明目标账号与重启行为，下方以克制中性卡片单独展示额度摘要，避免信息重复；补充对应前端回归单测（90/90 通过）。

## [0.7.1] - 2026-11-28

### 优化

- **优化切号按钮文案为「按余量切换」（`Switch by Quota`）**：将原先的「智能切换」与确认弹窗标题统一调整为更直白克制的「**按余量切换**」/「**Switch by Quota**」，同步刷新 README 中英文高清截图。

## [0.7.0] - 2026-11-28

重要本地安全升级：将凭据库主密钥从同目录明文 `vault.key` 升级为 **OS Keyring 信封加密**（`sidecars/switcher/key-store.mjs`），提供跨平台零依赖原生凭据库托管、全程 `stdin` 传密钥、强回读校验无痛迁移与安全文件回退。

### 安全与密钥存储架构

- **OS Keyring 信封加密**（`sidecars/switcher/key-store.mjs`）：`vault.enc.json`、`last-token.enc.json` 与一次性 `jobs/*.enc.json` 继续以 AES-256-GCM 密文保存在磁盘，仅将 256 位（64 字节 hex）主密钥迁入操作系统原生凭据库（条目名 `antigravity-account-switcher:vault-key`）。相比把整段 OAuth 凭证直接塞进凭据库，信封加密彻底避开 Windows 凭据管理器单条 2.5 KB 硬上限，同时与旧版密文格式 100% 向后兼容。
- **零依赖跨平台后端与全程 `stdin` 防泄露**：
  - **Windows（`win32`）**：优先通过 Python `ctypes` 直接调用 `advapi32.dll`（`CredReadW` / `CredWriteW`）读写普通凭据（无需拉起 PowerShell、避开 AMSI），无 Python 时回退至普通非隐藏 `pwsh` / `powershell.exe`（严禁 `-WindowStyle Hidden` 与 `-EncodedCommand`）。
  - **macOS（`darwin`）**：使用 `/usr/bin/security`（`find-generic-password` / `security -i` 管道写入），并防止将 64 位 hex 主密钥误当作十六进制编码二次解码。
  - **Linux / WSL2（`linux` / `wsl`）**：检测到 `DBUS_SESSION_BUS_ADDRESS` 时自动走 `secret-tool`；默认无 D-Bus 的 WSL2 与无头 Linux 自动安全回退至 `0600` `vault.key` 文件存储。
  - 所有后端写入密钥**严格经 `stdin` 管道传入、绝不出现在命令行参数（argv）中**，并在单进程内做内存缓存（Sidecar / MCP / Worker 每个进程生命周期最多读一次系统凭据库）。
- **强回读校验自动迁移与冲突/失败兜底**：
  - 老用户升级后首次读取凭据库时自动触发迁移：将现有 `vault.key` 写入系统凭据库 → **强制回读并逐字节比对一致** → 校验 100% 通过后才以全零覆写（`fsync`）并删除旧明文 `vault.key`（审计日志仅记录 `VAULT_KEY_MIGRATED <backend>`，绝不记录密钥内容）。
  - 若写入或回读失败（如严格杀软/EDR 拦截或缺少后端），原样保留磁盘 `vault.key` 并无损回退至 `0600` 文件模式，零丢号风险。
  - 若同时存在旧 `vault.key` 与系统凭据库条目且内容不一致，绝不盲删文件，而是以实际能解密 `vault.enc.json` 的密钥为准；若上次迁移在覆写全零后意外中断留下全零残文件，下次启动也会自动识别清理。
  - 支持通过 `SWITCHER_KEY_STORE=file` 显式关闭系统凭据库托管；脱离进程树的切号执行器（`platform.mjs`、`switcher-worker.mjs`）自动继承主进程的密钥存储模式。
- **诚实威胁边界与便捷自检**：主密钥迁入系统凭据库后，即使 `~/.gemini` 目录被误拷走、打包或云盘同步，攻击者也只能拿到无法解密的密文；与所有免主密码的桌面凭据库一样，它仍无法抵御已在本机获得同用户完整执行权限的恶意程序。Windows 用户可在 **控制面板 → 凭据管理器 → Windows 凭据 → 普通凭据 → `antigravity-account-switcher:vault-key`** 直接查看条目（或运行 `cmdkey /list:antigravity-account-switcher:vault-key`，仅显示元信息不暴露密钥）；macOS 用户可在 **钥匙串访问 → 登录 → `antigravity-account-switcher`** 查看。

### 界面、测试与工程维护

- **页脚加密来源展示**：`/api/state` 仅暴露脱敏字段 `vaultKeySource`（`keyring` / `file`），使用系统凭据库时侧栏底部显示「`系统凭据库 + AES-256-GCM 本地加密 · …`」。
- **扩充全隔离测试**：新增 26 项单元与集成测试，覆盖三端后端、stdin 写入、迁移回读校验、失败保底、密钥冲突裁决、进程内缓存、脱离 worker 继承与页脚展示，标准与 `--use-env-proxy` 双模式共 **89 项测试全绿**。
- **CI 依赖升级**：将 `.github/workflows/ci.yml` 升级至 `actions/checkout@v5` 与 `actions/setup-node@v5`。

## [0.6.1] - 2026-11-28

### 优化

- **统一「未保存当前账号」提示栏与输入框样式**：将旧版棕色虚线提示框升级为与当前使用账号卡片一致的淡蓝高亮实线卡片（`10px` 圆角、柔和主题蓝底与细边框），同步优化文本输入框为白底 `8px` 圆角与柔和聚焦态，贴合当前登录语境。

## [0.6.0] - 2026-11-28

新增对齐 Antigravity 原生设计的悬浮「**查看用量**」卡片与基于本地快照的一键「**智能切换**」。

### 新增

- **一键「智能切换」**（`POST /api/accounts/best`）：在「`+ 添加账号`」旁新增「**智能切换**」按钮，完全基于本地配额快照与重置倒计时推算挑选最优备用号（无快照时回退至最久未用备用号，零远端请求、零 LS RPC），并在原生 `<dialog>` 确认弹窗中展示推荐账号与预计余量（全隔离测试增至 `63` 项）。

### 优化

- **原生风格悬浮「查看用量」卡片**：将原先撑开列表的内联折叠区升级为 Antigravity 同款紧凑「查看用量」触发栏（采用官方 Material Symbols `speed` 仪表盘指针图标）+ 原生 Top-Layer 锚定悬浮卡（`popover="hint"` + `interestfor` + CSS Anchor Positioning），支持悬停/点击弹出、无框分组配额行与圆环进度、零页面位移，并在刷新数据时原地更新不闪退。
- **统一纯净卡片底色**：移除普通账号卡片的多余嵌套底色（改为 `background: transparent`），与外层「已保存账号」容器同底、只以细线条区分，更贴合 Antigravity 原生设置页观感，同时保留当前使用号的淡蓝高亮状态。

## [0.5.0] - 2026-11-28

围绕 **Antigravity 宿主设计语言对齐** 与 **`googlechrome/modern-web-guidance` 现代 Web 最佳实践** 完成侧栏前端重塑与交互打磨。

### UI / UX 优化

- **全面对齐宿主视觉语言**：高级设置升级为 Antigravity 同款平滑滑动开关（`role="switch"`），「`+ 添加账号`」与「`切换`」统一为白底细边框药丸按钮，当前使用卡片与主题蓝（`#2f75c3`）对齐宿主设置页配色；取消全局粗体字重，统一 `14px` 基准字号，并离线内置官方 **Google Sans** 拉丁子集字体（`OFL-1.1`，36 KB）。
- **紧凑用量布局与零位移交互**：展开「查看用量」在宽栏下自动排为 2 列紧凑指标卡，显著压缩纵向高度；切号、删除、添加账号与活跃任务拦截统一收进原生居中毛玻璃 `<dialog>` 弹窗（0px 页面位移）；顶部悬浮提示收窄居中，且改为仅在高级设置冷却保护、切号重启间隙与报错时显示。

### Modern Web 规范升级（`modern-web-guidance`）

- 将 `ⓘ` 说明气泡重构为原生 Popover API（`popover="hint"`）+ `interestfor` + CSS Anchor Positioning，移除脆弱的像素硬算，支持自动贴边防遮挡、移入阅读与 `Esc` 关闭。
- 落地容器查询（`container-type: inline-size`）、`<meta name="color-scheme" content="light dark">` + `light-dark()` 防暗色闪白、原生零 JS 折叠/淡入动效（`interpolate-size`、`::details-content`、`@starting-style`）、`appearance: base-select` 定制阈值下拉框（细线条下拉箭头与极简选中勾）、清理失效滚动条样式并补 `prefers-contrast: more`，以及 `<main>` / `<ul>` / `role="alert"` / `event.source` 等语义与细节加固（隔离测试增至 `60` 项）。

## [0.4.1] - 2026-11-27

### 安全加固

- 移除 MCP `switch_account` 的自定义 `resumeMessage` 参数，将「切号后自动续跑」锁死为内置固定良性唤醒语，阻断间接 Prompt 注入借切号重启在新账号会话中持久化指令的攻击面。
- 在「安全架构」中补充说明本地单用户 `vault.key` 的威胁模型边界。

## [0.4.0] - 2026-11-27

低风险本地优先架构重构：彻底移除远端 Google API 直连、运行时二进制 OAuth 提取与空闲后台轮询，收紧 Agent 切号权限边界，并重塑「高级设置」交互体验。

### 新增

- **本地配额快照与重置倒计时推算**（`sidecars/switcher/quota-snapshots.mjs`、`quota-snapshots.json`）：仅当前活跃账号调用本地 `language_server` RPC（`RetrieveUserQuotaSummary`），切号前自动采集一次终态快照；非活跃账号完全本地展示，过期的重置窗口标注「预计已重置 / 预计 100%」，超过 24 小时的快照显示温和提示，全程零远端请求。
- **对话周期事件驱动监测**：新增 `PostInvocation` Hook（`hooks.json`、`scripts/quota-hook.mjs`），按节流写入本地触发文件（`quota-refresh-trigger.json`）并由 Sidecar 通过 `fs.watch` 异步监听，消除空闲心跳轮询且不阻塞对话。
- **动态阈值区间与切号自然停顿**：支持会话级随机浮动的软收尾与硬下限阈值（`dynamicThresholdEnabled`，默认开启），以及切号重启前随机 `3–8 秒` 自然停顿（`naturalPauseEnabled`，默认开启）。
- **可选「跳过重复条款弹窗」开关**：在「高级设置」中新增 `skipOnboardingPrompt`（**默认关闭**），由用户自主决定切号时是否同步更新本地引导记录。
- **高级设置独立限流与冷却倒计时**：`/api/settings/update` 使用独立 `25 次/分` 限流并返回 `Retry-After` / `retryAfterSec`，触发保护时以柔和提示显示剩余等待秒数。
- **扩充测试覆盖**：双模式（标准与 `--use-env-proxy`）全隔离测试增至 **59 项**，覆盖 6 矩阵 CI。

### 变更

- **「Agent 自主切号」硬权限门禁（默认关闭）**：由原「Agent 自动切号」更名并升级为 MCP 服务层 fail-closed 硬拦截——关闭时 Agent 仅具只读权限，`switch_account` 直接返回 `AGENT_SWITCH_DISABLED`；**「切号后自动续跑」** 与之强联动，在关闭时自动关闭并置灰禁用，开启后可自由切换。
- **官方原生登录扶正为唯一添加方式**：`+ 添加账号` 自动备份当前账号并重启桌面端应用进入官方 Google 登录，登录后点击「保存当前账号」加密入库。
- **MCP 服务（`0.4.0`）与分级 `PreInvocation` Hook**：`get_quota` 与 `switch_account`（`pickBest: true`）改用本地快照与重置推算（无快照时回退至最久未用备用号）；`PreInvocation` 区分 `soft` 收尾提醒与 `hard` 下限提醒，并按会话与级别去重。
- **重塑「高级设置」界面**：更名为「高级设置」，保留精简纯标题、仅悬停 `ⓘ` 显示的「低风险：/ 中风险：」说明气泡、右对齐即时「关闭 / 开启」左右分段切换控件（局部乐观更新、零界面闪烁），并将「触发阈值」统一置于面板底部。

### 修复

- **Windows 原生保存账号与切号前备份**：打开或刷新面板保持零子进程，只要 `language_server` 识别出未入库的活跃账号即可直接点击「保存当前账号」；保存账号及切号前自动备份按需从 Windows 凭据管理器读取 `gemini:antigravity`（优先 Python `ctypes` `CredReadW`，不可用时回退至不含 `-WindowStyle Hidden` / `-EncodedCommand` 的 `pwsh` / `powershell.exe`），若读取受阻则在重启前安全中止。

### 移除

- 移除所有直接请求远端 `v1internal:loadCodeAssist` / `v1internal:retrieveUserQuotaSummary` 的 HTTP 调用与自定义 `antigravity/hub/<ver>` User-Agent（删除 `cloudcode.mjs`）。
- 移除运行时二进制 OAuth 客户端提取（`binary-oauth.mjs`）与自建浏览器 PKCE OAuth 流程（`oauth.mjs`、`/api/oauth/*`、`/api/accounts/sync-tiers`）。
- 移除 60 秒后台 `setInterval` 定时轮询。

## [0.3.0] - 2026-11-25

### 新增

- 内置零依赖 stdio MCP 服务（`mcp_config.json`、`scripts/mcp-server.mjs`），提供 `get_switcher_status`、`list_accounts`、`get_quota` 与 `switch_account` 工具，并附带 `/switch-account` 技能（`skills/switch-account/SKILL.md`）。
- 新增后台 Gemini **周额度** 与 **5 小时额度** 监测（`sidecars/switcher/quota-guard.mjs`，Sidecar 每 `60s` 轮询）及短命 `PreInvocation` Hook（`hooks.json`、`scripts/quota-hook.mjs`）：任一额度池触及阈值（默认 `10%`）即向当前运行的 Agent Loop 注入提醒；支持按会话去重、零常驻内存，且在 Windows 下 `PATH` 缺少 `node` 时自动回退至 `%APPDATA%\Antigravity\bin\agy-node.cmd`。
- 侧栏新增可折叠的 **Agent 自动切号与低额度提醒（Agent Auto-Switch & Quota Alert）** 面板：支持 `10%–50%` 下拉阈值、周/5h 池独立开关、无其他并发任务时的可选自动切号，以及重启后可选自动唤醒续跑。
- 新增关闭桌面端应用前优雅等待回合收尾机制（`waitForConversationIdleBeforeStop`），以及自动续跑发现新 Hub 后等待 MCP 就绪的 `3s` 缓冲（`AUTO_RESUME_WAIT_MCP`），再发送 `agentapi send-message`。
- 关闭桌面端应用后自动同步 `app_storage.json` 的引导状态（`agy.onboarding.lastLoginUsername` / `agy.onboarding.lastLoginIsGcpTos`），切号后跳过重复弹出的 `One last thing before getting started...` 条款弹窗（仅在设备此前已存在确认记录时生效）。
- 统一 Sidecar、MCP 服务与 Hook 的数据目录探测顺序（优先复用已存在的 `sidecar_data/.../switcher/data`，再回退至 `PLUGIN_DATA` / `plugin_data`）。
- 在中英文 README 中补充演示动图（`assets/demo.gif`），并新增 11 项全隔离 MCP/Hook/守护/引导同步测试（`sidecars/switcher/test/mcp-and-hook.test.mjs`，6 矩阵 CI 共计 42 项测试）。

### 变更与修复

- 切号前活跃任务护栏（`active-work.mjs`）支持排除调用方自身的 `conversationId`，并忽略 `scripts/mcp-server.mjs` 与 `scripts/quota-hook.mjs` 等基础设施进程。
- 侧栏设置保存提示支持 `2.5s` 自动消失与中英双语文案，并精简了设置项标签文案。
- `scripts/quota-hook.mjs` 改用异步 `stdin` 流式读取，提升 Windows 管道输入稳定性。

## [0.2.0] - 2026-11-20

首个开源发布版本。

### 新增

- 面向 Google Antigravity 2.0 的跨平台原生右侧辅助栏 Sidecar 插件（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`），支持 Windows 原生（`win32`）、WSL2 + Windows 宿主（`wsl`）、Linux 桌面（`linux`）与 macOS（`darwin`），零外部 npm 依赖（要求 `Node.js >= 18`）。
- 免退出浏览器 OAuth 添加账号（`+ 添加账号`）：运行时动态从本机二进制提取 OAuth 客户端配置（支持 ELF64、PE64 及单架构/通用 Fat Mach-O 64-bit），配合 PKCE S256 与回环回调完成授权。
- 不切号同步订阅等级（`v1internal:loadCodeAssist`）及每张账号卡可折叠的「查看用量（View usage）」环形配额面板（活跃账号走本地 LS 快速通道 `RetrieveUserQuotaSummary`，非活跃账号回退至远端 Cloud Code 接口）。
- 双模 HTTP 代理支持：Node >= 24.5 / >= 22.21 使用原生 `https.Agent({ proxyEnv })`，Node 18/20/早期 22 自动回退至内置 `ProxyConnectAgent`。
- AES-256-GCM 本地加密凭据库、切号前活跃凭证自动备份、脱离进程树的独立切号执行器（原生 Windows `--detach-worker` / Linux 与 WSL2 `systemd-run --user --scope`）、`Keep In Menu Bar` 自适应关闭与重启桌面端应用、OS Keyring / `cmdkey.exe` 凭据交接以及切号前活跃任务护栏。
- 自适应宿主明暗主题的 `中 / EN` 双语界面（严格 CSP、零 `innerHTML` 与内联脚本），附带 31 项全隔离单测/集成测试与 6 矩阵 GitHub Actions CI。

### 修复

- 修复 macOS 下 `runInBackground` 默认值测试断言，并修正 CI 中 DER 证书序列号的正数规范编码（`a9e3bd3`）。

[0.7.3]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.7.3
[0.7.2]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.7.2
[0.7.1]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.7.1
[0.7.0]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.7.0
[0.6.1]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.6.1
[0.6.0]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.6.0
[0.5.0]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.5.0
[0.4.1]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.4.1
[0.4.0]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.4.0
[0.3.0]: https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.3.0
