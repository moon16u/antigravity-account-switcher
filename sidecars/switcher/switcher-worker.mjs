import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { callLsRpc } from './active-work.mjs';
import { isDarwinLanguageServerCommand, measureAntigravityMemory, parseTasklistMemoryCsv } from './memory-monitor.mjs';
import {
  buildRelaunchEnv,
  clearCredentialUserScope,
  detectRuntime,
  readRunInBackgroundSetting,
  relaunchAntigravity,
  resolveLanguageServerCandidates,
  resolveRelaunchArgList,
  resolveWindowsDirs,
  syncOnboardingLastLoginUsername,
} from './platform.mjs';
import {
  discoverLiveHub,
  loadGuardSettings,
  snapshotDaemonHubKeys,
  snapshotDaemonHubPids,
} from './quota-guard.mjs';
import { readActiveTokenRaw, removeActiveTokenRaw, writeActiveTokenRaw } from './token-store.mjs';
import {
  acquireSwitchLock,
  appendSwitchLog,
  assertInsideDir,
  assertNotSymlink,
  isValidConversationId,
  decryptPayload,
  getOrCreateKey,
  maskEmail,
  normalizeEmail,
  ownsSwitchLock,
  parseAndValidateTokenRaw,
  releaseSwitchLock,
  resolvePaths,
  SWITCH_JOB_LOCK_TTL_MS,
  transferSwitchLock,
  writeLastSwitchResult,
} from './vault.mjs';

export { readRunInBackgroundSetting };

const JOB_NAME_RE = /^job-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.enc\.json$/i;

function splitCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export function parseWindowsTasklistCsv(rawBuf, { excludePids = [] } = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf || ''), 'latin1');
  const lines = buf.toString('latin1').split(/\r?\n/).filter(Boolean);
  const excludeSet = new Set(
    (Array.isArray(excludePids) ? excludePids : [])
      .map((n) => Number(n))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
  );
  let totalCount = 0;
  const pids = [];
  const visibleWindowPids = [];

  for (const line of lines) {
    const fields = splitCsvLine(line);
    if (fields.length < 9 || fields[0].toLowerCase() !== 'antigravity.exe') {
      continue;
    }
    const pid = Number(fields[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || excludeSet.has(pid)) {
      continue;
    }
    totalCount += 1;
    pids.push(pid);

    const titleLatin1 = fields[fields.length - 1];
    const titleTrimmed = titleLatin1.trim();
    const titleBuf = Buffer.from(titleLatin1, 'latin1');
    const isGbkPlaceholder =
      titleBuf.length === 4 &&
      titleBuf[0] === 0xd4 &&
      titleBuf[1] === 0xdd &&
      titleBuf[2] === 0xc8 &&
      titleBuf[3] === 0xb1;
    const isUtf8Placeholder = titleBuf.toString('utf8').trim() === '暂缺';
    const isHeadless =
      !titleTrimmed ||
      titleTrimmed === 'N/A' ||
      titleTrimmed === 'OleMainThreadWndName' ||
      isGbkPlaceholder ||
      isUtf8Placeholder;

    if (!isHeadless) {
      visibleWindowPids.push(pid);
    }
  }

  return { totalCount, pids, visibleWindowPids };
}

export function buildWindowsForceKillArgBatches(pids, { selfPid = process.pid, chunkSize = 25 } = {}) {
  const unique = [];
  const seen = new Set();
  const size = Number.isSafeInteger(chunkSize) && chunkSize > 0 ? chunkSize : 25;
  for (const rawPid of Array.isArray(pids) ? pids : []) {
    const pid = Number(rawPid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid || seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    unique.push(pid);
  }
  const batches = [];
  for (let i = 0; i < unique.length; i += size) {
    const args = ['/F'];
    for (const pid of unique.slice(i, i + size)) {
      args.push('/PID', String(pid));
    }
    batches.push(args);
  }
  return batches;
}

function forceKillWindowsPids(taskkillExe, pids) {
  const batches = buildWindowsForceKillArgBatches(pids);
  for (const args of batches) {
    try {
      execFileSync(taskkillExe, args, {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      // Ignore if process already exited
    }
  }
}

function inspectWindowsAntigravity(tasklistExe, excludePids = []) {
  if (!tasklistExe || !existsSync(tasklistExe)) {
    return { totalCount: 0, pids: [], visibleWindowPids: [] };
  }
  try {
    const rawBuf = execFileSync(tasklistExe, ['/FI', 'IMAGENAME eq Antigravity.exe', '/V', '/FO', 'CSV', '/NH'], {
      timeout: 5000,
      windowsHide: true,
    });
    return parseWindowsTasklistCsv(rawBuf, { excludePids });
  } catch {
    return { totalCount: 0, pids: [], visibleWindowPids: [] };
  }
}

function findWindowsLanguageServerCount(tasklistExe) {
  if (!tasklistExe || !existsSync(tasklistExe)) return 0;
  try {
    const rawBuf = execFileSync(tasklistExe, ['/FI', 'IMAGENAME eq language_server.exe', '/NH'], {
      timeout: 5000,
      windowsHide: true,
    });
    const text = rawBuf.toString('latin1');
    return text.split(/\r?\n/).filter((line) => /language_server\.exe/i.test(line)).length;
  } catch {
    return 0;
  }
}

function scanLinuxProc(matcher) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const results = [];
  let entries;
  try {
    entries = readdirSync('/proc');
  } catch {
    return results;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      if (myUid >= 0 && statSync(`/proc/${pid}`).uid !== myUid) continue;
      const rawCmd = readFileSync(`/proc/${pid}/cmdline`);
      const argv0 = rawCmd.toString('utf8').split('\0')[0] || '';
      if (argv0 && matcher(argv0, pid)) {
        results.push({ pid, argv0 });
      }
    } catch {
      // Process may have already exited
    }
  }
  return results;
}

function isLinuxLanguageServerCommand(argv0) {
  return (argv0.includes('/.antigravity-server/bin/') || argv0.includes('/resources/bin/')) &&
    basename(argv0) === 'language_server';
}

export function findLinuxLanguageServerPids() {
  return scanLinuxProc(isLinuxLanguageServerCommand).map((r) => r.pid);
}

function readLinuxLanguageServerStarttime(pid, procRoot) {
  const dir = join(procRoot, String(pid));
  const readStarttime = () => {
    const stat = readFileSync(join(dir, 'stat'), 'utf8');
    const end = stat.lastIndexOf(')');
    // The fields after comm begin at field 3 (state). Start time is field 22.
    return end < 0 ? '' : stat.slice(end + 1).trim().split(/\s+/)[19] || '';
  };
  try {
    const starttime = readStarttime();
    if (!/^\d+$/.test(starttime)) return null;
    const [argv0] = readFileSync(join(dir, 'cmdline'), 'utf8').split('\0');
    return isLinuxLanguageServerCommand(argv0) && readStarttime() === starttime ? starttime : null;
  } catch {
    return null;
  }
}

function findLinuxAntigravityDesktopInfo() {
  const hits = scanLinuxProc((argv0) => {
    const base = basename(argv0).toLowerCase();
    return base === 'antigravity' || base === 'antigravity.bin';
  });
  let capturedLinuxExe = '';
  for (const hit of hits) {
    try {
      const target = readlinkSync(`/proc/${hit.pid}/exe`);
      if (target && existsSync(target)) {
        capturedLinuxExe = target;
        break;
      }
    } catch {
      // Ignore vanished proc exe link
    }
  }
  return { pids: hits.map((r) => r.pid), capturedLinuxExe };
}

export function findDarwinAntigravityPids({ execFn = execFileSync } = {}) {
  const guiPids = [];
  const lsPids = [];
  try {
    const out = execFn('/bin/ps', ['-ww', '-eo', 'pid=,args='], { encoding: 'utf8', timeout: 2000 });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmd = m[2];
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
      if (isDarwinLanguageServerCommand(cmd)) {
        lsPids.push(pid);
      } else if (/^\S*\/Antigravity\.app\/Contents\/MacOS\//.test(cmd)) {
        guiPids.push(pid);
      }
    }
  } catch {
    // Ignore ps failure
  }
  return { guiPids, lsPids };
}

