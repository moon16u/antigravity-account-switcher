import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// This hook must stay dependency-free (Node builtins only): it runs on every
// invocation and must start in well under 15ms with no resident memory.
const MAX_JSON_BYTES = 64 * 1024;
const SNAPSHOT_STALE_MS = 15 * 60 * 1000;
const SNAPSHOT_FUTURE_SKEW_MS = 5_000;
const DEFAULT_TRIGGER_MIN_INTERVAL_MS = 60_000;
const MAX_STATE_CONVERSATIONS = 50;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;
const EMPTY_RESPONSE = Object.freeze({ injectSteps: [] });
const POST_INVOCATION_RESPONSE = Object.freeze({});

function isRegularNonSymlinkFile(filePath) {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() && st.size <= MAX_JSON_BYTES;
  } catch {
    return false;
  }
}

function readSafeJson(filePath) {
  if (!isRegularNonSymlinkFile(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function assertInsideDir(baseDir, targetPath) {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  const prefix = resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep;
  if (!resolvedTarget.startsWith(prefix)) {
    throw new Error('PATH_OUTSIDE_BOUNDARY');
  }
  return resolvedTarget;
}

function atomicWriteJson(targetPath, obj) {
  const st = (() => {
    try {
      return lstatSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  })();
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    return false;
  }

  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentSt = lstatSync(parent);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    return false;
  }

  const rand = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = assertInsideDir(parent, join(parent, `.tmp-${rand}`));
  try {
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    return false;
  }
}

export function resolveHookDataDir(env = process.env) {
  if (env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  }
  const geminiDir = resolve(env?.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini'));
  const appDataDir = resolve(env?.ANTIGRAVITY_APP_DATA_DIR || join(geminiDir, 'antigravity'));
  const sidecarDataDir = join(appDataDir, 'sidecar_data', 'antigravity-account-switcher', 'switcher', 'data');
  try {
    const st = lstatSync(sidecarDataDir);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      return resolve(sidecarDataDir);
    }
  } catch {
    // Sidecar data dir absent; fall back below
  }
  return resolve(env?.PLUGIN_DATA || join(appDataDir, 'plugin_data', 'antigravity-account-switcher'));
}

function pickHookBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function readHookSettings(settingsPath) {
  const raw = readSafeJson(settingsPath) || {};
  const autoSwitchEnabled = pickHookBool(raw.autoSwitchEnabled, false);
  const autoResumeEnabled = autoSwitchEnabled && pickHookBool(raw.autoResumeEnabled, false);
  const rawThreshold = Number(raw.thresholdPercent);
  return {
    alertEnabled: pickHookBool(raw.alertEnabled, true),
    autoSwitchEnabled,
    autoResumeEnabled,
    thresholdPercent: Number.isFinite(rawThreshold)
      ? Math.min(50, Math.max(1, Math.round(rawThreshold)))
      : 10,
  };
}

function normalizeAlertLevel(snapshot) {
  const raw = typeof snapshot?.level === 'string' ? snapshot.level.trim().toLowerCase() : '';
  if (raw === 'soft' || raw === 'hard' || raw === 'ok') return raw;
  // Backwards compatibility: a triggered legacy snapshot without a level is a
  // hard alert, not a soft one.
  return snapshot?.triggered ? 'hard' : 'ok';
}

function isValidConversationId(value) {
  return (
    typeof value === 'string' &&
    CONVERSATION_ID_RE.test(value) &&
    !value.includes('..') &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function normalizeConversationId(value) {
  const candidate = typeof value === 'string' ? value.trim() : '';
  return isValidConversationId(candidate) ? candidate : '';
}

function boundedPercent(value, min = 0, max = 100) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.min(max, Math.max(min, value)) * 10) / 10;
}

function firstBoundedPercent(values, min = 1, max = 65) {
  for (const value of values) {
    const percent = boundedPercent(value, min, max);
    if (percent !== null) return percent;
  }
  return null;
}

function formatRemainingParts(snapshot) {
  const parts = [];
  const buckets = Array.isArray(snapshot.triggeredBuckets) ? snapshot.triggeredBuckets : [];
  const weeklyPercent = boundedPercent(snapshot.weeklyPercent);
  const fiveHourPercent = boundedPercent(snapshot.fiveHourPercent);
  if (buckets.includes('gemini-weekly') && weeklyPercent !== null) {
    parts.push(`周额度剩余 ${weeklyPercent}%`);
  }
  if (buckets.includes('gemini-5h') && fiveHourPercent !== null) {
    parts.push(`5小时额度剩余 ${fiveHourPercent}%`);
  }
  if (parts.length === 0) {
    if (weeklyPercent !== null) {
      parts.push(`周额度剩余 ${weeklyPercent}%`);
    }
    if (fiveHourPercent !== null) {
      parts.push(`5小时额度剩余 ${fiveHourPercent}%`);
    }
  }
  if (parts.length === 0) {
    parts.push('Gemini 额度已降至预警阈值以下');
  }
  return parts;
}

function hasBestCandidate(snapshot) {
  return Boolean(
    snapshot.bestCandidate &&
      typeof snapshot.bestCandidate === 'object' &&
      !Array.isArray(snapshot.bestCandidate) &&
      typeof snapshot.bestCandidate.id === 'string' &&
      snapshot.bestCandidate.id
  );
}

function formatCandidateText(candidate, level) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || !candidate.id) return '';
  const quotaParts = [];
  const weeklyPercent = boundedPercent(candidate.weeklyPercent);
  const fiveHourPercent = boundedPercent(candidate.fiveHourPercent);
  if (weeklyPercent !== null) quotaParts.push(`周 ${weeklyPercent}%`);
  if (fiveHourPercent !== null) quotaParts.push(`5h ${fiveHourPercent}%`);

  const noteParts = [];
  if (candidate.estimatedReset || candidate.estimatedAnyReset) {
    noteParts.push('额度可能已按重置时间回升，基于本地快照估算');
  } else if (candidate.source === 'snapshot' || candidate.capturedAt) {
    noteParts.push('基于本地快照');
  }

  const detailParts = [...quotaParts, ...noteParts];
  const detail = detailParts.length ? `（${detailParts.join('，')}）` : '';
  const prefix = level === 'soft' ? '；存在备用候选' : '；存在可用备用账号';
  return `${prefix}${detail}`;
}

