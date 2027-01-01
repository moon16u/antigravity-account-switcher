import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { callLsRpc } from './active-work.mjs';
import { normalizeRelaunchArgs } from './platform.mjs';
import { atomicWriteFile, isPidAlive, maskEmail, readSafeJsonFile } from './vault.mjs';

const MAX_GUARD_JSON_BYTES = 64 * 1024;
const MAX_HUB_JSON_BYTES = 32 * 1024;

// Dormant since v0.8.1: Antigravity 2.40.0+ enforces scoped CSRF RPC allowlists on principal="sidecar"
// and blocks AuthLogout/Exit/Restart without a manifest allowlist opt-in. Kept intact for future re-enablement.
export const IN_PLACE_SWITCH_FEATURE_ENABLED = false;

export function isInPlaceSwitchFeatureEnabled(env = process.env, { allowInPlaceSwitch } = {}) {
  if (typeof allowInPlaceSwitch === 'boolean') return allowInPlaceSwitch;
  if (env?.SWITCHER_ENABLE_IN_PLACE_SWITCH === '1') return true;
  return IN_PLACE_SWITCH_FEATURE_ENABLED;
}

export const DEFAULT_GUARD_SETTINGS = Object.freeze({
  alertEnabled: true,
  autoSwitchEnabled: false,
  autoResumeEnabled: false,
  skipOnboardingPrompt: false,
  dynamicThresholdEnabled: true,
  inPlaceSwitchEnabled: false,
  naturalPauseEnabled: true,
  thresholdPercent: 10,
  memoryMaxMb: 4096,
  watchWeekly: true,
  watch5h: true,
  switchDelaySec: 3,
  relaunchArgs: '',
});

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function roundPercent(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return null;
  const clamped = Math.min(1, Math.max(0, fraction));
  return Math.round(clamped * 1000) / 10;
}

function sanitizeText(val, maxLen = 120) {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeResetTime(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : '';
}

export function normalizeGuardSettings(raw, base = DEFAULT_GUARD_SETTINGS, { strictRelaunchArgs = false } = {}) {
  const fallback = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaultFor = (key) =>
    Object.hasOwn(fallback, key) ? fallback[key] ?? DEFAULT_GUARD_SETTINGS[key] : DEFAULT_GUARD_SETTINGS[key];
  const valueFor = (key, fallbackValue = defaultFor(key)) => Object.hasOwn(src, key) ? src[key] : fallbackValue;
  const parseBool = (value, fallbackValue) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return fallbackValue;
  };
  const defaultBool = (key) => parseBool(defaultFor(key), DEFAULT_GUARD_SETTINGS[key]);
  const pickBool = (key, fallbackValue = defaultBool(key)) => parseBool(valueFor(key, fallbackValue), fallbackValue);
  const autoSwitchEnabled = pickBool('autoSwitchEnabled');
  const autoResumeEnabled = autoSwitchEnabled
    ? pickBool('autoResumeEnabled', defaultBool('autoSwitchEnabled') && defaultBool('autoResumeEnabled'))
    : false;
  const rawMemMax = raw && typeof raw === 'object' && raw.memoryMaxMb !== undefined ? raw.memoryMaxMb : raw?.memoryThresholdMb;
  const fallbackRelaunchArgs = normalizeRelaunchArgs(defaultFor('relaunchArgs'), { strict: false });
  const hasRelaunchArgs = Object.hasOwn(src, 'relaunchArgs') && src.relaunchArgs !== undefined;
  const relaunchArgs = hasRelaunchArgs
    ? normalizeRelaunchArgs(src.relaunchArgs, { strict: strictRelaunchArgs })
    : fallbackRelaunchArgs;

  return {
    alertEnabled: pickBool('alertEnabled'),
    autoSwitchEnabled,
    autoResumeEnabled,
    skipOnboardingPrompt: pickBool('skipOnboardingPrompt'),
    dynamicThresholdEnabled: pickBool('dynamicThresholdEnabled'),
    inPlaceSwitchEnabled: pickBool('inPlaceSwitchEnabled'),
    naturalPauseEnabled: pickBool('naturalPauseEnabled'),
    thresholdPercent: clampInt(valueFor('thresholdPercent'), 1, 50, defaultFor('thresholdPercent')),
    memoryMaxMb: clampInt(rawMemMax ?? valueFor('memoryMaxMb'), 1024, 65536, defaultFor('memoryMaxMb')),
    watchWeekly: pickBool('watchWeekly'),
    watch5h: pickBool('watch5h'),
    switchDelaySec: clampInt(valueFor('switchDelaySec'), 1, 10, defaultFor('switchDelaySec')),
    relaunchArgs,
  };
}