function sendSigtermToPids(pids) {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ESRCH if already exited
    }
  }
}

async function pollUntil(checkFn, maxMs, intervalMs) {
  const deadline = Date.now() + maxMs;
  let value = checkFn();
  while (Date.now() < deadline && !value.done) {
    await delay(intervalMs);
    value = checkFn();
  }
  return value.state;
}

export function resolveWindowsTaskExecutables(env = process.env, runtime = detectRuntime(env)) {
  const dirs = resolveWindowsDirs(env, runtime);
  const sys32 = dirs.system32 || (runtime === 'win32' ? 'C:\\Windows\\System32' : '/mnt/c/Windows/System32');
  const tasklistExe = runtime === 'win32' ? join(sys32, 'tasklist.exe') : `${sys32}/tasklist.exe`;
  const taskkillExe = runtime === 'win32' ? join(sys32, 'taskkill.exe') : `${sys32}/taskkill.exe`;
  return { sys32, tasklistExe, taskkillExe };
}

function getLanguageServerPids(env, runtime) {
  if (runtime === 'win32') {
    const { tasklistExe } = resolveWindowsTaskExecutables(env, runtime);
    try {
      const out = execFileSync(tasklistExe, ['/FI', 'IMAGENAME eq language_server.exe', '/FO', 'CSV', '/NH'], {
        timeout: 2500,
        windowsHide: true,
      });
      return parseTasklistMemoryCsv(out, { imageNames: ['language_server.exe'] }).pids;
    } catch {
      return [];
    }
  }
  if (runtime === 'darwin') return findDarwinAntigravityPids().lsPids;
  return findLinuxLanguageServerPids();
}

export async function stopWindowsOrWslAntigravity(paths, env, runtime) {
  const { tasklistExe, taskkillExe } = resolveWindowsTaskExecutables(env, runtime);
  const excludePids = runtime === 'win32' ? [process.pid] : [];

  const runInBackground = readRunInBackgroundSetting(env, runtime);
  let winState = inspectWindowsAntigravity(tasklistExe, excludePids);
  let lsSigtermSent = false;

  const countLsRemaining = () =>
    runtime === 'win32' ? findWindowsLanguageServerCount(tasklistExe) : findLinuxLanguageServerPids().length;

  if (winState.totalCount > 0 && existsSync(taskkillExe)) {
    if (winState.visibleWindowPids.length > 0) {
      for (const pid of winState.visibleWindowPids) {
        try {
          execFileSync(taskkillExe, ['/PID', String(pid)], { stdio: 'ignore', timeout: 5000, windowsHide: true });
        } catch {
          // Ignore if already closed
        }
      }

      if (runInBackground) {
        winState = await pollUntil(
          () => {
            const st = inspectWindowsAntigravity(tasklistExe, excludePids);
            return { done: st.visibleWindowPids.length === 0 || st.totalCount === 0, state: st };
          },
          2000,
          150
        );
        appendSwitchLog(paths, `WIN_CLOSED_TRAY_MODE remaining=${winState.totalCount}`);
      } else {
        winState = await pollUntil(
          () => {
            const st = inspectWindowsAntigravity(tasklistExe, excludePids);
            return { done: st.totalCount === 0, state: st };
          },
          5000,
          150
        );
        if (winState.totalCount === 0) {
          appendSwitchLog(paths, 'WIN_GRACEFUL_QUIT_OK');
        }
      }
    }

    if (winState.totalCount > 0) {
      if (runtime === 'wsl') {
        const earlyLs = findLinuxLanguageServerPids();
        if (earlyLs.length > 0) {
          sendSigtermToPids(earlyLs);
          lsSigtermSent = true;
          appendSwitchLog(paths, `LS_SIGTERM count=${earlyLs.length}`);
        }
      }

      appendSwitchLog(paths, runInBackground ? 'TASKKILL_TRAY_QUIT' : 'TASKKILL_FORCE');
      if (runtime === 'win32') {
        forceKillWindowsPids(taskkillExe, winState.pids);
        let stragglerKillPasses = 0;
        await pollUntil(
          () => {
            const st = inspectWindowsAntigravity(tasklistExe, excludePids);
            if (st.totalCount > 0 && st.pids.length > 0 && stragglerKillPasses < 2) {
              stragglerKillPasses += 1;
              forceKillWindowsPids(taskkillExe, st.pids);
            }
            return { done: st.totalCount === 0, state: st };
          },
          2000,
          150
        );
      } else {
        try {
          execFileSync(taskkillExe, ['/IM', 'Antigravity.exe', '/T', '/F'], {
            stdio: 'ignore',
            timeout: 5000,
            windowsHide: true,
          });
        } catch {
          // Ignore if already exited
        }
        await pollUntil(
          () => {
            const st = inspectWindowsAntigravity(tasklistExe, excludePids);
            return { done: st.totalCount === 0, state: st };
          },
          2000,
          150
        );
      }
    }
  }

  let lsRemaining = await pollUntil(
    () => {
      const cnt = countLsRemaining();
      return { done: cnt === 0, state: cnt };
    },
    350,
    100
  );

  if (lsRemaining > 0 && runtime === 'wsl') {
    const pids = findLinuxLanguageServerPids();
    if (!lsSigtermSent && pids.length > 0) {
      appendSwitchLog(paths, `LS_SIGTERM count=${pids.length}`);
    }
    sendSigtermToPids(pids);
    lsRemaining = await pollUntil(
      () => {
        const cnt = findLinuxLanguageServerPids().length;
        return { done: cnt === 0, state: cnt };
      },
      4000,
      100
    );
  } else if (lsRemaining > 0 && runtime === 'win32') {
    lsRemaining = await pollUntil(
      () => {
        const cnt = findWindowsLanguageServerCount(tasklistExe);
        return { done: cnt === 0, state: cnt };
      },
      4000,
      150
    );
    if (lsRemaining > 0 && existsSync(taskkillExe)) {
      appendSwitchLog(paths, 'WIN_LS_FORCE_CLEAN');
      try {
        execFileSync(taskkillExe, ['/IM', 'language_server.exe', '/F'], {
          stdio: 'ignore',
          timeout: 5000,
          windowsHide: true,
        });
      } catch {
        // Ignore
      }
      lsRemaining = await pollUntil(
        () => {
          const cnt = findWindowsLanguageServerCount(tasklistExe);
          return { done: cnt === 0, state: cnt };
        },
        2000,
        150
      );
    }
  }

  appendSwitchLog(paths, `LS_WAIT_DONE remaining=${lsRemaining}`);
  if (lsRemaining > 0) {
    throw new Error('LS_STILL_RUNNING');
  }
  return {};
}

