import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const MAX_APP_STORAGE_BYTES = 8 * 1024 * 1024;
export const MAX_RELAUNCH_ARGS_LENGTH = 512;
export const MAX_RELAUNCH_ARGS_COUNT = 32;
const RELAUNCH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const WSL_SYSTEM32 = '/mnt/c/Windows/System32';
const RELAUNCH_STRIP_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SIDECAR_ID',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'ANTIGRAVITY_SIDECAR_GATEWAY_URL',
  'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_APP_DATA_DIR',
]);

export function buildRelaunchEnv(env = process.env) {
  const cleanEnv = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    if (RELAUNCH_STRIP_ENV_KEYS.has(key.toUpperCase())) continue;
    cleanEnv[key] = value;
  }
  return cleanEnv;
}

function safeHomeCwd() {
  const home = homedir();
  return existsSync(home) ? home : tmpdir();
}

function isRegularNonSymlink(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isRegularDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

export function parseRelaunchArgs(raw, { strict = true } = {}) {
  const fail = () => {
    if (strict) throw new Error('INVALID_RELAUNCH_ARGS');
    return [];
  };
  if (raw === null || raw === undefined) return [];
  if (typeof raw !== 'string') return fail();
  if (RELAUNCH_CONTROL_CHAR_RE.test(raw)) return fail();
  if (raw.length > MAX_RELAUNCH_ARGS_LENGTH) return fail();
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const tokens = [];
  let current = '';
  let quote = '';
  let inToken = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote) return fail();
  if (inToken) tokens.push(current);
  if (tokens.length > MAX_RELAUNCH_ARGS_COUNT) return fail();
  if (tokens.length > 0 && !tokens[0].startsWith('-')) return fail();
  if (tokens.some((token) => token.startsWith('//'))) return fail();
  return tokens;
}

export function normalizeRelaunchArgs(raw, { strict = true } = {}) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error('INVALID_RELAUNCH_ARGS');
    return '';
  }
  const tokens = parseRelaunchArgs(raw, { strict });
  if (tokens.length === 0) return '';
  return raw.trim();
}

export function resolveRelaunchArgList(relaunchArgs) {
  if (Array.isArray(relaunchArgs)) {
    if (relaunchArgs.length === 0 || relaunchArgs.length > MAX_RELAUNCH_ARGS_COUNT) {
      return [];
    }
    let totalLength = 0;
    for (const item of relaunchArgs) {
      if (typeof item !== 'string' || RELAUNCH_CONTROL_CHAR_RE.test(item) || item.startsWith('//')) {
        return [];
      }
      totalLength += item.length;
    }
    if (totalLength > MAX_RELAUNCH_ARGS_LENGTH || !relaunchArgs[0].startsWith('-')) {
      return [];
    }
    return [...relaunchArgs];
  }
  return parseRelaunchArgs(relaunchArgs, { strict: false });
}

function detachChild(bin, args, { windowsHide = false, env = process.env, spawnFn = spawn } = {}) {
  const child = spawnFn(bin, args, {
    detached: true,
    stdio: 'ignore',
    cwd: safeHomeCwd(),
    env,
    ...(windowsHide ? { windowsHide: true } : {}),
  });
  child?.on?.('error', () => {});
  child?.unref?.();
  return child;
}

/**
 * Detects runtime flavor: 'win32' | 'wsl' | 'darwin' | 'linux'.
 */
export function detectRuntime(env = process.env, { platform = process.platform, procVersion = null } = {}) {
  if (platform === 'win32') return 'win32';
  if (platform === 'darwin') return 'darwin';
  if (platform === 'linux') {
    if (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP) {
      return 'wsl';
    }
    let ver = procVersion;
    if (ver === null) {
      try {
        ver = readFileSync('/proc/version', 'utf8');
      } catch {
        ver = '';
      }
    }
    if (/microsoft/i.test(String(ver || ''))) {
      return 'wsl';
    }
  }
  return 'linux';
}

