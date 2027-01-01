English | [简体中文](CHANGELOG.zh-CN.md)

# Changelog

All notable changes to **Antigravity Account Switcher** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.9] - 2027-01-01

### Fixed

- **Non-blocking async Windows Credential Manager reads & cached helper resolution** (`sidecars/switcher/token-store.mjs`, `sidecars/switcher/vault.mjs`, `sidecars/switcher/main.mjs`, `scripts/mcp-server.mjs`):
  - Added cached async `PATH` lookup (`resolveWindowsHelperExecutableAsync`) and `execFile`-based async Windows credential reads (`readWindowsKeyringEntryAsync`, `captureCurrentAccountAsync`, `prepareSwitchJobAsync`), loading the vault after awaiting the credential lookup so saving an active account, backing up before a switch, or launching official native sign-in on Windows never stalls Sidecar HTTP long-polls or MCP requests.
- **Fast stale-Hub skipping, in-memory MCP Hub caching, and deduplicated auto-resume RPCs** (`sidecars/switcher/quota-guard.mjs`, `scripts/mcp-server.mjs`, `sidecars/switcher/switcher-worker.mjs`):
  - Bounded per-candidate probe budgets in `discoverLiveHub` when scanning `daemon/hub_*.json` (giving any remaining deadline budget to a slow candidate after quick-probing stale entries), cached the last verified live Hub endpoint across MCP tool calls (cleared automatically when a switch is dispatched), and reused `discoverLiveHub`'s `GetUserStatus` payload during post-relaunch auto-resume and in-place reload verification.