async function stopDarwinAntigravity(paths) {
  if (existsSync('/usr/bin/osascript')) {
    try {
      execFileSync('/usr/bin/osascript', ['-e', 'tell application "Antigravity" to quit'], {
        stdio: 'ignore',
        timeout: 3000,
      });
    } catch {
      // Ignore if app already closed
    }
  }

  let state = await pollUntil(
    () => {
      const cur = findDarwinAntigravityPids();
      return { done: cur.guiPids.length === 0 && cur.lsPids.length === 0, state: cur };
    },
    5000,
    150
  );

  if (state.guiPids.length > 0 || state.lsPids.length > 0) {
    appendSwitchLog(paths, `MACOS_SIGTERM gui=${state.guiPids.length} ls=${state.lsPids.length}`);
    sendSigtermToPids([...state.guiPids, ...state.lsPids]);
    state = await pollUntil(
      () => {
        const cur = findDarwinAntigravityPids();
        return { done: cur.guiPids.length === 0 && cur.lsPids.length === 0, state: cur };
      },
      2500,
      150
    );
  }

  appendSwitchLog(paths, `LS_WAIT_DONE remaining=${state.lsPids.length}`);
  if (state.lsPids.length > 0) {
    throw new Error('LS_STILL_RUNNING');
  }
  return {};
}

async function stopLinuxAntigravity(paths) {
  const desktop = findLinuxAntigravityDesktopInfo();
  const lsPids = findLinuxLanguageServerPids();
  const initialTargets = [...desktop.pids, ...lsPids];
  if (initialTargets.length > 0) {
    appendSwitchLog(paths, `LINUX_SIGTERM gui=${desktop.pids.length} ls=${lsPids.length}`);
    sendSigtermToPids(initialTargets);
  }

  const remainingLs = await pollUntil(
    () => {
      const remDesktop = findLinuxAntigravityDesktopInfo();
      const remLs = findLinuxLanguageServerPids();
      return { done: remDesktop.pids.length === 0 && remLs.length === 0, state: remLs.length };
    },
    5000,
    150
  );

  appendSwitchLog(paths, `LS_WAIT_DONE remaining=${remainingLs}`);
  if (remainingLs > 0) {
    throw new Error('LS_STILL_RUNNING');
  }
  return { capturedLinuxExe: desktop.capturedLinuxExe };
}

async function stopAntigravityAndWait(paths, env = process.env, runtime = detectRuntime(env)) {
  await delay(150);
  if (runtime === 'darwin') return stopDarwinAntigravity(paths);
  if (runtime === 'linux') return stopLinuxAntigravity(paths);
  return stopWindowsOrWslAntigravity(paths, env, runtime);
}

function isRegularNonSymlinkFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function resolveAgentApiCommand(
  resume = {},
  env = process.env,
  runtime = detectRuntime(env),
  { appDataDir = '', isRegularFn = isRegularNonSymlinkFile, lsCandidates = null } = {}
) {
  const candidates = [];
  const pushUnique = (p) => {
    const val = typeof p === 'string' ? p.trim() : '';
    if (val && !candidates.includes(val)) {
      candidates.push(val);
    }
  };

  pushUnique(resume?.agentApiExe);
  pushUnique(env?.ANTIGRAVITY_AGENTAPI_EXE);
  if (appDataDir) {
    pushUnique(join(appDataDir, 'bin', runtime === 'win32' ? 'agentapi.exe' : 'agentapi'));
  }
  const lsList = Array.isArray(lsCandidates) ? lsCandidates : resolveLanguageServerCandidates(env, runtime);
  for (const cand of lsList) {
    pushUnique(cand);
  }

  for (const bin of candidates) {
    if (!isRegularFn(bin)) continue;
    const base = basename(bin).toLowerCase();
    if (base.startsWith('agentapi')) {
      return { bin, prefixArgs: [] };
    }
    return { bin, prefixArgs: ['agentapi'] };
  }
  return null;
}

export async function waitForConversationIdleBeforeStop(
  paths,
  waitCfg,
  env = process.env,
  { rpcFn = callLsRpc, delayFn = delay, pollIntervalMs = 400 } = {}
) {
  const cid = typeof waitCfg?.conversationId === 'string' ? waitCfg.conversationId.trim() : '';
  if (!isValidConversationId(cid)) {
    return { settled: false, reason: 'INVALID_CONVERSATION_ID', waitedMs: 0 };
  }

  const minDelayMs =
    typeof waitCfg?.minDelayMs === 'number' && Number.isFinite(waitCfg.minDelayMs) && waitCfg.minDelayMs >= 0
      ? Math.min(15_000, Math.round(waitCfg.minDelayMs))
      : 1500;
  const maxWaitMs =
    typeof waitCfg?.maxWaitMs === 'number' && Number.isFinite(waitCfg.maxWaitMs) && waitCfg.maxWaitMs > 0
      ? Math.min(20_000, Math.round(waitCfg.maxWaitMs))
      : 10_000;
  const fallbackDelayMs =
    typeof waitCfg?.fallbackDelayMs === 'number' && Number.isFinite(waitCfg.fallbackDelayMs) && waitCfg.fallbackDelayMs >= 0
      ? Math.min(15_000, Math.round(waitCfg.fallbackDelayMs))
      : 3000;

  const overallStartedAt = Date.now();
  if (minDelayMs > 0) {
    await delayFn(minDelayMs);
  }
  const startedAt = Date.now();

  while (Date.now() - startedAt < maxWaitMs) {
    const res = await Promise.resolve()
      .then(() => rpcFn(env, 'GetAllCascadeTrajectories', { timeoutMs: 1500 }))
      .catch(() => null);

    if (res === null || res === undefined) {
      const elapsedSoFar = Date.now() - overallStartedAt;
      const remaining = Math.max(0, fallbackDelayMs - elapsedSoFar);
      if (remaining > 0) {
        await delayFn(remaining);
      }
      const waitedMs = Date.now() - overallStartedAt;
      return { settled: false, reason: 'RPC_UNAVAILABLE', waitedMs };
    }

    if (res.trajectorySummaries && typeof res.trajectorySummaries === 'object' && !Array.isArray(res.trajectorySummaries)) {
      const entry = Object.prototype.hasOwnProperty.call(res.trajectorySummaries, cid)
        ? res.trajectorySummaries[cid]
        : undefined;
      if (
        !entry ||
        (entry.status !== 'CASCADE_RUN_STATUS_RUNNING' && entry.status !== 'CASCADE_RUN_STATUS_BUSY')
      ) {
        const waitedMs = Date.now() - overallStartedAt;
        appendSwitchLog(paths, `TURN_IDLE_BEFORE_STOP cid=${cid} waitedMs=${waitedMs}`);
        return { settled: true, reason: 'IDLE', waitedMs };
      }
    }

    await delayFn(pollIntervalMs);
  }

  const waitedMs = Date.now() - overallStartedAt;
  appendSwitchLog(paths, `TURN_IDLE_TIMEOUT cid=${cid} waitedMs=${waitedMs}`);
  return { settled: false, reason: 'TIMEOUT', waitedMs };
}

function matchesTargetEmail(userStatus, targetEmail) {
  const reportedEmail = normalizeEmail(userStatus?.email);
  return Boolean(reportedEmail && reportedEmail === normalizeEmail(targetEmail));
}

function getHubStatus(hub, env, deadline, rpcFn) {
  if (Object.hasOwn(hub, 'statusPayload') || Object.hasOwn(hub, 'userStatus')) {
    return hub.statusPayload ?? { userStatus: hub.userStatus };
  }
  const hubEnv = {
    ...env,
    ANTIGRAVITY_LS_ADDRESS: hub.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
  };
  return probeBeforeDeadline(deadline, (budget) => rpcFn(hubEnv, 'GetUserStatus', budget));
}

function verifyNewHubAccount(status, mode, targetEmail) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return false;
  const { userStatus } = status;
  if (mode === 'switch') return matchesTargetEmail(userStatus, targetEmail);
  if (userStatus != null && (typeof userStatus !== 'object' || Array.isArray(userStatus))) return false;
  const reportedEmail = userStatus?.email;
  return mode === 'new-login' && (reportedEmail == null || (typeof reportedEmail === 'string' && !reportedEmail.trim()));
}