function randInt(min, max, randomFn) {
  return min + Math.floor(Math.min(0.999999, Math.max(0, Number(randomFn()) || 0)) * (max - min + 1));
}

export function computeSessionThresholds(baseThreshold = 10, { dynamicEnabled = true, randomFn = Math.random } = {}) {
  const base = clampInt(baseThreshold, dynamicEnabled ? 5 : 1, 50, 10);
  if (!dynamicEnabled) return { baseThreshold: base, hardFloor: base, softThreshold: base, jittered: false };
  const hardFloor = randInt(Math.max(3, base - 2), Math.min(50, base + 2), randomFn);
  const softThreshold = randInt(Math.min(65, hardFloor + 4), Math.min(65, hardFloor + 10), randomFn);
  return { baseThreshold: base, hardFloor, softThreshold, jittered: true };
}

export function computeNaturalPauseMs({ enabled = true, minMs = 3000, maxMs = 8000, randomFn = Math.random } = {}) {
  return enabled ? randInt(minMs, maxMs, randomFn) : 0;
}

export function loadGuardSettings(paths) {
  const parsed = readSafeJsonFile(paths?.settingsPath, MAX_GUARD_JSON_BYTES);
  if (!parsed) {
    return { ...DEFAULT_GUARD_SETTINGS };
  }
  return normalizeGuardSettings(parsed, DEFAULT_GUARD_SETTINGS);
}

export function saveGuardSettings(paths, patch) {
  if (!paths?.settingsPath) {
    throw new Error('MISSING_SETTINGS_PATH');
  }
  const current = loadGuardSettings(paths);
  const next = normalizeGuardSettings(patch, current, { strictRelaunchArgs: true });
  atomicWriteFile(paths.settingsPath, JSON.stringify({ v: 1, ...next }, null, 2) + '\n', 0o600);
  return next;
}

export function extractGeminiBuckets(summary) {
  const groups = Array.isArray(summary?.groups) ? summary.groups : [];
  let weeklyBucket = null;
  let fiveHourBucket = null;

  for (const grp of groups) {
    if (!grp || typeof grp !== 'object') continue;
    const isGeminiGroup = /gemini/i.test(String(grp.displayName || ''));
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const bid = String(bucket.bucketId || '').trim().toLowerCase();
      const win = String(bucket.window || '').trim().toLowerCase();
      if (bid === 'gemini-weekly' || (!weeklyBucket && isGeminiGroup && win === 'weekly')) {
        weeklyBucket = bucket;
      } else if (bid === 'gemini-5h' || (!fiveHourBucket && isGeminiGroup && win === '5h')) {
        fiveHourBucket = bucket;
      }
    }
  }

  return { weeklyBucket, fiveHourBucket };
}

function isExpiredBucketAt(fraction, resetTime, nowMs) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return false;
  if (fraction === null || fraction >= 1 || !resetTime) return false;
  const resetMs = Date.parse(resetTime);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

