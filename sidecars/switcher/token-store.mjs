import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { detectRuntime, resolveWindowsDirs } from './platform.mjs';

export const KEYRING_SERVICE = 'gemini';
export const KEYRING_USER = 'antigravity';
export const KEYRING_USER_UNIFIED = 'antigravity-unified';
export const WIN_CRED_TARGET = `${KEYRING_SERVICE}:${KEYRING_USER}`;
export const WIN_CRED_TARGET_LEGACY = `LegacyGeneric:target=${WIN_CRED_TARGET}`;
export const WIN_CRED_TARGET_UNIFIED = `${KEYRING_SERVICE}:${KEYRING_USER_UNIFIED}`;
export const WIN_CRED_TARGET_UNIFIED_LEGACY = `LegacyGeneric:target=${WIN_CRED_TARGET_UNIFIED}`;
export const UNIFIED_SESSION_MARKER = 'antigravity-unified-session';
export const MAX_CREDENTIAL_BYTES = 32 * 1024;

const ALL_WIN_CRED_TARGETS = Object.freeze([
  WIN_CRED_TARGET_LEGACY,
  WIN_CRED_TARGET,
  WIN_CRED_TARGET_UNIFIED_LEGACY,
  WIN_CRED_TARGET_UNIFIED,
]);
const ALLOWED_KEYRING_USERS = new Set([KEYRING_USER, KEYRING_USER_UNIFIED]);

export function assertInsideDir(baseDir, targetPath) {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  const prefix = resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep;
  if (!resolvedTarget.startsWith(prefix)) {
    throw new Error('PATH_OUTSIDE_BOUNDARY');
  }
  return resolvedTarget;
}

export function assertNotSymlink(filePath) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('UNSAFE_FILE_TYPE');
  }
  return true;
}

export function safeChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  chmodSync(targetPath, mode);
}

export function ensureSecureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('UNSAFE_DIR_TYPE');
  }
  safeChmod(dirPath, 0o700);
}

export function atomicWriteFile(targetPath, content, mode = 0o600) {
  assertNotSymlink(targetPath);
  const parent = dirname(targetPath);
  ensureSecureDir(parent);
  const tmpPath = assertInsideDir(parent, join(parent, `.tmp-${randomUUID()}`));
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    safeChmod(tmpPath, mode);
    renameSync(tmpPath, targetPath);
    safeChmod(targetPath, mode);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error on failed atomic write
    }
    throw err;
  }
}

export function shouldUseOsKeyring(paths, env = process.env, runtime = detectRuntime(env)) {
  if ((paths?.useTokenKeyring ?? paths?.useKeyring) === false) return false;
  if (env?.SWITCHER_TOKEN_STORE === 'file') return false;
  if (runtime === 'wsl' || runtime === 'win32') return false;
  if (runtime === 'darwin') return true;
  if (runtime === 'linux') return Boolean(env?.DBUS_SESSION_BUS_ADDRESS);
  return false;
}

export function shouldClearWindowsKeyring(paths, env = process.env, runtime = detectRuntime(env)) {
  if (runtime !== 'win32') return false;
  if ((paths?.useTokenKeyring ?? paths?.useKeyring) === false) return false;
  if (env?.SWITCHER_TOKEN_STORE === 'file') return false;
  return true;
}

export function isUnifiedSessionActive(paths) {
  const candidates = [];
  if (Array.isArray(paths?.unifiedSessionFlagPaths) && paths.unifiedSessionFlagPaths.length > 0) {
    for (const flagPath of paths.unifiedSessionFlagPaths) {
      if (typeof flagPath === 'string' && flagPath) candidates.push(flagPath);
    }
  } else {
    if (typeof paths?.geminiDir === 'string' && paths.geminiDir) {
      candidates.push(join(paths.geminiDir, UNIFIED_SESSION_MARKER));
    }
    if (typeof paths?.tokenPath === 'string' && paths.tokenPath) {
      candidates.push(`${paths.tokenPath}-unified-session`);
    }
  }
  for (const flagPath of candidates) {
    try {
      const st = lstatSync(flagPath);
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch {
      // Ignore missing or unreadable flag files
    }
  }
  return false;
}

export function hasUnifiedSessionMarker(paths) {
  return isUnifiedSessionActive(paths);
}

export function isUnifiedTokenPayload(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return false;
  try {
    const parsed = JSON.parse(rawJson);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.unified === true);
  } catch {
    return false;
  }
}

function collectUnifiedMarkerPaths(paths) {
  const keyringMarkerPath =
    typeof paths?.geminiDir === 'string' && paths.geminiDir
      ? join(paths.geminiDir, UNIFIED_SESSION_MARKER)
      : '';
  const fileMarkerPath =
    typeof paths?.tokenPath === 'string' && paths.tokenPath
      ? `${paths.tokenPath}-unified-session`
      : '';
  const all = [];
  const pushUnique = (p) => {
    if (typeof p === 'string' && p && !all.includes(p)) all.push(p);
  };
  if (Array.isArray(paths?.unifiedSessionFlagPaths)) {
    for (const p of paths.unifiedSessionFlagPaths) pushUnique(p);
  }
  pushUnique(keyringMarkerPath);
  pushUnique(fileMarkerPath);
  return { keyringMarkerPath, fileMarkerPath, all };
}