export async function resumeConversationAfterRelaunch(
  paths,
  resume,
  env = process.env,
  {
    previousHubPids = new Set(),
    previousHubKeys = new Set(),
    verifiedHub = null,
    targetEmail = '',
    runtime = detectRuntime(env),
    timeoutMs = 45_000,
    pollIntervalMs = 1000,
    postHubReadyDelayMs = 3000,
    discoverFn = discoverLiveHub,
    rpcFn = callLsRpc,
    execFn = execFileSync,
    delayFn = delay,
    cmdInfo = null,
  } = {}
) {
  const cid = typeof resume?.conversationId === 'string' ? resume.conversationId.trim() : '';
  if (!isValidConversationId(cid)) {
    return { ok: false, reason: 'INVALID_CONVERSATION_ID' };
  }

  const resolvedCmd =
    cmdInfo || resolveAgentApiCommand(resume, env, runtime, { appDataDir: paths?.appDataDir || '' });
  if (!resolvedCmd) {
    appendSwitchLog(paths, `AUTO_RESUME_FAILED cid=${cid} reason=MISSING_AGENTAPI_BIN`);
    return { ok: false, reason: 'MISSING_AGENTAPI_BIN' };
  }

  if (!verifiedHub && !normalizeEmail(targetEmail)) {
    appendSwitchLog(paths, `AUTO_RESUME_FAILED cid=${cid} reason=MISSING_TARGET_EMAIL`);
    return { ok: false, reason: 'MISSING_TARGET_EMAIL' };
  }

  const deadline = Date.now() + timeoutMs;
  const probeEnv = buildRelaunchEnv(env);
  const mismatchedPids = new Set();
  let liveHub = verifiedHub;
  while (!liveHub && Date.now() < deadline) {
    const excludePids = new Set([...previousHubPids, ...mismatchedPids]);
    const candidate = await probeBeforeDeadline(deadline, (budget) => discoverFn(probeEnv, {
      appDataDir: paths?.appDataDir || '',
      excludePids,
      skipPids: mismatchedPids,
      excludeHubKeys: previousHubKeys,
      rpcFn,
      ...budget,
    }), 1500);
    const isFreshHub = Boolean(
      previousHubKeys.size > 0 && candidate?.hubKey && !previousHubKeys.has(candidate.hubKey)
    );
    const pidBlocked = mismatchedPids.has(candidate?.pid) || (!isFreshHub && excludePids.has(candidate?.pid));
    if (candidate?.lsAddress && candidate.csrfToken && !pidBlocked) {
      const status = await getHubStatus(candidate, probeEnv, deadline, rpcFn);
      if (Date.now() < deadline && verifyNewHubAccount(status, 'switch', targetEmail)) {
        liveHub = candidate;
        break;
      }
      if (Number.isSafeInteger(candidate.pid) && candidate.pid > 0) {
        mismatchedPids.add(candidate.pid);
        continue;
      }
    }
    // Revisit candidates on the next pass in case their accounts are still loading.
    mismatchedPids.clear();
    const remaining = deadline - Date.now();
    if (remaining > 0) await delayFn(Math.min(pollIntervalMs, remaining));
  }

  if (!liveHub || !liveHub.lsAddress || !liveHub.csrfToken) {
    appendSwitchLog(paths, `AUTO_RESUME_FAILED cid=${cid} reason=HUB_DISCOVERY_TIMEOUT`);
    return { ok: false, reason: 'HUB_DISCOVERY_TIMEOUT' };
  }

  if (typeof postHubReadyDelayMs === 'number' && Number.isFinite(postHubReadyDelayMs) && postHubReadyDelayMs > 0) {
    const readyDelayMs = Math.min(postHubReadyDelayMs, deadline - Date.now());
    if (readyDelayMs > 0) {
      appendSwitchLog(paths, `AUTO_RESUME_WAIT_MCP ms=${readyDelayMs}`);
      await delayFn(readyDelayMs);
    }
  }

  const sendEnv = {
    ...probeEnv,
    ANTIGRAVITY_LS_ADDRESS: liveHub.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: liveHub.csrfToken,
  };
  const trajectories = await probeBeforeDeadline(deadline, (budget) => rpcFn(sendEnv, 'GetAllCascadeTrajectories', budget), 2000);
  const summaries = trajectories?.trajectorySummaries;
  const entry =
    summaries && typeof summaries === 'object' && Object.hasOwn(summaries, cid) ? summaries[cid] : null;
  const status = typeof entry?.status === 'string' ? entry.status : '';
  if (status === 'CASCADE_RUN_STATUS_RUNNING' || status === 'CASCADE_RUN_STATUS_BUSY') {
    appendSwitchLog(paths, `AUTO_RESUME_SKIPPED_ALREADY_RUNNING cid=${cid} status=${status} pid=${liveHub.pid || 0}`);
    return { ok: true, skipped: true, reason: 'ALREADY_RUNNING', pid: liveHub.pid || 0 };
  }

  const sendTimeoutMs = Math.min(15_000, deadline - Date.now());
  if (sendTimeoutMs <= 0) {
    appendSwitchLog(paths, `AUTO_RESUME_FAILED cid=${cid} reason=AUTO_RESUME_TIMEOUT`);
    return { ok: false, reason: 'AUTO_RESUME_TIMEOUT' };
  }
  const msg =
    typeof resume?.message === 'string' && resume.message.trim()
      ? resume.message.trim().slice(0, 500)
      : '账号已切换完成，请继续刚才未完成的任务。';

  try {
    execFn(resolvedCmd.bin, [...resolvedCmd.prefixArgs, 'send-message', cid, msg], {
      env: sendEnv,
      timeout: sendTimeoutMs,
      windowsHide: true,
      stdio: 'pipe',
    });
    appendSwitchLog(paths, `AUTO_RESUME_SENT cid=${cid} pid=${liveHub.pid || 0}`);
    return { ok: true, pid: liveHub.pid || 0 };
  } catch (err) {
    const reason = String(err?.code || err?.message || 'EXEC_FAILED')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 80);
    appendSwitchLog(paths, `AUTO_RESUME_FAILED cid=${cid} reason=${reason}`);
    return { ok: false, reason: 'EXEC_FAILED' };
  }
}

const WIN_NOTIFY_PYTHON =
  "import ctypes, os; ctypes.windll.user32.MessageBoxW(0, os.environ.get('AGY_SWITCH_NOTIFY_BODY', ''), os.environ.get('AGY_SWITCH_NOTIFY_TITLE', ''), 0x30)";

export function notifyWindowsSwitchFailure(code, env = process.env, { spawnFn = spawn } = {}) {
  const title = 'Antigravity Account Switcher';
  const body =
    code === 'RELAUNCH_FAILED'
      ? 'Account credentials were updated, but Antigravity did not relaunch automatically. Please open Antigravity manually.'
      : code === 'KEYRING_CLEAR_FAILED'
        ? 'Account switched, but Windows Credential Manager could not be cleared cleanly. Please verify the active account in Antigravity.'
        : 'The last account switch encountered an issue. Please open Antigravity and check the Account Switcher panel.';
  const notifyEnv = {
    ...env,
    AGY_SWITCH_NOTIFY_TITLE: title,
    AGY_SWITCH_NOTIFY_BODY: body,
  };
  const home = homedir();
  const cwd = existsSync(home) ? home : tmpdir();
  const launch = (bin, args, onFail) => {
    try {
      const child = spawnFn(bin, args, {
        detached: true,
        stdio: 'ignore',
        cwd,
        env: notifyEnv,
        windowsHide: true,
      });
      child?.on?.('error', () => {
        if (onFail) onFail();
      });
      child?.unref?.();
      return true;
    } catch {
      if (onFail) return onFail();
      return false;
    }
  };
  return launch('python', ['-c', WIN_NOTIFY_PYTHON], () =>
    launch('py', ['-3', '-c', WIN_NOTIFY_PYTHON], null)
  );
}

