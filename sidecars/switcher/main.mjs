import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  watch,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { callLsRpc, detectActiveWork } from './active-work.mjs';
import { createMemoryMonitor, shouldForceFullRestartForMemory } from './memory-monitor.mjs';
import { createQuotaService, deleteQuotaSnapshot, hasExpiredQuotaBucket, normalizeQuotaSummary } from './quota-snapshots.mjs';
import { resolveWindowsDirs, spawnDetachedWorker } from './platform.mjs';
import { applyPluginUpdate, checkForPluginUpdate, getCurrentPluginVersion } from './updater.mjs';
import {
  computeNaturalPauseMs,
  computeSessionThresholds,
  evaluateQuotaAlert,
  extractGeminiBuckets,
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
  UUID_RE,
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

function createRateLimiter(maxRequests, windowMs, nowFn = () => performance.now()) {
  const hits = [];
  return function check() {
    const now = nowFn();
    while (hits.length > 0 && (now < hits[0] || now - hits[0] >= windowMs)) {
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
  const nowFn = options.nowFn || (() => Date.now());
  const monotonicNowFn = options.monotonicNowFn || (() => performance.now());
  const sleepIdleForceRefreshMs = options.sleepIdleForceRefreshMs ?? 30 * 60_000;
  const sleepClockDriftMs = options.sleepClockDriftMs ?? 60_000;
  const quotaService = options.quotaService || createQuotaService({
    paths,
    env,
    callLsRpcFn,
    nowFn,
    ...(options.quotaServiceOptions || {}),
  });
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
  const readLimit = createRateLimiter(options.readLimit ?? 60, 60_000, monotonicNowFn);
  const writeLimit = createRateLimiter(options.writeLimit ?? 10, 60_000, monotonicNowFn);
  const settingsLimit = createRateLimiter(options.settingsLimit ?? 25, 60_000, monotonicNowFn);
  const updateLimit = createRateLimiter(options.updateLimit ?? 10, 60_000, monotonicNowFn);
  const eventsLimit = createRateLimiter(options.eventsLimit ?? 120, 60_000, monotonicNowFn);
  const rawQuotaEventDefaultTimeoutMs = Number(options.quotaEventDefaultTimeoutMs ?? 25_000);
  const quotaEventDefaultTimeoutMs = Number.isFinite(rawQuotaEventDefaultTimeoutMs)
    ? Math.min(25_000, Math.max(50, Math.floor(rawQuotaEventDefaultTimeoutMs)))
    : 25_000;
  const rawQuotaEventMaxWaiters = Number(options.quotaEventMaxWaiters ?? 16);
  const quotaEventMaxWaiters = Number.isFinite(rawQuotaEventMaxWaiters)
    ? Math.max(1, Math.floor(rawQuotaEventMaxWaiters))
    : 16;
  const quotaEventEpoch =
    typeof options.quotaEventEpoch === 'string' && options.quotaEventEpoch
      ? options.quotaEventEpoch
      : randomBytes(8).toString('hex');
  const rawWatcherRetryDelayMs = Number(options.watcherRetryDelayMs ?? 1000);
  const watcherRetryDelayMs = Number.isFinite(rawWatcherRetryDelayMs)
    ? Math.max(10, Math.floor(rawWatcherRetryDelayMs))
    : 1000;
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
  const usageLimit = createRateLimiter(options.usageLimit ?? options.remoteLimit ?? 30, 60_000, monotonicNowFn);
  const minTriggerIntervalMs = options.triggerMinIntervalMs ?? 55_000;
  const sessionThresholdState = { key: '', thresholds: null };
  let lastRefreshWallMs = NaN;
  let lastRefreshMonoMs = NaN;
  let pendingWakeForceRefresh = false;
  let lifecycleGeneration = 0;
  let alertCommitSeq = 0;
  let lastCommittedAlertSeq = 0;
  const unsavedCooldownByEmail = new Map();
  const unsavedExpiredRevalidateCooldownMs = options.quotaServiceOptions?.expiredRevalidateCooldownMs ?? 30_000;
  let pendingRefresh = Promise.resolve();
  let triggerWatcher = null;
  let triggerDebounce = null;
  let snapshotDebounce = null;
  let watcherActive = false;
  let watcherRetryTimer = null;
  let quotaEventVersion = 1;
  const quotaEventWaiters = new Set();
  let closed = false;
  let lastSelfSnapshotFingerprint = '';
  let lastObservedSnapshotFingerprint = '';
  const MAX_QUOTA_SNAPSHOT_FINGERPRINT_BYTES = 256 * 1024;

  function readQuotaSnapshotsFingerprint() {
    let fd;
    try {
      const linkStat = lstatSync(paths.quotaSnapshotsPath);
      if (!linkStat.isFile() || linkStat.isSymbolicLink() || linkStat.size > MAX_QUOTA_SNAPSHOT_FINGERPRINT_BYTES) {
        return '';
      }
      fd = openSync(paths.quotaSnapshotsPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_QUOTA_SNAPSHOT_FINGERPRINT_BYTES) return '';
      const bytes = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) return '';
        offset += count;
      }
      return createHash('sha256').update(bytes).digest('hex');
    } catch {
      return '';
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure on best-effort fingerprint reads.
        }
      }
    }
  }

  lastObservedSnapshotFingerprint = readQuotaSnapshotsFingerprint();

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

  function bumpLifecycleGeneration() {
    lifecycleGeneration += 1;
    unsavedCooldownByEmail.clear();
    quotaService.invalidateCache();
  }

  function buildLocalUsageSnapshots(accounts) {
    const usageSnapshots = {};
    for (const [id, snap] of quotaService.buildProjectedUsageMap(accounts, { nowMs: nowFn() })) {
      usageSnapshots[id] = {
        usage: snap.usage,
        source: snap.source,
        capturedAt: snap.capturedAt,
        isStale: snap.isStale,
        estimatedAnyReset: snap.estimatedAnyReset,
        hasSnapshot: true,
      };
    }
    return usageSnapshots;
  }

  function buildQuotaEventPayload(changed) {
    if (!changed) {
      return { ok: true, changed: false, quotaEventEpoch, quotaEventVersion };
    }
    const vault = loadVault(paths, env);
    const accounts = listPublicAccounts(paths, stateIdentity?.activeEmail || '', {
      revealEmails: false,
      activeTierName: stateIdentity?.activeTierName || '',
      env,
      vault,
    });
    return {
      ok: true,
      changed: true,
      quotaEventEpoch,
      quotaEventVersion,
      usageSnapshots: buildLocalUsageSnapshots(accounts),
      quotaAlert: readQuotaAlertSnapshot(paths),
    };
  }

  function notifyQuotaEvent() {
    quotaEventVersion += 1;
    lastSelfSnapshotFingerprint = readQuotaSnapshotsFingerprint();
    const waiters = Array.from(quotaEventWaiters);
    quotaEventWaiters.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      let payload;
      try {
        payload = buildQuotaEventPayload(true);
      } catch {
        payload = { ok: true, changed: true, quotaEventEpoch, quotaEventVersion, usageSnapshots: {}, quotaAlert: null };
      }
      waiter.resolve(payload);
    }
  }

  function syncExternalSnapshotChange() {
    if (closed) return false;
    const fingerprint = readQuotaSnapshotsFingerprint();
    if (!fingerprint) return false;
    if (fingerprint === lastSelfSnapshotFingerprint) return false;
    if (fingerprint === lastObservedSnapshotFingerprint) return false;
    lastObservedSnapshotFingerprint = fingerprint;
    notifyQuotaEvent();
    return true;
  }

  function resolveSessionThresholds(settings, activeAccountId, activeEmail) {
    const effectiveDynamic = Boolean(settings.autoSwitchEnabled && settings.dynamicThresholdEnabled);
    const key = JSON.stringify([activeAccountId || activeEmail, settings.thresholdPercent, effectiveDynamic]);
    if (sessionThresholdState.key !== key) {
      sessionThresholdState.key = key;
      sessionThresholdState.thresholds = computeSessionThresholds(settings.thresholdPercent, {
        dynamicEnabled: effectiveDynamic,
      });
    }
    return sessionThresholdState.thresholds;
  }

  function detectSleepOrClockAnomaly(refWallMs, refMonoMs, nowMs, monoMs) {
    if (!Number.isFinite(refWallMs) || !Number.isFinite(refMonoMs)) {
      return false;
    }
    const wallDelta = nowMs - refWallMs;
    const monoDelta = monoMs - refMonoMs;
    return (
      wallDelta >= sleepIdleForceRefreshMs ||
      (wallDelta - monoDelta) >= sleepClockDriftMs ||
      wallDelta <= -sleepClockDriftMs ||
      nowMs < refWallMs
    );
  }

  function isPostSleepOrLongIdle(nowMs = nowFn(), monoMs = monotonicNowFn()) {
    return pendingWakeForceRefresh || detectSleepOrClockAnomaly(lastRefreshWallMs, lastRefreshMonoMs, nowMs, monoMs);
  }

  function hasExpiredTriggeredBucket(alert, nowMs) {
    const buckets = Array.isArray(alert?.triggeredBuckets) ? alert.triggeredBuckets : [];
    for (const bucketId of buckets) {
      const resetTime =
        bucketId === 'gemini-weekly'
          ? alert.weeklyResetTime
          : bucketId === 'gemini-5h'
            ? alert.fiveHourResetTime
            : '';
      if (typeof resetTime === 'string' && resetTime.trim()) {
        const resetMs = Date.parse(resetTime);
        if (Number.isFinite(resetMs) && resetMs <= nowMs) {
          return true;
        }
      }
    }
    return false;
  }

  function isMalformedConfirmResponse(initialAlert, confirmedSummary) {
    if (!confirmedSummary?.groups?.length) return true;
    const { weeklyBucket, fiveHourBucket } = extractGeminiBuckets(confirmedSummary);
    const triggered = Array.isArray(initialAlert?.triggeredBuckets) ? initialAlert.triggeredBuckets : [];
    for (const bucketId of triggered) {
      const bucket = bucketId === 'gemini-weekly' ? weeklyBucket : bucketId === 'gemini-5h' ? fiveHourBucket : null;
      if (!bucket) return true;
      if (bucket.disabled) continue;
      if (typeof bucket.remainingFraction !== 'number' || !Number.isFinite(bucket.remainingFraction)) {
        return true;
      }
    }
    return false;
  }

  async function requestUnsavedSummary(forceRefresh) {
    try {
      const raw = await callLsRpcFn(env, 'RetrieveUserQuotaSummary', {
        timeoutMs: forceRefresh ? 5000 : 2500,
        body: forceRefresh ? { forceRefresh: true } : {},
      });
      const summary = normalizeQuotaSummary(raw);
      return summary?.groups.length ? summary : null;
    } catch {
      return null;
    }
  }

  async function fetchActiveSummaryForAlert({
    activeAccount,
    activeEmail = '',
    forceRefresh,
    syncSource,
    persistSnapshot = false,
  }) {
    if (activeAccount) {
      if (typeof quotaService.fetchActiveQuotaDetailed === 'function') {
        const res = await quotaService.fetchActiveQuotaDetailed({
          accountId: activeAccount.id,
          tierName: activeAccount.tierName,
          forceRefresh,
          syncSource,
          persistSnapshot,
        });
        return {
          status: res.status,
          summary: res.usage?.groups?.length ? res.usage : null,
          wasForced: Boolean(res.wasForced),
          stillExpired: Boolean(res.stillExpired),
          fromCache: Boolean(res.fromCache),
        };
      }
      const live = await quotaService.fetchActiveQuota({
        accountId: activeAccount.id,
        tierName: activeAccount.tierName,
        forceRefresh,
        syncSource,
        persistSnapshot,
      });
      const summary = live?.usage?.groups?.length ? live.usage : null;
      return {
        status: summary ? 'ok' : 'failed',
        summary,
        wasForced: Boolean(forceRefresh),
        stillExpired: summary ? hasExpiredQuotaBucket(summary, nowFn()) : false,
        fromCache: false,
      };
    }

    const startGen = lifecycleGeneration;
    const emailKey = normalizeEmail(activeEmail);
    const summary = await requestUnsavedSummary(forceRefresh);
    if (startGen !== lifecycleGeneration) {
      return { status: 'invalidated', summary: null, wasForced: Boolean(forceRefresh), stillExpired: false, fromCache: false };
    }
    if (!summary) {
      return { status: 'failed', summary: null, wasForced: Boolean(forceRefresh), stillExpired: false, fromCache: false };
    }
    if (!forceRefresh && hasExpiredQuotaBucket(summary, nowFn())) {
      const revalNow = nowFn();
      const cooldownEntry = emailKey ? unsavedCooldownByEmail.get(emailKey) : null;
      const inCooldown = Boolean(
        cooldownEntry &&
          Number.isFinite(cooldownEntry.at) &&
          revalNow >= cooldownEntry.at &&
          revalNow - cooldownEntry.at < unsavedExpiredRevalidateCooldownMs
      );
      if (inCooldown) {
        return cooldownEntry.ok
          ? { status: 'ok', summary, wasForced: false, stillExpired: true, fromCache: false }
          : { status: 'failed', summary: null, wasForced: false, stillExpired: true, fromCache: false };
      }
      if (emailKey) {
        unsavedCooldownByEmail.set(emailKey, { at: revalNow, ok: false });
      }
      const fresh = await requestUnsavedSummary(true);
      if (startGen !== lifecycleGeneration) {
        return { status: 'invalidated', summary: null, wasForced: true, stillExpired: false, fromCache: false };
      }
      if (!fresh) {
        if (emailKey) unsavedCooldownByEmail.set(emailKey, { at: revalNow, ok: false });
        return { status: 'failed', summary: null, wasForced: true, stillExpired: true, fromCache: false };
      }
      const doneNow = nowFn();
      const stillExpired = hasExpiredQuotaBucket(fresh, doneNow);
      if (emailKey) {
        if (stillExpired) {
          unsavedCooldownByEmail.set(emailKey, { at: doneNow, ok: true });
        } else {
          unsavedCooldownByEmail.delete(emailKey);
        }
      }
      return { status: 'ok', summary: fresh, wasForced: true, stillExpired, fromCache: false };
    }
    const doneNow = nowFn();
    const stillExpired = hasExpiredQuotaBucket(summary, doneNow);
    if (forceRefresh && emailKey) {
      if (stillExpired) {
        unsavedCooldownByEmail.set(emailKey, { at: doneNow, ok: true });
      } else {
        unsavedCooldownByEmail.delete(emailKey);
      }
    }
    return { status: 'ok', summary, wasForced: Boolean(forceRefresh), stillExpired, fromCache: false };
  }

  function persistQuotaAlertFromSummary({
    settings,
    lsUser,
    accounts,
    activeAccount,
    summary,
    activeEmail,
    nowMs = nowFn(),
  }) {
    if (!summary?.groups?.length) return readQuotaAlertSnapshot(paths);
    const activeAccountId = activeAccount?.id || '';
    const sessionThresholds = resolveSessionThresholds(settings, activeAccountId, activeEmail);
    const alert = evaluateQuotaAlert(summary, settings, { sessionThresholds, nowMs });
    let bestCandidate = null;
    if (alert.triggered) {
      const usageById = quotaService.buildProjectedUsageMap(accounts, {
        activeAccountId,
        activeUsage: summary,
        nowMs,
      });
      bestCandidate = pickBestBackupAccount(accounts, usageById, {
        activeAccountId, activeEmail, thresholdPercent: settings.thresholdPercent,
      });
    }
    return writeQuotaAlertSnapshot(paths, {
      updatedAt: new Date(nowMs).toISOString(),
      activeAccountId,
      activeMaskedEmail: maskEmail(activeEmail),
      activeTierName: lsUser.tierName || activeAccount?.tierName || '',
      ...alert,
      settings,
      bestCandidate,
    });
  }

  async function executeConfirmedQuotaRefresh({
    settings,
    lsUser,
    accounts,
    activeAccount,
    activeEmail,
    forceRefresh = false,
    syncSource = 'manual',
    bestEffortAlert = false,
  }) {
    const startGen = lifecycleGeneration;
    const requestStartSeq = ++alertCommitSeq;
    const activeAccountId = activeAccount?.id || '';
    const startWallMs = nowFn();
    const startMonoMs = monotonicNowFn();
    const postSleepOrLongIdle = isPostSleepOrLongIdle(startWallMs, startMonoMs);
    if (postSleepOrLongIdle) {
      pendingWakeForceRefresh = true;
    }
    const effectiveForce = Boolean(forceRefresh || postSleepOrLongIdle);

    const initialFetch = await fetchActiveSummaryForAlert({
      activeAccount,
      activeEmail,
      forceRefresh: effectiveForce,
      syncSource,
      persistSnapshot: false,
    });
    if (
      startGen !== lifecycleGeneration ||
      initialFetch.status === 'invalidated' ||
      initialFetch.status === 'superseded'
    ) {
      return { ok: false, aborted: true, status: initialFetch.status, summary: null, alert: readQuotaAlertSnapshot(paths) };
    }
    if (initialFetch.status !== 'ok' || !initialFetch.summary?.groups?.length) {
      return { ok: false, aborted: false, status: 'failed', summary: null, alert: readQuotaAlertSnapshot(paths) };
    }

    const afterInitialWallMs = nowFn();
    const afterInitialMonoMs = monotonicNowFn();
    const crossedSleepDuringInitial = detectSleepOrClockAnomaly(
      startWallMs,
      startMonoMs,
      afterInitialWallMs,
      afterInitialMonoMs
    );
    if (crossedSleepDuringInitial) {
      pendingWakeForceRefresh = true;
    }

    let summary = initialFetch.summary;
    let wasForced = initialFetch.wasForced;
    let stillExpired = initialFetch.stillExpired || hasExpiredQuotaBucket(summary, afterInitialWallMs);
    let markTrustedRefresh = !stillExpired && !crossedSleepDuringInitial;

    if (!effectiveForce && !wasForced) {
      const sessionThresholds = resolveSessionThresholds(settings, activeAccountId, activeEmail);
      const initialAlert = evaluateQuotaAlert(summary, settings, { sessionThresholds });
      const needsConfirm = initialAlert.triggered || stillExpired || crossedSleepDuringInitial;
      if (needsConfirm) {
        const confirmStartWall = nowFn();
        const confirmStartMono = monotonicNowFn();
        const confirmed = await fetchActiveSummaryForAlert({
          activeAccount,
          activeEmail,
          forceRefresh: true,
          syncSource,
          persistSnapshot: false,
        });
        if (
          startGen !== lifecycleGeneration ||
          confirmed.status === 'invalidated' ||
          confirmed.status === 'superseded'
        ) {
          quotaService.evictSummary?.(summary);
          return { ok: false, aborted: true, status: confirmed.status, summary: null, alert: readQuotaAlertSnapshot(paths) };
        }
        const afterConfirmWall = nowFn();
        const afterConfirmMono = monotonicNowFn();
        const crossedSleepDuringConfirm = detectSleepOrClockAnomaly(
          confirmStartWall,
          confirmStartMono,
          afterConfirmWall,
          afterConfirmMono
        );
        if (crossedSleepDuringConfirm) {
          pendingWakeForceRefresh = true;
        }
        const confirmValid =
          confirmed.status === 'ok' &&
          confirmed.summary?.groups?.length &&
          !isMalformedConfirmResponse(initialAlert, confirmed.summary);
        if (confirmValid && !crossedSleepDuringConfirm) {
          summary = confirmed.summary;
          wasForced = true;
          stillExpired = confirmed.stillExpired || hasExpiredQuotaBucket(summary, afterConfirmWall);
          markTrustedRefresh = !stillExpired;
        } else {
          if (confirmed.summary) {
            quotaService.evictSummary?.(confirmed.summary);
          }
          if (activeAccount && !loadVault(paths, env).accounts.some((acc) => acc.id === activeAccount.id)) {
            quotaService.evictSummary?.(summary);
            return { ok: false, aborted: true, status: 'invalidated', summary: null, alert: readQuotaAlertSnapshot(paths) };
          }
          const failWallMs = nowFn();
          const failMonoMs = monotonicNowFn();
          const highRiskUntrustworthy =
            hasExpiredTriggeredBucket(initialAlert, failWallMs) ||
            hasExpiredQuotaBucket(summary, failWallMs) ||
            postSleepOrLongIdle ||
            crossedSleepDuringInitial ||
            crossedSleepDuringConfirm ||
            isPostSleepOrLongIdle(failWallMs, failMonoMs);
          if (highRiskUntrustworthy) {
            quotaService.evictSummary?.(summary);
            return { ok: false, aborted: false, status: 'failed', summary: null, alert: readQuotaAlertSnapshot(paths) };
          }
          markTrustedRefresh = false;
        }
      }
    } else if (crossedSleepDuringInitial) {
      quotaService.evictSummary?.(summary);
      return { ok: false, aborted: false, status: 'failed', summary: null, alert: readQuotaAlertSnapshot(paths) };
    }

    if (startGen !== lifecycleGeneration || requestStartSeq < lastCommittedAlertSeq) {
      return { ok: false, aborted: true, status: 'superseded', summary: null, alert: readQuotaAlertSnapshot(paths) };
    }
    lastCommittedAlertSeq = requestStartSeq;

    if (activeAccount) {
      quotaService.commitQuotaSnapshot?.({
        accountId: activeAccount.id,
        tierName: activeAccount.tierName || lsUser.tierName || '',
        summary,
        syncSource,
      });
    }

    const commitWallMs = nowFn();
    const commitMonoMs = monotonicNowFn();
    let written = null;
    try {
      written = persistQuotaAlertFromSummary({
        settings,
        lsUser,
        accounts,
        activeAccount,
        summary,
        activeEmail,
        nowMs: commitWallMs,
      });
    } catch (err) {
      if (!bestEffortAlert) throw err;
    }

    const crossedBeforeCommit = detectSleepOrClockAnomaly(startWallMs, startMonoMs, commitWallMs, commitMonoMs);
    if (crossedBeforeCommit) {
      pendingWakeForceRefresh = true;
    } else if (markTrustedRefresh && !stillExpired) {
      if (pendingWakeForceRefresh) {
        if (wasForced) {
          pendingWakeForceRefresh = false;
          lastRefreshWallMs = commitWallMs;
          lastRefreshMonoMs = commitMonoMs;
        }
      } else {
        lastRefreshWallMs = commitWallMs;
        lastRefreshMonoMs = commitMonoMs;
      }
    }

    notifyQuotaEvent();
    return { ok: true, aborted: false, status: 'ok', summary, alert: written };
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
    const usageSnapshots = buildLocalUsageSnapshots(accounts);
    let logs = [];
    try { logs = readRecentLogs(paths, 30); } catch {}
    return {
      ok: true,
      active: sanitizeActiveState(active, lsUser, { revealEmail: revealEmails }),
      accounts,
      usageSnapshots,
      vaultKeySource: getVaultKeySource(paths, env),
      logs,
      settings,
      inPlaceSwitchAvailable: inPlaceFeatureEnabled,
      memoryUsage,
      pluginVersion: runningPluginVersion,
      quotaAlert,
      lastSwitchResult: readLastSwitchResult(paths),
      switching: isSwitchLockActive(paths),
      quotaEventEpoch,
      quotaEventVersion,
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
      const outcome = await executeConfirmedQuotaRefresh({
        settings,
        lsUser,
        accounts,
        activeAccount,
        activeEmail,
        forceRefresh,
        syncSource,
        bestEffortAlert: false,
      });
      return outcome.alert;
    }).catch(() => {
      console.error('[switcher] quota alert refresh failed');
      return readQuotaAlertSnapshot(paths);
    });
    return pendingRefresh;
  }

  function scheduleWatcherRetry() {
    if (closed || watcherRetryTimer !== null) return;
    watcherRetryTimer = setTimeout(() => {
      watcherRetryTimer = null;
      if (!closed && !watcherActive) startDataDirWatcher();
    }, watcherRetryDelayMs);
    watcherRetryTimer.unref?.();
  }

  function startDataDirWatcher() {
    if (closed || watcherActive) return;
    try {
      ensureSecureDir(paths.dataDir);
      let lastRequestedAt = readQuotaRefreshTrigger(paths)?.requestedAt || '';
      let lastTriggerMs = -Infinity;
      const watcher = watch(paths.dataDir, { persistent: false }, (_event, filename) => {
        if (closed) return;
        if (!filename || filename === 'quota-refresh-trigger.json') {
          clearTimeout(triggerDebounce);
          triggerDebounce = setTimeout(() => {
            const requestedAt = readQuotaRefreshTrigger(paths)?.requestedAt;
            if (!requestedAt || requestedAt === lastRequestedAt) return;
            lastRequestedAt = requestedAt;
            const nowMs = nowFn();
            if (nowMs >= lastTriggerMs && nowMs - lastTriggerMs < minTriggerIntervalMs) return;
            lastTriggerMs = nowMs;
            void refreshQuotaAlertSnapshot({ forceRefresh: false, syncSource: 'hook_trigger' });
          }, 200);
          triggerDebounce.unref?.();
        }
        if (!filename || filename === 'quota-snapshots.json') {
          clearTimeout(snapshotDebounce);
          snapshotDebounce = setTimeout(() => {
            syncExternalSnapshotChange();
          }, 150);
          snapshotDebounce.unref?.();
        }
      });
      triggerWatcher = watcher;
      watcherActive = true;
      watcher.on('error', () => {
        if (triggerWatcher === watcher) triggerWatcher = null;
        watcherActive = false;
        try {
          watcher.close();
        } catch {
          // Ignore close errors while recovering the watcher.
        }
        if (!closed) scheduleWatcherRetry();
      });
    } catch {
      watcherActive = false;
      if (!closed) scheduleWatcherRetry();
    }
  }

  if (options.watchTriggers !== false) {
    startDataDirWatcher();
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
              const captured = await quotaService.fetchActiveQuota({
                accountId: saved.id, tierName: lsUser.tierName, syncSource: 'capture', forceRefresh: true,
              });
              if (captured) notifyQuotaEvent();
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
        const id = data?.id;
        if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('INVALID_ACCOUNT_ID');
        // A known inactive account can be projected without probing the LS.
        // Recheck identity before attributing a live summary to any account.
        const active = await readActiveTokenAsync(paths, env, tokenStoreOpts);
        const activeId = stateIdentity && stateIdentity.tokenEmail === active.email
          ? stateIdentity.activeId
          : active.email && listPublicAccounts(paths, active.email, { env }).find(a => a.isActive)?.id;
        const lsUser = activeId && activeId === id ? await getUserStatus() : null;
        const effectiveActiveEmail = normalizeEmail((lsUser?.lsConnected ? lsUser.email : '') || active.email);

        if (lsUser?.lsConnected) {
          const accounts = listPublicAccounts(paths, effectiveActiveEmail, { activeTierName: lsUser.tierName, env });
          const targetAccount = accounts.find((acc) => acc.id === id);
          if (!targetAccount) throw new Error('ACCOUNT_NOT_FOUND');
          if (targetAccount.isActive) {
            const settings = loadGuardSettings(paths);
            const outcome = await executeConfirmedQuotaRefresh({
              settings,
              lsUser,
              accounts,
              activeAccount: targetAccount,
              activeEmail: effectiveActiveEmail,
              forceRefresh: Boolean(data?.forceRefresh),
              syncSource: 'ui',
              bestEffortAlert: true,
            });
            if (outcome.ok && outcome.summary) {
              return jsonResponse({
                ok: true,
                id: targetAccount.id,
                usage: outcome.summary,
                tierName: targetAccount.tierName || lsUser.tierName || '',
                source: 'live',
                capturedAt: outcome.summary.fetchedAt,
                isStale: false,
                estimatedAnyReset: false,
                hasSnapshot: true,
              });
            }
          }
        }

        const result = await quotaService.getAccountUsage({
          id,
          activeEmail: effectiveActiveEmail,
          tierName: lsUser?.tierName,
          lsConnected: false,
          forceRefresh: Boolean(data?.forceRefresh),
        });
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
        bumpLifecycleGeneration();
        deleteQuotaSnapshot(paths, data?.id);
        notifyQuotaEvent();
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
      bumpLifecycleGeneration();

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

  app.api(
    '/api/quota/events',
    async (data) => {
      const blocked = requireSecurityGate(eventsLimit);
      if (blocked) return blocked;
      try {
        const rawSince = data?.sinceVersion;
        const sinceVersion =
          typeof rawSince === 'number' && Number.isInteger(rawSince) && rawSince >= 0 ? rawSince : 0;
        const rawSinceEpoch = data?.sinceEpoch;
        const sinceEpoch = typeof rawSinceEpoch === 'string' ? rawSinceEpoch : '';
        const rawTimeout = data?.timeoutMs;
        const waitMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
          ? Math.min(quotaEventDefaultTimeoutMs, Math.max(50, Math.floor(rawTimeout)))
          : quotaEventDefaultTimeoutMs;
        if (!closed && !watcherActive) syncExternalSnapshotChange();
        if (closed) return jsonResponse(buildQuotaEventPayload(false));
        const epochMismatch = Boolean(sinceEpoch && sinceEpoch !== quotaEventEpoch);
        const cursorMismatch = sinceVersion > quotaEventVersion;
        if (epochMismatch || cursorMismatch || quotaEventVersion > sinceVersion) {
          return jsonResponse(buildQuotaEventPayload(true));
        }
        while (quotaEventWaiters.size >= quotaEventMaxWaiters) {
          const oldest = quotaEventWaiters.values().next().value;
          if (!oldest) break;
          quotaEventWaiters.delete(oldest);
          clearTimeout(oldest.timer);
          oldest.resolve(buildQuotaEventPayload(false));
        }
        const payload = await new Promise((resolve) => {
          const waiter = {
            timer: null,
            resolve: (value) => resolve(value),
          };
          waiter.timer = setTimeout(() => {
            if (!quotaEventWaiters.delete(waiter)) return;
            resolve(buildQuotaEventPayload(false));
          }, waitMs);
          waiter.timer.unref?.();
          quotaEventWaiters.add(waiter);
        });
        return jsonResponse(payload);
      } catch (err) {
        const mapped = mapError(err);
        return jsonResponse({ error: mapped.error }, mapped.status);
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
      closed = true;
      watcherActive = false;
      if (watcherRetryTimer !== null) {
        clearTimeout(watcherRetryTimer);
        watcherRetryTimer = null;
      }
      try {
        triggerWatcher?.close();
      } catch {
        // Ignore watcher close failure during shutdown.
      }
      triggerWatcher = null;
      clearTimeout(triggerDebounce);
      clearTimeout(snapshotDebounce);
      const waiters = Array.from(quotaEventWaiters);
      quotaEventWaiters.clear();
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(buildQuotaEventPayload(false));
      }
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
