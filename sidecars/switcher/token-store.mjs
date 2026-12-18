import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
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
  if (paths?.useKeyring === false) return false;
  if (env?.SWITCHER_TOKEN_STORE === 'file') return false;
  if (runtime === 'wsl' || runtime === 'win32') return false;
  if (runtime === 'darwin') return true;
  if (runtime === 'linux') return Boolean(env?.DBUS_SESSION_BUS_ADDRESS);
  return false;
}

export function shouldClearWindowsKeyring(paths, env = process.env, runtime = detectRuntime(env)) {
  if (runtime !== 'win32') return false;
  if (paths?.useKeyring === false) return false;
  if (env?.SWITCHER_TOKEN_STORE === 'file') return false;
  return true;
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
// fixed Antigravity targets can be queried. Blobs travel over stdout.
function buildWindowsCredPython(targets) {
  const targetList = targets.map((t) => `'${t}'`).join(', ');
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
for target in (${targetList}):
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

function buildWindowsCredPowershell(targets) {
  const targetList = targets.map((t) => `"${t}"`).join(', ');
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
        foreach (string target in new string[] { ${targetList} }) {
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

export function readWindowsKeyringEntry(
  env = process.env,
  { execFn = execFileSync, includeUnified = false, unifiedFirst = true } = {}
) {
  const targets = !includeUnified
    ? [WIN_CRED_TARGET, WIN_CRED_TARGET_LEGACY]
    : unifiedFirst
      ? [WIN_CRED_TARGET_UNIFIED, WIN_CRED_TARGET_UNIFIED_LEGACY, WIN_CRED_TARGET, WIN_CRED_TARGET_LEGACY]
      : [WIN_CRED_TARGET, WIN_CRED_TARGET_LEGACY, WIN_CRED_TARGET_UNIFIED, WIN_CRED_TARGET_UNIFIED_LEGACY];
  const pythonScript = buildWindowsCredPython(targets);
  const psArgs = ['-NoProfile', '-NonInteractive', '-Command', buildWindowsCredPowershell(targets)];
  const attempts = [
    ['python', 'python', ['-c', pythonScript]],
    ['python', 'py', ['-3', '-c', pythonScript]],
    ['python', 'python3', ['-c', pythonScript]],
    ['pwsh', 'pwsh', psArgs],
    ['powershell', 'powershell.exe', psArgs],
  ];
  for (const [backend, command, args] of attempts) {
    try {
      const output = String(
        execFn(command, args, {
          env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024,
        }) || ''
      ).replace(/\r/g, '');
      if (/^CRED_NOT_FOUND$/m.test(output)) {
        return { ok: true, found: false, raw: '', backend };
      }
      const match = /^CRED_B64:((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/m.exec(output);
      if (match) {
        const raw = decodeWindowsCredentialBlob(Buffer.from(match[1], 'base64'));
        return { ok: true, found: Boolean(raw), raw, backend };
      }
    } catch {
      // exec errors can include credential data from the pipe. Never log them.
    }
  }
  return { ok: false, found: false, raw: '', backend: 'none', blocked: true };
}

export function clearWindowsKeyringEntry(env = process.env, { execFn = execFileSync, includeUnified = false } = {}) {
  const dirs = resolveWindowsDirs(env, 'win32');
  const sys32 = dirs.system32 || 'C:\\Windows\\System32';
  const cmdkeyExe = join(sys32, 'cmdkey.exe');
  if (execFn === execFileSync && !existsSync(cmdkeyExe)) {
    return false;
  }
  const targets = includeUnified
    ? [WIN_CRED_TARGET_UNIFIED_LEGACY, WIN_CRED_TARGET_UNIFIED, WIN_CRED_TARGET_LEGACY, WIN_CRED_TARGET]
    : [WIN_CRED_TARGET_LEGACY, WIN_CRED_TARGET];
  let cleared = false;
  for (const target of targets) {
    try {
      execFn(cmdkeyExe, [`/delete:${target}`], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
      cleared = true;
      if (!includeUnified) return true;
    } catch {
      // Try next target syntax if not found
    }
  }
  return cleared;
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

export function hasUnifiedSessionMarker(paths) {
  if (!paths?.geminiDir) return false;
  try {
    return assertNotSymlink(join(paths.geminiDir, UNIFIED_SESSION_MARKER));
  } catch {
    return false;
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
    if (incoming.unified === undefined && typeof existing.unified === 'boolean') {
      incoming.unified = existing.unified;
    }
    if (!incoming.writer_id && typeof existing.writer_id === 'string' && existing.writer_id) {
      incoming.writer_id = existing.writer_id;
    }
  }
  if (incoming.unified === undefined) {
    incoming.unified = true;
  }
  return JSON.stringify(incoming);
}

function resolveKeyringAccount(account) {
  return account === KEYRING_USER_UNIFIED ? KEYRING_USER_UNIFIED : KEYRING_USER;
}

function tryReadKeyringAccount(backend, account) {
  try {
    const val = backend.supportsUnifiedAccount ? backend.read(account) : backend.read();
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

function removeFromKeyringBackend(backend) {
  if (!backend) return false;
  if (!backend.supportsUnifiedAccount) {
    try {
      return Boolean(backend.remove());
    } catch {
      return false;
    }
  }
  let removedUnified = false;
  let removedLegacy = false;
  try {
    removedUnified = Boolean(backend.remove(KEYRING_USER_UNIFIED));
  } catch {
    removedUnified = false;
  }
  try {
    removedLegacy = Boolean(backend.remove(KEYRING_USER));
  } catch {
    removedLegacy = false;
  }
  return removedUnified || removedLegacy;
}

function createOsKeyringBackend(runtime) {
  if (runtime === 'darwin') {
    const securityBin = '/usr/bin/security';
    return {
      supportsUnifiedAccount: true,
      read(account = KEYRING_USER) {
        const targetAccount = resolveKeyringAccount(account);
        if (!existsSync(securityBin)) return '';
        try {
          const out = execFileSync(
            securityBin,
            ['find-generic-password', '-s', KEYRING_SERVICE, '-a', targetAccount, '-w'],
            { encoding: 'utf8', timeout: 5000 }
          );
          return decodeMacKeychainSecret(out);
        } catch (err) {
          // status 44 = errSecItemNotFound
          if (err && err.status === 44) return '';
          throw err;
        }
      },
      write(secret, account = KEYRING_USER) {
        const targetAccount = resolveKeyringAccount(account);
        if (!existsSync(securityBin)) {
          throw new Error('KEYRING_BACKEND_UNAVAILABLE');
        }
        if (/[\r\n\0]/.test(secret)) {
          throw new Error('INVALID_KEYRING_SECRET');
        }
        const escaped = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        execFileSync(securityBin, ['-i'], {
          input: `add-generic-password -U -s ${KEYRING_SERVICE} -a ${targetAccount} -w "${escaped}"\n`,
          encoding: 'utf8',
          timeout: 5000,
        });
      },
      remove(account = KEYRING_USER) {
        const targetAccount = resolveKeyringAccount(account);
        if (!existsSync(securityBin)) return false;
        try {
          execFileSync(securityBin, ['delete-generic-password', '-s', KEYRING_SERVICE, '-a', targetAccount], {
            stdio: 'ignore',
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
      supportsUnifiedAccount: true,
      read(account = KEYRING_USER) {
        const targetAccount = resolveKeyringAccount(account);
        try {
          return decodeMacKeychainSecret(
            execFileSync('secret-tool', ['lookup', 'service', KEYRING_SERVICE, 'username', targetAccount], {
              encoding: 'utf8',
              timeout: 5000,
            })
          );
        } catch (err) {
          if (err && (err.status === 1 || err.code === 'ENOENT')) return '';
          throw err;
        }
      },
      write(secret, account = KEYRING_USER) {
        const targetAccount = resolveKeyringAccount(account);
        execFileSync(
          'secret-tool',
          ['store', `--label=${KEYRING_SERVICE}`, 'service', KEYRING_SERVICE, 'username', targetAccount],
          { input: secret, encoding: 'utf8', timeout: 5000 }
        );
      },
      remove(account = KEYRING_USER) {
        const targetAccount = resolveKeyringAccount(account);
        execFileSync('secret-tool', ['clear', 'service', KEYRING_SERVICE, 'username', targetAccount], {
          stdio: 'ignore',
          timeout: 5000,
        });
        return true;
      },
    };
  }

  return null;
}

export function readActiveTokenRaw(paths, env = process.env, opts = {}) {
  const runtime = opts.runtime || detectRuntime(env);
  const unifiedActive = hasUnifiedSessionMarker(paths);
  const useKeyring = shouldUseOsKeyring(paths, env, runtime);
  const backend = opts.keyringBackend || (useKeyring ? createOsKeyringBackend(runtime) : null);

  if (useKeyring && backend) {
    const accounts = backend.supportsUnifiedAccount
      ? (unifiedActive ? [KEYRING_USER_UNIFIED, KEYRING_USER] : [KEYRING_USER, KEYRING_USER_UNIFIED])
      : [KEYRING_USER];
    for (const account of accounts) {
      try {
        const val = backend.supportsUnifiedAccount ? backend.read(account) : backend.read();
        const raw = typeof val === 'string' ? val.trim() : '';
        if (raw) {
          if (Buffer.byteLength(raw, 'utf8') > MAX_CREDENTIAL_BYTES) {
            return { present: true, raw: '', source: 'keyring', oversize: true };
          }
          return { present: true, raw, source: 'keyring' };
        }
      } catch {
        // Keyring unavailable or errored -> try fallback account or file storage
      }
    }
  }

  if (assertNotSymlink(paths.tokenPath)) {
    const st = lstatSync(paths.tokenPath);
    if (st.size > MAX_CREDENTIAL_BYTES) {
      return { present: true, raw: '', source: 'file', oversize: true };
    }
    const raw = readFileSync(paths.tokenPath, 'utf8');
    return { present: true, raw, source: 'file' };
  }

  if (opts.allowWindowsKeyringRead === true && shouldClearWindowsKeyring(paths, env, runtime)) {
    const winRes = typeof opts.winKeyringRead === 'function'
      ? opts.winKeyringRead()
      : readWindowsKeyringEntry(env, { includeUnified: true, unifiedFirst: unifiedActive });
    if (winRes?.ok && winRes.raw) {
      if (Buffer.byteLength(winRes.raw, 'utf8') > MAX_CREDENTIAL_BYTES) {
        return { present: true, raw: '', source: 'keyring', oversize: true };
      }
      return { present: true, raw: winRes.raw, source: 'keyring' };
    }
    if (winRes?.blocked) return { present: false, raw: '', source: 'keyring', blocked: true };
  }
  return { present: false, raw: '', source: 'none' };
}

export function writeActiveTokenRaw(paths, rawJson, env = process.env, opts = {}) {
  const runtime = opts.runtime || detectRuntime(env);
  const unifiedActive = hasUnifiedSessionMarker(paths);

  if (shouldClearWindowsKeyring(paths, env, runtime)) {
    const keyringCleared = Boolean(
      typeof opts.winKeyringClear === 'function'
        ? opts.winKeyringClear()
        : clearWindowsKeyringEntry(env, { includeUnified: true })
    );
    atomicWriteFile(paths.tokenPath, rawJson, 0o600);
    return { target: 'file', keyringCleared };
  }

  const useKeyring = shouldUseOsKeyring(paths, env, runtime);
  const backend = opts.keyringBackend || (useKeyring ? createOsKeyringBackend(runtime) : null);

  if (useKeyring && backend) {
    try {
      if (backend.supportsUnifiedAccount) {
        const existingUnified = tryReadKeyringAccount(backend, KEYRING_USER_UNIFIED);
        if (unifiedActive || Boolean(existingUnified)) {
          const unifiedJson = mergeUnifiedPayload(existingUnified, rawJson);
          const unifiedSecret = runtime === 'darwin' ? encodeGoKeyringSecret(unifiedJson) : unifiedJson;
          backend.write(unifiedSecret, KEYRING_USER_UNIFIED);
          // Sync legacy entry only if it already exists so stale credentials cannot linger.
          if (tryReadKeyringAccount(backend, KEYRING_USER)) {
            const legacySecret = runtime === 'darwin' ? encodeGoKeyringSecret(rawJson) : rawJson;
            try {
              backend.write(legacySecret, KEYRING_USER);
            } catch {
              // Best-effort sync of legacy entry alongside primary unified entry.
            }
          }
        } else {
          backend.write(rawJson, KEYRING_USER);
        }
      } else {
        backend.write(rawJson);
      }
      try {
        if (assertNotSymlink(paths.tokenPath)) {
          unlinkSync(paths.tokenPath);
        }
      } catch {
        // Ignore stale file cleanup failure after successful keyring write
      }
      return { target: 'keyring', keyringCleared: false };
    } catch {
      const keyringCleared = removeFromKeyringBackend(backend);
      atomicWriteFile(paths.tokenPath, rawJson, 0o600);
      return { target: 'file', keyringCleared };
    }
  }

  atomicWriteFile(paths.tokenPath, rawJson, 0o600);
  return { target: 'file', keyringCleared: false };
}

export function removeActiveTokenRaw(paths, env = process.env, opts = {}) {
  const runtime = opts.runtime || detectRuntime(env);
  let keyringRemoved = false;

  if (shouldClearWindowsKeyring(paths, env, runtime)) {
    keyringRemoved = Boolean(
      typeof opts.winKeyringClear === 'function'
        ? opts.winKeyringClear()
        : clearWindowsKeyringEntry(env, { includeUnified: true })
    );
  } else {
    const useKeyring = shouldUseOsKeyring(paths, env, runtime);
    const backend = opts.keyringBackend || (useKeyring ? createOsKeyringBackend(runtime) : null);
    if (useKeyring && backend) {
      keyringRemoved = removeFromKeyringBackend(backend);
    }
  }

  let fileRemoved = false;
  if (assertNotSymlink(paths.tokenPath)) {
    unlinkSync(paths.tokenPath);
    fileRemoved = true;
  }

  return { keyringRemoved, fileRemoved };
}