export function evaluateQuotaAlert(
  summary,
  settings = DEFAULT_GUARD_SETTINGS,
  { sessionThresholds = null, nowMs = null } = {}
) {
  const cfg = normalizeGuardSettings(settings, DEFAULT_GUARD_SETTINGS);
  const { weeklyBucket, fiveHourBucket } = extractGeminiBuckets(summary);

  const weeklyFraction =
    weeklyBucket && !weeklyBucket.disabled && typeof weeklyBucket.remainingFraction === 'number' && Number.isFinite(weeklyBucket.remainingFraction)
      ? Math.min(1, Math.max(0, weeklyBucket.remainingFraction))
      : null;
  const fiveHourFraction =
    fiveHourBucket &&
    !fiveHourBucket.disabled &&
    typeof fiveHourBucket.remainingFraction === 'number' &&
    Number.isFinite(fiveHourBucket.remainingFraction)
      ? Math.min(1, Math.max(0, fiveHourBucket.remainingFraction))
      : null;
  const weeklyResetTime = weeklyBucket && !weeklyBucket.disabled ? sanitizeResetTime(weeklyBucket.resetTime) : '';
  const fiveHourResetTime = fiveHourBucket && !fiveHourBucket.disabled ? sanitizeResetTime(fiveHourBucket.resetTime) : '';

  const hardFloor = sessionThresholds?.hardFloor ?? cfg.thresholdPercent;
  const softThreshold = sessionThresholds?.softThreshold ?? cfg.thresholdPercent;
  const hardBuckets = [];
  const softBuckets = [];
  for (const [bucketId, watched, fraction, resetTime] of [
    ['gemini-weekly', cfg.watchWeekly, weeklyFraction, weeklyResetTime],
    ['gemini-5h', cfg.watch5h, fiveHourFraction, fiveHourResetTime],
  ]) {
    if (!watched || fraction === null) continue;
    if (isExpiredBucketAt(fraction, resetTime, nowMs)) continue;
    if (fraction <= hardFloor / 100 + 1e-9) hardBuckets.push(bucketId);
    else if (softThreshold > hardFloor && fraction <= softThreshold / 100 + 1e-9) softBuckets.push(bucketId);
  }
  const level = hardBuckets.length ? 'hard' : softBuckets.length ? 'soft' : 'ok';
  const triggeredBuckets = hardBuckets.length ? hardBuckets : softBuckets;

  return {
    triggered: level !== 'ok',
    level,
    triggeredBuckets,
    hardBuckets,
    softBuckets,
    weeklyPercent: roundPercent(weeklyFraction),
    fiveHourPercent: roundPercent(fiveHourFraction),
    weeklyResetTime,
    fiveHourResetTime,
    thresholdPercent: cfg.thresholdPercent,
    softThresholdPercent: softThreshold,
    hardFloorPercent: hardFloor,
  };
}