function logBestEffort(paths, message) {
  try { appendSwitchLog(paths, message); } catch {}
}

function recordLastSwitchResultBestEffort(paths, result) {
  try { writeLastSwitchResult(paths, result); } catch {}
}

function assertSwitchLock(paths, lockToken) {
  if (lockToken && !ownsSwitchLock(paths, lockToken)) throw new Error('SWITCH_LOCK_LOST');
}

function applyJobCredentials(paths, job, validatedTokenRaw, targetMasked, effectiveEnv, runtime, dryRun, tokenStoreOpts = {}) {
  if (job.mode === 'switch') {
    const written = writeActiveTokenRaw(paths, validatedTokenRaw, effectiveEnv, { runtime, ...(tokenStoreOpts || {}) });
    const keyringState = written.keyringState || 'na';
    const slot = written.slot || 'legacy';
    logBestEffort(
      paths,
      `TOKEN_WRITTEN target=${targetMasked} store=${written.target} keyringCleared=${written.keyringCleared ? 1 : 0} keyringState=${keyringState} slot=${slot}${dryRun ? ' DRY_RUN' : ''}`
    );
    if (!dryRun) {
      const scopeClear = clearCredentialUserScope(effectiveEnv, runtime);
      if (scopeClear.removed || scopeClear.reason === 'unsafe_file' || scopeClear.reason === 'error') {
        logBestEffort(paths, `CREDENTIAL_SCOPE_CLEANUP removed=${scopeClear.removed ? 1 : 0} reason=${scopeClear.reason}`);
      }
    }
    if (job.syncOnboarding !== true) logBestEffort(paths, 'ONBOARDING_SYNC skipped=disabled');
    else if (!dryRun) {
      const sync = syncOnboardingLastLoginUsername(job.targetEmail, effectiveEnv, runtime);
      logBestEffort(paths, `ONBOARDING_SYNC updated=${sync.updated ? 1 : 0} reason=${sync.reason}`);
    }
    return { written, keyringState, slot };
  }
  if (job.mode === 'new-login') {
    const removed = removeActiveTokenRaw(paths, effectiveEnv, { runtime, ...(tokenStoreOpts || {}) });
    const keyringState = removed.keyringState || 'na';
    logBestEffort(
      paths,
      `TOKEN_REMOVED_FOR_NEW_LOGIN keyring=${removed.keyringRemoved ? 1 : 0} keyringState=${keyringState} file=${removed.fileRemoved ? 1 : 0}${dryRun ? ' DRY_RUN' : ''}`
    );
    if (!dryRun) {
      const scopeClear = clearCredentialUserScope(effectiveEnv, runtime);
      if (scopeClear.removed || scopeClear.reason === 'unsafe_file' || scopeClear.reason === 'error') {
        logBestEffort(paths, `CREDENTIAL_SCOPE_CLEANUP removed=${scopeClear.removed ? 1 : 0} reason=${scopeClear.reason}`);
      }
    }
    return { removed, keyringState, slot: 'legacy' };
  }
  return { keyringState: 'na', slot: 'legacy' };
}