function formatAlertMessage(snapshot, settings, conversationId, level) {
  const remaining = formatRemainingParts(snapshot);
  const candidate = hasBestCandidate(snapshot) ? snapshot.bestCandidate : null;
  const candidateText = formatCandidateText(candidate, level);

  if (level === 'soft') {
    const softThreshold =
      firstBoundedPercent([
        snapshot.softThresholdPercent,
        snapshot.softThreshold,
        snapshot.sessionThresholds?.softThreshold,
        snapshot.thresholdPercent,
        settings.thresholdPercent,
      ]) ?? settings.thresholdPercent;
    return `[Account Switcher 软性收尾预警] ${remaining.join('、')}；软性收尾阈值 ${softThreshold}%${candidateText}。当前账号额度已进入收尾预警区，请优先完成当前最小可验证子步骤并保持工作区干净，避免开启新的大型重构或长链路操作，准备在合适断点切换账号。`;
  }

  const hardFloor =
    firstBoundedPercent([
      snapshot.hardFloorPercent,
      snapshot.hardFloor,
      snapshot.sessionThresholds?.hardFloor,
      snapshot.thresholdPercent,
      settings.thresholdPercent,
    ]) ?? settings.thresholdPercent;
  const actionText =
    settings.autoSwitchEnabled && conversationId
      ? `已开启「Agent 自主切号」${settings.autoResumeEnabled ? '与「切号后自动续跑」' : ''}：请先安全完成当前原子写入/步骤，然后调用 MCP 工具 antigravity-account-switcher_switcher/switch_account（传入 pickBest: true, conversationId: ${JSON.stringify(conversationId)}）切换备用号（若返回有其他活跃对话或终端在运行，切勿擅自传 force: true，请先询问用户确认）。`
      : settings.autoSwitchEnabled
        ? '当前会话标识无效，无法安全排除当前对话；请告知用户低额度状态并提醒其手动切换账号。'
        : `当前未开启「Agent 自主切号」（已禁止 Agent 通过 MCP 切号）：请在回复中告知用户上述低额度状态${candidate ? '及可用备用账号余量' : ''}，提醒用户自行在右侧 Account Switcher 面板手动切换账号，或按需在「高级设置」中开启「Agent 自主切号」。`;

  return `[Account Switcher 低额度预警] ${remaining.join('、')}；硬性阈值 ${hardFloor}%${candidateText}。${actionText}`;
}