export function pickBestBackupAccount(
  accounts = [],
  usageById = new Map(),
  { activeAccountId = '', activeEmail = '', thresholdPercent = 10 } = {}
) {
  const thresholdFrac = clampInt(thresholdPercent, 1, 50, DEFAULT_GUARD_SETTINGS.thresholdPercent) / 100;
  const normActiveEmail = typeof activeEmail === 'string' ? activeEmail.trim().toLowerCase() : '';
  const candidates = [];

  for (const acc of Array.isArray(accounts) ? accounts : []) {
    if (!acc || typeof acc !== 'object' || !acc.id) continue;
    if (acc.isActive) continue;
    if (activeAccountId && acc.id === activeAccountId) continue;
    if (normActiveEmail && typeof acc.email === 'string' && acc.email.trim().toLowerCase() === normActiveEmail) {
      continue;
    }

    const rawUsage = usageById instanceof Map ? usageById.get(acc.id) : usageById?.[acc.id];
    const summary = rawUsage?.usage && typeof rawUsage.usage === 'object' ? rawUsage.usage : rawUsage;
    if (!summary || typeof summary !== 'object') continue;

    const { weeklyBucket, fiveHourBucket } = extractGeminiBuckets(summary);
    if (weeklyBucket?.disabled || fiveHourBucket?.disabled) continue;

    const w =
      weeklyBucket && typeof weeklyBucket.remainingFraction === 'number' && Number.isFinite(weeklyBucket.remainingFraction)
        ? Math.min(1, Math.max(0, weeklyBucket.remainingFraction))
        : null;
    const h =
      fiveHourBucket && typeof fiveHourBucket.remainingFraction === 'number' && Number.isFinite(fiveHourBucket.remainingFraction)
        ? Math.min(1, Math.max(0, fiveHourBucket.remainingFraction))
        : null;

    if (w === null && h === null) continue;
    const aboveWeekly = w === null || w > thresholdFrac + 1e-9;
    const above5h = h === null || h > thresholdFrac + 1e-9;
    if (!aboveWeekly || !above5h) continue;

    const effectiveW = w ?? h;
    const effectiveH = h ?? w;
    const minFrac = Math.min(effectiveW, effectiveH);
    candidates.push({
      minFrac,
      weeklyFrac: effectiveW,
      fiveHourFrac: effectiveH,
      out: {
        id: acc.id,
        maskedEmail: acc.maskedEmail || (acc.email ? maskEmail(acc.email) : ''),
        label: sanitizeText(acc.label || '', 40),
        tierName: sanitizeText(acc.tierName || '', 64),
        estimatedReset: Boolean(rawUsage?.estimatedAnyReset || weeklyBucket?.estimatedReset || fiveHourBucket?.estimatedReset),
        capturedAt: sanitizeText(rawUsage?.capturedAt || '', 64),
        source: sanitizeText(rawUsage?.source || 'snapshot', 24),
        weeklyPercent: roundPercent(w),
        fiveHourPercent: roundPercent(h),
      },
    });
  }

  candidates.sort((a, b) => {
    if (b.minFrac !== a.minFrac) return b.minFrac - a.minFrac;
    if (b.weeklyFrac !== a.weeklyFrac) return b.weeklyFrac - a.weeklyFrac;
    return b.fiveHourFrac - a.fiveHourFrac;
  });

  return candidates.length > 0 ? candidates[0].out : null;
}

function sanitizeCandidateSnapshot(cand) {
  if (!cand || typeof cand !== 'object' || Array.isArray(cand) || typeof cand.id !== 'string' || !cand.id) {
    return null;
  }
  return {
    id: cand.id,
    estimatedReset: Boolean(cand.estimatedReset),
    capturedAt: sanitizeText(cand.capturedAt || '', 64),
    source: sanitizeText(cand.source || 'snapshot', 24),
    maskedEmail: sanitizeText(cand.maskedEmail || '', 120),
    label: sanitizeText(cand.label || '', 40),
    tierName: sanitizeText(cand.tierName || '', 64),
    weeklyPercent: typeof cand.weeklyPercent === 'number' && Number.isFinite(cand.weeklyPercent) ? cand.weeklyPercent : null,
    fiveHourPercent:
      typeof cand.fiveHourPercent === 'number' && Number.isFinite(cand.fiveHourPercent) ? cand.fiveHourPercent : null,
  };
}