async function probeBeforeDeadline(deadline, probe, maxProbeMs = 1200) {
  const timeoutMs = Math.min(maxProbeMs, deadline - Date.now());
  if (timeoutMs <= 0) return null;
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, timeoutMs);
      }),
      probe({ timeoutMs, signal: controller.signal }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function requestLanguageServerRestart(paths, lsEnv, rpcFn) {
  const restart = await Promise.resolve().then(() => rpcFn(lsEnv, 'Restart', { timeoutMs: 1500 })).catch(() => null);
  if (restart) {
    logBestEffort(paths, 'IN_PLACE_LS_RESTART_RPC_OK');
    return true;
  }
  const exit = await Promise.resolve().then(() => rpcFn(lsEnv, 'Exit', { timeoutMs: 2000 })).catch(() => null);
  logBestEffort(paths, exit ? 'IN_PLACE_LS_EXIT_RPC_OK' : 'IN_PLACE_LS_EXIT_RPC_FAILED');
  return Boolean(exit);
}

export async function attemptInPlaceSwitch(paths, jobCtx, effectiveEnv, runtime, deps = {}) {
  const rpcFn = deps.rpcFn || callLsRpc;
  const discoverFn = deps.discoverFn || discoverLiveHub;
  const delayFn = deps.delayFn || delay;
  const getLsPidsFn = deps.getLsPidsFn || (() => getLanguageServerPids(effectiveEnv, runtime));
  const isDesktopGuiRunningFn = deps.isDesktopGuiRunningFn || (() => {
    if (runtime === 'win32' || runtime === 'wsl') {
      const { tasklistExe } = resolveWindowsTaskExecutables(effectiveEnv, runtime);
      const excludePids = runtime === 'win32' ? [process.pid] : [];
      return inspectWindowsAntigravity(tasklistExe, excludePids).totalCount > 0;
    }
    if (runtime === 'darwin') return findDarwinAntigravityPids().guiPids.length > 0;
    return findLinuxAntigravityDesktopInfo().pids.length > 0;
  });
  if (!isDesktopGuiRunningFn()) {
    appendSwitchLog(paths, 'IN_PLACE_SKIPPED reason=NO_DESKTOP_GUI');
    return { completed: false };
  }
  const liveHub = await discoverFn(effectiveEnv, { appDataDir: paths.appDataDir, rpcFn, timeoutMs: 1500 }).catch(() => null);
  if (!liveHub?.lsAddress || !liveHub?.csrfToken) {
    appendSwitchLog(paths, 'IN_PLACE_SKIPPED reason=NO_LIVE_LS');
    return { completed: false };
  }
  const lsEnv = { ...effectiveEnv, ANTIGRAVITY_LS_ADDRESS: liveHub.lsAddress, ANTIGRAVITY_CSRF_TOKEN: liveHub.csrfToken };
  const previousHubPids = snapshotDaemonHubPids(effectiveEnv, { appDataDir: paths.appDataDir });
  const excludeHubKeys = snapshotDaemonHubKeys(effectiveEnv, { appDataDir: paths.appDataDir });
  if (liveHub.hubKey) excludeHubKeys.add(liveHub.hubKey);
  const liveHubPid = Number(liveHub.pid);
  const hasLiveHubPid = Number.isSafeInteger(liveHubPid) && liveHubPid > 0;
  if (hasLiveHubPid) previousHubPids.add(liveHubPid);
  const allPreExistingLsPids = getLsPidsFn();
  const excluded = new Set([...previousHubPids, ...allPreExistingLsPids]);
  const readIdentity = runtime === 'linux' || runtime === 'wsl'
    ? () => readLinuxLanguageServerStarttime(liveHubPid, deps.procRoot || '/proc')
    : () => getLsPidsFn().includes(liveHubPid) ? liveHubPid : null;
  const identity = hasLiveHubPid && allPreExistingLsPids.includes(liveHubPid) ? readIdentity() : null;
  const isSameLsProcess = () => identity !== null && readIdentity() === identity;

  const { present: hadToken, raw: rawJson, oversize, blocked } =
    readActiveTokenRaw(paths, effectiveEnv, { runtime, allowWindowsKeyringRead: true });
  if (oversize || blocked) {
    logBestEffort(paths, 'IN_PLACE_SKIPPED reason=CREDENTIAL_SNAPSHOT_UNAVAILABLE');
    return { completed: false };
  }
  assertSwitchLock(paths, jobCtx.lockToken);
  const logoutRes = await Promise.resolve().then(() => rpcFn(lsEnv, 'AuthLogout', { timeoutMs: 3000 })).catch(() => null);
  if (!logoutRes) {
    appendSwitchLog(paths, 'IN_PLACE_FALLBACK reason=AUTH_LOGOUT_FAILED');
    return { completed: false };
  }
  let inPlaceKeyringState = 'na';
  try {
    logBestEffort(paths, 'IN_PLACE_AUTH_LOGOUT_OK');
    const pause = Number(jobCtx.relaunchPauseMs) || 0;
    const preExitPauseMs = Math.max(0, Math.min(10_000, Math.round(pause)) - 2000);
    if (preExitPauseMs > 0) {
      logBestEffort(paths, `NATURAL_PAUSE ms=${preExitPauseMs} mode=in-place`);
      await delayFn(preExitPauseMs);
    }
    const applyCredentialsFn = deps.applyCredentialsFn || applyJobCredentials;
    assertSwitchLock(paths, jobCtx.lockToken);
    const credRes = applyCredentialsFn(paths, jobCtx, jobCtx.validatedTokenRaw, jobCtx.targetMasked, effectiveEnv, runtime, false, deps.tokenStoreOpts);
    inPlaceKeyringState = credRes?.keyringState || 'na';
  } catch (err) {
    assertSwitchLock(paths, jobCtx.lockToken);
    logBestEffort(paths, 'IN_PLACE_CREDENTIAL_WRITE_FAILED');
    try {
      if (hadToken) writeActiveTokenRaw(paths, rawJson, effectiveEnv, { runtime });
      else removeActiveTokenRaw(paths, effectiveEnv, { runtime });
    } catch (rollbackErr) {
      throw new Error('CREDENTIAL_ROLLBACK_FAILED', { cause: rollbackErr });
    }
    await requestLanguageServerRestart(paths, lsEnv, rpcFn);
    throw err;
  }

  for (const pid of snapshotDaemonHubPids(effectiveEnv, { appDataDir: paths.appDataDir })) excluded.add(pid);
  for (const key of snapshotDaemonHubKeys(effectiveEnv, { appDataDir: paths.appDataDir })) {
    excludeHubKeys.add(key);
  }
  const activeExcludedLsPids = new Set(getLsPidsFn());
  for (const pid of activeExcludedLsPids) excluded.add(pid);
  const exitSignaled = await requestLanguageServerRestart(paths, lsEnv, rpcFn);
  const waitForExit = async (ms) => {
    const deadline = Date.now() + ms;
    while (isSameLsProcess()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delayFn(Math.min(deps.lsPollMs ?? 150, remaining));
    }
  };
  if (exitSignaled) await waitForExit(deps.lsExitWaitMs ?? 6500);
  if (isSameLsProcess()) {
    if (deps.terminateLsPidsFn) {
      await deps.terminateLsPidsFn([liveHubPid]);
    } else if (runtime === 'win32') {
      const { taskkillExe } = resolveWindowsTaskExecutables(effectiveEnv, runtime);
      forceKillWindowsPids(taskkillExe, [liveHubPid]);
    } else {
      const sendSignal = deps.signalFn || process.kill;
      try { sendSignal(liveHubPid, 'SIGTERM'); } catch {}
      await delayFn(1500);
      if (isSameLsProcess()) {
        try { sendSignal(liveHubPid, 'SIGKILL'); } catch {}
      }
    }
    await waitForExit(deps.lsKillWaitMs ?? 2000);
  }
  if (hasLiveHubPid && !isSameLsProcess()) {
    activeExcludedLsPids.delete(liveHubPid);
  }

  let deadline = Date.now() + (deps.respawnTimeoutMs ?? 12_000);
  const authHydrateTimeoutMs = deps.authHydrateTimeoutMs ?? (deps.respawnTimeoutMs === undefined ? 20_000 : 0);
  const probeEnv = buildRelaunchEnv(effectiveEnv);
  const rejectedPids = new Set();
  let sawFreshHub = false;
  while (Date.now() < deadline) {
    const excludePids = rejectedPids.size ? new Set([...excluded, ...rejectedPids]) : excluded;
    const skipPids = new Set([...activeExcludedLsPids, ...rejectedPids]);
    const newHub = await probeBeforeDeadline(deadline, (budget) => discoverFn(probeEnv, {
      appDataDir: paths.appDataDir, excludePids, skipPids, excludeHubKeys, rpcFn, ...budget,
    }));
    const pid = Number(newHub?.pid);
    const isFreshHub = Boolean(newHub?.hubKey && !excludeHubKeys.has(newHub.hubKey));
    const pidBlocked = rejectedPids.has(pid) || activeExcludedLsPids.has(pid) || (!isFreshHub && excludePids.has(pid));
    if (newHub?.lsAddress && newHub.csrfToken && Number.isSafeInteger(pid) && pid > 0 && !pidBlocked) {
      if (!sawFreshHub) {
        sawFreshHub = true;
        logBestEffort(paths, `IN_PLACE_NEW_HUB_DETECTED pid=${pid}`);
        if (authHydrateTimeoutMs > 0) {
          deadline = Math.max(deadline, Date.now() + authHydrateTimeoutMs);
        }
      }
      const status = await getHubStatus(newHub, probeEnv, deadline, rpcFn);
      if (Date.now() < deadline && verifyNewHubAccount(status, jobCtx.mode, jobCtx.targetEmail)) {
        logBestEffort(paths, `IN_PLACE_SWITCH_OK pid=${pid}`);
        if (jobCtx.resume?.conversationId) {
          const resumeFn = deps.resumeFn || resumeConversationAfterRelaunch;
          await resumeFn(paths, jobCtx.resume, effectiveEnv, { previousHubPids: excluded, previousHubKeys: excludeHubKeys, verifiedHub: newHub, runtime, rpcFn });
        }
        return { completed: true, keyringState: inPlaceKeyringState };
      }
      // Give other hubs a chance before rechecking accounts that may still be loading.
      rejectedPids.add(pid);
      continue;
    }
    rejectedPids.clear();
    const remaining = deadline - Date.now();
    if (remaining > 0) await delayFn(Math.min(deps.respawnPollMs ?? 400, remaining));
  }
  logBestEffort(paths, `IN_PLACE_RESPAWN_TIMEOUT_FALLBACK reason=${sawFreshHub ? 'AUTH_HYDRATION_TIMEOUT' : 'NO_NEW_HUB'}`);
  return { completed: false, credentialsAlreadyApplied: true, excluded };
}

export async function runWorker(jobArg, env = process.env, dataDirArg = '', keyStoreOpts = {}, workerDeps = {}) {
  const { SWITCHER_SWITCH_LOCK_TOKEN: dispatcherToken, ...workerEnv } = env;
  const dataDir = !workerEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR && typeof dataDirArg === 'string' ? dataDirArg : '';
  const paths = resolvePaths(workerEnv, { dataDir });
  const lock = dispatcherToken
    ? transferSwitchLock(paths, dispatcherToken)
    : acquireSwitchLock(paths, { owner: 'worker', ttlMs: SWITCH_JOB_LOCK_TTL_MS });
  if (!lock.ok) throw new Error(dispatcherToken ? 'SWITCH_LOCK_LOST' : 'SWITCH_IN_PROGRESS');
  try {
    await runSwitchJob(paths, jobArg, workerEnv, keyStoreOpts, workerDeps, lock.token);
  } finally {
    releaseSwitchLock(paths, lock.token);
  }
}

async function runSwitchJob(paths, jobArg, env, keyStoreOpts, workerDeps, lockToken) {
  if (typeof jobArg !== 'string' || !jobArg) {
    throw new Error('MISSING_JOB_PATH');
  }
  const resolvedJob = assertInsideDir(paths.jobsDir, jobArg);
  const name = basename(resolvedJob);
  if (!JOB_NAME_RE.test(name)) {
    throw new Error('INVALID_JOB_NAME');
  }
  if (!assertNotSymlink(resolvedJob)) {
    throw new Error('JOB_NOT_FOUND');
  }

  const key = getOrCreateKey(paths, env, keyStoreOpts);
  let job;
  try {
    const envelope = JSON.parse(readFileSync(resolvedJob, 'utf8'));
    job = decryptPayload(envelope, key);
  } finally {
    try {
      unlinkSync(resolvedJob);
    } catch {
      // Best-effort single-use cleanup
    }
  }

  if (!job || (job.mode !== 'switch' && job.mode !== 'new-login' && job.mode !== 'restart')) {
    throw new Error('INVALID_JOB_PAYLOAD');
  }

  const effectiveEnv = { ...env };
  const ctx = job.context && typeof job.context === 'object' ? job.context : {};
  if (typeof ctx.appData === 'string' && ctx.appData) {
    effectiveEnv.APPDATA ||= ctx.appData;
    effectiveEnv.ANTIGRAVITY_WIN_APPDATA ||= ctx.appData;
  }
  if (typeof ctx.localAppData === 'string' && ctx.localAppData) {
    effectiveEnv.LOCALAPPDATA ||= ctx.localAppData;
    effectiveEnv.ANTIGRAVITY_WIN_LOCALAPPDATA ||= ctx.localAppData;
  }
  if (
    !effectiveEnv.ANTIGRAVITY_SWITCHER_RELAUNCH_EXE &&
    typeof ctx.relaunchExe === 'string' &&
    ctx.relaunchExe
  ) {
    effectiveEnv.ANTIGRAVITY_SWITCHER_RELAUNCH_EXE = ctx.relaunchExe;
  }
  if (
    !effectiveEnv.ANTIGRAVITY_APP_STORAGE_PATH &&
    typeof ctx.appStoragePath === 'string' &&
    ctx.appStoragePath
  ) {
    effectiveEnv.ANTIGRAVITY_APP_STORAGE_PATH = ctx.appStoragePath;
  }
  if (!effectiveEnv.ANTIGRAVITY_GEMINI_DIR && typeof ctx.geminiDir === 'string' && ctx.geminiDir) {
    effectiveEnv.ANTIGRAVITY_GEMINI_DIR = ctx.geminiDir;
    paths = resolvePaths(effectiveEnv, { dataDir: paths.dataDir });
  }

  let validatedTokenRaw = '';
  if (job.mode === 'switch') {
    const parsed = parseAndValidateTokenRaw(job.tokenRaw, { fallbackEmail: job.targetEmail || '' });
    validatedTokenRaw = parsed.rawJson;
  }

  const targetMasked = maskEmail(job.targetEmail || '') || '-';
  const dryRun = effectiveEnv.SWITCHER_DRY_RUN === '1';
  const runtime = workerDeps.runtime || detectRuntime(effectiveEnv);
  const sleepFn = workerDeps.delayFn || delay;
  const delayMs =
    typeof job.delayMs === 'number' && Number.isSafeInteger(job.delayMs) && job.delayMs > 0
      ? Math.min(15_000, job.delayMs)
      : 0;
  appendSwitchLog(paths, `START mode=${job.mode} target=${targetMasked} runtime=${runtime}${dryRun ? ' DRY_RUN' : ''}`);

  try {
    let previousHubPids = new Set();
    let previousHubKeys = new Set();
    if (!dryRun && job.resume?.conversationId) {
      previousHubPids = snapshotDaemonHubPids(effectiveEnv, { appDataDir: paths.appDataDir });
      previousHubKeys = snapshotDaemonHubKeys(effectiveEnv, { appDataDir: paths.appDataDir });
    }
    const waitForIdle = !dryRun && job.waitConversationIdle?.conversationId;
    if (waitForIdle) {
      await waitForConversationIdleBeforeStop(paths, job.waitConversationIdle, effectiveEnv, { rpcFn: workerDeps.rpcFn, delayFn: sleepFn });
    } else if (!dryRun && delayMs > 0) {
      appendSwitchLog(paths, `DELAY_BEFORE_STOP ms=${delayMs}`);
      await sleepFn(delayMs);
    }
    if (!dryRun && job.inPlaceSwitch && (waitForIdle || delayMs > 0)) {
      const measureMemory = workerDeps.measureMemoryFn || measureAntigravityMemory;
      const sample = await Promise.resolve().then(() => measureMemory(effectiveEnv, { runtime })).catch(() => null);
      const capMb = Number.isFinite(job.memoryMaxMb) && job.memoryMaxMb > 0
        ? job.memoryMaxMb
        : loadGuardSettings(paths).memoryMaxMb;
      if (sample?.totalMb >= capMb) {
        job.inPlaceSwitch = false;
        logBestEffort(paths, `MEMORY_CAP_FALLBACK totalMb=${sample.totalMb} maxMb=${capMb}`);
      }
    }

    assertSwitchLock(paths, lockToken);
    let inPlaceRes = null;
    if (job.inPlaceSwitch === true && (job.mode === 'switch' || job.mode === 'new-login')) {
      if (dryRun) {
        const dryCredRes = applyJobCredentials(paths, job, validatedTokenRaw, targetMasked, effectiveEnv, runtime, true, workerDeps.tokenStoreOpts);
        appendSwitchLog(paths, 'IN_PLACE_DRY_RUN');
        recordLastSwitchResultBestEffort(paths, {
          ok: true,
          code: 'OK',
          mode: job.mode,
          targetMasked,
          relaunchCode: 'IN_PLACE_DRY_RUN',
          keyringState: dryCredRes?.keyringState || 'na',
        });
        appendSwitchLog(paths, `DONE mode=${job.mode} DRY_RUN`);
        return;
      }
      inPlaceRes = await attemptInPlaceSwitch(paths, { ...job, validatedTokenRaw, targetMasked, lockToken }, effectiveEnv, runtime, workerDeps);
      if (inPlaceRes.completed) {
        const inPlaceKeyringFailed =
          (job.mode === 'switch' || job.mode === 'new-login') &&
          runtime === 'win32' &&
          inPlaceRes.keyringState === 'failed';
        if (inPlaceKeyringFailed) {
          logBestEffort(paths, `KEYRING_CLEAR_FAILED target=${targetMasked}`);
          recordLastSwitchResultBestEffort(paths, {
            ok: false,
            code: 'KEYRING_CLEAR_FAILED',
            mode: job.mode,
            targetMasked,
            relaunchCode: 'IN_PLACE_OK',
            keyringState: 'failed',
          });
        } else {
          recordLastSwitchResultBestEffort(paths, {
            ok: true,
            code: 'OK',
            mode: job.mode,
            targetMasked,
            relaunchCode: 'IN_PLACE_OK',
            keyringState: inPlaceRes.keyringState || 'na',
          });
        }
        logBestEffort(paths, `DONE mode=${job.mode} inPlace=1`);
        return;
      }
    }

    const stopFn = workerDeps.stopFn || stopAntigravityAndWait;
    const relaunchFn = workerDeps.relaunchFn || relaunchAntigravity;
    const resumeFn = workerDeps.resumeFn || resumeConversationAfterRelaunch;
    const checkWinRunningFn =
      workerDeps.checkWinRunningFn ||
      (() => {
        const { tasklistExe } = resolveWindowsTaskExecutables(effectiveEnv, runtime);
        const excludePids = runtime === 'win32' ? [process.pid] : [];
        return inspectWindowsAntigravity(tasklistExe, excludePids).totalCount > 0;
      });
    const pollWinProcessRunning = async (maxMs, intervalMs) => {
      const deadline = Date.now() + Math.max(0, maxMs);
      while (true) {
        const running = await Promise.resolve().then(() => checkWinRunningFn()).catch(() => false);
        if (running) return true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await sleepFn(Math.min(Math.max(10, intervalMs), remaining));
      }
    };

    let stopInfo = {};
    if (!dryRun) {
      if (job.resume?.conversationId) {
        const getLsPids = workerDeps.getLsPidsFn || (() => getLanguageServerPids(effectiveEnv, runtime));
        previousHubPids = new Set([...previousHubPids, ...(inPlaceRes?.excluded ?? []), ...getLsPids()]);
      }
      stopInfo = (await stopFn(paths, effectiveEnv, runtime)) || {};
    }

    assertSwitchLock(paths, lockToken);
    const applyCredentialsFn = workerDeps.applyCredentialsFn || applyJobCredentials;
    const credRes =
      applyCredentialsFn(paths, job, validatedTokenRaw, targetMasked, effectiveEnv, runtime, dryRun, workerDeps.tokenStoreOpts) ||
      { keyringState: 'na' };
    const keyringState = credRes.keyringState || 'na';
    const keyringClearFailed =
      !dryRun &&
      (job.mode === 'switch' || job.mode === 'new-login') &&
      runtime === 'win32' &&
      keyringState === 'failed';
    if (keyringClearFailed) {
      logBestEffort(paths, `KEYRING_CLEAR_FAILED target=${targetMasked}`);
    }

    let relaunchCode = '';
    let relaunchFailed = false;
    if (!dryRun) {
      if (!inPlaceRes?.credentialsAlreadyApplied && typeof job.relaunchPauseMs === 'number' && Number.isFinite(job.relaunchPauseMs) && job.relaunchPauseMs > 0) {
        const pauseMs = Math.min(10_000, Math.round(job.relaunchPauseMs));
        appendSwitchLog(paths, `NATURAL_PAUSE ms=${pauseMs}`);
        await sleepFn(pauseMs);
      }
      let rawRelaunchArgs = job.relaunchArgs;
      if (rawRelaunchArgs === undefined || rawRelaunchArgs === null) {
        try {
          rawRelaunchArgs = loadGuardSettings(paths).relaunchArgs;
        } catch {
          rawRelaunchArgs = '';
        }
      }
      const extraArgs = resolveRelaunchArgList(rawRelaunchArgs);
      if (extraArgs.length > 0) {
        appendSwitchLog(paths, `RELAUNCH_ARGS count=${extraArgs.length}`);
      }
      relaunchCode = relaunchFn(effectiveEnv, runtime, { ...stopInfo, relaunchArgs: extraArgs });
      appendSwitchLog(paths, relaunchCode);

      if (
        (runtime === 'win32' || runtime === 'wsl') &&
        (relaunchCode === 'RELAUNCH_VBS_OK' || relaunchCode === 'RELAUNCH_CUSTOM_VBS_OK')
      ) {
        const pollMs = workerDeps.relaunchPollMs ?? 500;
        const verifiedVbs = await pollWinProcessRunning(workerDeps.relaunchVerifyMs ?? 6000, pollMs);
        if (verifiedVbs) {
          appendSwitchLog(paths, 'RELAUNCH_VERIFIED source=vbs');
        } else {
          appendSwitchLog(paths, 'RELAUNCH_VBS_NO_PROCESS_FALLBACK');
          relaunchCode = relaunchFn(effectiveEnv, runtime, { ...stopInfo, skipVbs: true, relaunchArgs: extraArgs });
          appendSwitchLog(paths, relaunchCode);
          if (String(relaunchCode).startsWith('RELAUNCH_SKIPPED')) {
            relaunchFailed = true;
            appendSwitchLog(paths, 'RELAUNCH_FAILED reason=NO_PROCESS_AFTER_FALLBACK');
          } else {
            const verifiedFallback = await pollWinProcessRunning(workerDeps.relaunchFallbackVerifyMs ?? 5000, pollMs);
            if (verifiedFallback) {
              appendSwitchLog(paths, 'RELAUNCH_VERIFIED source=exe_fallback');
            } else {
              relaunchFailed = true;
              appendSwitchLog(paths, 'RELAUNCH_FAILED reason=NO_PROCESS_AFTER_FALLBACK');
            }
          }
        }
      } else if (String(relaunchCode).startsWith('RELAUNCH_SKIPPED')) {
        relaunchFailed = true;
        appendSwitchLog(paths, `RELAUNCH_FAILED reason=${relaunchCode}`);
      }

      if (relaunchFailed) {
        recordLastSwitchResultBestEffort(paths, {
          ok: false,
          code: 'RELAUNCH_FAILED',
          mode: job.mode,
          targetMasked,
          relaunchCode,
          keyringState,
        });
        if (runtime === 'win32') {
          try {
            const notifyFn = workerDeps.notifyFailureFn || notifyWindowsSwitchFailure;
            notifyFn('RELAUNCH_FAILED', effectiveEnv);
          } catch {
            // Best-effort desktop notification; never block lock release
          }
        }
      } else if (keyringClearFailed) {
        recordLastSwitchResultBestEffort(paths, {
          ok: false,
          code: 'KEYRING_CLEAR_FAILED',
          mode: job.mode,
          targetMasked,
          relaunchCode,
          keyringState: 'failed',
        });
      } else {
        recordLastSwitchResultBestEffort(paths, {
          ok: true,
          code: 'OK',
          mode: job.mode,
          targetMasked,
          relaunchCode,
          keyringState,
        });
      }

      if (job.resume?.conversationId && !relaunchFailed && !String(relaunchCode).startsWith('RELAUNCH_SKIPPED')) {
        await resumeFn(paths, job.resume, effectiveEnv, {
          previousHubPids,
          previousHubKeys,
          targetEmail: job.mode === 'switch' ? job.targetEmail : '',
          runtime,
        });
      }
    } else {
      recordLastSwitchResultBestEffort(paths, {
        ok: true,
        code: 'OK',
        mode: job.mode,
        targetMasked,
        relaunchCode: 'DRY_RUN',
        keyringState,
      });
    }
    appendSwitchLog(paths, `DONE mode=${job.mode}${dryRun ? ' DRY_RUN' : ''}`);
  } catch (err) {
    const errCode = String(err?.message || 'UNKNOWN');
    recordLastSwitchResultBestEffort(paths, {
      ok: false,
      code: errCode,
      mode: job.mode,
      targetMasked,
      relaunchCode: '',
      keyringState: 'na',
    });
    logBestEffort(paths, `ERROR mode=${job.mode} code=${errCode}`);
    throw err;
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

if (isEntryScript()) {
  if (process.argv[2] === '--detach-worker') {
    const jobPath = process.argv[3] || '';
    const dataDirArg = process.argv[4] || '';
    if (!jobPath) {
      console.error('[switcher-worker] failed: MISSING_JOB_PATH');
      process.exit(1);
    }
    const home = homedir();
    const safeCwd = existsSync(home) ? home : tmpdir();
    const childArgs = [fileURLToPath(import.meta.url), jobPath, ...(dataDirArg ? [dataDirArg] : [])];
    const grandchild = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: 'ignore',
      cwd: safeCwd,
      env: process.env,
      windowsHide: true,
    });
    grandchild.on('error', (err) => {
      console.error(`[switcher-worker] detach failed: ${err?.message || 'unknown'}`);
      process.exitCode = 1;
    });
    grandchild.unref();
  } else {
    runWorker(process.argv[2], process.env, process.argv[3] || '').catch((err) => {
      console.error(`[switcher-worker] failed: ${err?.message || 'unknown'}`);
      process.exitCode = 1;
    });
  }
}
