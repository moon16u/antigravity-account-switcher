import { readFileSync, realpathSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { callLsRpc, detectActiveWork } from './active-work.mjs';
import { createMemoryMonitor, shouldForceFullRestartForMemory } from './memory-monitor.mjs';
import { createQuotaService, deleteQuotaSnapshot, normalizeQuotaSummary } from './quota-snapshots.mjs';
import { resolveWindowsDirs, spawnDetachedWorker } from './platform.mjs';
import { applyPluginUpdate, checkForPluginUpdate, getCurrentPluginVersion } from './updater.mjs';
import {
  computeNaturalPauseMs,
  computeSessionThresholds,
  evaluateQuotaAlert,
  isInPlaceSwitchFeatureEnabled,
  loadGuardSettings,
  pickBestBackupAccount,
  readQuotaAlertSnapshot,
  readQuotaRefreshTrigger,
  saveGuardSettings,
  writeQuotaAlertSnapshot,
} from './quota-guard.mjs';
import {
  acquireSwitchLock,
  appendSwitchLog,
  captureCurrentAccount,
  clearLastSwitchResult,
  ensureSecureDir,
  getVaultKeySource,
  isSwitchLockActive,
  listPublicAccounts,
  loadVault,
  maskEmail,
  normalizeEmail,
  prepareSwitchJob,
  readActiveTokenAsync,
  readLastSwitchResult,
  readRecentLogs,
  releaseSwitchLock,
  removeAccount,
  renameAccount,
  resolvePaths,
  sanitizeActiveState,
  SWITCH_JOB_LOCK_TTL_MS,
  syncActiveAccountTier,
} from './vault.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const WORKER_SCRIPT = join(__dirname, 'switcher-worker.mjs');
const PLUGIN_ROOT = join(__dirname, '..', '..');

// TODO(security): X-Frame-Options: DENY and frame-ancestors 'self' are intentionally omitted because Antigravity 2.0 hosts the sidecar web UI inside a cross-origin plugin:// auxiliary pane iframe; CSP restricts scripts, styles, objects, forms, and base-uri strictly.
export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

const ERROR_MESSAGES = Object.freeze({
  INVALID_CREDENTIAL: '凭证格式无效，请提供包含 refresh_token 的 Antigravity OAuth JSON。',
  INVALID_AUTH_METHOD: '仅支持个人版（consumer）OAuth 凭证。',
  MISSING_ACCOUNT_EMAIL: '未能识别该凭证所属邮箱，请重试。',
  NO_ACTIVE_CREDENTIAL: '当前未检测到有效的本机登录凭证。',
  WINDOWS_KEYRING_READ_BLOCKED: '未能读取 Windows 凭据管理器中的当前登录态（可能被安全软件拦截），请放行读取或安装 Python 后重试。',
  INVALID_ACCOUNT_ID: '账号标识无效。',
  ACCOUNT_NOT_FOUND: '未找到对应的已保存账号，请刷新列表。',
  UNSAFE_FILE_TYPE: '检测到不安全的符号链接或非常规文件，已拒绝操作。',
  UNSAFE_DIR_TYPE: '检测到不安全的符号链接目录，已拒绝操作。',
  PATH_OUTSIDE_BOUNDARY: '路径越界，已拒绝操作。',
  INVALID_ENCRYPTED_ENVELOPE: '密钥库格式校验失败，请检查数据目录完整性。',
  VAULT_DECRYPT_FAILED: '无法解密本地账号库（系统凭据库主密钥可能因换机或重装系统而不匹配）。请删除旧的 vault.enc.json 后通过官方登录重新保存账号。',
  CORRUPT_VAULT: '密钥库已损坏或无法解密。',
  INVALID_KEY_FILE: '密钥文件损坏，无法解锁账号库。',
  UPDATE_CHECK_NETWORK_ERROR: '连接 GitHub 检查更新失败，请检查网络或代理设置后重试。',
  UPDATE_NO_RELEASE_FOUND: '仓库尚未发布正式 Release 版本。',
  UPDATE_RELEASE_PARSE_ERROR: '无法解析 GitHub 最新版本信息，请稍后重试。',
  UPDATE_DIR_NOT_WRITABLE: '当前插件目录没有写入权限，无法直接更新。',
  UPDATE_DIRTY_WORKTREE: '检测到插件目录存在未提交的本地修改，已中止更新以避免覆盖。',
  UPDATE_GIT_FF_FAILED: '当前 Git 分支无法快进合并到最新 Release，请手动更新。',
  UPDATE_DOWNLOAD_FAILED: '下载最新版本压缩包失败，请检查网络后重试。',
  UPDATE_ARCHIVE_INVALID: '下载的更新包格式无效或超出大小限制。',
  UPDATE_ARCHIVE_UNSAFE_PATH: '更新包包含不安全路径，已拒绝解压。',
  UPDATE_ARCHIVE_UNSAFE_SYMLINK: '更新包包含符号链接，已拒绝应用。',
  UPDATE_MANIFEST_MISMATCH: '更新包清单校验不匹配，已中止更新。',
  UPDATE_INVALID_TAG: '目标版本标签格式无效。',
  UPDATE_FETCH_UNAVAILABLE: '当前运行环境不支持网络请求，无法检查更新。',
  INVALID_LOCAL_VERSION: '本地插件清单版本号格式无效，无法检查更新。',
  UPDATE_GIT_STATUS_FAILED: '检查本地 Git 仓库状态失败，请确认 Git 可用后重试。',
  UPDATE_GIT_FETCH_FAILED: '拉取远程 Git Release 标签失败，请检查网络或代理设置后重试。',
  UPDATE_GIT_CHECKOUT_FAILED: '切换到目标 Git Release 标签失败，请手动更新。',
  INVALID_RELAUNCH_ARGS: '附加启动参数格式无效：需以 - 开头、不能包含 // 开头参数、引号完整、不含换行或控制字符，且不超过 32 项 / 512 字符。',
});

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
    const fallback = join(appData, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
    return await import(pathToFileURL(fallback).href);
  }
}