function normalizeAlertSnapshot(snapshot) {
  const { relaunchArgs: _omittedRelaunchArgs, ...settings } = normalizeGuardSettings(snapshot.settings);
  const validBucket = (b) => b === 'gemini-weekly' || b === 'gemini-5h';
  const uniqueBuckets = (arr) => Array.from(new Set(arr.filter(validBucket)));
  const rawTriggered = Array.isArray(snapshot.triggeredBuckets) ? uniqueBuckets(snapshot.triggeredBuckets) : [];
  const hasExplicitSplit = Array.isArray(snapshot.hardBuckets) || Array.isArray(snapshot.softBuckets);
  let hardBuckets = Array.isArray(snapshot.hardBuckets) ? uniqueBuckets(snapshot.hardBuckets) : [];
  let softBuckets = Array.isArray(snapshot.softBuckets)
    ? uniqueBuckets(snapshot.softBuckets).filter((b) => !hardBuckets.includes(b))
    : [];
  if (!hasExplicitSplit && snapshot.triggered && rawTriggered.length) {
    if (snapshot.level === 'soft') softBuckets = [...rawTriggered];
    else hardBuckets = [...rawTriggered];
  }
  const triggeredBuckets = hasExplicitSplit
    ? (hardBuckets.length ? hardBuckets : softBuckets)
    : rawTriggered;
  const triggered = Boolean(snapshot.triggered && triggeredBuckets.length);
  const level = triggered
    ? (hardBuckets.length ? 'hard' : (softBuckets.length ? 'soft' : (snapshot.level === 'soft' ? 'soft' : 'hard')))
    : 'ok';
  if (!triggered) {
    hardBuckets = [];
    softBuckets = [];
  }
  const thresholdPercent = clampInt(snapshot.thresholdPercent, 1, 50, settings.thresholdPercent);
  const hardFloorPercent = clampInt(snapshot.hardFloorPercent, 1, 50, thresholdPercent);
  return {
    v: 1,
    updatedAt: typeof snapshot.updatedAt === 'string' && Number.isFinite(Date.parse(snapshot.updatedAt)) ? snapshot.updatedAt : '',
    activeAccountId: typeof snapshot.activeAccountId === 'string' ? snapshot.activeAccountId : '',
    activeMaskedEmail: sanitizeText(snapshot.activeMaskedEmail || '', 120),
    activeTierName: sanitizeText(snapshot.activeTierName || '', 64),
    triggered,
    level,
    triggeredBuckets,
    hardBuckets,
    softBuckets,
    weeklyPercent: Number.isFinite(snapshot.weeklyPercent) ? snapshot.weeklyPercent : null,
    fiveHourPercent: Number.isFinite(snapshot.fiveHourPercent) ? snapshot.fiveHourPercent : null,
    weeklyResetTime: sanitizeResetTime(snapshot.weeklyResetTime),
    fiveHourResetTime: sanitizeResetTime(snapshot.fiveHourResetTime),
    thresholdPercent,
    softThresholdPercent: clampInt(snapshot.softThresholdPercent, hardFloorPercent, 65, Math.max(hardFloorPercent, thresholdPercent)),
    hardFloorPercent,
    settings,
    bestCandidate: sanitizeCandidateSnapshot(snapshot.bestCandidate),
  };
}

export function writeQuotaAlertSnapshot(paths, snapshot = {}) {
  if (!paths?.quotaAlertPath) throw new Error('MISSING_QUOTA_ALERT_PATH');
  const payload = normalizeAlertSnapshot(snapshot);
  if (!payload.updatedAt) payload.updatedAt = new Date().toISOString();
  atomicWriteFile(paths.quotaAlertPath, JSON.stringify(payload, null, 2) + '\n', 0o600);
  return payload;
}

export function readQuotaAlertSnapshot(paths) {
  const parsed = readSafeJsonFile(paths?.quotaAlertPath, MAX_GUARD_JSON_BYTES);
  return parsed?.v === 1 ? normalizeAlertSnapshot(parsed) : null;
}

export function readQuotaRefreshTrigger(paths) {
  const trigger = readSafeJsonFile(paths.quotaTriggerPath, MAX_GUARD_JSON_BYTES);
  return trigger?.v === 1 && typeof trigger.requestedAt === 'string' && Number.isFinite(Date.parse(trigger.requestedAt))
    ? trigger : null;
}