function syncUnifiedSessionMarkers(paths, targetUnified, { useKeyringMarker = false } = {}) {
  const { keyringMarkerPath, fileMarkerPath, all } = collectUnifiedMarkerPaths(paths);
  if (!targetUnified) {
    for (const flagPath of all) {
      bestEffortUnlink(flagPath);
    }
    return;
  }
  const primary = useKeyringMarker
    ? keyringMarkerPath || fileMarkerPath
    : fileMarkerPath || keyringMarkerPath;
  if (primary) {
    try {
      if (!assertNotSymlink(primary)) {
        atomicWriteFile(primary, '', 0o600);
      }
    } catch {
      // Ignore marker sync error on symlink/unwritable target
    }
  }
  for (const flagPath of all) {
    if (flagPath !== primary) {
      bestEffortUnlink(flagPath);
    }
  }
}

export function encodeGoKeyringSecret(rawJson) {
  return `go-keyring-base64:${Buffer.from(String(rawJson || ''), 'utf8').toString('base64')}`;
}

export function mergeUnifiedPayload(existingRaw, incomingRawJson) {
  let incoming;
  try {
    incoming = JSON.parse(incomingRawJson);
  } catch {
    return incomingRawJson;
  }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return incomingRawJson;
  }
  let existing = null;
  if (typeof existingRaw === 'string' && existingRaw.trim()) {
    try {
      const parsed = JSON.parse(existingRaw.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      // Ignore malformed existing keyring entry and normalize incoming payload.
    }
  }
  if (existing) {
    if (incoming.unified === undefined && Object.hasOwn(existing, 'unified') && typeof existing.unified === 'boolean') {
      incoming.unified = existing.unified;
    }
    if (
      !incoming.writer_id &&
      Object.hasOwn(existing, 'writer_id') &&
      typeof existing.writer_id === 'string' &&
      existing.writer_id.length > 0 &&
      existing.writer_id.length <= 256 &&
      !/[\x00-\x1f\x7f]/.test(existing.writer_id)
    ) {
      incoming.writer_id = existing.writer_id;
    }
  }
  if (incoming.unified === undefined) {
    incoming.unified = true;
  }
  return JSON.stringify(incoming);
}

function resolveTokenSlotPaths(paths) {
  const legacyPath = typeof paths?.tokenPath === 'string' ? paths.tokenPath : '';
  const unifiedPath =
    typeof paths?.unifiedTokenPath === 'string' && paths.unifiedTokenPath
      ? paths.unifiedTokenPath
      : legacyPath
        ? `${legacyPath}-unified`
        : '';
  const unified = isUnifiedSessionActive(paths);
  return {
    unified,
    slot: unified ? 'unified' : 'legacy',
    activePath: unified ? unifiedPath : legacyPath,
    inactivePath: unified ? legacyPath : unifiedPath,
    legacyPath,
    unifiedPath,
  };
}

function bestEffortUnlink(filePath) {
  if (!filePath) return false;
  try {
    if (assertNotSymlink(filePath)) {
      unlinkSync(filePath);
      return true;
    }
  } catch {
    // Ignore stale file cleanup errors
  }
  return false;
}

export function decodeWindowsCredentialBlob(buf) {
  const bytes = Buffer.from(buf);
  if (!bytes.length) return '';
  const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes.length % 2 === 0 && bytes.includes(0));
  const padding = /^[\s\0]+|[\s\0]+$/g;
  const text = bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(padding, '');
  const prefix = 'go-keyring-base64:';
  if (text.startsWith(prefix)) {
    return Buffer.from(text.slice(prefix.length), 'base64').toString('utf8').replace(padding, '');
  }
  return text;
}

// Both readers use the CREDENTIALW fields through CredentialBlob. Only the
// four fixed Antigravity targets can be queried. Blobs travel over stdout.
function buildWindowsReadPython(targets) {
  const pyTuple = targets.map((t) => `'${t}'`).join(', ');
  return `
import base64
import ctypes as c
from ctypes import wintypes as w

class Credential(c.Structure):
    _fields_ = [
        ('Flags', w.DWORD), ('Type', w.DWORD), ('TargetName', w.LPWSTR),
        ('Comment', w.LPWSTR), ('LastWritten', w.FILETIME),
        ('CredentialBlobSize', w.DWORD), ('CredentialBlob', c.c_void_p),
    ]

api = c.WinDLL('advapi32', use_last_error=True)
PCredential = c.POINTER(Credential)
api.CredReadW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, c.POINTER(PCredential)]
api.CredReadW.restype = w.BOOL
api.CredFree.argtypes = [c.c_void_p]
api.CredFree.restype = None
ptr = PCredential()
for target in (${pyTuple}):
    if not api.CredReadW(target, 1, 0, c.byref(ptr)):
        if c.get_last_error() == 1168:
            continue
        raise SystemExit(1)
    try:
        cred = ptr.contents
        blob = c.string_at(cred.CredentialBlob, cred.CredentialBlobSize)
        print('CRED_B64:' + base64.b64encode(blob).decode('ascii'))
    finally:
        api.CredFree(ptr)
    break
else:
    print('CRED_NOT_FOUND')
`;
}