function handlePostInvocation(input, env, { nowMs, triggerMinIntervalMs }) {
  const dataDir = resolveHookDataDir(env);
  const settingsPath = assertInsideDir(dataDir, join(dataDir, 'settings.json'));
  const settings = readHookSettings(settingsPath);
  if (!settings.alertEnabled) {
    return POST_INVOCATION_RESPONSE;
  }

  const triggerPath = assertInsideDir(dataDir, join(dataDir, 'quota-refresh-trigger.json'));
  const trigger = readSafeJson(triggerPath);
  const requestedMs = trigger ? Date.parse(String(trigger.requestedAt || '')) : NaN;
  const minIntervalMs =
    typeof triggerMinIntervalMs === 'number' && Number.isFinite(triggerMinIntervalMs) && triggerMinIntervalMs >= 0
      ? triggerMinIntervalMs
      : DEFAULT_TRIGGER_MIN_INTERVAL_MS;

  if (Number.isFinite(requestedMs) && nowMs >= requestedMs && nowMs - requestedMs < minIntervalMs) {
    return POST_INVOCATION_RESPONSE;
  }

  const cid = normalizeConversationId(input?.conversationId);
  atomicWriteJson(triggerPath, {
    v: 1,
    event: 'PostInvocation',
    conversationId: cid,
    requestedAt: new Date(nowMs).toISOString(),
  });
  // PostInvocation never injects steps and never performs network/LS RPC calls.
  return POST_INVOCATION_RESPONSE;
}