export function winPathToWslPath(winPath) {
  const raw = String(winPath || '').trim();
  const m = /^([a-zA-Z]):(?:[\\/](.*))?$/.exec(raw);
  if (!m) return raw;
  const drive = m[1].toLowerCase();
  const rest = (m[2] || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

export function wslPathToWinPath(wslPath) {
  const raw = String(wslPath || '').trim();
  const m = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(raw);
  if (!m) return raw;
  const drive = m[1].toUpperCase();
  const rest = (m[2] || '').replace(/\//g, '\\');
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

function normalizeWinOrWslOverride(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return { wsl: '', win: '' };
  if (/^[a-zA-Z]:/.test(trimmed)) {
    return { wsl: winPathToWslPath(trimmed), win: trimmed };
  }
  return { wsl: trimmed, win: wslPathToWinPath(trimmed) };
}

/**
 * Resolves %APPDATA%, %LOCALAPPDATA%, and System32 paths dynamically on win32 or WSL.
 */
export function resolveWindowsDirs(env = process.env, runtime = detectRuntime(env), { allowCmdFallback = true } = {}) {
  if (runtime === 'win32') {
    const userProfile =
      env?.USERPROFILE ||
      (env?.HOMEDRIVE && env?.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : '') ||
      homedir();
    const appData = env?.APPDATA || join(userProfile, 'AppData', 'Roaming');
    const localAppData = env?.LOCALAPPDATA || join(userProfile, 'AppData', 'Local');
    const winRoot = env?.SystemRoot || env?.WINDIR || 'C:\\Windows';
    const system32 = join(winRoot, 'System32');
    return {
      appData,
      localAppData,
      appDataWin: appData,
      localAppDataWin: localAppData,
      appDataWsl: '',
      localAppDataWsl: '',
      system32,
      system32Wsl: '',
    };
  }

  if (runtime !== 'wsl') {
    return {
      appData: '',
      localAppData: '',
      appDataWin: '',
      localAppDataWin: '',
      appDataWsl: '',
      localAppDataWsl: '',
      system32: '',
      system32Wsl: '',
    };
  }

  const ovApp = normalizeWinOrWslOverride(env?.ANTIGRAVITY_WIN_APPDATA?.trim() || env?.APPDATA);
  const ovLocal = normalizeWinOrWslOverride(env?.ANTIGRAVITY_WIN_LOCALAPPDATA?.trim() || env?.LOCALAPPDATA);
  let appDataWsl = ovApp.wsl;
  let localAppDataWsl = ovLocal.wsl;

  if (!appDataWsl || !localAppDataWsl) {
    const pathEnv = String(env?.PATH || '');
    const m = /(?:^|:)(\/mnt\/[a-zA-Z]\/Users\/[^/:]+)\/AppData\//i.exec(pathEnv);
    if (m) {
      const userRootWsl = m[1];
      if (!appDataWsl) appDataWsl = `${userRootWsl}/AppData/Roaming`;
      if (!localAppDataWsl) localAppDataWsl = `${userRootWsl}/AppData/Local`;
    }
  }

  if (allowCmdFallback && (!appDataWsl || !localAppDataWsl) && existsSync(`${WSL_SYSTEM32}/cmd.exe`)) {
    try {
      const out = execFileSync(`${WSL_SYSTEM32}/cmd.exe`, ['/c', 'echo', '%APPDATA%|%LOCALAPPDATA%'], {
        encoding: 'utf8',
        timeout: 3000,
      }).trim();
      const [rawApp, rawLocal] = out.split('|');
      if (!appDataWsl && rawApp && !rawApp.includes('%')) {
        appDataWsl = winPathToWslPath(rawApp.trim());
      }
      if (!localAppDataWsl && rawLocal && !rawLocal.includes('%')) {
        localAppDataWsl = winPathToWslPath(rawLocal.trim());
      }
    } catch {
      // Ignore cmd.exe fallback error when Windows interop is disabled
    }
  }

  return {
    appData: appDataWsl,
    localAppData: localAppDataWsl,
    appDataWsl,
    localAppDataWsl,
    appDataWin: ovApp.win || (appDataWsl ? wslPathToWinPath(appDataWsl) : ''),
    localAppDataWin: ovLocal.win || (localAppDataWsl ? wslPathToWinPath(localAppDataWsl) : ''),
    system32: WSL_SYSTEM32,
    system32Wsl: WSL_SYSTEM32,
  };
}

export function resolveAppStoragePath(env = process.env, runtime = detectRuntime(env)) {
  const override = String(env?.ANTIGRAVITY_APP_STORAGE_PATH || '').trim();
  if (override) return override;

  if (runtime === 'win32') {
    const dirs = resolveWindowsDirs(env, runtime);
    return dirs.appData ? join(dirs.appData, 'Antigravity', 'app_storage.json') : '';
  }
  if (runtime === 'wsl') {
    const dirs = resolveWindowsDirs(env, runtime);
    return dirs.appDataWsl ? `${dirs.appDataWsl}/Antigravity/app_storage.json` : '';
  }
  if (runtime === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity', 'app_storage.json');
  }
  const xdgConfig = env?.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdgConfig, 'Antigravity', 'app_storage.json');
}

export function resolveCredentialUserScopePath(env = process.env, runtime = detectRuntime(env)) {
  const appStorageOverride = String(env?.ANTIGRAVITY_APP_STORAGE_PATH || '').trim();
  if (appStorageOverride) {
    return join(dirname(appStorageOverride), 'credential-user-scope');
  }
  // Isolated/sandboxed ANTIGRAVITY_GEMINI_DIR overrides without ANTIGRAVITY_APP_STORAGE_PATH
  // intentionally skip touching the host App Support directory.
  if (String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim()) {
    return '';
  }
  const appStoragePath = resolveAppStoragePath(env, runtime);
  return appStoragePath ? join(dirname(appStoragePath), 'credential-user-scope') : '';
}

export function clearCredentialUserScope(
  env = process.env,
  runtime = detectRuntime(env),
  { scopePath = '' } = {}
) {
  const targetPath = scopePath || resolveCredentialUserScopePath(env, runtime);
  if (!targetPath) return { removed: false, reason: 'unavailable' };
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { removed: false, reason: 'missing' };
    return { removed: false, reason: 'error' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { removed: false, reason: 'unsafe_file' };
  }
  try {
    unlinkSync(targetPath);
    return { removed: true, reason: 'ok' };
  } catch {
    return { removed: false, reason: 'error' };
  }
}

export function readRunInBackgroundSetting(env = process.env, runtime = detectRuntime(env)) {
  const defaultVal = runtime === 'darwin';
  const storagePath = resolveAppStoragePath(env, runtime);
  if (!storagePath) return defaultVal;
  try {
    const st = lstatSync(storagePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_APP_STORAGE_BYTES) {
      return defaultVal;
    }
    const obj = JSON.parse(readFileSync(storagePath, 'utf8'));
    if (obj && Object.prototype.hasOwnProperty.call(obj, 'runInBackground')) {
      return obj.runInBackground === 'true' || obj.runInBackground === true;
    }
    return defaultVal;
  } catch {
    return defaultVal;
  }
}

export function syncOnboardingLastLoginUsername(
  targetEmail,
  env = process.env,
  runtime = detectRuntime(env),
  { storagePath = '', maxBytes = MAX_APP_STORAGE_BYTES } = {}
) {
  const cleanEmail = typeof targetEmail === 'string' ? targetEmail.trim() : '';
  if (!cleanEmail) {
    return { updated: false, reason: 'EMPTY_EMAIL' };
  }

  const targetPath = storagePath || resolveAppStoragePath(env, runtime);
  if (!targetPath) {
    return { updated: false, reason: 'NO_STORAGE_PATH' };
  }

  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
      return { updated: false, reason: 'MISSING_OR_UNSAFE' };
    }
  } catch {
    return { updated: false, reason: 'MISSING_OR_UNSAFE' };
  }

  let obj;
  try {
    obj = JSON.parse(readFileSync(targetPath, 'utf8'));
  } catch {
    return { updated: false, reason: 'INVALID_JSON' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { updated: false, reason: 'INVALID_JSON' };
  }

  const hasAgy = Object.prototype.hasOwnProperty.call(obj, 'agy.onboarding.lastLoginUsername');
  const hasJetski = Object.prototype.hasOwnProperty.call(obj, 'jetski.onboarding.lastLoginUsername');
  if (!hasAgy && !hasJetski) {
    return { updated: false, reason: 'NO_PRIOR_ACCEPTANCE' };
  }

  const isGcpTos =
    obj['agy.onboarding.lastLoginIsGcpTos'] === 'true' ||
    obj['agy.onboarding.lastLoginIsGcpTos'] === true ||
    obj['jetski.onboarding.lastLoginIsGcpTos'] === 'true' ||
    obj['jetski.onboarding.lastLoginIsGcpTos'] === true;
  if (isGcpTos) {
    return { updated: false, reason: 'GCP_TOS_PRESERVED' };
  }

  obj['agy.onboarding.lastLoginUsername'] = cleanEmail;
  if (!Object.prototype.hasOwnProperty.call(obj, 'agy.onboarding.lastLoginIsGcpTos')) {
    obj['agy.onboarding.lastLoginIsGcpTos'] = 'false';
  }
  delete obj['jetski.onboarding.lastLoginUsername'];
  delete obj['jetski.onboarding.lastLoginIsGcpTos'];

  const tmpPath = join(dirname(targetPath), `.tmp-onboarding-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
    return { updated: true, reason: 'UPDATED' };
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    return { updated: false, reason: 'WRITE_FAILED' };
  }
}

export function resolveLanguageServerCandidates(env = process.env, runtime = detectRuntime(env)) {
  const out = [];
  const seen = new Set();
  const pushValid = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    if (isRegularNonSymlink(p)) {
      out.push(p);
    }
  };

  if (env?.ANTIGRAVITY_AGENTAPI_EXE) {
    pushValid(String(env.ANTIGRAVITY_AGENTAPI_EXE).trim());
  }

  if (runtime === 'wsl' || runtime === 'linux') {
    const serverBinRoot = join(homedir(), '.antigravity-server', 'bin');
    if (existsSync(serverBinRoot)) {
      try {
        const versions = readdirSync(serverBinRoot)
          .map((ver) => join(serverBinRoot, ver, 'language_server'))
          .filter((p) => isRegularNonSymlink(p))
          .sort((a, b) => {
            try {
              return statSync(b).mtimeMs - statSync(a).mtimeMs;
            } catch {
              return 0;
            }
          });
        for (const v of versions) pushValid(v);
      } catch {
        // Ignore directory listing errors
      }
    }
    pushValid('/usr/share/antigravity/resources/bin/language_server');
    pushValid('/opt/antigravity/resources/bin/language_server');
    if (runtime === 'wsl') {
      const dirs = resolveWindowsDirs(env, runtime);
      if (dirs.localAppDataWsl) {
        pushValid(`${dirs.localAppDataWsl}/Programs/Antigravity/resources/bin/language_server.exe`);
      }
      pushValid('/mnt/c/Program Files/Antigravity/resources/bin/language_server.exe');
    }
    return out;
  }

  if (runtime === 'win32') {
    const dirs = resolveWindowsDirs(env, runtime);
    if (dirs.localAppData) {
      pushValid(join(dirs.localAppData, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe'));
    }
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    pushValid(join(pf, 'Antigravity', 'resources', 'bin', 'language_server.exe'));
    return out;
  }

  if (runtime === 'darwin') {
    pushValid('/Applications/Antigravity.app/Contents/Resources/bin/language_server');
    pushValid(join(homedir(), 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server'));
    return out;
  }

  return out;
}

function waitForWorkerLaunch(child, waitForLauncherExit = false) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    if (waitForLauncherExit) {
      child.once('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error('WORKER_LAUNCH_FAILED'));
      });
    } else {
      child.once('spawn', resolve);
    }
  }).finally(() => child.unref());
}

export function spawnDetachedWorker(
  workerScript,
  jobPath,
  env = process.env,
  runtime = detectRuntime(env),
  { dataDir = '', useKeyring, useVaultKeyring, useTokenKeyring } = {}
) {
  const childEnv = { ...env };
  if (dataDir) childEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;
  if (useVaultKeyring === false || (useVaultKeyring === undefined && useKeyring === false)) {
    childEnv.SWITCHER_KEY_STORE = 'file';
  }
  if (useTokenKeyring === false) {
    childEnv.SWITCHER_TOKEN_STORE = 'file';
  }
  const windowsHide = runtime === 'win32';
  const tailArgs = dataDir ? [jobPath, dataDir] : [jobPath];

  if (runtime === 'win32' && env?.SWITCHER_DRY_RUN !== '1') {
    const child = spawn(process.execPath, [workerScript, '--detach-worker', ...tailArgs], {
      detached: true,
      stdio: 'ignore',
      cwd: safeHomeCwd(),
      env: childEnv,
      windowsHide: true,
    });
    return waitForWorkerLaunch(child, true);
  }

  if ((runtime === 'wsl' || runtime === 'linux') && existsSync('/usr/bin/systemd-run')) {
    try {
      const child = spawn('/usr/bin/systemd-run', ['--user', '--scope', '--quiet', process.execPath, workerScript, ...tailArgs], {
        detached: true,
        stdio: 'ignore',
        cwd: safeHomeCwd(),
        env: childEnv,
      });
      return waitForWorkerLaunch(child);
    } catch {
      // Fallback to direct detached Node spawn
    }
  }

  const child = spawn(process.execPath, [workerScript, ...tailArgs], {
    detached: true,
    stdio: 'ignore',
    cwd: safeHomeCwd(),
    env: childEnv,
    ...(windowsHide ? { windowsHide: true } : {}),
  });
  return waitForWorkerLaunch(child);
}

export function relaunchAntigravity(
  env = process.env,
  runtime = detectRuntime(env),
  { capturedLinuxExe = '', skipVbs = false, relaunchArgs = [], spawnFn = spawn, existsFn = existsSync } = {}
) {
  const dirs = resolveWindowsDirs(env, runtime);
  const childEnv = buildRelaunchEnv(env);
  const extraArgs = resolveRelaunchArgList(relaunchArgs);
  const custom = String(env?.ANTIGRAVITY_SWITCHER_RELAUNCH_EXE || '').trim();

  if (custom && isRegularNonSymlink(custom)) {
    const isCustomVbs = (runtime === 'win32' || runtime === 'wsl') && custom.toLowerCase().endsWith('.vbs');
    if (isCustomVbs) {
      if (!skipVbs) {
        const wscript = runtime === 'win32' ? join(dirs.system32, 'wscript.exe') : `${WSL_SYSTEM32}/wscript.exe`;
        const arg = runtime === 'wsl' ? wslPathToWinPath(custom) : custom;
        if (existsFn(wscript)) {
          detachChild(wscript, [arg, ...extraArgs], { windowsHide: false, env: childEnv, spawnFn });
          return 'RELAUNCH_CUSTOM_VBS_OK';
        }
      }
    } else {
      detachChild(custom, extraArgs, { windowsHide: false, env: childEnv, spawnFn });
      return 'RELAUNCH_CUSTOM_EXE_OK';
    }
  }

  if (runtime === 'win32' || runtime === 'wsl') {
    const wscript = runtime === 'win32' ? join(dirs.system32, 'wscript.exe') : `${WSL_SYSTEM32}/wscript.exe`;
    const vbsPath =
      runtime === 'win32'
        ? dirs.appData
          ? join(dirs.appData, 'Antigravity', 'launch-env-proxy.vbs')
          : ''
        : dirs.appDataWsl
          ? `${dirs.appDataWsl}/Antigravity/launch-env-proxy.vbs`
          : '';
    if (!skipVbs && vbsPath && isRegularNonSymlink(vbsPath) && existsFn(wscript)) {
      const vbsWinArg = runtime === 'wsl' ? wslPathToWinPath(vbsPath) : vbsPath;
      detachChild(wscript, [vbsWinArg, ...extraArgs], { windowsHide: false, env: childEnv, spawnFn });
      return 'RELAUNCH_VBS_OK';
    }

    const exeCandidates = [];
    if (runtime === 'win32') {
      if (dirs.localAppData) {
        exeCandidates.push(join(dirs.localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'));
      }
      exeCandidates.push(join(env?.ProgramFiles || 'C:\\Program Files', 'Antigravity', 'Antigravity.exe'));
      if (process.execPath && basename(process.execPath).toLowerCase() === 'antigravity.exe') {
        const lowerSet = new Set(exeCandidates.map((p) => p.toLowerCase()));
        if (!lowerSet.has(process.execPath.toLowerCase())) {
          exeCandidates.push(process.execPath);
        }
      }
    } else {
      if (dirs.localAppDataWsl) {
        exeCandidates.push(`${dirs.localAppDataWsl}/Programs/Antigravity/Antigravity.exe`);
      }
      exeCandidates.push('/mnt/c/Program Files/Antigravity/Antigravity.exe');
    }

    for (const exe of exeCandidates) {
      if (isRegularNonSymlink(exe)) {
        detachChild(exe, extraArgs, { windowsHide: false, env: childEnv, spawnFn });
        return 'RELAUNCH_EXE_OK';
      }
    }
    return 'RELAUNCH_SKIPPED_MISSING_BIN';
  }

  if (runtime === 'darwin') {
    const agentExe = String(env?.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
    const appMatch = /^(.+\.app)\/Contents\//.exec(agentExe);
    let target = '';
    if (appMatch && isRegularDir(appMatch[1])) {
      target = appMatch[1];
    } else if (isRegularDir('/Applications/Antigravity.app')) {
      target = '/Applications/Antigravity.app';
    } else if (isRegularDir(join(homedir(), 'Applications', 'Antigravity.app'))) {
      target = join(homedir(), 'Applications', 'Antigravity.app');
    } else {
      target = 'Antigravity';
    }
    if (!existsFn('/usr/bin/open')) return 'RELAUNCH_SKIPPED_MISSING_BIN';
    const openArgs = extraArgs.length ? ['-a', target, '--args', ...extraArgs] : ['-a', target];
    detachChild('/usr/bin/open', openArgs, { env: childEnv, spawnFn });
    return 'RELAUNCH_MACOS_OK';
  }

  const linuxCandidates = [
    capturedLinuxExe,
    '/usr/bin/antigravity',
    '/usr/share/antigravity/antigravity',
    '/opt/antigravity/antigravity',
  ].filter(Boolean);
  for (const cand of linuxCandidates) {
    try {
      if (existsFn(cand) && statSync(cand).isFile()) {
        const resolved = realpathSync(cand);
        detachChild(resolved, extraArgs, { env: childEnv, spawnFn });
        return 'RELAUNCH_LINUX_OK';
      }
    } catch {
      // Try next binary
    }
  }
  return 'RELAUNCH_SKIPPED_MISSING_BIN';
}