function buildWindowsReadPowerShell(targets) {
  const csArray = targets.map((t) => `"${t}"`).join(', ');
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class AntigravityCredential {
    [StructLayout(LayoutKind.Sequential)]
    private struct Credential {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public int CredentialBlobSize;
        public IntPtr CredentialBlob;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr ptr);
    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern void CredFree(IntPtr ptr);

    public static string Read() {
        foreach (string target in new string[] { ${csArray} }) {
            IntPtr ptr;
            if (!CredReadW(target, 1, 0, out ptr)) {
                int error = Marshal.GetLastWin32Error();
                if (error == 1168) continue;
                throw new Win32Exception(error);
            }
            try {
                Credential cred = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
                byte[] blob = new byte[cred.CredentialBlobSize];
                if (blob.Length > 0) Marshal.Copy(cred.CredentialBlob, blob, 0, blob.Length);
                return "CRED_B64:" + Convert.ToBase64String(blob);
            } finally {
                CredFree(ptr);
            }
        }
        return "CRED_NOT_FOUND";
    }
}
'@
[AntigravityCredential]::Read()
`;
}

const WINDOWS_DELETE_PYTHON = `
import ctypes as c
from ctypes import wintypes as w

api = c.WinDLL('advapi32', use_last_error=True)
api.CredDeleteW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD]
api.CredDeleteW.restype = w.BOOL
deleted = 0
failed = 0
for target in (${ALL_WIN_CRED_TARGETS.map((t) => `'${t}'`).join(', ')}):
    if api.CredDeleteW(target, 1, 0):
        deleted += 1
    elif c.get_last_error() != 1168:
        failed += 1
print(f'CRED_CLEAR_RESULT:deleted={deleted}:failed={failed}')
`;

const WINDOWS_DELETE_POWERSHELL = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AntigravityCredentialDeleter {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CredDeleteW(string target, uint type, uint flags);

    public static string Clear() {
        int deleted = 0;
        int failed = 0;
        foreach (string target in new string[] { ${ALL_WIN_CRED_TARGETS.map((t) => `"${t}"`).join(', ')} }) {
            if (CredDeleteW(target, 1, 0)) {
                deleted++;
            } else if (Marshal.GetLastWin32Error() != 1168) {
                failed++;
            }
        }
        return "CRED_CLEAR_RESULT:deleted=" + deleted + ":failed=" + failed;
    }
}
'@
[AntigravityCredentialDeleter]::Clear()
`;

const WINDOWS_HELPERS = ['python', 'py', 'python3', 'pwsh', 'powershell.exe'];
const windowsHelperPaths = new Map();
let preferredWindowsHelper = '';

export function clearWindowsHelperCache() {
  windowsHelperPaths.clear();
  preferredWindowsHelper = '';
}

function isFullPath(path) {
  return isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}

function windowsDirectoryId(dir) {
  return resolve(dir).toLowerCase();
}