- **Interactive `View Usage` popover semantics, keyboard focus preservation, and narrow-pane polish** (`sidecars/switcher/public/app.js`, `sidecars/switcher/public/index.html`, `sidecars/switcher/public/styles.css`):
  - Separated interactive **View Usage** cards (`popover="auto"` without `interestfor`, preserving smooth `180ms` pointer hover preview, click-to-pin, and `Escape` focus restoration) from read-only `ⓘ` tooltips (`popover="hint"` + `interestfor`), preventing `Tab` navigation from unintentionally opening usage popovers or triggering active-account quota refreshes.
  - Preserved keyboard focus and text selection across inline account rename (auto-focus on edit, `Escape` to cancel, focus restoration to the row's rename trigger), background list re-renders, dismissible `#notice` / switch-result banners, and `<dialog>` confirmations (including fallback focus when an account row is removed), alongside per-locale `Intl.DateTimeFormat` caching.
  - Added `@container (max-width: 340px)` wrapping for narrow auxiliary panes without altering standard-width typography or native hairline borders, restored crisp `:focus-visible` outlines on text inputs and edge usage triggers, refined light-mode `.btn-danger` text contrast, aligned `#toggle-lang-btn` `lang` / Label-in-Name attributes, moved `#notice` inside `<main>` with an explicit dismiss control, and promoted `#confirm-dialog-title` to `<h2>`.

### CI, Security & Tests

- **Pinned GitHub Actions by commit SHA & aligned `Node.js >= 20` baseline** (`.github/workflows/ci.yml`, `.github/workflows/release.yml`, `README.md`, `README.zh-CN.md`):
  - Pinned `actions/checkout` and `actions/setup-node` to immutable commit SHAs with `persist-credentials: false`, and updated bilingual `README` requirements to `Node.js >= 20` in line with the active CI test matrix.
- Expanded the isolated test suite from 227 to **240 tests** across WSL2 (standard & `--use-env-proxy`) and native Windows Node.js.

## [0.8.8] - 2026-12-31

### Fixed

- **Node 20 long-poll timer lifetime & macOS filesystem watcher test stability** (`sidecars/switcher/main.mjs`, `sidecars/switcher/test/quota-events.test.mjs`, `sidecars/switcher/test/switcher.test.mjs`):
  - Kept active `POST /api/quota/events` waiter timeouts referenced during an in-flight request (already cleared explicitly on notification, eviction, timeout, and `close()`), preventing premature Node 20 event-loop termination when running in-memory Sidecar tests.
  - Cleared timeout handles properly in `quota-events.test.mjs` (`withTimeout`) and added a short watcher warm-up pause before the first trigger write in `switcher.test.mjs` to eliminate macOS FSEvents startup races.

### CI & Release Automation

- **CI-gated GitHub Release workflow** (`.github/workflows/ci.yml`, `.github/workflows/release.yml`):
  - Enabled `workflow_call` on `ci.yml` and added a tag-triggered `release.yml` workflow (`v*`) that verifies tag format, `origin/main` ancestry, `plugin.json` / `scripts/mcp-server.mjs` version sync, and bilingual changelog sections, then requires all 6 CI matrix jobs (`ubuntu` / `windows` / `macos` × Node `20` / `24`, including Node 24 `--use-env-proxy`) to pass before automatically publishing the GitHub Release.

## [0.8.7] - 2026-12-27

### Added

- **Persistent inline Gemini quota display on every account row** (`sidecars/switcher/main.mjs`, `sidecars/switcher/public/app.js`):
  - `POST /api/state` now includes a local projected `usageSnapshots` map (read purely from `quota-snapshots.json` with reset-time estimation; **zero extra LS RPCs** and **zero outbound calls**), so every snapshotted account shows its inline Gemini weekly / 5h remaining percentages immediately on panel open without hovering each row.
  - On initial sidebar boot, only the currently active saved account performs a single silent live refresh (upgrading smoothly in place with zero flicker and never querying inactive accounts); clicking the top-right **Refresh** button forces a live refresh for the active account while deduplicating open usage popovers and upgrading in-flight boot requests safely.
- **Live sidebar subscription to Sidecar quota updates (`POST /api/quota/events`)** (`sidecars/switcher/main.mjs`, `sidecars/switcher/public/app.js`):
  - Added a `sidecar_sdk`-compatible hanging long-poll endpoint (`POST /api/quota/events`, guarded by `X-Sidecar-Token` and a dedicated `120/min` rate limiter, strictly **zero LS RPCs** and **zero outbound calls**) backed by a per-instance `quotaEventEpoch` + monotonic `quotaEventVersion`.
  - Whenever background `PostInvocation` monitoring, live usage queries, settings updates, account capture/removal, or external processes (such as MCP `get_quota`) update `quota-snapshots.json` (detected via symlink-safe `O_NOFOLLOW` `sha256` hashing with automatic `fs.watch` error recovery), open sidebars receive the updated local projections immediately and patch inline summaries and open popovers in place without full re-renders or focus loss.
  - Automatically pauses when the sidebar is hidden (`visibilitychange`) or switching, resumes and catches up when visible again, handles Sidecar restarts via `quotaEventEpoch` reset, prevents delayed lower-version `/api/state` responses from overwriting newer pushed snapshots, and releases all waiters cleanly on shutdown.

### Fixed

- **Three-layer defense against stale post-sleep `language_server` cache causing false low-quota alerts and unwanted switches** (`sidecars/switcher/quota-snapshots.mjs`, `sidecars/switcher/main.mjs`, `sidecars/switcher/quota-guard.mjs`, `scripts/quota-hook.mjs`):
  - **Expired-bucket auto-revalidation (`quota-snapshots.mjs`)**: detects buckets whose `resetTime <= now` with `remainingFraction < 1` (`hasExpiredQuotaBucket`), automatically revalidates with `forceRefresh: true` (`5000ms` timeout vs `2500ms` cached reads), isolates forced vs unforced in-flight dedupe with sequence & generation guards, applies a `30s` clock-skew cooldown only when a forced response remains expired, and refuses to cache, persist, or return expired data if revalidation fails.
  - **Unified Confirm-Before-Alert & post-sleep wake refresh (`main.mjs`)**: routes both `hook_trigger` / settings refreshes and `/api/accounts/usage` active-account reads through one confirmed commit pipeline (`executeConfirmedQuotaRefresh`). Detects sleep / long-idle boundaries (`>= 30m` wall gap, `>= 60s` wall-vs-monotonic clock drift, or negative wall-clock rollback) and mid-request sleep, revalidates triggered alerts before committing either `quota-alert.json` or `quota-snapshots.json` (deferring snapshot persistence and evicting rejected malformed/empty forced responses), aborts cleanly if an account is removed or switched mid-flight, and falls back gracefully on transient blips during continuous same-window activity so real low quota is never missed.
  - **Reset-time & rollback guard in `PreInvocation` hook (`quota-guard.mjs`, `scripts/quota-hook.mjs`)**: persists `weeklyResetTime`, `fiveHourResetTime`, `hardBuckets`, and `softBuckets` in `quota-alert.json` (backwards-compatible with legacy snapshots). The zero-dependency hook rejects future-dated snapshots after clock rollbacks, filters out expired buckets at read time, smoothly downgrades `hard → soft` if only the `hard` bucket reset, and clears deduplication state once all triggered buckets have reset.
  - Switched Sidecar API sliding-window rate limiters to monotonic time so wall-clock rollbacks cannot stall requests.

### Tests & CI

- Added `sidecars/switcher/test/quota-freshness.test.mjs` (25 tests), `sidecars/switcher/test/ui-persistent-usage.test.mjs` (13 tests), and `sidecars/switcher/test/quota-events.test.mjs` (17 tests), registered all three in `.github/workflows/ci.yml`, and hardened Darwin `ps` test fixture PIDs in `in-place-and-memory.test.mjs` against low-PID container collisions.
- Expanded isolated test suite from 172 to **227 tests** (all passing on WSL2 standard & `--use-env-proxy` runs and native Windows Node.js).

## [0.8.6] - 2026-12-27

### Added

- **Cross-platform `Relaunch Extra Arguments` (`relaunchArgs`) setting in Advanced Settings** (fixes [#5](https://github.com/moon16u/antigravity-account-switcher/issues/5)):
  - Added a compact, default-collapsed **Relaunch extra arguments** row in **Advanced Settings** (expanding on click with **Edit** / **Cancel**, `Enter` to save, `Escape` to cancel, a **Configured** badge with hover preview when set, and full `zh` / `en` localization) so custom launch flags such as `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` are preserved whenever Antigravity restarts on account switch or plugin update.
  - Passes configured arguments cleanly via argument arrays across all relaunch paths (`sidecars/switcher/platform.mjs`, `switcher-worker.mjs`): Windows / WSL2 `Antigravity.exe` (both direct launch and `skipVbs: true` fallback), `launch-env-proxy.vbs` / custom `.vbs` launchers (when the `.vbs` forwards `WScript.Arguments`), custom executables, macOS `open -a <app> --args ...`, and Linux desktop binaries.
  - Strict validation on save (`parseRelaunchArgs` / `normalizeRelaunchArgs`): requires a leading `-` flag, supports single/double quoting (preserving literal `\` for Windows paths), rejects unclosed quotes, standalone `//`-prefixed tokens (blocking Windows `wscript.exe` host-switch injection), ASCII/C1 control characters & Unicode line separators, and enforces a `32`-argument / `512`-character cap; malformed on-disk values degrade safely to empty without breaking startup or switching.

### Security

- **Redacted `relaunchArgs` across logs, alert snapshots, and MCP output** (`sidecars/switcher/switcher-worker.mjs`, `quota-guard.mjs`, `scripts/mcp-server.mjs`):
  - `switch.log` records only the argument count (`RELAUNCH_ARGS count=<N>`), `quota-alert.json` omits raw `relaunchArgs`, and MCP `get_switcher_status` exposes only `relaunchArgsConfigured` and `relaunchArgsCount` so sensitive flags (such as proxy URLs with credentials) never leak into logs or agent transcripts.

### Tests & Docs

- Added `sidecars/switcher/test/relaunch-args.test.mjs` and registered it in `.github/workflows/ci.yml`, plus isolated a legacy Windows test popup in `switcher.test.mjs`; full isolated test suite expanded to **172 tests** (passing on WSL2 standard & `--use-env-proxy` runs and native Windows).
- Updated bilingual `README` documentation and refreshed the **Advanced Settings** screenshots (`advanced-settings-en.png` / `advanced-settings-zh.png`).

## [0.8.5] - 2026-12-24

### Security

- **Hardened Windows keyring helper execution against CWD executable hijacking & cached interpreter discovery** (`sidecars/switcher/token-store.mjs`, `key-store.mjs`):
  - Pins `powershell.exe` to `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe` and resolves `python` / `py` / `python3` / `pwsh` strictly from absolute non-CWD `PATH` directories (rejecting empty entries, `.`, relative paths, the current working directory, and symlinks).
  - Runs all Windows credential helper subprocesses with a safe working directory (`System32` / `tmpdir`) and `NoDefaultCurrentDirectoryInExePath=1`, and caches the working interpreter in memory to avoid re-probing across switches.
- **Hardened archive extraction, onboarding file permissions, and CI workflow scope** (`sidecars/switcher/updater.mjs`, `platform.mjs`, `.github/workflows/ci.yml`):
  - Filters `.git` and `.github` archive entries case-insensitively (blocking `.GIT` / `.GITHUB` on case-insensitive filesystems).
  - Writes `app_storage.json` temp files with `0600` mode in `syncOnboardingLastLoginUsername` instead of inheriting default umask.
  - Added least-privilege `permissions: contents: read` to `.github/workflows/ci.yml`.

### Fixed

- **Windows save & pre-switch backup now read Credential Manager before stale fallback files** (`sidecars/switcher/token-store.mjs`):
  - When saving or backing up an active session on Windows (`allowWindowsKeyringRead: true`), `readActiveTokenRaw` now queries Windows Credential Manager first and only falls back to disk files when Credential Manager has no entry (or is blocked), preventing an earlier switch's leftover fallback file from overwriting a fresh native sign-in.
- **Preserved Windows `APPDATA` / `LOCALAPPDATA` context in WSL2 detached switch workers** (`sidecars/switcher/switcher-worker.mjs`, `platform.mjs`):
  - Propagates restored job paths into `ANTIGRAVITY_WIN_APPDATA` / `ANTIGRAVITY_WIN_LOCALAPPDATA` and falls back to `APPDATA` / `LOCALAPPDATA` in `resolveWindowsDirs(..., 'wsl')`, keeping `credential-user-scope` cleanup, onboarding sync, and desktop relaunch reliable even when `PATH` lacks Windows AppData entries.
- **Non-blocking OS keyring reads with short-TTL caching & honest cleanup failure reporting** (`sidecars/switcher/token-store.mjs`, `vault.mjs`, `main.mjs`, `scripts/mcp-server.mjs`):
  - Added `readActiveTokenRawAsync` (`execFile`) and a `5s` in-memory keyring lookup cache (automatically invalidated on write/remove) for Sidecar HTTP and MCP paths so a slow or locked macOS/Linux keyring never freezes the event loop.
  - Updated `removeFromKeyringBackend` to distinguish `cleared`, `absent`, and `failed` on macOS/Linux instead of masking removal errors as `na`.
- **Antigravity `2.42.0+` Hub discovery, performance, and UI/a11y polish** (`sidecars/switcher/quota-guard.mjs`, `quota-snapshots.mjs`, `main.mjs`, `updater.mjs`, `scripts/mcp-server.mjs`, `public/`):
  - Filtered non-`hub` `subclientType` entries in `readDaemonHubCandidates` for Antigravity `2.42.0+` `daemon/hub_*.json` compatibility.
  - Eliminated redundant disk rewrites on cached quota hits, per-account vault/snapshot re-reads in MCP `get_quota`, duplicate `GetUserStatus`/vault work in `/api/settings/update`, inactive-account usage hover cooldown bypasses, and blocking `git`/`gunzip` calls during plugin updates.
  - Added zero-visual-regression accessibility fixes: Windows Forced Colors toggle switch styling, `aria-expanded` synchronization on usage triggers, keyboard-scrollable logs region, and `<dialog>` opener focus restoration.

### Tests & CI

- Updated `.github/workflows/ci.yml` to discover and run every `sidecars/switcher/test/*.test.mjs` file (including `keyring-relaunch-and-hardening.test.mjs`) on both standard and `--use-env-proxy` runs, and added manifest JSON + `plugin.json ↔ scripts/mcp-server.mjs` version sync checks.
- Expanded isolated test coverage to **165 tests** (all passing on both standard and `--use-env-proxy` runs).

## [0.8.4] - 2026-12-18

### Fixed

- **Route dual-slot writes by target token type (`unified` vs `legacy`) and sync `*-unified-session` markers** (`sidecars/switcher/token-store.mjs`):
  - Antigravity `2.39.0+` / `2.40.0+` issues legacy-slot and unified-slot (`unified: true`) refresh tokens under separate Google OAuth `client_id`s, which cannot be cross-refreshed. Previously, switching to an older legacy-saved account while a `*-unified-session` marker existed on disk wrote the legacy refresh token into the unified slot with `unified: true`, causing Google OAuth to reject it and force re-login.
  - `writeActiveTokenRaw` now inspects the target token itself (`isUnifiedTokenPayload`):
    - **Unified targets (`unified: true`)** write to the unified slot (`gemini:antigravity-unified` / `jetski-standalone-oauth-token-unified`), clear the legacy slot, and ensure the platform's matching session marker exists (`antigravity-unified-session` for OS Keyring platforms, `jetski-standalone-oauth-token-unified-session` for file-mode / WSL).
    - **Legacy targets (without `unified: true`)** write to the legacy slot without stamping `unified: true`, clear the unified slot, and remove both `*-unified-session` markers so Antigravity switches back cleanly without forcing re-login.
  - `removeActiveTokenRaw` (`+ Add Account` / `new-login`) also clears both `*-unified-session` markers so native sign-in starts from a clean slate.
  - **Note on future legacy-slot retirement**: if Antigravity eventually retires the legacy OAuth slot, switching to a legacy-saved account will trigger one official native browser sign-in; after signing in, clicking **Save Current Account** in the sidebar upgrades that saved account to a `unified` credential for seamless switching going forward (documented in `README.md` / `README.zh-CN.md`).

### Tests

- Updated and expanded dual-slot tests (`keyring-relaunch-and-hardening.test.mjs`, `switcher.test.mjs`) to cover cross-slot `unified ↔ legacy` switching, marker creation/removal on Windows/macOS/WSL, and `new-login` marker cleanup (**148 isolated tests**, all passing on both standard and `--use-env-proxy` runs).

## [0.8.3] - 2026-12-18

### Fixed

- **Merged Antigravity `2.40.0+` unified keyring & `credential-user-scope` cleanup enhancements** ([#3](https://github.com/moon16u/antigravity-account-switcher/pull/3), thanks to [@tujj99](https://github.com/tujj99)):
  - **`credential-user-scope` cache cleanup** (`sidecars/switcher/platform.mjs`, `switcher-worker.mjs`): clears stale `credential-user-scope` pointer cache files under the Antigravity app directory on `switch` and `new-login` (with symlink rejection and `ANTIGRAVITY_GEMINI_DIR` sandbox isolation), ensuring the restarted desktop app loads the target account cleanly.
  - **Unified payload metadata preservation & native `go-keyring-base64:` encoding** (`sidecars/switcher/token-store.mjs`): preserves `unified` and `writer_id` metadata via `mergeUnifiedPayload` when switching legacy-saved accounts into the unified slot (both OS Keyring and file handoff), writes `go-keyring-base64:`-encoded payloads to macOS Keychain (`encodeGoKeyringSecret`), decodes `go-keyring-base64:` on Linux `secret-tool` reads, and detects existing `antigravity-unified` keyring entries even if the session marker file is absent.
  - **Independent dual-slot keyring fallback cleanup**: isolates removal errors per slot (`removeFromKeyringBackend`) so a failure deleting one slot never skips cleaning the other.

### Tests

- Merged and expanded isolated test coverage to **148 tests** (all passing on both standard and `--use-env-proxy` runs).

## [0.8.2] - 2026-12-18

### Fixed

- **Hardened Windows Credential Manager clearing & Antigravity `2.39.0+` Unified Login dual-slot compatibility** (`sidecars/switcher/token-store.mjs`, `vault.mjs`, `key-store.mjs`, `platform.mjs`, `switcher-worker.mjs`):
  - Upgraded Windows keyring clearing (`clearWindowsKeyringEntryDetailed`) to call Win32 `advapi32.dll` `CredDeleteW` directly (Python `ctypes` → non-hidden `pwsh` / `powershell.exe` without `-WindowStyle Hidden` or `-EncodedCommand`), cleanly distinguishing deleted (`cleared`), already absent (`1168` / `absent`), and actual failures (`failed`), with a 4-target `cmdkey.exe /delete` fallback so switching no longer silently reverts to a leftover keyring account.
  - Added full dual-slot support for Antigravity `2.39.0+` `slottedTokenStorage` (`gemini:antigravity` / `jetski-standalone-oauth-token` and `gemini:antigravity-unified` / `jetski-standalone-oauth-token-unified`, honoring `antigravity-unified-session` priority on read/write and clearing both slots on switch/remove).
  - Decoupled `useTokenKeyring` from `useVaultKeyring` in `resolvePaths` and `spawnDetachedWorker` so setting `SWITCHER_KEY_STORE=file` or passing `dataDir` never disables Windows OAuth keyring cleanup.
- **VBS relaunch verification, automatic `Antigravity.exe` fallback, & persistent switch failure visibility** (`sidecars/switcher/platform.mjs`, `switcher-worker.mjs`, `vault.mjs`, `main.mjs`, `scripts/mcp-server.mjs`, `public/`):
  - After launching `launch-env-proxy.vbs` (or a custom `.vbs`) on Windows/WSL, the worker now polls for an `Antigravity.exe` process (`RELAUNCH_VERIFIED source=vbs`); if no process appears within the timeout, it automatically falls back to launching `Antigravity.exe` directly (`skipVbs: true`) and verifies startup again.
  - Persists sanitized `last-switch-result.json` (`0600`) across switches and surfaces recent failures (`KEYRING_CLEAR_FAILED`, `RELAUNCH_FAILED`, `LS_STILL_RUNNING`) in both the Sidecar panel (as a dismissible warning banner via `POST /api/switch-result/dismiss`) and MCP `get_switcher_status`, plus a best-effort non-blocking native alert on Windows if relaunch fails completely.
- **Protected existing GCP ToS onboarding state & friendlier vault decryption guidance** (`sidecars/switcher/platform.mjs`, `vault.mjs`, `main.mjs`, `README.md`, `README.zh-CN.md`):
  - `syncOnboardingLastLoginUsername` now leaves `app_storage.json` untouched (`GCP_TOS_PRESERVED`) when an existing GCP/Workspace ToS flag (`lastLoginIsGcpTos: true/'true'`) is present, and preserves existing non-GCP values instead of unconditionally overwriting them.
  - Mapped vault AES-GCM decryption errors to a dedicated `VAULT_DECRYPT_FAILED` code with clear guidance for machine migrations / OS reinstalls (remove the old `vault.enc.json` and re-save accounts via official native sign-in).

### Tests

- Added `sidecars/switcher/test/keyring-relaunch-and-hardening.test.mjs` and expanded existing suites to **147 isolated tests** (passing on both standard and `--use-env-proxy` runs).

## [0.8.1] - 2026-12-12

### Changed

- **Antigravity `2.40.0+` Sidecar RPC policy compatibility: set `Switch Without Restart` & `Memory Usage Cap` dormant and hidden by default** (`sidecars/switcher/quota-guard.mjs`, `main.mjs`, `scripts/mcp-server.mjs`, `public/`):
  - Starting with Antigravity `2.40.0`, `language_server` enforces scoped CSRF RPC allowlists for `principal="sidecar"` (`enforcement_enabled=true`), blocking sidecar calls to privileged logout/reload RPCs such as `AuthLogout` (while `sandbox.allowed_rpcs` is not yet supported in this host build).
  - To respect the host's permission boundary and avoid wasted fallback attempts or memory sampling, this release introduces an internal feature flag (`IN_PLACE_SWITCH_FEATURE_ENABLED = false`) that keeps in-place switching off by default and hides the **Switch Without Restart** and **Memory Usage Cap** rows from **Advanced Settings**. Existing `v0.8.0` installations with `inPlaceSwitchEnabled: true` saved in `settings.json` are cleanly normalized to full-restart mode across both Sidecar and MCP with zero memory-probe overhead.
  - All underlying in-place switch and passive memory-monitoring code plus isolated tests remain intact under CI (**139 tests** total) so the capability can be re-enabled cleanly if Antigravity adds official sidecar RPC opt-in support in a future release.
  - Refreshed bilingual README documentation and all 6 screenshots for `v0.8.1`.

## [0.8.0] - 2026-12-12

### Added

- **`Switch Without Restart` & automatic `Memory Usage Cap` fallback** (`sidecars/switcher/switcher-worker.mjs`, `memory-monitor.mjs`, `quota-guard.mjs`, `main.mjs`, `scripts/mcp-server.mjs`):
  - **`Switch Without Restart`** (`inPlaceSwitchEnabled: true`, on by default): switches accounts and prepares **`+ Add Account`** native sign-in without closing the Antigravity desktop app — signs out cleanly via local `AuthLogout`, applies the natural pause, updates credentials, and reloads only the local `language_server` backend (preferring `Restart` with graceful `Exit` and signal fallback while existing windows re-navigate to the new dynamic port). Automatically falls back to a full desktop restart if the backend cannot be reloaded or hits Electron's crash-restart cap.
  - **Passive cross-platform `Memory Usage Cap`** (`memoryMaxMb`, default `4 GB`, selectable `2 GB – 16 GB`, `sidecars/switcher/memory-monitor.mjs`): samples total Antigravity memory on demand with zero background polling (Windows `tasklist` + WSL2 `/proc`, macOS `ps`, Linux `/proc`, `30s` TTL + single-flight deduplication, displayed live next to the setting). When total memory reaches the cap at switch time (including a second check right after MCP turn-idle wait), switching automatically falls back to a full desktop restart to release accumulated renderer/webview memory.
  - **Resilient respawned-Hub discovery**: tracks `daemon/hub_<port>.json` file fingerprints (`snapshotDaemonHubKeys`) alongside Linux `/proc/<pid>/stat` start-time identity so in-place restarts that reuse Electron's session `ANTIGRAVITY_SERVER_CSRF_TOKEN` and OS-recycled PIDs from stale historical `hub_*.json` files both verify cleanly, with a dedicated post-spawn account-hydration window.

### Changed

- **Reorganized `Advanced Settings` & parent-child linkages** (`sidecars/switcher/public/`, `quota-guard.mjs`):
  - Reordered all 12 flat, flush-left settings rows into clear logical groups: **Watch Gemini Weekly Quota** and **Watch Gemini 5-Hour Quota** at the top, followed by **Live Low-Quota Alerts** → **Low-Quota Alert Threshold** (renamed from *Alert Threshold*, dimmed when alerts are off), **Switch Without Restart** → **Memory Usage Cap** (dimmed when Switch Without Restart is off), general switch helpers, and **Agent Autonomous Switch** → **Dynamic Threshold Range** & **Auto-Resume After Switch**.
  - Coupled **Dynamic Threshold Range** to **Agent Autonomous Switch** so manual-only alerts trigger at your exact **Low-Quota Alert Threshold** when autonomous switching is off (preserving your saved `dynamicThresholdEnabled` preference), and removed redundant risk prefixes from purely local anti-fingerprinting and memory-hygiene helpers (**Memory Usage Cap**, **Natural Relaunch Pause**, **Dynamic Threshold Range**).
- **Cross-process atomic `switch.lock`** (`vault.mjs`, `main.mjs`, `mcp-server.mjs`, `switcher-worker.mjs`): coordinates UI and MCP switches across processes with lock-token handoff to the detached worker and automatic stale-PID recovery.

### Fixed

- **Fixed `PreInvocation` low-quota alert panic on Antigravity 2.38.0 / 2.39.0** (`scripts/quota-hook.mjs`): omitted `HookSystemMessage.metadata` (`map<string, string>`), avoiding an upstream `proto_utils.go` (`ScrubInternalFields`) panic that silently dropped low-quota alerts in recent Antigravity builds.
- **Zero-extra-RPC alert sync on live usage inspection** (`sidecars/switcher/main.mjs`): inspecting the active account's live usage (`POST /api/accounts/usage`) now updates `quota-alert.json` immediately, and lowered trigger refresh throttling from `90s` to `55s` to align with `PostInvocation`'s `60s` interval.

### Docs & Tests

- **Refreshed bilingual README screenshots & expanded isolated tests**: regenerated all 6 English and Chinese `930px` screenshots; added `sidecars/switcher/test/in-place-and-memory.test.mjs` and updated `.github/workflows/ci.yml`, bringing the isolated test suite to **138 tests**.

## [0.7.3] - 2026-12-04

### Security

- **Quota-hook prompt-injection hardening & unified `conversationId` validation** (inspired by security hardening in [@ARC4991](https://github.com/ARC4991)'s [fork](https://github.com/ARC4991/antigravity-account-switcher)):
  - Removed untrusted free-text fields (`label`, `maskedEmail`, `id`, `tierName`, `activeMaskedEmail`) from `PreInvocation` system alerts while preserving bounded numeric backup quota hints (`weekly` / `5h` remaining and local snapshot / estimated reset note).
  - Hardened `scripts/quota-hook.mjs` with null-prototype conversation state maps (`Object.create(null)`), strict numeric range clamping (`0–100%` for quotas, `1–65%` for thresholds), and `JSON.stringify`-escaped `conversationId` interpolation with fail-safe manual-switch fallback when the ID is missing or invalid.
  - Unified `isValidConversationId()` across `vault.mjs`, `mcp-server.mjs`, `switcher-worker.mjs`, and `quota-hook.mjs` (`/^[A-Za-z0-9_.:-]{4,128}$/`, rejecting `..` traversal and `Object.prototype` keys).

### Added

- **Strictly manual GitHub Release updater & credential-preserving restart** (`sidecars/switcher/updater.mjs`, `main.mjs`, `vault.mjs`, `switcher-worker.mjs`, `public/`):
  - Adds a compact **`Plugin Update`** row at the bottom of **Advanced Settings** (`Check for Updates` → `Update Now` → `Restart App`), with **zero background network requests** — outbound HTTPS runs only on explicit user click.
  - Checks `HEAD /releases/latest` (`redirect: 'manual'`) to avoid GitHub REST API rate limits; caches the running `pluginVersion` at Sidecar startup so the displayed current version stays accurate until restart.
  - Supports both clean `.git` installs (`git status --porcelain` guard + `git fetch --tags` + fast-forward merge / detached tag checkout) and archive installs using a **zero-dependency pure-Node `gunzipSync` + USTAR/PAX tar parser** (rejects symlinks/hardlinks before touching disk, enforces `https:` allowlisted redirects to `github.com` / `codeload.github.com`, aborts oversize streams incrementally, verifies `plugin.json` name/version, and atomically replaces files with `plugin.json` written last).
  - Adds `mode: 'restart'` (`POST /api/app/restart`) with `relaunchPauseMs: 0`, reusing the confirmation modal and `ACTIVE_WORK_RUNNING` guard without modifying active credentials.
- **Auto-resume deduplication for Antigravity 2.38.0+ native restart-resume**: before sending the wakeup message via `agentapi send-message`, `resumeConversationAfterRelaunch` probes `GetAllCascadeTrajectories` on the newly discovered hub and skips duplicate wakeups (`AUTO_RESUME_SKIPPED_ALREADY_RUNNING`) if the conversation is already `RUNNING` or `BUSY` (failing open if the probe errors).

### Changed & Tests

- **Refreshed bilingual README screenshots**: regenerated all 6 English & Chinese screenshots to reflect the flat hairline account list, inline Gemini quota badges, deduplicated `Switch by Quota` modal, and the new `Plugin Update` row in Advanced Settings.
- **Expanded isolated test suite & CI**: added `sidecars/switcher/test/updater-and-resume.test.mjs` and updated `.github/workflows/ci.yml` to run all **102 tests** across Ubuntu, Windows, and macOS (Node 20 & Node 24, including `--use-env-proxy`).

## [0.7.2] - 2026-11-30

### Changed

- **Flatter account list & cleaner typography**: removed nested card borders and heavy active-row tinting in favor of hairline-divided rows inside a single surface, highlighting the active account via a soft-glow green dot and `Active` pill; consolidated body text into a 3-step scale with `tabular-nums`, kept strict `font-weight: 400`, and added clean ellipsis truncation for narrow-pane titles.
- **Inline Gemini quota summary**: after inspecting an account's usage, displays compact weekly and 5h quota badges with status dots right on the `View Usage` bar (zero extra background requests; locally projected resets clearly marked as `~100%`), preserved even in narrow sidebars for quick side-by-side comparison.
- **Deduplicated `Switch by Quota` confirmation modal**: keeps target account and restart notice in the message body while displaying the quota summary separately in a subtle neutral card, backed by new UI regression tests (90/90 passing).

## [0.7.1] - 2026-11-28

### Changed

- **Clearer button copy (`Switch by Quota` / `按余量切换`)**: renamed the top quota-ranking switch button and confirmation modal title from `Smart Switch` / `智能切换` to **`Switch by Quota`** / **`按余量切换`** to state its local quota-selection behavior plainly, and updated the bilingual README screenshots to match.

## [0.7.0] - 2026-11-28

Major local-security upgrade: transitions the encrypted vault from a plaintext on-disk `vault.key` file to **OS Keyring envelope encryption** (`sidecars/switcher/key-store.mjs`), with verified zero-data-loss automatic migration, stdin-only secret handling, and safe fallback across all platforms.

### Security & Storage Architecture

- **OS Keyring envelope encryption** (`sidecars/switcher/key-store.mjs`): keeps `vault.enc.json`, `last-token.enc.json`, and single-use `jobs/*.enc.json` as AES-256-GCM ciphertexts on disk while moving the 256-bit (64-char hex) master key into the operating system's native secret store (`antigravity-account-switcher:vault-key`). Storing the 64-byte master key instead of full OAuth tokens avoids Windows Credential Manager's 2.5 KB per-entry limit and keeps all existing encrypted files 100% backwards-compatible.
- **Zero-dependency cross-platform backends with `stdin`-only secret passing**:
  - **Windows (`win32`)**: reads/writes Generic Credential `antigravity-account-switcher:vault-key` via Python `ctypes` calling `advapi32.dll` (`CredReadW` / `CredWriteW`) first (avoiding PowerShell & AMSI), with plain non-hidden `pwsh` / `powershell.exe` fallback (never `-WindowStyle Hidden` or `-EncodedCommand`).
  - **macOS (`darwin`)**: uses `/usr/bin/security` (`find-generic-password` / `security -i` stdin write) with a guard against accidentally hex-decoding 64-char hex keys.
  - **Linux & WSL2 (`linux` / `wsl`)**: uses `secret-tool` when `DBUS_SESSION_BUS_ADDRESS` is available; default WSL2 and headless Linux cleanly fall back to `0600` `vault.key` file storage.
  - Every backend passes secrets strictly over **`stdin`**, never in CLI arguments (`argv`), and caches the resolved key in process memory (at most one keyring read per process lifetime).
- **Verified automatic migration & safe conflict/failure handling**:
  - Upgrading users are migrated automatically on first vault load: the switcher writes the existing `vault.key` to the OS Keyring, **reads it back to verify byte-for-byte equality**, and only then overwrites the legacy file with zeros (`fsync`) before unlinking it (logging `VAULT_KEY_MIGRATED <backend>` with zero secret exposure).
  - If writing or read-back verification fails (e.g. strict AV/EDR or missing backend), the original `vault.key` is left completely untouched and the switcher falls back to `0600` file storage with zero data loss.
  - If a legacy `vault.key` and a keyring entry ever disagree, the switcher never deletes the file blindly — it tests decryption against `vault.enc.json` to keep the working key, and cleans up any interrupted zeroed tombstone automatically.
  - Set `SWITCHER_KEY_STORE=file` to opt out of OS Keyring storage explicitly; detached switch workers automatically inherit the resolved storage mode (`platform.mjs`, `switcher-worker.mjs`).
- **Transparent threat-model boundary & easy inspection**: moving the master key into the OS Keyring protects against directory exfiltration, accidental cloud sync, and cross-user reads; as with all passwordless desktop keyrings, it still cannot defend against malware already running with full same-user permissions. On Windows you can verify the stored entry via **Control Panel → Credential Manager → Windows Credentials → Generic Credentials → `antigravity-account-switcher:vault-key`** (or CLI `cmdkey /list:antigravity-account-switcher:vault-key`, metadata only); on macOS, check **Keychain Access → login → `antigravity-account-switcher`**.

### UI, Tests & Maintenance

- **Footer storage indicator**: `/api/state` exposes only a sanitized `vaultKeySource` (`'keyring'` or `'file'`), updating the sidebar footer to display `OS Keyring + AES-256-GCM encrypted` when backed by the OS Keyring.
- **Expanded isolated test suite**: added 26 new unit and integration tests covering all OS backends, stdin-only writes, verified migration, rollback on failure, conflict handling, in-process caching, detached-worker inheritance, and footer rendering (**89 passing tests** in both standard and `--use-env-proxy` modes).
- **CI actions upgraded**: updated `.github/workflows/ci.yml` to `actions/checkout@v5` and `actions/setup-node@v5`.

## [0.6.1] - 2026-11-28

### Changed

- **Aligned unsaved-account banner & text inputs with active-card styling**: updated `.unsaved-banner` from the legacy dashed amber box to the same solid blue highlight style used for the active account card (`10px` radius, soft primary tint and border), and refined text inputs with clean card-surface backgrounds, `8px` corners, and soft focus rings.

## [0.6.0] - 2026-11-28

Adds Antigravity-style floating **View Usage** popovers and one-click **Smart Switch** powered purely by local quota snapshots.

### Added

- **One-click `Smart Switch`** (`POST /api/accounts/best`): added a **`Smart Switch`** button next to `+ Add Account` that ranks backup accounts locally from saved quota snapshots and reset-time projection (falling back to the least-recently-used unsnapshotted account, zero remote requests / zero LS RPCs) and previews the recommendation in the native `<dialog>` confirmation modal (`63` passing tests).

### Changed

- **Antigravity-style floating `View Usage` popover**: replaced the inline expanding usage drawer with a compact full-width `View Usage` trigger bar (using the official Material Symbols `speed` gauge icon) and a native Top-Layer anchored popover (`popover="hint"` + `interestfor` + CSS Anchor Positioning) with borderless metric rows, circular quota rings, zero layout shift, and in-place refresh without dismissing the open card.
- **Cleaner flat card surfaces**: removed the nested fill tint on inactive account cards (`background: transparent`) so regular cards sit cleanly on the enclosing card surface like Antigravity's native Settings cards while keeping the active account highlight.

## [0.5.0] - 2026-11-28

UI/UX visual polish aligned with Antigravity Desktop's native design language, paired with modern web platform upgrades following `googlechrome/modern-web-guidance`.

### UI & UX

- **Aligned with Antigravity Desktop design language**: replaced segmented controls with native-style sliding toggle switches, adopted outlined pill buttons for `+ Add Account` and `Switch`, matched the host's active-card tint and `#2f75c3` primary accent, removed heavy bold weights across the panel, and bundled the official offline **Google Sans** Latin subset (`OFL-1.1`, 36 KB) at a `14px` base size.
- **Compact usage tiles & zero-shift overlays**: redesigned the `View usage` drawer into responsive 2-column metric tiles on wider panes, upgraded switch/remove/add-account/active-work confirmations to a lightweight native `<dialog>` modal (`0px` layout shift), and narrowed top status pills to appear only for rate-limit cooldowns, switch/restart transitions, and errors.

### Modern Web Platform (`modern-web-guidance`)

- Replaced manual `ⓘ` tooltip positioning hacks with native Popover API (`popover="hint"`), `interestfor`, and CSS Anchor Positioning (`position-area` / `position-try-fallbacks`) for hoverable, `Esc`-dismissible, overflow-safe hints.
- Adopted CSS Container Queries (`container-type: inline-size`), `<meta name="color-scheme" content="light dark">` + `light-dark()` tokens, zero-JS native transitions (`interpolate-size: allow-keywords`, `::details-content`, `@starting-style`), branded `appearance: base-select` threshold picker with custom thin chevron and checkmark, `prefers-contrast: more` scrollbar cleanup, and semantic `<main>` / `<ul>` / `role="alert"` / `event.source` hardening (`60` passing tests).

## [0.4.1] - 2026-11-27

### Security

- Removed the agent-supplied `resumeMessage` parameter from MCP `switch_account` and locked post-restart auto-resume to a fixed benign wakeup message, closing the indirect prompt-injection persistence vector across account switches.
- Documented the local single-user `vault.key` threat-model boundary explicitly in **Security Architecture**.

## [0.4.0] - 2026-11-27

Low-risk, local-first architecture overhaul: eliminates all outbound remote Google API requests, runtime binary OAuth extraction, and idle background polling while tightening Agent permission boundaries and refining the Advanced Settings UI.

### Added

- **Local quota snapshots & reset-time projection** (`sidecars/switcher/quota-snapshots.mjs`, `quota-snapshots.json`): only the active account queries local `language_server` RPC (`RetrieveUserQuotaSummary`), with automatic best-effort final snapshot capture before switching. Inactive accounts render locally with `Est. reset` / `Est. 100%` projection and a >24h staleness hint — zero remote requests.
- **Event-driven quota monitoring**: `PostInvocation` hook (`hooks.json`, `scripts/quota-hook.mjs`) writes a throttled trigger file (`quota-refresh-trigger.json`) watched by the Sidecar via `fs.watch`, removing idle heartbeat polling while keeping hooks non-blocking.
- **Dynamic thresholds & natural relaunch pause**: per-session jittered soft wrap-up and hard floor bounds (`dynamicThresholdEnabled`, default on) plus a random `3–8s` pause before desktop relaunch (`naturalPauseEnabled`, default on).
- **Opt-in onboarding skip toggle**: `skipOnboardingPrompt` (**default OFF**) in **Advanced Settings** lets users explicitly choose whether to update local onboarding state on switch.
- **Dedicated settings rate-limit countdown**: `/api/settings/update` uses a dedicated `25 req/min` limiter returning `Retry-After` and `retryAfterSec`, displayed as a gentle amber cooldown notice in the sidebar.
- **Expanded test suite**: 59 isolated unit and integration tests passing in both standard and `--use-env-proxy` modes across 6-matrix CI.

### Changed

- **Hard MCP permission gate (`Agent Autonomous Switch`, default OFF)**: renamed from `Agent Auto-Switch` and enforced fail-closed at the MCP server layer (`AGENT_SWITCH_DISABLED` when off, keeping the Agent strictly read-only). **Auto-Resume After Switch** is now coupled to this gate and automatically disabled and greyed out whenever autonomous switching is off.
- **Official native sign-in as the sole add-account flow**: `+ Add Account` backs up the active account, restarts Antigravity signed out for official Google sign-in, and saves the new session via `Save Account`.
- **MCP server (`0.4.0`) & level-aware `PreInvocation` hook**: `get_quota` and `switch_account` (`pickBest: true`) now rely on local snapshots and reset projection (with least-recently-used unsnapshotted fallback); `PreInvocation` distinguishes `soft` wrap-up alerts from `hard` switch alerts with per-level conversation deduplication.
- **Redesigned Advanced Settings UI**: concise setting titles, subtle hover-only `ⓘ` tooltips with unified `Low risk:` / `Medium risk:` labels, right-aligned instant `Off / On` segmented controls (optimistic per-row updates with zero panel flicker), and **Alert Threshold** placed at the bottom.

### Fixed

- **Native Windows Save Account & pre-switch backup**: panel loads remain zero-subprocess while showing **Save Account** whenever the local `language_server` reports an unsaved active account. Saving or backing up reads `gemini:antigravity` from Windows Credential Manager on demand via Python `ctypes` (`CredReadW`), falling back to plain `pwsh` / `powershell.exe` without `-WindowStyle Hidden` or `-EncodedCommand`, and aborts safely before restart if reading is blocked.

### Removed

- Removed all direct remote `v1internal:loadCodeAssist` / `v1internal:retrieveUserQuotaSummary` calls and custom `antigravity/hub/<ver>` User-Agent headers (`cloudcode.mjs`).
- Removed runtime binary OAuth client extraction (`binary-oauth.mjs`) and self-hosted browser PKCE OAuth (`oauth.mjs`, `/api/oauth/*`, `/api/accounts/sync-tiers`).
- Removed the 60-second background `setInterval` quota polling loop.

## [0.3.0] - 2026-11-25

### Added

- Bundled zero-dependency stdio MCP server (`mcp_config.json`, `scripts/mcp-server.mjs`) exposing `get_switcher_status`, `list_accounts`, `get_quota`, and `switch_account`, plus the `/switch-account` skill (`skills/switch-account/SKILL.md`).
- Background Gemini **Weekly** and **5-Hour** quota monitoring (`sidecars/switcher/quota-guard.mjs`, 60s Sidecar poll) paired with a short-lived `PreInvocation` hook (`hooks.json`, `scripts/quota-hook.mjs`) that alerts the running agent loop when either bucket hits the threshold (default `10%`), with per-conversation deduplication, zero resident RAM, and automatic Windows fallback to `%APPDATA%\Antigravity\bin\agy-node.cmd` when `node` is not on `PATH`.
- Collapsible **Agent Auto-Switch & Quota Alert** panel in the sidebar (`10%–50%` dropdown threshold, Weekly/5h toggles, opt-in auto-switch when no other tasks are busy, and opt-in post-restart auto-resume).
- Graceful turn-idle waiting (`waitForConversationIdleBeforeStop`) before shutdown plus a 3s post-Hub MCP readiness buffer (`AUTO_RESUME_WAIT_MCP`) before sending `agentapi send-message` on auto-resume.
- Automatic `app_storage.json` onboarding sync (`agy.onboarding.lastLoginUsername` / `agy.onboarding.lastLoginIsGcpTos`) after shutdown to skip repeated `One last thing before getting started...` modals when switching accounts (only when prior acceptance already exists).
- Unified data directory discovery across Sidecar, MCP server, and Hook (preferring existing `sidecar_data/.../switcher/data` before falling back to `PLUGIN_DATA` / `plugin_data`).
- Demo GIF (`assets/demo.gif`) in READMEs and 11 isolated MCP/Hook/guard/onboarding tests (`sidecars/switcher/test/mcp-and-hook.test.mjs`, 42 tests total across 6-matrix CI).

### Changed & Fixed

- Pre-switch active-work guard (`active-work.mjs`) supports excluding the caller's `conversationId` and ignores `scripts/mcp-server.mjs` and `scripts/quota-hook.mjs` infrastructure processes.
- Sidebar settings save notices auto-dismiss after `2.5s` with bilingual copy, and settings labels were simplified.
- `scripts/quota-hook.mjs` uses async `stdin` streaming for reliable Windows pipe handling.

## [0.2.0] - 2026-11-20

Initial open-source release.

### Added

- Cross-platform auxiliary-pane Sidecar plugin (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) for Google Antigravity 2.0 across Windows native (`win32`), WSL2 + Windows host (`wsl`), Linux desktop (`linux`), and macOS (`darwin`) with zero external npm dependencies (`Node.js >= 18`).
- No-logout browser OAuth account addition (`+ Add Account`) with runtime ELF64, PE64, and Mach-O 64-bit / Universal Fat binary OAuth client extraction and PKCE S256 loopback callback.
- Subscription tier sync (`v1internal:loadCodeAssist`) and per-account collapsible `View usage` quota rings (`RetrieveUserQuotaSummary` local LS fast path + remote Cloud Code fallback).
- Dual-mode HTTP proxy support (native `https.Agent({ proxyEnv })` on Node >= 24.5 / >= 22.21 and built-in `ProxyConnectAgent` fallback on Node 18/20/early 22).
- AES-256-GCM encrypted local vault, pre-switch active-token backup, detached switch worker (`--detach-worker` on native Windows / `systemd-run --user --scope` on Linux & WSL2), `Keep In Menu Bar` adaptive shutdown/relaunch, OS Keyring / `cmdkey.exe` handoff, and pre-switch active-work guard.
- Host dark/light adaptive bilingual (`中 / EN`) UI with strict CSP and zero `innerHTML`/inline scripts, plus 31 isolated unit/integration tests and 6-matrix GitHub Actions CI.

### Fixed

- Fixed macOS `runInBackground` default test assertion and canonical positive DER certificate serial generation in CI (`a9e3bd3`).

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