function isBucketResetExpired(snapshot, bucketId, nowMs) {
  const raw =
    bucketId === 'gemini-5h'
      ? snapshot?.fiveHourResetTime
      : bucketId === 'gemini-weekly'
        ? snapshot?.weeklyResetTime
        : '';
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const resetMs = Date.parse(raw);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

function handlePreInvocation(input, env, { nowMs }) {
  const dataDir = resolveHookDataDir(env);
  const settingsPath = assertInsideDir(dataDir, join(dataDir, 'settings.json'));
  const snapshotPath = assertInsideDir(dataDir, join(dataDir, 'quota-alert.json'));
  const hookStatePath = assertInsideDir(dataDir, join(dataDir, 'hook-alert-state.json'));

  const settings = readHookSettings(settingsPath);
  const cid = normalizeConversationId(input?.conversationId);
  const state = readSafeJson(hookStatePath);
  const conversations = Object.create(null);
  if (state?.v === 1 && state.conversations && typeof state.conversations === 'object' && !Array.isArray(state.conversations)) {
    for (const [key, value] of Object.entries(state.conversations)) {
      if (isValidConversationId(key) && value && typeof value === 'object' && !Array.isArray(value)) {
        conversations[key] = value;
      }
    }
  }

  let mutated = false;
  const injectSteps = [];
  const snapshot = settings.alertEnabled ? readSafeJson(snapshotPath) : null;
  const updatedMs = snapshot ? Date.parse(String(snapshot.updatedAt || '')) : NaN;
  const ageMs = Number.isFinite(updatedMs) ? nowMs - updatedMs : NaN;
  const quotaFresh =
    snapshot?.v === 1 &&
    Number.isFinite(ageMs) &&
    ageMs >= -SNAPSHOT_FUTURE_SKEW_MS &&
    ageMs <= SNAPSHOT_STALE_MS;
  if (settings.alertEnabled && quotaFresh) {
    const rawLevel = normalizeAlertLevel(snapshot);
    const hasSplitBuckets = Array.isArray(snapshot.hardBuckets) || Array.isArray(snapshot.softBuckets);
    let effectiveLevel = rawLevel;
    let effectiveTriggeredBuckets = [];
    let hasActiveTriggeredBuckets = false;

    if (hasSplitBuckets) {
      const rawHard = Array.isArray(snapshot.hardBuckets)
        ? snapshot.hardBuckets.filter((b) => typeof b === 'string')
        : [];
      const rawSoft = Array.isArray(snapshot.softBuckets)
        ? snapshot.softBuckets.filter((b) => typeof b === 'string')
        : [];
      const activeHard = rawHard.filter((b) => !isBucketResetExpired(snapshot, b, nowMs));
      const activeSoft = rawSoft.filter((b) => !isBucketResetExpired(snapshot, b, nowMs));
      if (activeHard.length > 0) {
        effectiveLevel = 'hard';
        effectiveTriggeredBuckets = activeHard;
        hasActiveTriggeredBuckets = true;
      } else if (activeSoft.length > 0) {
        effectiveLevel = 'soft';
        effectiveTriggeredBuckets = activeSoft;
        hasActiveTriggeredBuckets = true;
      } else {
        effectiveLevel = 'ok';
        effectiveTriggeredBuckets = [];
        hasActiveTriggeredBuckets = false;
      }
    } else {
      const rawTriggeredBuckets = Array.isArray(snapshot.triggeredBuckets)
        ? snapshot.triggeredBuckets.filter((b) => typeof b === 'string')
        : [];
      effectiveTriggeredBuckets = rawTriggeredBuckets.filter(
        (b) => !isBucketResetExpired(snapshot, b, nowMs)
      );
      hasActiveTriggeredBuckets =
        rawTriggeredBuckets.length > 0 ? effectiveTriggeredBuckets.length > 0 : true;
      if (!hasActiveTriggeredBuckets) {
        effectiveLevel = 'ok';
      }
    }

    if (!snapshot.triggered || effectiveLevel === 'ok' || !hasActiveTriggeredBuckets) {
      if (cid && conversations[cid]?.sig) { delete conversations[cid].sig; mutated = true; delete conversations[cid]; }
    } else {
      const effectiveSnapshot =
        effectiveTriggeredBuckets.length > 0
          ? { ...snapshot, level: effectiveLevel, triggeredBuckets: effectiveTriggeredBuckets }
          : { ...snapshot, level: effectiveLevel };
      const triggeredIds = [...effectiveTriggeredBuckets].sort().join(',');
      const acctKey = String(snapshot.activeAccountId || snapshot.activeMaskedEmail || 'active');
      // Level is part of the signature so a conversation alerted at 'soft' alerts
      // again when it later drops to 'hard', while same-level duplicates stay quiet.
      const sig = `${acctKey}|${effectiveLevel}|${triggeredIds}|${settings.autoSwitchEnabled ? 1 : 0}|${settings.autoResumeEnabled ? 1 : 0}`;

      if (!cid || conversations[cid]?.sig !== sig) {
        if (cid) { conversations[cid] = { ...conversations[cid], sig, alertedAt: new Date(nowMs).toISOString() }; mutated = true; }
        // Do NOT attach `metadata` (`map<string, string>`) on HookSystemMessage:
        // Antigravity language_server 2.38.0/2.39.0 `utils.ScrubInternalFields`
        // (`proto_utils.go:34`) panics with `cannot convert string to message`
        // whenever a protobuf map has scalar string values.
        injectSteps.push({
          systemMessage: {
            systemMessage: formatAlertMessage(effectiveSnapshot, settings, cid, effectiveLevel),
          },
        });
      }
    }
  }

  if (mutated) {
    const entries = Object.entries(conversations);
    if (entries.length > MAX_STATE_CONVERSATIONS) { entries.sort((a, b) => Date.parse(String(b[1]?.alertedAt || '')) - Date.parse(String(a[1]?.alertedAt || ''))); atomicWriteJson(hookStatePath, { v: 1, conversations: Object.fromEntries(entries.slice(0, MAX_STATE_CONVERSATIONS)) }); }
    else atomicWriteJson(hookStatePath, { v: 1, conversations });
  }
  if (!injectSteps.length) return EMPTY_RESPONSE;
  return { injectSteps };

}

export function evaluateHookInput(
  input = {},
  env = process.env,
  { nowMs = Date.now(), triggerMinIntervalMs = DEFAULT_TRIGGER_MIN_INTERVAL_MS } = {}
) {
  const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const eventName = typeof input?.hookEventName === 'string' ? input.hookEventName.trim() : '';
  try {
    if (eventName === 'PostInvocation') {
      return handlePostInvocation(input, env, { nowMs: currentMs, triggerMinIntervalMs });
    }
    return handlePreInvocation(input, env, { nowMs: currentMs });
  } catch {
    return eventName === 'PostInvocation' ? POST_INVOCATION_RESPONSE : EMPTY_RESPONSE;
  }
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

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (isEntryScript()) {
  readStdinUtf8()
    .then((raw) => {
      const input = raw && raw.trim() ? JSON.parse(raw) : {};
      const out = evaluateHookInput(input, process.env);
      process.stdout.write(JSON.stringify(out) + '\n');
    })
    .catch(() => {
      process.stdout.write(JSON.stringify(EMPTY_RESPONSE) + '\n');
    });
}