function createRateLimiter(maxRequests, windowMs) {
  const hits = [];
  return function check() {
    const now = Date.now();
    while (hits.length > 0 && now - hits[0] >= windowMs) {
      hits.shift();
    }
    if (hits.length >= maxRequests) {
      const retryMs = Math.max(1000, (hits[0] ?? now) + windowMs - now);
      const retryAfterSec = Math.max(1, Math.ceil(retryMs / 1000));
      return { allowed: false, retryAfterSec };
    }
    hits.push(now);
    return { allowed: true, retryAfterSec: 0 };
  };
}

export async function fetchLsUserStatus(env = process.env, callLsRpcFn = callLsRpc) {
  const parsed = await callLsRpcFn(env, 'GetUserStatus', { timeoutMs: 2000 });
  if (!parsed) {
    return { lsConnected: false, email: '', tierName: '' };
  }
  const us = parsed?.userStatus;
  const email = normalizeEmail(us?.email);
  const tierName = typeof us?.userTier?.name === 'string' ? us.userTier.name : '';
  return { lsConnected: true, email, tierName };
}

export async function createApp(options = {}) {
  const { SidecarApp, Response } = options.sidecarSdk || (await loadSidecarSdk());
  const env = { ...process.env, ...(options.env || {}) };
  if (options.uiToken !== undefined) {
    env.ANTIGRAVITY_SIDECAR_UI_TOKEN = options.uiToken;
  }
  if (options.port !== undefined) {
    env.ANTIGRAVITY_SIDECAR_WEB_PORT = String(options.port);
  }
  if (options.lsAddress !== undefined) {
    env.ANTIGRAVITY_LS_ADDRESS = options.lsAddress;
  }
  if (options.csrfToken !== undefined) {
    env.ANTIGRAVITY_CSRF_TOKEN = options.csrfToken;
  }

  const prevUiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const prevPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  let app;
  try {
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = env.ANTIGRAVITY_SIDECAR_WEB_PORT || '';
    process.env.ANTIGRAVITY_LS_ADDRESS = env.ANTIGRAVITY_LS_ADDRESS || '';
    process.env.ANTIGRAVITY_CSRF_TOKEN = env.ANTIGRAVITY_CSRF_TOKEN || '';
    app = new SidecarApp();
  } finally {
    if (prevUiToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevUiToken;
    if (prevPort === undefined) delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
    else process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = prevPort;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
  }

  const uiToken = String(env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
  const paths = resolvePaths(env, options.pathOverrides);
  const tokenStoreOpts = options.tokenStoreOpts;
  const callLsRpcFn = options.callLsRpc || callLsRpc;
  const quotaService = options.quotaService || createQuotaService({ paths, env, callLsRpcFn });
  const inPlaceFeatureEnabled = isInPlaceSwitchFeatureEnabled(env, options);
  const toEffectiveSettings = (settings) => (
    inPlaceFeatureEnabled ? settings : { ...settings, inPlaceSwitchEnabled: false }
  );
  const memoryMonitor = options.memoryMonitor || createMemoryMonitor({ env, measureFn: options.measureMemoryFn });
  const getUserStatus = options.getUserStatus || (() => fetchLsUserStatus(env, callLsRpcFn));
  let stateIdentity = null;
  const checkActiveWork = options.detectActiveWork || (() => detectActiveWork(env));
  const spawnWorker =
    options.spawnWorker ||
    ((jobPath, dataDir, workerEnv) =>
      spawnDetachedWorker(WORKER_SCRIPT, jobPath, workerEnv, undefined, {
        dataDir,
        useVaultKeyring: paths.useVaultKeyring,
        useTokenKeyring: paths.useTokenKeyring,
      }));
  const readLimit = createRateLimiter(options.readLimit ?? 60, 60_000);
  const writeLimit = createRateLimiter(options.writeLimit ?? 10, 60_000);
  const settingsLimit = createRateLimiter(options.settingsLimit ?? 25, 60_000);
  const updateLimit = createRateLimiter(options.updateLimit ?? 10, 60_000);
  const pluginRoot = options.pluginRoot || PLUGIN_ROOT;
  const runningPluginVersion = (() => {
    try {
      return getCurrentPluginVersion(pluginRoot);
    } catch {
      return '';
    }
  })();
  const checkUpdateFn = options.checkUpdateFn || (() => checkForPluginUpdate({ pluginRoot }));
  const applyUpdateFn = options.applyUpdateFn || ((targetTag) => applyPluginUpdate({ pluginRoot, targetTag }));
  let updateInProgress = false;
  const usageLimit = createRateLimiter(options.usageLimit ?? options.remoteLimit ?? 30, 60_000);
  const minTriggerIntervalMs = options.triggerMinIntervalMs ?? 55_000;
  const sessionThresholdState = { key: '', thresholds: null };
  let pendingRefresh = Promise.resolve();
  let triggerWatcher = null;
  let triggerDebounce = null;

  function jsonResponse(payload, status = 200, headers = {}) {
    return new Response(JSON.stringify(payload), {
      status,
      contentType: 'application/json; charset=utf-8',
      headers: { ...SECURITY_HEADERS, ...headers },
    });
  }

  function assetResponse(fileName, contentType, encoding = 'utf8') {
    const filePath = join(PUBLIC_DIR, fileName);
    const body = encoding ? readFileSync(filePath, encoding) : readFileSync(filePath);
    return new Response(body, {
      status: 200,
      contentType,
      headers: SECURITY_HEADERS,
    });
  }

  function mapError(err) {
    const code = err?.message || 'UNKNOWN';
    if (Object.hasOwn(ERROR_MESSAGES, code)) {
      return { status: 400, error: ERROR_MESSAGES[code] };
    }
    console.error('[switcher] internal error');
    return { status: 500, error: '操作失败，请检查本地日志或稍后重试。' };
  }

  function requireSecurityGate(limiter, { scope = 'default' } = {}) {
    if (!uiToken) {
      return jsonResponse({ error: '未检测到安全访问令牌，操作已拒绝。' }, 403);
    }
    const { allowed, retryAfterSec } = limiter();
    if (!allowed) {
      return jsonResponse({
        code: 'RATE_LIMITED',
        retryAfterSec,
        error: scope === 'settings'
          ? `高级设置保护中，请 ${retryAfterSec} 秒后再试。`
          : `请求过于频繁，请 ${retryAfterSec} 秒后再试。`,
      }, 429, { 'Retry-After': String(retryAfterSec) });
    }
    return null;
  }

  function formatGbText(mb) {
    const gb = (Math.max(0, Math.round(Number(mb) || 0)) / 1024).toFixed(1);
    return `${gb.endsWith('.0') ? gb.slice(0, -2) : gb} GB`;
  }

  function persistQuotaAlertFromSummary({ settings, lsUser, accounts, activeAccount, summary, activeEmail }) {
    if (!summary?.groups?.length) return readQuotaAlertSnapshot(paths);
    const activeAccountId = activeAccount?.id || '';
    const effectiveDynamic = Boolean(settings.autoSwitchEnabled && settings.dynamicThresholdEnabled);
    const key = JSON.stringify([activeAccountId || activeEmail, settings.thresholdPercent, effectiveDynamic]);
    if (sessionThresholdState.key !== key) {
      sessionThresholdState.key = key;
      sessionThresholdState.thresholds = computeSessionThresholds(settings.thresholdPercent, {
        dynamicEnabled: effectiveDynamic,
      });
    }
    const alert = evaluateQuotaAlert(summary, settings, { sessionThresholds: sessionThresholdState.thresholds });
    let bestCandidate = null;
    if (alert.triggered) {
      const usageById = quotaService.buildProjectedUsageMap(accounts, { activeAccountId, activeUsage: summary });
      bestCandidate = pickBestBackupAccount(accounts, usageById, {
        activeAccountId, activeEmail, thresholdPercent: settings.thresholdPercent,
      });
    }
    return writeQuotaAlertSnapshot(paths, {
      activeAccountId,
      activeMaskedEmail: maskEmail(activeEmail),
      activeTierName: lsUser.tierName || activeAccount?.tierName || '',
      ...alert,
      settings,
      bestCandidate,
    });
  }

  async function buildStatePayload({ revealEmails = false, forceMemoryRefresh = false, updatedSettings } = {}) {
    const settings = updatedSettings ?? toEffectiveSettings(loadGuardSettings(paths));
    const [active, lsUser, memoryUsage] = await Promise.all([
      readActiveTokenAsync(paths, env, tokenStoreOpts),
      getUserStatus(),
      settings.inPlaceSwitchEnabled ? memoryMonitor.sample({ forceRefresh: forceMemoryRefresh }).catch(() => null) : null,
    ]);
    const effectiveActiveEmail = normalizeEmail((lsUser.lsConnected ? lsUser.email : '') || active.email);
    const activeTierName = lsUser.lsConnected ? lsUser.tierName : '';
    const vault = loadVault(paths, env);
    if (lsUser.lsConnected && lsUser.email && activeTierName) {
      try {
        syncActiveAccountTier(paths, { email: lsUser.email, tierName: activeTierName, env, vault });
      } catch {
        // Best-effort tier persistence; do not fail state read
      }
    }
    const accounts = listPublicAccounts(paths, effectiveActiveEmail, { revealEmails, activeTierName, env, vault });
    stateIdentity = {
      tokenEmail: active.email,
      activeId: accounts.find(a => a.isActive)?.id,
      activeEmail: effectiveActiveEmail,
      activeTierName,
    };
    const quotaAlert = updatedSettings
      ? await refreshQuotaAlertSnapshot({ syncSource: 'settings' }, {
          settings, lsUser, activeEmail: effectiveActiveEmail, accounts,
        })
      : readQuotaAlertSnapshot(paths);
    let logs = [];
    try { logs = readRecentLogs(paths, 30); } catch {}
    return {
      ok: true,
      active: sanitizeActiveState(active, lsUser, { revealEmail: revealEmails }),
      accounts,
      vaultKeySource: getVaultKeySource(paths, env),
      logs,
      settings,
      inPlaceSwitchAvailable: inPlaceFeatureEnabled,
      memoryUsage,
      pluginVersion: runningPluginVersion,
      quotaAlert,
      lastSwitchResult: readLastSwitchResult(paths),
      switching: isSwitchLockActive(paths),
    };
  }

  function refreshQuotaAlertSnapshot({ forceRefresh = false, syncSource = 'manual' } = {}, context) {
    pendingRefresh = pendingRefresh.then(async () => {
      const settings = context?.settings ?? loadGuardSettings(paths);
      if (syncSource === 'hook_trigger' && !settings.alertEnabled) return readQuotaAlertSnapshot(paths);
      const lsUser = context?.lsUser ?? await getUserStatus();
      if (!lsUser.lsConnected) return readQuotaAlertSnapshot(paths);
      const activeEmail = context?.activeEmail ?? (
        normalizeEmail(lsUser.email) || (await readActiveTokenAsync(paths, env, tokenStoreOpts)).email
      );
      const accounts = context?.accounts ?? listPublicAccounts(paths, activeEmail, { activeTierName: lsUser.tierName, env });
      const activeAccount = accounts.find((acc) => acc.isActive);
      let summary;
      const activeAccountId = activeAccount?.id || '';
      if (activeAccount) {
        const live = await quotaService.fetchActiveQuota({
          accountId: activeAccountId, tierName: activeAccount.tierName, forceRefresh, syncSource,
        });
        summary = live?.usage;
      } else {
        const raw = await callLsRpcFn(env, 'RetrieveUserQuotaSummary', {
          timeoutMs: 2500, body: forceRefresh ? { forceRefresh: true } : {},
        });
        summary = normalizeQuotaSummary(raw);
      }
      return persistQuotaAlertFromSummary({ settings, lsUser, accounts, activeAccount, summary, activeEmail });
    }).catch(() => {
      console.error('[switcher] quota alert refresh failed');
      return readQuotaAlertSnapshot(paths);
    });
    return pendingRefresh;
  }

  if (options.watchTriggers !== false) {
    try {
      ensureSecureDir(paths.dataDir);
      let lastRequestedAt = readQuotaRefreshTrigger(paths)?.requestedAt || '';
      let lastRefreshMs = -Infinity;
      triggerWatcher = watch(paths.dataDir, { persistent: false }, (_event, filename) => {
        if (filename && filename !== 'quota-refresh-trigger.json') return;
        clearTimeout(triggerDebounce);
        triggerDebounce = setTimeout(() => {
          const requestedAt = readQuotaRefreshTrigger(paths)?.requestedAt;
          if (!requestedAt || requestedAt === lastRequestedAt) return;
          lastRequestedAt = requestedAt;
          const nowMs = Date.now();
          if (nowMs - lastRefreshMs < minTriggerIntervalMs) return;
          lastRefreshMs = nowMs;
          void refreshQuotaAlertSnapshot({ forceRefresh: false, syncSource: 'hook_trigger' });
        }, 200);
        triggerDebounce.unref();
      });
      triggerWatcher.on('error', () => triggerWatcher.close());
    } catch {
      // Manual refresh remains available when the data directory cannot be watched.
    }
  }

  app.page('/', () => assetResponse('index.html', 'text/html; charset=utf-8'));
  app.api('/styles.css', () => assetResponse('styles.css', 'text/css; charset=utf-8'), 'GET');
  app.api('/app.js', () => assetResponse('app.js', 'application/javascript; charset=utf-8'), 'GET');
  app.api('/fonts/GoogleSans-Latin.woff2', () => assetResponse('fonts/GoogleSans-Latin.woff2', 'font/woff2', null), 'GET');

  app.api(
    '/api/state',
    async (data) => {
      const blocked = requireSecurityGate(readLimit);
      if (blocked) return blocked;
      try {
        return jsonResponse(await buildStatePayload({
          revealEmails: Boolean(data?.revealEmails),
          forceMemoryRefresh: Boolean(data?.forceMemoryRefresh),
        }));
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/accounts/capture',
    async (data) => {
      const blocked = requireSecurityGate(writeLimit);
      if (blocked) return blocked;
      try {
        const lsUser = await getUserStatus();
        const saved = captureCurrentAccount(paths, {
          label: typeof data?.label === 'string' ? data.label : '',
          fallbackEmail: lsUser.email,
          tierName: lsUser.lsConnected ? lsUser.tierName : '',
          env,
          tokenStoreOpts,
        });
        if (lsUser.lsConnected) {
          try {
            // The credential file can still belong to the previous LS user.
            const activeEmail = normalizeEmail(lsUser.email) || (await readActiveTokenAsync(paths, env, tokenStoreOpts)).email;
            if (listPublicAccounts(paths, activeEmail, { env }).some((acc) => acc.id === saved.id && acc.isActive)) {
              await quotaService.fetchActiveQuota({
                accountId: saved.id, tierName: lsUser.tierName, syncSource: 'capture', forceRefresh: true,
              });
            }
          } catch {
            // The account has already been saved.
          }
        }
        const state = await buildStatePayload({ revealEmails: Boolean(data?.revealEmails) });
        return jsonResponse({ ...state, message: `已保存当前账号（${saved.maskedEmail}）` });
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/accounts/best',
    async (data) => {
      const blocked = requireSecurityGate(readLimit);
      if (blocked) return blocked;
      try {
        const active = await readActiveTokenAsync(paths, env, tokenStoreOpts);
        // Reuse the panel's last LS identity while the local credential still matches.
        const identity = stateIdentity?.tokenEmail === active.email ? stateIdentity : null;
        const activeEmail = identity?.activeEmail || active.email;
        const revealEmails = Boolean(data?.revealEmails);
        const accounts = listPublicAccounts(paths, activeEmail, { revealEmails, activeTierName: identity?.activeTierName, env });
        const backups = accounts.filter((acc) => !acc.isActive);
        if (!backups.length) {
          return jsonResponse({ ok: false, code: 'NO_BACKUP_ACCOUNT', message: '暂无可切换的备用账号。' });
        }

        const activeAccountId = accounts.find((acc) => acc.isActive)?.id || '';
        const settings = loadGuardSettings(paths);
        const usageById = quotaService.buildProjectedUsageMap(accounts, { activeAccountId });
        const best = pickBestBackupAccount(accounts, usageById, {
          activeAccountId, activeEmail, thresholdPercent: settings.thresholdPercent,
        });
        if (best) {
          const matched = backups.find((acc) => acc.id === best.id);
          return jsonResponse({
            ok: true,
            selectionSource: 'snapshot',
            candidate: { ...best, ...(revealEmails && matched?.email ? { email: matched.email } : {}) },
          });
        }

        // The local projection map only includes accounts that have a stored snapshot.
        const [fallback] = backups.filter((acc) => !usageById.has(acc.id)).sort((a, b) => {
          const aMs = Date.parse(a.lastUsedAt) || 0;
          const bMs = Date.parse(b.lastUsedAt) || 0;
          return aMs - bMs;
        });
        if (fallback) {
          return jsonResponse({
            ok: true,
            selectionSource: 'unsnapshotted-fallback',
            candidate: {
              id: fallback.id,
              label: fallback.label || '',
              maskedEmail: fallback.maskedEmail || '',
              ...(revealEmails && fallback.email ? { email: fallback.email } : {}),
              tierName: fallback.tierName || '',
              estimatedReset: false,
              capturedAt: '',
              source: 'none',
              weeklyPercent: null,
              fiveHourPercent: null,
            },
          });
        }

        return jsonResponse({
          ok: false,
          code: 'NO_HEALTHY_BACKUP_ACCOUNT',
          message: '所有备用账号本地估算均处于低额度，建议手动查看用量后再切换。',
        });
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/accounts/usage',
    async (data) => {
      const blocked = requireSecurityGate(usageLimit);
      if (blocked) return blocked;
      try {
        // A known inactive account can be projected without probing the LS.
        // Recheck identity before attributing a live summary to any account.
        const active = await readActiveTokenAsync(paths, env, tokenStoreOpts);
        const activeId = stateIdentity && stateIdentity.tokenEmail === active.email
          ? stateIdentity.activeId
          : active.email && listPublicAccounts(paths, active.email, { env }).find(a => a.isActive)?.id;
        const lsUser = activeId && activeId === data?.id ? await getUserStatus() : null;
        const effectiveActiveEmail = normalizeEmail((lsUser?.lsConnected ? lsUser.email : '') || active.email);
        const result = await quotaService.getAccountUsage({
          id: data?.id,
          activeEmail: effectiveActiveEmail,
          tierName: lsUser?.tierName,
          lsConnected: Boolean(lsUser?.lsConnected),
          forceRefresh: Boolean(data?.forceRefresh),
        });
        if (result?.source === 'live' && lsUser?.lsConnected && result?.usage?.groups?.length) {
          try {
            const settings = loadGuardSettings(paths);
            const accounts = listPublicAccounts(paths, effectiveActiveEmail, { activeTierName: lsUser.tierName, env });
            const activeAccount = accounts.find((acc) => acc.isActive);
            if (activeAccount && activeAccount.id === data?.id) {
              persistQuotaAlertFromSummary({ settings, lsUser, accounts, activeAccount, summary: result.usage, activeEmail: effectiveActiveEmail });
            }
          } catch {
            // Alert persistence is best-effort.
          }
        }
        return jsonResponse({ ok: true, ...result });
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/accounts/rename',
    async (data) => {
      const blocked = requireSecurityGate(writeLimit);
      if (blocked) return blocked;
      try {
        renameAccount(paths, {
          id: data?.id,
          label: typeof data?.label === 'string' ? data.label : '',
          env,
        });
        const state = await buildStatePayload({ revealEmails: Boolean(data?.revealEmails) });
        return jsonResponse({ ...state, message: '已更新账号别名' });
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/accounts/remove',
    async (data) => {
      const blocked = requireSecurityGate(writeLimit);
      if (blocked) return blocked;
      try {
        removeAccount(paths, { id: data?.id, env });
        quotaService.invalidateCache();
        deleteQuotaSnapshot(paths, data?.id);
        const state = await buildStatePayload({ revealEmails: Boolean(data?.revealEmails) });
        return jsonResponse({ ...state, message: '已从本机密钥库移除该账号' });
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  async function triggerSwitch(mode, accountId, forceValue) {
    const blocked = requireSecurityGate(writeLimit);
    if (blocked) return blocked;
    const force = forceValue === true || forceValue === 'true';
    const conflict = () => jsonResponse({
      code: 'SWITCH_IN_PROGRESS',
      error: mode === 'restart' ? '正在执行重启或切号流程，请等待窗口重启完成。' : '正在执行切号流程，请等待窗口重启完成。',
    }, 409);
    let lockToken;
    let dispatched = false;
    try {
      const lock = acquireSwitchLock(paths, { owner: 'sidecar', ttlMs: SWITCH_JOB_LOCK_TTL_MS });
      if (!lock.ok) return conflict();
      lockToken = lock.token;
      if (!force) {
        const activeWork = await checkActiveWork();
        if (activeWork?.busy) {
          return jsonResponse(
            {
              ok: false,
              code: 'ACTIVE_WORK_RUNNING',
              error:
                mode === 'restart'
                  ? '检测到当前仍有对话或子进程正在运行，已暂停重启，请先结束后重试。'
                  : '检测到当前仍有对话或子进程正在运行，已暂停切换，请先结束后重试。',
              activeWork,
            },
            409
          );
        }
      } else {
        try {
          appendSwitchLog(paths, `FORCE_SWITCH_REQUESTED mode=${mode}`);
        } catch {
          // Ignore audit log error before switch
        }
      }
      const lsUser = await getUserStatus();
      if (lsUser.lsConnected) {
        try {
          const activeEmail = normalizeEmail(lsUser.email) || (await readActiveTokenAsync(paths, env, tokenStoreOpts)).email;
          const activeAccount = listPublicAccounts(paths, activeEmail, { env }).find((acc) => acc.isActive);
          await quotaService.capturePreSwitchSnapshot({ accountId: activeAccount?.id || '', tierName: lsUser.tierName });
        } catch {
          // A failed quota capture must not block switching.
        }
      }
      const settings = toEffectiveSettings(loadGuardSettings(paths));
      let inPlaceSwitch = false;
      let memoryCapReached = false;
      let memSample = null;
      if (mode !== 'restart' && settings.inPlaceSwitchEnabled) {
        memSample = await memoryMonitor.sample({ maxAgeMs: 5_000 }).catch(() => null);
        memoryCapReached = shouldForceFullRestartForMemory(memSample, settings);
        inPlaceSwitch = !memoryCapReached;
        if (memoryCapReached) appendSwitchLog(paths, `MEMORY_CAP_FALLBACK totalMb=${memSample.totalMb} maxMb=${settings.memoryMaxMb}`);
      }
      const winDirs = resolveWindowsDirs(env);
      const jobContext = {
        ...(winDirs.appData ? { appData: winDirs.appData } : {}),
        ...(winDirs.localAppData ? { localAppData: winDirs.localAppData } : {}),
        ...(env.ANTIGRAVITY_SWITCHER_RELAUNCH_EXE
          ? { relaunchExe: String(env.ANTIGRAVITY_SWITCHER_RELAUNCH_EXE).trim() }
          : {}),
        ...(env.ANTIGRAVITY_APP_STORAGE_PATH
          ? { appStoragePath: String(env.ANTIGRAVITY_APP_STORAGE_PATH).trim() }
          : {}),
        ...(env.ANTIGRAVITY_GEMINI_DIR ? { geminiDir: String(env.ANTIGRAVITY_GEMINI_DIR).trim() } : {}),
      };
      const job = prepareSwitchJob(paths, {
        mode,
        inPlaceSwitch,
        memoryMaxMb: settings.memoryMaxMb,
        accountId,
        fallbackEmail: lsUser.email,
        env,
        tokenStoreOpts,
        context: jobContext,
        syncOnboarding: Boolean(settings.skipOnboardingPrompt),
        relaunchPauseMs: mode === 'restart' ? 0 : computeNaturalPauseMs({ enabled: settings.naturalPauseEnabled }),
      });
      await spawnWorker(job.jobPath, paths.dataDir, { ...env, SWITCHER_SWITCH_LOCK_TOKEN: lockToken });
      dispatched = true;
      stateIdentity = null;
      quotaService.invalidateCache();

      let message = '正在重启 Antigravity 以应用插件更新，\n窗口将在数秒后自动重开…';
      if (mode === 'switch') {
        message = inPlaceSwitch
          ? `正在免重启切换到 ${job.targetMaskedEmail}，\n界面将在数秒后自动刷新…`
          : memoryCapReached
            ? `当前内存占用（约 ${formatGbText(memSample.totalMb)}）已达上限，\n正在完整重启应用并切换到 ${job.targetMaskedEmail}…`
            : `正在关闭桌面应用并切换到 ${job.targetMaskedEmail}，\n窗口将在数秒后自动重开…`;
      } else if (mode === 'new-login') {
        message = inPlaceSwitch
          ? '已备份当前账号，正在免重启重置后端以进入官方 Google 登录…'
          : memoryCapReached
            ? `当前内存占用（约 ${formatGbText(memSample.totalMb)}）已达上限，已备份当前账号并正在完整重启以进入官方 Google 登录…`
            : '已备份当前账号，正在重启以进入官方 Google 登录…';
      }
      return jsonResponse({
        ok: true,
        switching: true,
        inPlaceSwitch,
        memoryCapReached,
        targetMaskedEmail: job.targetMaskedEmail,
        message,
      });
    } catch (err) {
      const mapped = mapError(err);
      return jsonResponse({ error: mapped.error }, mapped.status);
    } finally {
      if (!dispatched) releaseSwitchLock(paths, lockToken);
    }
  }

  app.api('/api/accounts/switch', (data) => triggerSwitch('switch', data?.id, data?.force), 'POST');
  app.api('/api/accounts/new-login', (data) => triggerSwitch('new-login', '', data?.force), 'POST');
  app.api('/api/app/restart', (data) => triggerSwitch('restart', '', data?.force), 'POST');

  app.api(
    '/api/switch-result/dismiss',
    async (data) => {
      const blocked = requireSecurityGate(writeLimit);
      if (blocked) return blocked;
      try {
        clearLastSwitchResult(paths);
        const state = await buildStatePayload({ revealEmails: Boolean(data?.revealEmails) });
        return jsonResponse(state);
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/update/check',
    async () => {
      const blocked = requireSecurityGate(updateLimit);
      if (blocked) return blocked;
      try {
        const result = await checkUpdateFn();
        return jsonResponse(result);
      } catch (err) {
        const mapped = mapError(err);
        const safeCode = typeof err?.message === 'string' && Object.hasOwn(ERROR_MESSAGES, err.message) ? err.message : undefined;
        return jsonResponse(safeCode ? { error: mapped.error, code: safeCode } : { error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  app.api(
    '/api/update/apply',
    async (data) => {
      const blocked = requireSecurityGate(writeLimit);
      if (blocked) return blocked;
      if (updateInProgress) {
        return jsonResponse({ error: '正在更新插件，请稍候…' }, 409);
      }
      updateInProgress = true;
      try {
        const targetTag = typeof data?.targetTag === 'string' ? data.targetTag.trim() : '';
        const result = await applyUpdateFn(targetTag);
        try {
          appendSwitchLog(
            paths,
            `PLUGIN_UPDATED from=${result.previousVersion || '-'} to=${result.updatedVersion || '-'} method=${result.installMethod || '-'}`
          );
        } catch {
          // Ignore log write failure after update.
        }
        return jsonResponse(result);
      } catch (err) {
        const mapped = mapError(err);
        const safeCode = typeof err?.message === 'string' && Object.hasOwn(ERROR_MESSAGES, err.message) ? err.message : undefined;
        return jsonResponse(safeCode ? { error: mapped.error, code: safeCode } : { error: mapped.error }, mapped.status);
      } finally {
        updateInProgress = false;
      }
    },
    'POST'
  );

  app.api(
    '/api/settings/update',
    async (data) => {
      const blocked = requireSecurityGate(settingsLimit, { scope: 'settings' });
      if (blocked) return blocked;
      try {
        const patch = data && typeof data === 'object' ? { ...data } : {};
        if (!inPlaceFeatureEnabled) {
          delete patch.inPlaceSwitchEnabled;
          delete patch.memoryMaxMb;
        }
        const nextSettings = toEffectiveSettings(saveGuardSettings(paths, patch));
        if (!nextSettings.inPlaceSwitchEnabled) memoryMonitor.invalidate?.();
        const state = await buildStatePayload({ revealEmails: Boolean(data?.revealEmails), updatedSettings: nextSettings });
        return jsonResponse({
          ...state,
          settings: nextSettings,
          inPlaceSwitchAvailable: inPlaceFeatureEnabled,
          message: '已更新 Agent 守护与切号设置',
        });
      } catch (err) {
        const mapped = mapError(err);
        const safeCode = typeof err?.message === 'string' && Object.hasOwn(ERROR_MESSAGES, err.message) ? err.message : undefined;
        return jsonResponse(safeCode ? { error: mapped.error, code: safeCode } : { error: mapped.error }, mapped.status);
      }
    },
    'POST'
  );

  return {
    app,
    paths,
    refreshQuotaAlert: refreshQuotaAlertSnapshot,
    start: () => app.run(),
    close: async () => {
      triggerWatcher?.close();
      clearTimeout(triggerDebounce);
      await pendingRefresh;
      await app.close();
    },
  };
}

function isEntryScript() {
  if (!process.argv[1]) return false;
  try {
    const resolvedUrl = pathToFileURL(realpathSync(process.argv[1])).href;
    if (process.platform === 'win32') {
      return import.meta.url.toLowerCase() === resolvedUrl.toLowerCase();
    }
    return import.meta.url === resolvedUrl;
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  const srv = await createApp();
  await srv.start();
}