export function resolveWindowsHelperExecutable(name, env = process.env, {
  system32 = resolveWindowsDirs(env, 'win32').system32, cwd = process.cwd(),
} = {}) {
  if (name === 'powershell.exe') {
    if (!isFullPath(system32) && !/^[a-z]:[\\/]/i.test(system32)) return '';
    return join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  if (!WINDOWS_HELPERS.includes(name)) return '';
  const excluded = new Set([
    windowsDirectoryId(process.cwd()), windowsDirectoryId(realpathSync('.')), windowsDirectoryId(cwd),
  ]);
  const extensions = (env.PATHEXT || '.EXE;.COM').split(';').map(ext => ext.trim().toLowerCase())
    .filter(ext => ext === '.exe' || ext === '.com');
  for (const entry of (env.PATH || env.Path || '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isFullPath(dir) || excluded.has(windowsDirectoryId(dir))) continue;
    try {
      if (excluded.has(windowsDirectoryId(realpathSync(dir)))) continue;
    } catch {
      continue;
    }
    for (const ext of extensions) {
      const bin = join(dir, name + ext);
      try {
        if (assertNotSymlink(bin)) return bin;
      } catch {
        // Ignore inaccessible files, directories and links.
      }
    }
  }
  return '';
}

export async function resolveWindowsHelperExecutableAsync(name, env = process.env, {
  system32 = resolveWindowsDirs(env, 'win32').system32, cwd = process.cwd(),
} = {}) {
  if (!WINDOWS_HELPERS.includes(name)) return '';
  const excluded = new Set([
    windowsDirectoryId(process.cwd()), windowsDirectoryId(await realpath('.')), windowsDirectoryId(cwd),
  ]);
  const path = env.PATH || env.Path || '';
  const pathExt = env.PATHEXT || '.EXE;.COM';
  const key = JSON.stringify([name, path, pathExt, system32, [...excluded]]);

  async function usable(bin) {
    try {
      return isFullPath(bin) && !excluded.has(windowsDirectoryId(await realpath(dirname(bin))))
        && (await lstat(bin)).isFile();
    } catch {
      return false;
    }
  }
  async function find() {
    if (name === 'powershell.exe') {
      const bin = join(system32, 'WindowsPowerShell', 'v1.0', name);
      return await usable(bin) ? bin : '';
    }
    const extensions = pathExt.split(';').map(ext => ext.trim().toLowerCase())
      .filter(ext => ext === '.exe' || ext === '.com');
    for (const entry of path.split(';')) {
      const dir = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!isFullPath(dir) || excluded.has(windowsDirectoryId(dir))) continue;
      for (const ext of extensions) {
        const bin = join(dir, name + ext);
        if (await usable(bin)) return bin;
      }
    }
    return '';
  }
  // Cache searches, including misses, but recheck file type and directory before reuse.
  const cached = windowsHelperPaths.get(key);
  if (cached) {
    const bin = await cached;
    if (!bin || await usable(bin)) return bin;
  }
  const search = find();
  windowsHelperPaths.set(key, search);
  return search;
}

function windowsHelperCommand(name, python, powershell) {
  const backend = name === 'powershell.exe' ? 'powershell' : name === 'pwsh' ? 'pwsh' : 'python';
  const args = backend === 'python'
    ? (name === 'py' ? ['-3', '-c', python] : ['-c', python])
    : ['-NoProfile', '-NonInteractive', '-Command', powershell];
  return { backend, args };
}

export function createWindowsHelperRunner(env, execFn = execFileSync) {
  const real = execFn === execFileSync;
  const { system32 } = resolveWindowsDirs(env, 'win32');
  const current = windowsDirectoryId(realpathSync('.'));
  const cwd = [system32, tmpdir(), dirname(process.cwd())].find(dir => {
    try {
      return isFullPath(dir) && lstatSync(dir).isDirectory() && windowsDirectoryId(realpathSync(dir)) !== current;
    } catch {
      return false;
    }
  });
  const options = { cwd, env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' } };

  function run(python, powershell, parse, { input, psTimeout = 5000 } = {}) {
    if (!cwd) return null;
    // Remember the interpreter, but revalidate its path against the current environment.
    const names = real && preferredWindowsHelper
      ? [preferredWindowsHelper, ...WINDOWS_HELPERS.filter(name => name !== preferredWindowsHelper)]
      : WINDOWS_HELPERS;
    for (const name of names) {
      const bin = real ? resolveWindowsHelperExecutable(name, env, { system32 }) : name;
      if (real && !isFullPath(bin)) continue;
      const { backend, args } = windowsHelperCommand(name, python, powershell);
      try {
        if (real && name === 'powershell.exe' && !assertNotSymlink(bin)) continue;
        const output = execFn(bin, args, {
          ...options, input, encoding: 'utf8', timeout: backend === 'python' ? 5000 : psTimeout,
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: 128 * 1024,
        });
        const result = parse(String(output || '').replace(/\r/g, ''), backend);
        if (result != null) {
          if (real) preferredWindowsHelper = name;
          return result;
        }
      } catch {
        // Do not log invocation errors, which may include secrets from the pipes.
      }
    }
    return null;
  }

  const cmdkey = join(system32, 'cmdkey.exe');
  function remove(target) {
    if (!cwd || (real && !isFullPath(cmdkey))) return false;
    try {
      if (real && !assertNotSymlink(cmdkey)) return false;
      execFn(cmdkey, ['/delete:' + target], { ...options, timeout: 5000, stdio: 'ignore', windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }
  return { run, remove };
}

export function createWindowsHelperRunnerAsync(env = process.env, execAsyncFn = execFileAsync) {
  const real = execAsyncFn === execFileAsync;
  const { system32 } = resolveWindowsDirs(env, 'win32');
  async function run(python, powershell, parse, { psTimeout = 5000 } = {}) {
    const current = windowsDirectoryId(await realpath('.'));
    let cwd;
    for (const dir of [system32, tmpdir(), dirname(process.cwd())]) {
      try {
        if (isFullPath(dir) && (await lstat(dir)).isDirectory() && windowsDirectoryId(await realpath(dir)) !== current) {
          cwd = dir;
          break;
        }
      } catch {
        // Try the next working directory.
      }
    }
    if (!cwd) return null;
    const names = real && preferredWindowsHelper
      ? [preferredWindowsHelper, ...WINDOWS_HELPERS.filter(name => name !== preferredWindowsHelper)]
      : WINDOWS_HELPERS;
    for (const name of names) {
      const bin = real ? await resolveWindowsHelperExecutableAsync(name, env, { system32 }) : name;
      if (!bin) continue;
      const { backend, args } = windowsHelperCommand(name, python, powershell);
      try {
        const output = await execAsyncFn(bin, args, {
          cwd, env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
          encoding: 'utf8', timeout: backend === 'python' ? 5000 : psTimeout,
          windowsHide: true, maxBuffer: 128 * 1024,
        });
        const result = parse(String(output?.stdout ?? output ?? '').replace(/\r/g, ''), backend);
        if (result != null) {
          if (real) preferredWindowsHelper = name;
          return result;
        }
      } catch {
        // Invocation errors can contain credential data.
      }
    }
    return null;
  }
  return { run };
}

function runWindowsKeyringRead(runner, includeUnified, unifiedFirst) {
  const targets = !includeUnified
    ? [WIN_CRED_TARGET, WIN_CRED_TARGET_LEGACY]
    : unifiedFirst
      ? [WIN_CRED_TARGET_UNIFIED, WIN_CRED_TARGET_UNIFIED_LEGACY, WIN_CRED_TARGET, WIN_CRED_TARGET_LEGACY]
      : [WIN_CRED_TARGET, WIN_CRED_TARGET_LEGACY, WIN_CRED_TARGET_UNIFIED, WIN_CRED_TARGET_UNIFIED_LEGACY];
  const pyScript = buildWindowsReadPython(targets);
  const psScript = buildWindowsReadPowerShell(targets);
  return runner.run(pyScript, psScript, (output, backend) => {
    if (/^CRED_NOT_FOUND$/m.test(output)) return { ok: true, found: false, raw: '', backend };
    const match = /^CRED_B64:((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/m.exec(output);
    if (match) {
      const raw = decodeWindowsCredentialBlob(Buffer.from(match[1], 'base64'));
      return { ok: true, found: Boolean(raw), raw, backend };
    }
  });
}

export function readWindowsKeyringEntry(
  env = process.env,
  { execFn = execFileSync, includeUnified = true, unifiedFirst = false } = {}
) {
  const runner = createWindowsHelperRunner(env, execFn);
  return runWindowsKeyringRead(runner, includeUnified, unifiedFirst)
    ?? { ok: false, found: false, raw: '', backend: 'none', blocked: true };
}

export async function readWindowsKeyringEntryAsync(
  env = process.env,
  { execAsyncFn = execFileAsync, includeUnified = true, unifiedFirst = false } = {}
) {
  const runner = createWindowsHelperRunnerAsync(env, execAsyncFn);
  return await runWindowsKeyringRead(runner, includeUnified, unifiedFirst)
    ?? { ok: false, found: false, raw: '', backend: 'none', blocked: true };
}

export function clearWindowsKeyringEntryDetailed(env = process.env, { execFn = execFileSync } = {}) {
  const runner = createWindowsHelperRunner(env, execFn);
  const result = runner.run(WINDOWS_DELETE_PYTHON, WINDOWS_DELETE_POWERSHELL, (output, backend) => {
    const match = /^CRED_CLEAR_RESULT:deleted=(\d+):failed=(\d+)$/m.exec(output);
    if (match) return { deleted: Number(match[1]), failed: Number(match[2]), backend };
  }, { psTimeout: 10_000 });
  if (result?.failed === 0) {
    const { deleted, backend } = result;
    return { ok: true, cleared: deleted > 0, state: deleted ? 'cleared' : 'absent', deletedCount: deleted, backend };
  }
  const winApiDeleted = result?.deleted || 0;
  const cmdkeyDeleted = ALL_WIN_CRED_TARGETS.filter(runner.remove).length;
  const totalDeleted = winApiDeleted + cmdkeyDeleted;
  if (result) {
    if (cmdkeyDeleted >= result.failed && totalDeleted > 0) {
      return { ok: true, cleared: true, state: 'cleared', deletedCount: totalDeleted, backend: 'cmdkey' };
    }
    return { ok: false, cleared: false, state: 'failed', deletedCount: totalDeleted, backend: 'cmdkey' };
  }

  if (cmdkeyDeleted > 0) {
    return { ok: true, cleared: true, state: 'cleared', deletedCount: cmdkeyDeleted, backend: 'cmdkey' };
  }
  return { ok: false, cleared: false, state: 'failed', deletedCount: 0, backend: 'cmdkey' };
}

export function clearWindowsKeyringEntry(env = process.env, opts = {}) {
  return Boolean(clearWindowsKeyringEntryDetailed(env, opts).cleared);
}

export function decodeMacKeychainSecret(rawText) {
  let text = String(rawText || '').trim();
  if (!text) return '';
  if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0 && !text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'hex').toString('utf8').trim();
      if (decoded) {
        text = decoded;
      }
    } catch {
      // Keep original text if hex decode fails
    }
  }
  const b64Prefix = 'go-keyring-base64:';
  if (text.startsWith(b64Prefix)) {
    try {
      return Buffer.from(text.slice(b64Prefix.length), 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
  return text;
}

function resolveKeyringUser(user) {
  return ALLOWED_KEYRING_USERS.has(user) ? user : KEYRING_USER;
}

const execFileAsync = promisify(execFile);

function createOsKeyringBackend(runtime, env) {
  const mac = runtime === 'darwin';
  const bin = mac ? '/usr/bin/security' : 'secret-tool';
  const readOptions = { env, encoding: 'utf8', timeout: 5000 };
  const readArgs = user => mac
    ? ['find-generic-password', '-s', KEYRING_SERVICE, '-a', resolveKeyringUser(user), '-w']
    : ['lookup', 'service', KEYRING_SERVICE, 'username', resolveKeyringUser(user)];
  const readers = {
    supportsSlots: true,
    read(user) {
      return decodeMacKeychainSecret(execFileSync(bin, readArgs(user), {
        ...readOptions, stdio: ['ignore', 'pipe', 'pipe'],
      }));
    },
    async readAsync(user) {
      const { stdout } = await execFileAsync(bin, readArgs(user), readOptions);
      return decodeMacKeychainSecret(stdout);
    },
  };
  if (mac) {
    return {
      ...readers,
      write(secret, user = KEYRING_USER) {
        if (!existsSync(bin)) {
          throw new Error('KEYRING_BACKEND_UNAVAILABLE');
        }
        if (/[\r\n\0]/.test(secret)) {
          throw new Error('INVALID_KEYRING_SECRET');
        }
        const account = resolveKeyringUser(user);
        const escaped = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        execFileSync(bin, ['-i'], {
          env, input: `add-generic-password -U -s ${KEYRING_SERVICE} -a ${account} -w "${escaped}"\n`,
          encoding: 'utf8',
          timeout: 5000,
        });
      },
      remove(user = KEYRING_USER) {
        const account = resolveKeyringUser(user);
        try {
          execFileSync(bin, ['delete-generic-password', '-s', KEYRING_SERVICE, '-a', account], {
            env, stdio: 'ignore',
            timeout: 5000,
          });
          return true;
        } catch (err) {
          if (err && err.status === 44) return false;
          throw err;
        }
      },
    };
  }

  if (runtime === 'linux') {
    return {
      ...readers,
      write(secret, user = KEYRING_USER) {
        const account = resolveKeyringUser(user);
        execFileSync(
          bin,
          ['store', `--label=${KEYRING_SERVICE}`, 'service', KEYRING_SERVICE, 'username', account],
          { env, input: secret, encoding: 'utf8', timeout: 5000 }
        );
      },
      remove(user = KEYRING_USER) {
        const account = resolveKeyringUser(user);
        try {
          execFileSync(bin, ['clear', 'service', KEYRING_SERVICE, 'username', account], {
            env, stdio: ['ignore', 'ignore', 'pipe'], timeout: 5000,
          });
          return true;
        } catch (err) {
          // secret-tool exits 1 without diagnostics when no matching item exists.
          if (err.status === 1 && !err.stderr?.length) return false;
          throw err;
        }
      },
    };
  }

  return null;
}

function isDualSlotBackend(backend) {
  return Boolean(
    backend &&
    (backend.supportsSlots === true ||
      backend.supportsUnifiedAccount === true ||
      (typeof backend.read === 'function' && backend.read.length >= 1) ||
      (typeof backend.write === 'function' && backend.write.length >= 2) ||
      (typeof backend.remove === 'function' && backend.remove.length >= 1))
  );
}

function tryReadKeyringUser(backend, user, dualKeyring) {
  try {
    const val = dualKeyring ? backend.read(user) : backend.read();
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

function removeFromKeyringBackend(backend, dualKeyring) {
  let cleared = false;
  let failed = false;
  for (const user of dualKeyring ? [KEYRING_USER_UNIFIED, KEYRING_USER] : [undefined]) {
    try {
      if (dualKeyring ? backend.remove(user) : backend.remove()) cleared = true;
    } catch {
      // Still clear the other slot, but report even a partial failure.
      failed = true;
    }
  }
  return { cleared, state: failed ? 'failed' : cleared ? 'cleared' : 'absent' };
}

function readRegularFileIfSmall(filePath) {
  if (!filePath) return '';
  try {
    if (!assertNotSymlink(filePath)) return '';
    const st = lstatSync(filePath);
    if (st.size > MAX_CREDENTIAL_BYTES) return '';
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

const ACTIVE_TOKEN_TTL_MS = 5000;
let activeTokenCache = null;
let tokenGeneration = 0;

export function clearActiveTokenCache() {
  clearTimeout(activeTokenCache?.timer);
  activeTokenCache = null;
  tokenGeneration++;
}

function keyringToken(raw) {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CREDENTIAL_BYTES) {
    return { present: true, raw: '', source: 'keyring', oversize: true };
  }
  return { present: true, raw, source: 'keyring' };
}

function readTokenFiles({ activePath, inactivePath }, blocked = false) {
  const fileCandidates = inactivePath && inactivePath !== activePath ? [activePath, inactivePath] : [activePath];
  for (const filePath of fileCandidates) {
    if (filePath && assertNotSymlink(filePath)) {
      const st = lstatSync(filePath);
      if (st.size > MAX_CREDENTIAL_BYTES) {
        return { present: true, raw: '', source: 'file', oversize: true };
      }
      const raw = readFileSync(filePath, 'utf8');
      return { present: true, raw, source: 'file' };
    }
  }

  if (blocked) return { present: false, raw: '', source: 'keyring', blocked: true };
  return { present: false, raw: '', source: 'none' };
}

function prepareTokenRead(paths, env, opts) {
  const runtime = opts.runtime || detectRuntime(env);
  const slots = resolveTokenSlotPaths(paths);
  const windows = opts.allowWindowsKeyringRead === true && shouldClearWindowsKeyring(paths, env, runtime);
  if (!windows && !shouldUseOsKeyring(paths, env, runtime)) return { result: readTokenFiles(slots) };

  const cacheable = opts.bypassCache !== true && !opts.keyringBackend && !opts.winKeyringRead;
  const key = JSON.stringify([runtime, slots.activePath, slots.unified, env.DBUS_SESSION_BUS_ADDRESS]);
  const generation = tokenGeneration;
  if (cacheable && activeTokenCache?.key === key && Date.now() < activeTokenCache.expiresAt) {
    return { result: activeTokenCache.token ? { ...activeTokenCache.token } : readTokenFiles(slots) };
  }
  // Cache only the keyring lookup. File fallbacks can change independently at any time.
  function finish(raw, blocked = false) {
    const token = typeof raw === 'string' ? keyringToken(raw) : null;
    if (cacheable && !blocked && generation === tokenGeneration) {
      // Release the credential even if this process receives no further requests.
      clearTimeout(activeTokenCache?.timer);
      const timer = setTimeout(() => { activeTokenCache = null; }, ACTIVE_TOKEN_TTL_MS);
      timer.unref();
      activeTokenCache = { key, token, expiresAt: Date.now() + ACTIVE_TOKEN_TTL_MS, timer };
    }
    return token ? { ...token } : readTokenFiles(slots, blocked);
  }

  if (windows) {
    function finishWindows(res) {
      const found = res?.ok && (res.found ?? Boolean(res.raw));
      return finish(found ? res.raw : undefined, res?.blocked);
    }
    return { options: { unifiedFirst: slots.unified }, finishWindows };
  }
  const backend = opts.keyringBackend || createOsKeyringBackend(runtime, env);
  const users = slots.unified ? [KEYRING_USER_UNIFIED, KEYRING_USER] : [KEYRING_USER, KEYRING_USER_UNIFIED];
  return { backend, users: isDualSlotBackend(backend) ? users : [undefined], finish };
}

export function readActiveTokenRaw(paths, env = process.env, opts = {}) {
  const { result, backend, users, finish, options, finishWindows } = prepareTokenRead(paths, env, opts);
  if (result) return result;
  if (finishWindows) {
    return finishWindows(typeof opts.winKeyringRead === 'function'
      ? opts.winKeyringRead(options)
      : readWindowsKeyringEntry(env, options));
  }
  for (const user of users) {
    const raw = tryReadKeyringUser(backend, user, user !== undefined);
    if (raw) return finish(raw);
  }
  return finish();
}

export async function readActiveTokenRawAsync(paths, env = process.env, opts = {}) {
  const { result, backend, users, finish, options, finishWindows } = prepareTokenRead(paths, env, opts);
  if (result) return result;
  if (finishWindows) {
    const res = await (typeof opts.winKeyringRead === 'function'
      ? opts.winKeyringRead(options)
      : readWindowsKeyringEntryAsync(env, options));
    return finishWindows(res);
  }
  for (const user of users) {
    let value;
    try {
      const read = backend.readAsync || backend.read;
      value = await (user === undefined ? read.call(backend) : read.call(backend, user));
    } catch {
      // Try the other slot before falling back to file storage.
      continue;
    }
    if (typeof value === 'string' && value.trim()) return finish(value.trim());
  }
  return finish();
}

function normalizeWinKeyringClearResult(rawRes) {
  if (rawRes && typeof rawRes === 'object') {
    const cleared = Boolean(rawRes.cleared);
    const state =
      typeof rawRes.state === 'string' && rawRes.state
        ? rawRes.state
        : rawRes.ok === false
          ? 'failed'
          : cleared
            ? 'cleared'
            : 'absent';
    return { cleared, state };
  }
  const cleared = Boolean(rawRes);
  return { cleared, state: cleared ? 'cleared' : 'absent' };
}

export function writeActiveTokenRaw(paths, rawJson, env = process.env, opts = {}) {
  clearActiveTokenCache();
  const runtime = opts.runtime || detectRuntime(env);
  const { legacyPath, unifiedPath } = resolveTokenSlotPaths(paths);
  const targetUnified = isUnifiedTokenPayload(rawJson);
  const slot = targetUnified ? 'unified' : 'legacy';
  const activePath = targetUnified ? unifiedPath || legacyPath : legacyPath;
  const inactivePath = targetUnified ? legacyPath : unifiedPath;
  const activeUser = targetUnified ? KEYRING_USER_UNIFIED : KEYRING_USER;
  const inactiveUser = targetUnified ? KEYRING_USER : KEYRING_USER_UNIFIED;

  if (shouldClearWindowsKeyring(paths, env, runtime)) {
    const clearRes =
      typeof opts.winKeyringClear === 'function'
        ? normalizeWinKeyringClearResult(opts.winKeyringClear())
        : clearWindowsKeyringEntryDetailed(env);
    const payloadToWrite = targetUnified
      ? mergeUnifiedPayload(readRegularFileIfSmall(activePath), rawJson)
      : rawJson;
    atomicWriteFile(activePath, payloadToWrite, 0o600);
    if (inactivePath && inactivePath !== activePath) {
      bestEffortUnlink(inactivePath);
    }
    syncUnifiedSessionMarkers(paths, targetUnified, { useKeyringMarker: true });
    return {
      target: 'file',
      keyringCleared: Boolean(clearRes.cleared),
      keyringState: clearRes.state || 'na',
      slot,
    };
  }

  const useKeyring = shouldUseOsKeyring(paths, env, runtime);
  const backend = opts.keyringBackend || (useKeyring ? createOsKeyringBackend(runtime, env) : null);
  const dualKeyring = isDualSlotBackend(backend);

  if (useKeyring && backend) {
    const useUnifiedKeyring = Boolean(dualKeyring && targetUnified);
    const effectiveSlot = useUnifiedKeyring ? 'unified' : 'legacy';
    const existingUnified = useUnifiedKeyring ? tryReadKeyringUser(backend, KEYRING_USER_UNIFIED, true) : '';
    try {
      let keyringState = 'na';
      if (dualKeyring) {
        const normalizedPayload = useUnifiedKeyring ? mergeUnifiedPayload(existingUnified, rawJson) : rawJson;
        const secretToWrite =
          runtime === 'darwin' && useUnifiedKeyring ? encodeGoKeyringSecret(normalizedPayload) : normalizedPayload;
        backend.write(secretToWrite, activeUser);
        try {
          backend.remove(inactiveUser);
        } catch {
          keyringState = 'failed';
        }
      } else {
        backend.write(rawJson);
      }
      bestEffortUnlink(legacyPath);
      if (unifiedPath && unifiedPath !== legacyPath) {
        bestEffortUnlink(unifiedPath);
      }
      syncUnifiedSessionMarkers(paths, useUnifiedKeyring, { useKeyringMarker: true });
      return { target: 'keyring', keyringCleared: false, keyringState, slot: effectiveSlot };
    } catch {
      const removeRes = removeFromKeyringBackend(backend, dualKeyring);
      const fallbackPath = targetUnified ? unifiedPath || legacyPath : legacyPath;
      const fallbackInactive = targetUnified ? legacyPath : unifiedPath;
      const payloadToWrite = targetUnified
        ? mergeUnifiedPayload(existingUnified || readRegularFileIfSmall(fallbackPath), rawJson)
        : rawJson;
      atomicWriteFile(fallbackPath, payloadToWrite, 0o600);
      if (fallbackInactive && fallbackInactive !== fallbackPath) {
        bestEffortUnlink(fallbackInactive);
      }
      syncUnifiedSessionMarkers(paths, targetUnified, { useKeyringMarker: false });
      return { target: 'file', keyringCleared: removeRes.cleared, keyringState: removeRes.state, slot };
    }
  }

  const payloadToWrite = targetUnified
    ? mergeUnifiedPayload(readRegularFileIfSmall(activePath), rawJson)
    : rawJson;
  atomicWriteFile(activePath, payloadToWrite, 0o600);
  if (inactivePath && inactivePath !== activePath) {
    bestEffortUnlink(inactivePath);
  }
  syncUnifiedSessionMarkers(paths, targetUnified, { useKeyringMarker: false });
  return { target: 'file', keyringCleared: false, keyringState: 'na', slot };
}

export function removeActiveTokenRaw(paths, env = process.env, opts = {}) {
  clearActiveTokenCache();
  const runtime = opts.runtime || detectRuntime(env);
  const { legacyPath, unifiedPath } = resolveTokenSlotPaths(paths);
  let keyringRemoved = false;
  let keyringState = 'na';

  if (shouldClearWindowsKeyring(paths, env, runtime)) {
    const clearRes =
      typeof opts.winKeyringClear === 'function'
        ? normalizeWinKeyringClearResult(opts.winKeyringClear())
        : clearWindowsKeyringEntryDetailed(env);
    keyringRemoved = Boolean(clearRes.cleared);
    keyringState = clearRes.state || 'na';
  } else {
    const useKeyring = shouldUseOsKeyring(paths, env, runtime);
    const backend = opts.keyringBackend || (useKeyring ? createOsKeyringBackend(runtime, env) : null);
    const dualKeyring = isDualSlotBackend(backend);
    if (useKeyring && backend) {
      const removeRes = removeFromKeyringBackend(backend, dualKeyring);
      keyringRemoved = removeRes.cleared;
      keyringState = removeRes.state;
    }
  }

  let fileRemoved = false;
  const fileTargets = unifiedPath && unifiedPath !== legacyPath ? [legacyPath, unifiedPath] : [legacyPath];
  for (const filePath of fileTargets) {
    if (filePath && assertNotSymlink(filePath)) {
      unlinkSync(filePath);
      fileRemoved = true;
    }
  }
  syncUnifiedSessionMarkers(paths, false);

  return { keyringRemoved, keyringState, fileRemoved };
}