export function writeQuotaRefreshTrigger(paths, {
  event = 'PostInvocation', conversationId = '', minIntervalMs = 60_000, nowMs = Date.now(),
} = {}) {
  const previous = readQuotaRefreshTrigger(paths);
  const previousMs = previous ? Date.parse(previous.requestedAt) : NaN;
  if (Number.isFinite(previousMs) && nowMs >= previousMs && nowMs - previousMs < minIntervalMs) {
    return { written: false, throttled: true };
  }
  const trigger = {
    v: 1,
    event: sanitizeText(event, 64),
    conversationId: sanitizeText(conversationId, 128),
    requestedAt: new Date(nowMs).toISOString(),
  };
  atomicWriteFile(paths.quotaTriggerPath, JSON.stringify(trigger) + '\n', 0o600);
  return { written: true, throttled: false };
}

function resolveAppDataRoot(env = process.env, appDataDir = '') {
  if (appDataDir) return resolve(appDataDir);
  if (env?.ANTIGRAVITY_APP_DATA_DIR) return resolve(env.ANTIGRAVITY_APP_DATA_DIR);
  const geminiDir = resolve(env?.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini'));
  return join(geminiDir, 'antigravity');
}

function readDaemonHubCandidates(env, appDataDir) {
  const daemonDir = join(resolveAppDataRoot(env, appDataDir), 'daemon');
  let names;
  try {
    names = readdirSync(daemonDir);
  } catch {
    return [];
  }
  const hubs = [];
  for (const name of names) {
    if (!/^hub_\d+\.json$/.test(name)) continue;
    const fullPath = join(daemonDir, name);
    try {
      const st = lstatSync(fullPath);
      if (!st.isFile() || st.size > MAX_HUB_JSON_BYTES) continue;
      const data = readSafeJsonFile(fullPath, MAX_HUB_JSON_BYTES);
      const subclientType = typeof data?.subclientType === 'string' ? data.subclientType.trim().toLowerCase() : '';
      if (subclientType && subclientType !== 'hub') continue;
      const pid = Number(data?.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const httpPort = Number(data.httpPort);
      const httpsPort = Number(data.httpsPort);
      const addresses = [];
      for (const [protocol, port] of [['http', httpPort], ['https', httpsPort]]) {
        if (Number.isSafeInteger(port) && port > 0 && port <= 65535) {
          addresses.push(`${protocol}://127.0.0.1:${port}`);
        }
      }
      hubs.push({
        hubKey: `${name}|${pid}|${Number.isSafeInteger(httpPort) ? httpPort : 0}|${Number.isSafeInteger(httpsPort) ? httpsPort : 0}|${Math.trunc(st.mtimeMs)}`,
        pid,
        addresses,
        csrfToken: typeof data.csrfToken === 'string' ? data.csrfToken.trim() : '',
        lsVersion: typeof data.lsVersion === 'string' ? data.lsVersion : '',
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // Ignore vanished hub files.
    }
  }
  return hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function snapshotDaemonHubPids(env = process.env, { appDataDir = '' } = {}) {
  return new Set(readDaemonHubCandidates(env, appDataDir).map(({ pid }) => pid));
}

export function snapshotDaemonHubKeys(env = process.env, { appDataDir = '' } = {}) {
  return new Set(
    readDaemonHubCandidates(env, appDataDir)
      .map(({ hubKey }) => hubKey)
      .filter(Boolean)
  );
}

function normalizedHubEndpoint(address) {
  try {
    const url = new URL(address.includes('://') ? address : `http://${address}`);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return `${url.protocol}//${url.hostname}:${port}`;
  } catch {
    return '';
  }
}

export async function discoverLiveHub(
  env = process.env,
  {
    appDataDir = '',
    excludePids = [],
    skipPids = [],
    excludeHubKeys = [],
    rpcFn = callLsRpc,
    timeoutMs = 1500,
    signal,
    isPidAliveFn = isPidAlive,
  } = {}
) {
  const deadline = Date.now() + timeoutMs;
  const excludeSet = new Set(Array.from(excludePids || [], Number));
  const skipSet = new Set(Array.from(skipPids || [], Number));
  const excludeKeySet = new Set(Array.from(excludeHubKeys || [], (k) => String(k || '').trim()).filter(Boolean));
  const probeLimit = Math.max(200, Math.min(450, Math.ceil(timeoutMs / 3)));
  const probe = async (probeEnv, limit = probeLimit) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted) return null;
    const budget = Math.min(remaining, limit);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, budget);
    try {
      return await Promise.race([
        new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true })),
        rpcFn(probeEnv, 'GetUserStatus', { timeoutMs: budget, signal: controller.signal }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
  const directAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const directCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  let hubs;
  if (directAddr && directCsrf && directAddr !== 'test.invalid') {
    const directRes = await probe(env);
    if (directRes && typeof directRes === 'object') {
      hubs = readDaemonHubCandidates(env, appDataDir);
      const endpoint = normalizedHubEndpoint(directAddr);
      const matches = hubs.filter((hub) => hub.csrfToken === directCsrf &&
        hub.addresses.some((address) => normalizedHubEndpoint(address) === endpoint) &&
        isPidAliveFn(hub.pid));
      const hub = new Set(matches.map(({ pid }) => pid)).size === 1 ? matches[0] : null;
      const isBlockedHub = Boolean(hub && (skipSet.has(hub.pid) || (hub.hubKey && excludeKeySet.has(hub.hubKey))));
      const isFreshDirectHub = Boolean(hub?.hubKey && excludeKeySet.size > 0 && !excludeKeySet.has(hub.hubKey));
      if (!isBlockedHub && (!hub || isFreshDirectHub || !excludeSet.has(hub.pid))) {
        return {
          lsAddress: directAddr,
          csrfToken: directCsrf,
          pid: hub?.pid ?? 0,
          lsVersion: String(env?.ANTIGRAVITY_LS_VERSION || hub?.lsVersion || ''),
          ...(hub?.hubKey ? { hubKey: hub.hubKey } : {}),
          userStatus: directRes.userStatus || null,
          statusPayload: directRes,
        };
      }
    }
  }

  let slowCandidate;
  async function probeCandidate(candidate, limit) {
    const probeEnv = {
      ...env,
      ANTIGRAVITY_LS_ADDRESS: candidate.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: candidate.csrfToken,
    };
    const started = Date.now();
    const res = await probe(probeEnv, limit);
    if (res && typeof res === 'object') {
      return { ...candidate, userStatus: res.userStatus || null, statusPayload: res };
    }
    if (!slowCandidate && Date.now() - started >= limit) slowCandidate = candidate;
    return null;
  }
  for (const { hubKey, pid, csrfToken, lsVersion, addresses } of hubs ?? readDaemonHubCandidates(env, appDataDir)) {
    if (Date.now() >= deadline || signal?.aborted) break;
    if (!csrfToken || skipSet.has(pid) || (hubKey && excludeKeySet.has(hubKey)) || !isPidAliveFn(pid)) continue;
    // Electron reuses ANTIGRAVITY_SERVER_CSRF_TOKEN across in-place language_server restarts,
    // while OS PID recycling can reuse a PID from a stale historical hub_*.json file.
    // A newly written hub_<port>.json not in excludeKeySet proves a fresh Hub instance.
    const isFreshHubFile = Boolean(hubKey && excludeKeySet.size > 0 && !excludeKeySet.has(hubKey));
    if (excludeSet.has(pid) && !isFreshHubFile) continue;
    for (const lsAddress of addresses) {
      if (signal?.aborted || Date.now() >= deadline) return null;
      const live = await probeCandidate({ lsAddress, csrfToken, pid, lsVersion, hubKey }, probeLimit);
      if (live) return live;
    }
  }

  // Give the newest slow candidate the unused budget after checking other addresses.
  if (slowCandidate && !signal?.aborted && Date.now() < deadline) {
    return probeCandidate(slowCandidate, deadline - Date.now());
  }
  return null;
}
