import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import {
  extractActiveItemsFromLs,
  findUserChildProcesses,
  isInfrastructureProcess,
  parsePsOutput,
} from '../active-work.mjs';
import { createApp } from '../main.mjs';
import {
  createVaultKeyBackend,
  getCachedVaultKeyInfo,
  parseVaultKeyHex,
  resolveVaultKey,
  shouldUseVaultKeyring,
  VAULT_KEYRING_ACCOUNT,
  VAULT_KEYRING_SERVICE,
  WIN_VAULT_KEY_TARGET,
} from '../key-store.mjs';
import { readQuotaAlertSnapshot, saveGuardSettings, writeQuotaRefreshTrigger } from '../quota-guard.mjs';
import {
  createQuotaService,
  deleteQuotaSnapshot,
  loadQuotaSnapshots,
  projectQuotaSummary,
  upsertQuotaSnapshot,
} from '../quota-snapshots.mjs';
import {
  buildRelaunchEnv,
  clearCredentialUserScope,
  detectRuntime,
  readRunInBackgroundSetting,
  resolveAppStoragePath,
  resolveCredentialUserScopePath,
  resolveLanguageServerCandidates,
  winPathToWslPath,
  wslPathToWinPath,
} from '../platform.mjs';
import {
  buildWindowsForceKillArgBatches,
  parseWindowsTasklistCsv,
  resolveWindowsTaskExecutables,
  runWorker,
  stopWindowsOrWslAntigravity,
} from '../switcher-worker.mjs';
import {
  clearActiveTokenCache,
  clearWindowsKeyringEntry,
  decodeMacKeychainSecret,
  decodeWindowsCredentialBlob,
  encodeGoKeyringSecret,
  hasUnifiedSessionMarker,
  KEYRING_SERVICE,
  KEYRING_USER,
  KEYRING_USER_UNIFIED,
  MAX_CREDENTIAL_BYTES,
  mergeUnifiedPayload,
  readActiveTokenRaw,
  readActiveTokenRawAsync,
  readWindowsKeyringEntry,
  removeActiveTokenRaw,
  shouldClearWindowsKeyring,
  shouldUseOsKeyring,
  UNIFIED_SESSION_MARKER,
  WIN_CRED_TARGET,
  WIN_CRED_TARGET_LEGACY,
  WIN_CRED_TARGET_UNIFIED,
  WIN_CRED_TARGET_UNIFIED_LEGACY,
  writeActiveTokenRaw,
} from '../token-store.mjs';
import {
  captureCurrentAccount,
  clearVaultKeyCache,
  decryptPayload,
  getOrCreateKey,
  getVaultKeySource,
  importAccount,
  listPublicAccounts,
  loadVault,
  maskEmail,
  normalizeProjectId,
  prepareSwitchJob,
  readActiveToken,
  readActiveTokenAsync,
  removeAccount,
  renameAccount,
  resolvePaths,
  sanitizeActiveState,
  saveVault,
  syncActiveAccountTier,
  updateAccountSyncFields,
} from '../vault.mjs';

const execFileAsync = promisify(execFile);
const NODE_BIN = process.execPath;
const WORKER_PATH = fileURLToPath(new URL('../switcher-worker.mjs', import.meta.url));

function makeSampleToken(email, refresh = '1//test-refresh-token-value-123456', access = 'ya29.test-access-token') {
  return JSON.stringify({
    token: {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expiry: '2026-12-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: email,
    writer_id: 'test-writer-1',
  });
}

function makeFakeJwt(email) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ email, sub: '12345' })).toString('base64url');
  return `${header}.${payload}.fakesig`;
}

// Exercise the same authenticated request dispatch on CI and in socket-restricted sandboxes.
function createTestSidecarSdk() {
  class SidecarApp {
    routes = new Map();
    token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;

    page(path, handler) {
      this.api(path, handler, 'GET');
    }

    api(path, handler, method = 'POST') {
      this.routes.set(method + ' ' + path, handler);
    }

    async dispatch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== 'GET' && this.token && request.headers.get('x-sidecar-token') !== this.token) {
        return new Response(null, { status: 401 });
      }
      const handler = this.routes.get(request.method + ' ' + pathname);
      if (!handler) return new Response(null, { status: 404 });
      return handler(request.method === 'POST' ? await request.json() : {});
    }

    async run() {
      const origin = 'http://127.0.0.1';
      this.server = http.createServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const result = await this.dispatch(new Request(origin + req.url, {
            method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
          }));
          res.writeHead(result.status, Object.fromEntries(result.headers));
          res.end(Buffer.from(await result.arrayBuffer()));
        } catch {
          res.writeHead(500);
          res.end();
        }
      });
      try {
        await new Promise((resolve, reject) => {
          this.server.once('error', reject);
          this.server.listen(0, '127.0.0.1', resolve);
        });
      } catch (err) {
        if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
        return (path, init) => this.dispatch(new Request(origin + path, init));
      }
      const { address, port } = this.server.address();
      assert.equal(address, '127.0.0.1');
      return (path, init) => fetch(origin + ':' + port + path, init);
    }

    async close() {
      if (!this.server?.listening) return;
      this.server.closeAllConnections();
      await new Promise((resolve) => this.server.close(resolve));
    }
  }

  class SdkResponse extends Response {
    constructor(body, { contentType, status, headers }) {
      super(body, { status, headers: { ...headers, 'Content-Type': contentType } });
    }
  }

  return { SidecarApp, Response: SdkResponse };
}

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ag-switcher-test-'));
  const geminiDir = join(root, '.gemini');
  const dataDir = join(root, 'data');
  mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const env = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: join(geminiDir, 'antigravity'),
    ANTIGRAVITY_APP_STORAGE_PATH: join(root, 'app_storage.json'),
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
  };
  const paths = resolvePaths(env);
  assert.equal(paths.useKeyring, false);
  return { root, geminiDir, dataDir, env, paths };
}

function mockVaultKeyring(keyHex = '') {
  return {
    keyHex,
    name: 'python',
    reads: 0,
    writes: [],
    read() {
      this.reads += 1;
      return { ok: true, found: Boolean(this.keyHex), keyHex: this.keyHex, backend: this.name };
    },
    write(hex) {
      this.writes.push(hex);
      this.keyHex = hex;
    },
  };
}

test('vault keyring routing respects path overrides, file settings, and D-Bus availability', (t) => {
  const { root, paths } = makeSandbox(t);
  const env = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/test-bus' };
  assert.equal(resolvePaths(env).useKeyring, true);
  for (const name of ['tokenPath', 'geminiDir', 'dataDir']) {
    assert.equal(resolvePaths(env, { [name]: join(root, name) }).useKeyring, false);
  }
  for (const name of ['SWITCHER_KEY_STORE', 'SWITCHER_TOKEN_STORE']) {
    assert.equal(resolvePaths({ ...env, [name]: 'file' }).useKeyring, false);
    assert.equal(shouldUseVaultKeyring({}, { ...env, [name]: 'file' }, 'win32'), false);
  }
  assert.equal(shouldUseVaultKeyring(paths, env, 'darwin'), false);
  assert.equal(shouldUseVaultKeyring({}, {}, 'win32'), true);
  assert.equal(shouldUseVaultKeyring({}, {}, 'darwin'), true);
  assert.equal(shouldUseVaultKeyring({}, env, 'freebsd'), false);
  for (const runtime of ['linux', 'wsl']) {
    assert.equal(shouldUseVaultKeyring({}, {}, runtime), false);
    assert.equal(shouldUseVaultKeyring({}, env, runtime), true);
    assert.equal(createVaultKeyBackend(runtime, {}), null);
  }
  const hex = 'Ab'.repeat(32);
  assert.equal(parseVaultKeyHex(hex), hex.toLowerCase());
  for (const invalid of [hex.slice(1), `${hex}\n`, 'zz'.repeat(32), null]) {
    assert.throws(() => parseVaultKeyHex(invalid), { message: 'INVALID_KEY_FILE' });
  }
});

test('Windows vault keyring uses Python ctypes stdin and stops on explicit credential results', () => {
  const keyHex = '25a9'.repeat(16);
  assert.equal(WIN_VAULT_KEY_TARGET, 'antigravity-account-switcher:vault-key');
  const calls = [];
  let readOutput = `CRED_B64:${Buffer.from(keyHex, 'utf16le').toString('base64')}\r\n`;
  const env = { SystemRoot: 'C:\\Windows' };
  const backend = createVaultKeyBackend('win32', env, {
    execFn(bin, args, opts) {
      calls.push({ bin, args, opts });
      return opts.input === undefined ? readOutput : '';
    },
  });

  assert.throws(() => backend.write('unsafe\nargument'), { message: 'INVALID_KEY_FILE' });
  assert.equal(calls.length, 0);
  assert.equal(backend.write(keyHex), true);
  const [write] = calls;
  assert.equal(write.bin, 'python');
  assert.equal(write.args[0], '-c');
  assert.equal(write.opts.input, `${keyHex}\n`);
  assert.equal(write.opts.stdio[0], 'pipe');
  assert.equal(write.args.some(arg => arg.includes(keyHex)), false);
  assert.match(write.args[1], /api\.CredWriteW\(c\.byref\(cred\), 0\)/);
  assert.match(write.args[1], /sys\.stdin\.readline\(\).*\.encode\('utf-8'\)/);
  const struct = write.args[1].match(/_fields_ = \[([\s\S]*?)\]/)[1];
  assert.deepEqual(Array.from(struct.matchAll(/\('([A-Za-z]+)',/g), match => match[1]), [
    'Flags', 'Type', 'TargetName', 'Comment', 'LastWritten', 'CredentialBlobSize', 'CredentialBlob',
    'Persist', 'AttributeCount', 'Attributes', 'TargetAlias', 'UserName',
  ]);
  assert.match(write.args[1], /Credential\(0, 1, target, None, w\.FILETIME\(\), len\(secret\), c\.cast\(blob, c\.c_void_p\),\s+2, 0, None, None, 'vault-key'\)/);
  assert.ok(write.args[1].includes(WIN_VAULT_KEY_TARGET));

  assert.deepEqual(backend.read(), { ok: true, found: true, keyHex, backend: 'python' });
  assert.equal(calls[1].bin, 'python');
  assert.equal(calls[1].opts.input, undefined);
  assert.match(calls[1].args[1], /api\.CredReadW\(target, 1, 0, c\.byref\(ptr\)\)/);
  readOutput = 'CRED_NOT_FOUND\r\n';
  assert.deepEqual(backend.read(), { ok: true, found: false, keyHex: '', backend: 'python' });
  readOutput = 'CRED_B64:YmFk\n';
  assert.deepEqual(backend.read(), { ok: false, found: true, keyHex: '', backend: 'python' });
  assert.deepEqual(calls.map(call => call.bin), ['python', 'python', 'python', 'python']);

  assert.equal(backend.remove(), true);
  assert.equal(calls[4].bin, join(env.SystemRoot, 'System32', 'cmdkey.exe'));
  assert.deepEqual(calls[4].args, [`/delete:${WIN_VAULT_KEY_TARGET}`]);
  assert.equal(calls[4].opts.windowsHide, true);
});

test('Windows vault keyring uses plain PowerShell after Python invocation failures', () => {
  const keyHex = '782e'.repeat(16);
  const calls = [];
  const backend = createVaultKeyBackend('win32', {}, {
    execFn(bin, args, opts) {
      calls.push({ bin, args, opts });
      if (bin === 'pwsh' && opts.input !== undefined) return '';
      if (bin === 'powershell.exe') return `CRED_B64:${Buffer.from(keyHex).toString('base64')}\n`;
      throw Object.assign(new Error('fixture invocation failure'), { stderr: keyHex });
    },
  });
  assert.equal(backend.write(keyHex), true);
  const writeCalls = calls.splice(0);
  assert.deepEqual(writeCalls.map(call => call.bin), ['python', 'py', 'python3', 'pwsh']);
  assert.deepEqual(writeCalls[1].args.slice(0, 2), ['-3', '-c']);
  for (const { args, opts } of writeCalls) {
    assert.equal(opts.input, `${keyHex}\n`);
    assert.equal(args.some(arg => arg.includes(keyHex)), false);
  }
  assert.match(writeCalls[3].args[3], /::Write\(\[Console\]::In\.ReadLine\(\)\)/);
  assert.match(writeCalls[3].args[3], /CredWriteW\(ref cred, 0\)/);
  assert.deepEqual(backend.read(), { ok: true, found: true, keyHex, backend: 'powershell' });
  assert.deepEqual(calls.map(call => call.bin), ['python', 'py', 'python3', 'pwsh', 'powershell.exe']);
  for (const { args } of [writeCalls[3], calls[3], calls[4]]) {
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.doesNotMatch(args.join(' '), /-WindowStyle|-EncodedCommand/);
  }
});

test('macOS vault keyring preserves plain hex and only decodes hex-encoded ASCII', () => {
  const keyHex = '4cf9'.repeat(16);
  const calls = [];
  let output = `  ${keyHex.toUpperCase()}\n`;
  const backend = createVaultKeyBackend('darwin', {}, {
    execFn(bin, args, opts) {
      calls.push({ bin, args, opts });
      if (output instanceof Error) throw output;
      return output;
    },
  });
  assert.equal(VAULT_KEYRING_SERVICE, 'antigravity-account-switcher');
  assert.equal(VAULT_KEYRING_ACCOUNT, 'vault-key');
  assert.equal(backend.write(keyHex), true);
  assert.deepEqual(calls[0].args, ['-i']);
  assert.equal(calls[0].opts.input, `add-generic-password -U -s ${VAULT_KEYRING_SERVICE} -a vault-key -w "${keyHex}"\n`);
  assert.deepEqual(backend.read(), { ok: true, found: true, keyHex: keyHex.toUpperCase(), backend: 'security' });
  assert.deepEqual(calls[1].args, ['find-generic-password', '-s', VAULT_KEYRING_SERVICE, '-a', 'vault-key', '-w']);
  output = Buffer.from(keyHex).toString('hex');
  assert.equal(backend.read().keyHex, keyHex);
  assert.equal(backend.remove(), true);
  assert.deepEqual(calls[3].args, ['delete-generic-password', '-s', VAULT_KEYRING_SERVICE, '-a', 'vault-key']);
  output = Object.assign(new Error(), { status: 44 });
  assert.deepEqual(backend.read(), { ok: true, found: false, keyHex: '', backend: 'security' });
  assert.ok(calls.every(call => call.bin === '/usr/bin/security' && !call.args.join(' ').includes(keyHex)));
});

test('Linux and WSL vault keyrings use Secret Service lookup and stdin-only store', () => {
  const keyHex = 'd340'.repeat(16);
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/test-bus' };
  const attrs = ['service', VAULT_KEYRING_SERVICE, 'username', VAULT_KEYRING_ACCOUNT];
  for (const runtime of ['linux', 'wsl']) {
    const calls = [];
    let output = `${keyHex}\n`;
    const backend = createVaultKeyBackend(runtime, env, {
      execFn(bin, args, opts) {
        calls.push({ bin, args, opts });
        if (output instanceof Error) throw output;
        return output;
      },
    });
    assert.equal(backend.write(keyHex), true);
    assert.deepEqual(calls[0].args, ['store', `--label=${VAULT_KEYRING_SERVICE}`, ...attrs]);
    assert.equal(calls[0].opts.input, keyHex);
    assert.deepEqual(backend.read(), { ok: true, found: true, keyHex, backend: 'secret-tool' });
    assert.deepEqual(calls[1].args, ['lookup', ...attrs]);
    assert.equal(backend.remove(), true);
    assert.deepEqual(calls[2].args, ['clear', ...attrs]);
    output = Object.assign(new Error(), { status: 1 });
    assert.deepEqual(backend.read(), { ok: true, found: false, keyHex: '', backend: 'secret-tool' });
    output = Object.assign(new Error(), { code: 'ENOENT' });
    assert.deepEqual(backend.read(), { ok: false, found: false, keyHex: '', backend: 'secret-tool' });
    assert.ok(calls.every(call => call.bin === 'secret-tool' && !call.args.join(' ').includes(keyHex)));
  }
});

test('vault key migration verifies read-back before removing the legacy key and preserves the encrypted vault', (t) => {
  const { paths } = makeSandbox(t);
  const account = importAccount(paths, { credentialText: makeSampleToken('migrate@example.com') });
  const originalKey = readFileSync(paths.keyPath, 'utf8');
  const ciphertext = readFileSync(paths.vaultPath, 'utf8');
  const keyBackend = mockVaultKeyring();
  const read = keyBackend.read.bind(keyBackend);
  keyBackend.read = () => {
    assert.equal(readFileSync(paths.keyPath, 'utf8'), originalKey);
    const entry = read();
    return { ...entry, keyHex: entry.keyHex.toUpperCase() };
  };
  const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
  const opts = { runtime: 'win32', keyBackend, useCache: true };
  t.after(clearVaultKeyCache);

  assert.equal(loadVault(keyringPaths, {}, opts).accounts[0].id, account.id);
  assert.equal(keyBackend.reads, 2);
  assert.deepEqual(keyBackend.writes, [originalKey.trim()]);
  assert.deepEqual(getCachedVaultKeyInfo(keyringPaths, {}, opts), { source: 'keyring', backend: 'python' });
  assert.equal(existsSync(paths.keyPath), false);
  assert.equal(readFileSync(paths.vaultPath, 'utf8'), ciphertext);
  const log = readFileSync(paths.logPath, 'utf8');
  assert.match(log, /VAULT_KEY_MIGRATED python/);
  assert.equal(log.includes(originalKey.trim()), false);
});

test('a second process rechecks the keyring after another process migrates the existing vault key', (t) => {
  const { paths } = makeSandbox(t);
  const account = importAccount(paths, { credentialText: makeSampleToken('parallel-migration@example.com') });
  const originalKey = readFileSync(paths.keyPath, 'utf8').trim();
  const keyBackend = mockVaultKeyring();
  const read = keyBackend.read.bind(keyBackend);
  keyBackend.read = () => {
    const entry = read();
    if (keyBackend.reads === 1) {
      keyBackend.keyHex = originalKey;
      unlinkSync(paths.keyPath);
    }
    return entry;
  };
  const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
  const opts = { runtime: 'win32', keyBackend };
  assert.equal(loadVault(keyringPaths, {}, opts).accounts[0].id, account.id);
  assert.equal(keyBackend.reads, 2);
  assert.deepEqual(keyBackend.writes, []);
  assert.equal(existsSync(paths.keyPath), false);
});

test('failed keyring writes and failed read-back verification preserve the legacy key byte-for-byte', async (t) => {
  for (const failure of ['write', 'read-back error', 'read-back mismatch']) {
    await t.test(failure, (t) => {
      const { paths } = makeSandbox(t);
      const account = importAccount(paths, { credentialText: makeSampleToken('fallback@example.com') });
      const originalKey = readFileSync(paths.keyPath, 'utf8');
      const originalStat = lstatSync(paths.keyPath);
      const keyBackend = mockVaultKeyring();
      keyBackend.write = (hex) => {
        keyBackend.writes.push(hex);
        if (failure === 'write') throw new Error(hex);
        keyBackend.keyHex = 'fe'.repeat(32);
      };
      if (failure === 'read-back error') {
        const read = keyBackend.read.bind(keyBackend);
        keyBackend.read = () => keyBackend.writes.length ? { ok: false } : read();
      }
      const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
      const opts = { runtime: 'win32', keyBackend, useCache: true };
      t.after(clearVaultKeyCache);

      assert.equal(loadVault(keyringPaths, {}, opts).accounts[0].id, account.id);
      assert.deepEqual(getCachedVaultKeyInfo(keyringPaths, {}, opts), { source: 'file', backend: 'file' });
      assert.deepEqual(keyBackend.writes, [originalKey.trim()]);
      assert.equal(readFileSync(paths.keyPath, 'utf8'), originalKey);
      assert.equal(lstatSync(paths.keyPath).mtimeMs, originalStat.mtimeMs);
      assert.equal(lstatSync(paths.keyPath).mode, originalStat.mode);
      assert.equal(existsSync(paths.logPath), false);
    });
  }
});

test('fresh vault keeps a verified key in the keyring and falls back to a secure file when blocked', async (t) => {
  for (const mode of ['verified', 'blocked', 'unverified', 'concurrent file']) {
    await t.test(mode, (t) => {
      const { paths } = makeSandbox(t);
      const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
      const keyBackend = mockVaultKeyring();
      const existingHex = 'c7'.repeat(32);
      if (mode === 'blocked') keyBackend.read = () => ({ ok: false });
      if (mode === 'unverified' || mode === 'concurrent file') {
        keyBackend.write = (hex) => {
          keyBackend.writes.push(hex);
          if (mode === 'concurrent file') writeFileSync(paths.keyPath, `${existingHex}\n`, { mode: 0o600 });
        };
      }
      const { key, source, backend } = resolveVaultKey(keyringPaths, {}, { runtime: 'win32', keyBackend });
      assert.equal(key.length, 32);
      if (mode === 'verified') {
        assert.equal(source, 'keyring');
        assert.equal(backend, 'python');
        assert.deepEqual(keyBackend.writes, [key.toString('hex')]);
        assert.equal(keyBackend.reads, 2);
        assert.equal(existsSync(paths.keyPath), false);
      } else {
        assert.equal(source, 'file');
        assert.equal(backend, 'file');
        assert.equal(readFileSync(paths.keyPath, 'utf8'), `${key.toString('hex')}\n`);
        if (process.platform !== 'win32') assert.equal(lstatSync(paths.keyPath).mode & 0o777, 0o600);
        if (mode === 'concurrent file') assert.equal(key.toString('hex'), existingHex);
      }
    });
  }
});

test('vault key cache avoids repeated backend reads and never exposes the cached key through metadata', (t) => {
  const { paths } = makeSandbox(t);
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/test-bus' };
  const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
  const keyHex = '2d'.repeat(32);
  const keyBackend = mockVaultKeyring(keyHex);
  const opts = { keyBackend, useCache: true };
  t.after(clearVaultKeyCache);

  assert.equal(getVaultKeySource(keyringPaths, env), 'keyring');
  assert.equal(getVaultKeySource(paths, env), 'file');
  assert.equal(keyBackend.reads, 0);
  assert.equal(getCachedVaultKeyInfo(keyringPaths, env), null);
  saveVault(keyringPaths, { version: 1, accounts: [] }, env, opts);
  assert.equal(getOrCreateKey(keyringPaths, env, opts).toString('hex'), keyHex);
  getOrCreateKey(keyringPaths, env, opts).fill(0);
  assert.deepEqual(loadVault(keyringPaths, env, opts), { version: 1, accounts: [] });
  assert.deepEqual(getCachedVaultKeyInfo(keyringPaths, env), { source: 'keyring', backend: 'python' });
  assert.equal(keyBackend.reads, 1);
  assert.equal(getVaultKeySource(keyringPaths, env), 'keyring');
  assert.equal(keyBackend.reads, 1);
  getOrCreateKey(keyringPaths, env, { keyBackend });
  assert.equal(keyBackend.reads, 2);
  clearVaultKeyCache();
  assert.equal(getCachedVaultKeyInfo(keyringPaths, env), null);
  assert.deepEqual(loadVault(keyringPaths, env, opts), { version: 1, accounts: [] });
  assert.equal(keyBackend.reads, 3);
});

test('vault key conflicts preserve the legacy file and select the key that opens the vault', async (t) => {
  for (const source of ['file', 'keyring', 'duplicate']) {
    await t.test(source, (t) => {
      const { paths } = makeSandbox(t);
      const account = importAccount(paths, { credentialText: makeSampleToken('conflict@example.com') });
      const originalKey = readFileSync(paths.keyPath, 'utf8');
      const otherKey = 'be'.repeat(32);
      const keyringHex = source === 'file' ? otherKey : originalKey.trim();
      const fileText = source === 'keyring' ? `${otherKey}\n` : originalKey;
      writeFileSync(paths.keyPath, fileText);
      const keyBackend = mockVaultKeyring(keyringHex);
      keyBackend.name = keyringHex;
      const opts = { runtime: 'win32', keyBackend, useCache: true };
      const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
      t.after(clearVaultKeyCache);

      assert.equal(loadVault(keyringPaths, {}, opts).accounts[0].id, account.id);
      assert.equal(getCachedVaultKeyInfo(keyringPaths, {}, opts).source, source === 'file' ? 'file' : 'keyring');
      const log = readFileSync(paths.logPath, 'utf8');
      if (source === 'duplicate') {
        assert.equal(existsSync(paths.keyPath), false);
        assert.match(log, /VAULT_KEY_CLEANED_DUPLICATE/);
      } else {
        assert.equal(readFileSync(paths.keyPath, 'utf8'), fileText);
        assert.match(log, new RegExp(`VAULT_KEY_CONFLICT_${source.toUpperCase()}_KEPT`));
      }
      assert.equal(log.includes(originalKey.trim()), false);
      assert.equal(log.includes(otherKey), false);
      assert.deepEqual(keyBackend.writes, []);
    });
  }
});

test('the worker decrypts a switch job after reloading the keyring-backed vault key', async (t) => {
  const { dataDir, geminiDir } = makeSandbox(t);
  const env = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir, SWITCHER_DRY_RUN: '1' };
  const paths = resolvePaths(env);
  const keyBackend = mockVaultKeyring('243c'.repeat(16));
  const opts = { keyBackend, runtime: 'win32', useCache: true };
  t.after(clearVaultKeyCache);

  const { jobPath } = prepareSwitchJob(paths, {
    mode: 'new-login', env, keyStoreOpts: opts, tokenStoreOpts: { runtime: 'linux' }, context: { geminiDir },
  });
  assert.equal(existsSync(paths.keyPath), false);
  assert.equal(keyBackend.reads, 1);
  clearVaultKeyCache();
  await runWorker(jobPath, env, dataDir, opts);
  assert.equal(keyBackend.reads, 2);
  assert.equal(existsSync(paths.keyPath), false);
  assert.equal(existsSync(jobPath), false);
  assert.match(readFileSync(paths.logPath, 'utf8'), /DONE mode=new-login DRY_RUN/);
});

test('sidecar state exposes the vault storage source without exposing the master key', async (t) => {
  for (const source of ['keyring', 'file']) {
    await t.test(source, async (t) => {
      const { env: sandboxEnv } = makeSandbox(t);
      const env = {
        ...sandboxEnv,
        ANTIGRAVITY_GEMINI_DIR: '',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/test-bus',
        SWITCHER_KEY_STORE: '',
        SWITCHER_TOKEN_STORE: '',
      };
      const uiToken = 'vault-keyring-test';
      const srv = await createApp({
        sidecarSdk: createTestSidecarSdk(), env, uiToken,
        tokenStoreOpts: { runtime: 'win32' },
        getUserStatus: async () => ({ lsConnected: false }),
      });
      t.after(() => srv.close());
      t.after(clearVaultKeyCache);
      const getState = () => srv.app.dispatch(new Request('http://127.0.0.1/api/state', {
        method: 'POST', headers: { 'x-sidecar-token': uiToken }, body: '{}',
      }));

      assert.equal((await (await getState()).json()).vaultKeySource, 'keyring');
      assert.equal(existsSync(srv.paths.keyPath), false);
      const keyBackend = mockVaultKeyring('47fc'.repeat(16));
      if (source === 'file') keyBackend.read = () => ({ ok: false });
      const opts = { keyBackend, useCache: true };
      saveVault(srv.paths, { version: 1, accounts: [] }, env, opts);
      const keyHex = getOrCreateKey(srv.paths, env, opts).toString('hex');

      const response = await getState();
      assert.equal(response.status, 200);
      const body = await response.text();
      const state = JSON.parse(body);
      assert.equal(state.vaultKeySource, source);
      assert.deepEqual(Object.keys(state).filter(key => /vault|key/i.test(key)), ['vaultKeySource']);
      assert.equal(body.includes(keyHex), false);
      assert.equal(existsSync(srv.paths.keyPath), source === 'file');
    });
  }
});

test('the UI footer follows the state response and selected language', async () => {
  const elements = new Map();
  const events = new Map();
  const makeElement = () => ({
    dataset: {},
    options: [{ value: '10' }],
    classList: { toggle() {} },
    setAttribute() {},
    hasAttribute: () => false,
    hasChildNodes: () => false,
    appendChild() {},
    replaceChildren() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, handler) { this[type] = handler; },
  });
  let vaultKeySource = 'keyring';
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  runInNewContext(js, {
    window: {
      addEventListener() {},
      sidecar: { fetch: async () => ({ ok: true, json: async () => ({ vaultKeySource }) }) },
    },
    navigator: { language: 'en' },
    document: {
      documentElement: makeElement(),
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
      },
      addEventListener(type, handler) { events.set(type, handler); },
      createElement: makeElement,
      createElementNS: makeElement,
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }, { contextCodeGeneration: { strings: false, wasm: false } });

  events.get('DOMContentLoaded')();
  const footer = elements.get('footer-note');
  assert.equal(footer.textContent, 'AES-256-GCM encrypted locally · Click Switch to back up & relaunch');
  await new Promise(setImmediate);
  assert.equal(footer.textContent, 'OS Keyring + AES-256-GCM encrypted · Click Switch to back up & relaunch');
  elements.get('toggle-lang-btn').click();
  assert.equal(footer.textContent, '系统凭据库 + AES-256-GCM 本地加密 · 点击「切换」即可自动备份并重启切换账号');
  vaultKeySource = 'file';
  elements.get('toggle-reveal-btn').click();
  await new Promise(setImmediate);
  assert.equal(footer.textContent, 'AES-256-GCM 本地加密保存 · 点击「切换」即可自动备份并重启切换账号');
});

test('vault encryption, 0600/0700 permissions, and tamper rejection (fail-close)', (t) => {
  const { geminiDir, paths } = makeSandbox(t);
  const defaultPaths = resolvePaths({ ANTIGRAVITY_GEMINI_DIR: geminiDir });
  assert.equal(defaultPaths.dataDir, join(geminiDir, 'antigravity', 'plugin_data', 'antigravity-account-switcher'));

  const secretRefresh = '1//secret-refresh-should-never-appear-in-ciphertext';
  const secretAccess = 'ya29.secret-access-should-never-appear';
  writeFileSync(paths.tokenPath, makeSampleToken('Alice@Example.com', secretRefresh, secretAccess), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const captured = captureCurrentAccount(paths, { label: '主号' });
  assert.equal(captured.maskedEmail, 'al***@example.com');
  assert.equal(maskEmail('a@b.io'), 'a***@b.io');

  if (process.platform !== 'win32') {
    assert.equal(lstatSync(paths.dataDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(paths.keyPath).mode & 0o777, 0o600);
    assert.equal(lstatSync(paths.vaultPath).mode & 0o777, 0o600);
  }

  const cipherText = readFileSync(paths.vaultPath, 'utf8');
  assert.equal(cipherText.includes(secretRefresh), false);
  assert.equal(cipherText.includes(secretAccess), false);
  assert.equal(cipherText.includes('alice@example.com'), false);

  const vault = loadVault(paths);
  assert.equal(vault.accounts.length, 1);
  assert.equal(vault.accounts[0].email, 'alice@example.com');

  // Tamper auth tag and confirm fail-close
  const envObj = JSON.parse(cipherText);
  const tagBuf = Buffer.from(envObj.tag, 'base64');
  tagBuf[0] ^= 0xff;
  envObj.tag = tagBuf.toString('base64');
  writeFileSync(paths.vaultPath, JSON.stringify(envObj), { encoding: 'utf8', mode: 0o600 });
  assert.throws(() => loadVault(paths));
});

test('vault CRUD, same-email dedup, JWT email extraction, symlink & traversal guards', (t) => {
  const { root, paths } = makeSandbox(t);
  writeFileSync(paths.tokenPath, makeSampleToken('alpha@example.com', '1//refresh-alpha-111111'), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const first = captureCurrentAccount(paths, { label: 'Alpha' });
  writeFileSync(paths.tokenPath, makeSampleToken('alpha@example.com', '1//refresh-alpha-222222'), {
    encoding: 'utf8',
    mode: 0o600,
  });
  const second = captureCurrentAccount(paths, { label: '' });
  assert.equal(second.id, first.id);
  assert.equal(second.label, 'Alpha');

  // Flat OAuth JSON with id_token only
  const imported = importAccount(paths, {
    credentialText: JSON.stringify({
      refresh_token: '1//refresh-beta-333333',
      id_token: makeFakeJwt('BetaUser@Example.org'),
      expiry_date: Date.now() + 3600_000,
    }),
    label: 'Beta',
  });
  assert.equal(imported.maskedEmail, 'be***@example.org');

  renameAccount(paths, { id: imported.id, label: 'Beta-Renamed' });
  const vaultAfterRename = loadVault(paths);
  assert.equal(vaultAfterRename.accounts.length, 2);
  assert.equal(vaultAfterRename.accounts.find((a) => a.id === imported.id).label, 'Beta-Renamed');

  assert.throws(() => renameAccount(paths, { id: '../etc/passwd', label: 'bad' }), /INVALID_ACCOUNT_ID/);
  assert.throws(() => removeAccount(paths, { id: '../etc/passwd' }), /INVALID_ACCOUNT_ID/);
  assert.throws(() => prepareSwitchJob(paths, { mode: 'switch', accountId: '../../evil' }), /INVALID_ACCOUNT_ID/);

  removeAccount(paths, { id: imported.id });
  assert.equal(loadVault(paths).accounts.length, 1);

  // Symlink protection on tokenPath
  if (process.platform !== 'win32') {
    const outsideFile = join(root, 'outside.json');
    writeFileSync(outsideFile, makeSampleToken('evil@example.com', '1//refresh-evil-444444'), 'utf8');
    rmSync(paths.tokenPath);
    symlinkSync(outsideFile, paths.tokenPath);
    assert.throws(() => readActiveToken(paths), /UNSAFE_FILE_TYPE/);
    assert.throws(() => captureCurrentAccount(paths, {}), /UNSAFE_FILE_TYPE/);
  }
});

test('HTTP sidecar routes: security headers, auth fail-close, rate limit, CRUD & no token leakage', async (t) => {
  const { env, paths } = makeSandbox(t);
  writeFileSync(paths.tokenPath, makeSampleToken('active@example.com', '1//refresh-active-secret-token-xyz'), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const spawnedJobs = [];
  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(),
    env,
    port: 0,
    uiToken: 'unit-test-sidecar-token',
    lsAddress: 'test.invalid',
    csrfToken: 'test-csrf',
    writeLimit: 8,
    readLimit: 20,
    getUserStatus: async () => ({
      lsConnected: true,
      email: 'active@example.com',
      tierName: 'Google AI Pro',
    }),
    callLsRpc: async () => null,
    detectActiveWork: async () => ({ busy: false, count: 0, items: [], truncated: false }),
    spawnWorker: (jobPath) => {
      spawnedJobs.push(jobPath);
    },
  });

  const request = await srv.start();
  t.after(async () => {
    await srv.close();
  });


  // Static pages & headers
  for (const route of ['/', '/styles.css', '/app.js', '/fonts/GoogleSans-Latin.woff2']) {
    const res = await request(route);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"));
    assert.equal(csp.includes('unsafe-inline'), false);
    assert.equal(csp.includes('unsafe-eval'), false);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (route.endsWith('.woff2')) {
      assert.equal(res.headers.get('content-type'), 'font/woff2');
      const magic = Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString('ascii');
      assert.equal(magic, 'wOF2');
    }
  }

  // Missing token rejected (401)
  const unauthRes = await request('/api/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(unauthRes.status, 401);

  const postAuth = async (path, body = {}) => {
    const res = await request(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'unit-test-sidecar-token',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(text.includes('refresh_token'), false, `Leak in ${path}`);
    assert.equal(text.includes('access_token'), false, `Leak in ${path}`);
    assert.equal(text.includes('1//refresh-'), false, `Secret leak in ${path}`);
    return { status: res.status, json: JSON.parse(text) };
  };

  // State masked by default
  const st1 = await postAuth('/api/state', {});
  assert.equal(st1.status, 200);
  assert.equal(st1.json.active.maskedEmail, 'ac***@example.com');
  assert.equal(st1.json.active.email, '');
  assert.equal(st1.json.active.tierName, 'Google AI Pro');
  assert.equal(st1.json.active.source, 'file');

  // State with revealEmails=true
  const stRevealed = await postAuth('/api/state', { revealEmails: true });
  assert.equal(stRevealed.json.active.email, 'active@example.com');

  // Capture current credentials via the native-login flow.
  const capRes = await postAuth('/api/accounts/capture', { label: 'Primary' });
  assert.equal(capRes.status, 200);
  assert.equal(capRes.json.accounts.length, 1);

  for (const route of ['/api/accounts/import', '/api/oauth/start', '/api/accounts/sync-tiers']) {
    const removed = await request(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'unit-test-sidecar-token' },
      body: '{}',
    });
    assert.equal(removed.status, 404, route);
  }

  const standby = importAccount(paths, {
    credentialText: makeSampleToken('standby@example.com', '1//refresh-standby-secret-token-abc'),
    label: 'Standby',
  });
  assert.ok(standby);
  const st2 = await postAuth('/api/state', {});
  assert.equal(st2.status, 200);
  assert.equal(st2.json.accounts.length, 2);

  // Rename
  const renRes = await postAuth('/api/accounts/rename', { id: standby.id, label: 'Backup-1' });
  assert.equal(renRes.status, 200);
  assert.equal(renRes.json.accounts.find((a) => a.id === standby.id).label, 'Backup-1');

  // Switch (triggers job creation without killing real IDE)
  const swRes = await postAuth('/api/accounts/switch', { id: standby.id });
  assert.equal(swRes.status, 200);
  assert.equal(swRes.json.switching, true);
  assert.equal(spawnedJobs.length, 1);
  assert.ok(existsSync(spawnedJobs[0]));
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(paths.backupPath).mode & 0o777, 0o600);
  }

  // Second switch immediately hits concurrency lock (409)
  const swDup = await postAuth('/api/accounts/switch', { id: standby.id });
  assert.equal(swDup.status, 409);

  // Remove
  const remRes = await postAuth('/api/accounts/remove', { id: standby.id });
  assert.equal(remRes.status, 200);
  assert.equal(remRes.json.accounts.length, 1);

  // Trigger rate limit (writeLimit=8; already sent 5 write requests)
  for (let i = 0; i < 3; i++) {
    await postAuth('/api/accounts/rename', { id: capRes.json.accounts[0].id, label: `P${i}` });
  }
  const rateLimited = await postAuth('/api/accounts/rename', { id: capRes.json.accounts[0].id, label: 'P-over' });
  assert.equal(rateLimited.status, 429);
});

test('settings updates have a dedicated rate limit with a retry countdown', async (t) => {
  const { env } = makeSandbox(t);
  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(),
    env,
    port: 0,
    uiToken: 'test-ui',
    writeLimit: 1,
    settingsLimit: 2,
    callLsRpc: async () => null,
    watchTriggers: false,
  });
  const request = await srv.start();
  t.after(() => srv.close());

  const updateThreshold = (thresholdPercent) => request('/api/settings/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-ui' },
    body: JSON.stringify({ thresholdPercent }),
  });
  for (const threshold of [20, 30]) {
    const res = await updateThreshold(threshold);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).settings.thresholdPercent, threshold);
  }

  const blocked = await updateThreshold(40);
  assert.equal(blocked.status, 429);
  const { code, retryAfterSec, error } = await blocked.json();
  assert.equal(code, 'RATE_LIMITED');
  assert.ok(Number.isInteger(retryAfterSec) && retryAfterSec > 0);
  assert.equal(blocked.headers.get('Retry-After'), String(retryAfterSec));
  assert.equal(error, `高级设置保护中，请 ${retryAfterSec} 秒后再试。`);
});

test('switcher-worker DRY_RUN end-to-end switch and new-login without touching real environment', async (t) => {
  const { env, paths } = makeSandbox(t);
  const tokenA = makeSampleToken('acc-a@example.com', '1//refresh-a-secret-999999');
  const tokenB = makeSampleToken('acc-b@example.com', '1//refresh-b-secret-888888');

  writeFileSync(paths.tokenPath, tokenA, { encoding: 'utf8', mode: 0o600 });
  const savedB = importAccount(paths, { credentialText: tokenB, label: 'Account B' });

  // Update tokenA on disk before switch to verify auto-sync into vault
  const tokenARotated = makeSampleToken('acc-a@example.com', '1//refresh-a-rotated-777777');
  writeFileSync(paths.tokenPath, tokenARotated, { encoding: 'utf8', mode: 0o600 });

  const switchJob = prepareSwitchJob(paths, { mode: 'switch', accountId: savedB.id });
  assert.ok(existsSync(switchJob.jobPath));

  await execFileAsync(NODE_BIN, [WORKER_PATH, switchJob.jobPath], {
    env: { ...process.env, ...env, SWITCHER_DRY_RUN: '1' },
  });

  // Job file destroyed, target token written with 0600, rotated token A synced in vault
  assert.equal(existsSync(switchJob.jobPath), false);
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(paths.tokenPath).mode & 0o777, 0o600);
  }
  const activeAfterSwitch = readActiveToken(paths);
  assert.equal(activeAfterSwitch.email, 'acc-b@example.com');
  assert.ok(JSON.parse(activeAfterSwitch.rawJson).token.refresh_token === '1//refresh-b-secret-888888');

  const vault = loadVault(paths);
  const accA = vault.accounts.find((a) => a.email === 'acc-a@example.com');
  assert.ok(accA);
  assert.equal(JSON.parse(accA.tokenRaw).token.refresh_token, '1//refresh-a-rotated-777777');

  // Verify new-login removes tokenPath while keeping account B in vault
  const newLoginJob = prepareSwitchJob(paths, { mode: 'new-login' });
  await execFileAsync(NODE_BIN, [WORKER_PATH, newLoginJob.jobPath], {
    env: { ...process.env, ...env, SWITCHER_DRY_RUN: '1' },
  });
  assert.equal(existsSync(paths.tokenPath), false);

  const logContent = readFileSync(paths.logPath, 'utf8');
  assert.equal(logContent.includes('1//refresh-'), false);
  assert.equal(logContent.includes('acc-a@example.com'), false);
  assert.ok(logContent.includes('DRY_RUN'));

  // Switch back from vault to A
  const backJob = prepareSwitchJob(paths, { mode: 'switch', accountId: accA.id });
  await execFileAsync(NODE_BIN, [WORKER_PATH, backJob.jobPath], {
    env: { ...process.env, ...env, SWITCHER_DRY_RUN: '1' },
  });
  const activeRestored = readActiveToken(paths);
  assert.equal(activeRestored.email, 'acc-a@example.com');
  assert.equal(JSON.parse(activeRestored.rawJson).token.refresh_token, '1//refresh-a-rotated-777777');

  // Reject path traversal outside jobsDir
  getOrCreateKey(paths);
  const outsideJob = join(paths.dataDir, 'job-11111111-1111-4111-8111-111111111111.enc.json');
  writeFileSync(outsideJob, '{}', 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(outsideJob, 0o600);
  }
  await assert.rejects(
    () => runWorker(outsideJob, { ...env, SWITCHER_DRY_RUN: '1' }),
    /PATH_OUTSIDE_BOUNDARY/
  );
});

test('createApp fails closed when ANTIGRAVITY_SIDECAR_UI_TOKEN is missing', async (t) => {
  const { env } = makeSandbox(t);
  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(),
    env,
    port: 0,
    uiToken: '',
    lsAddress: 'test.invalid',
    csrfToken: 'test-csrf',
  });
  const request = await srv.start();
  t.after(async () => {
    await srv.close();
  });
  const res = await request('/api/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 403);
});

test('active-work helpers filter permanent MCP/sidecar children and detect active LS items without leaking args', () => {
  const lsPids = new Set([1000]);
  const ownPid = 2001;
  const procEntries = [
    {
      pid: ownPid,
      ppid: 1000,
      argv: ['/usr/local/bin/node', '--use-env-proxy', 'main.mjs'],
    },
    {
      pid: 2002,
      ppid: 1000,
      argv: ['/home/alice/.gemini/config/plugins/other/sidecars/ui/main.mjs'],
    },
    {
      pid: 2003,
      ppid: 1000,
      argv: ['npm', 'exec', '@modelcontextprotocol/server-everything', 'stdio'],
    },
    {
      pid: 2004,
      ppid: 1000,
      argv: ['npm', 'exec', 'mcp-remote', 'http://127.0.0.1:9924/mcp'],
    },
    {
      pid: 2005,
      ppid: 1000,
      argv: ['/init', '/mnt/c/Users/alice/.cua-driver/packages/current/cua-driver.exe', 'mcp'],
    },
    {
      pid: 2006,
      ppid: 1000,
      argv: ['/usr/bin/python3', '-c', 'SECRET_TOKEN=should_not_leak'],
    },
    {
      pid: 2007,
      ppid: 9999,
      argv: ['/bin/bash', '-c', 'unrelated parent'],
    },
  ];

  const foundProcs = findUserChildProcesses(procEntries, { lsPids, ownPid });
  assert.equal(foundProcs.length, 1);
  assert.equal(foundProcs[0].kind, 'process');
  assert.equal(foundProcs[0].pid, 2006);
  assert.equal(foundProcs[0].label, 'python3 (PID 2006)');
  assert.equal(foundProcs[0].label.includes('should_not_leak'), false);

  const lsItems = extractActiveItemsFromLs({
    trajectories: {
      trajectorySummaries: {
        idle1: { summary: 'Done chat', status: 'CASCADE_RUN_STATUS_IDLE' },
        run1: { summary: 'Running refactor', status: 'CASCADE_RUN_STATUS_RUNNING' },
        busy1: { summary: 'Busy task', status: 'CASCADE_RUN_STATUS_BUSY' },
      },
    },
    backgroundTasks: {
      tasks: [
        { summary: 'Old build', status: 'TASK_STATUS_COMPLETED' },
        { summary: 'Dev watcher', status: 'TASK_STATUS_IN_PROGRESS' },
      ],
    },
    terminals: {
      terminals: [
        { name: 'Closed shell', exited: true },
        { name: 'npm run dev', status: 'RUNNING' },
      ],
    },
  });

  assert.equal(lsItems.length, 4);
  assert.deepEqual(
    lsItems.map((x) => `${x.kind}:${x.label}`),
    [
      'cascade:Running refactor',
      'cascade:Busy task',
      'task:Dev watcher',
      'terminal:npm run dev',
    ]
  );
});

test('HTTP switch and new-login pause with 409 ACTIVE_WORK_RUNNING unless force=true is passed', async (t) => {
  const { env, paths } = makeSandbox(t);
  writeFileSync(paths.tokenPath, makeSampleToken('first@example.com', '1//refresh-first-guard-111'), {
    encoding: 'utf8',
    mode: 0o600,
  });
  const standby = importAccount(paths, {
    credentialText: makeSampleToken('second@example.com', '1//refresh-second-guard-222'),
    label: 'Standby',
  });

  let busy = true;
  const spawnedJobs = [];
  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(),
    env,
    port: 0,
    uiToken: 'guard-test-token',
    lsAddress: 'test.invalid',
    csrfToken: 'test-csrf',
    getUserStatus: async () => ({ lsConnected: true, email: 'first@example.com', tierName: 'Pro' }),
    detectActiveWork: async () =>
      busy
        ? {
            busy: true,
            count: 2,
            items: [
              { kind: 'cascade', label: 'Demo Task' },
              { kind: 'process', pid: 9999, label: 'python3 (PID 9999)' },
            ],
            truncated: false,
          }
        : { busy: false, count: 0, items: [], truncated: false },
    spawnWorker: (jobPath) => {
      spawnedJobs.push(jobPath);
    },
  });

  const request = await srv.start();
  t.after(async () => {
    await srv.close();
  });

  const postAuth = async (path, body = {}) => {
    const res = await request(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'guard-test-token',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // Switch blocked when active work exists
  const blockedSwitch = await postAuth('/api/accounts/switch', { id: standby.id });
  assert.equal(blockedSwitch.status, 409);
  assert.equal(blockedSwitch.json.code, 'ACTIVE_WORK_RUNNING');
  assert.equal(blockedSwitch.json.activeWork.count, 2);
  assert.equal(spawnedJobs.length, 0);

  // Force switch bypasses guard and records audit log
  const forcedSwitch = await postAuth('/api/accounts/switch', { id: standby.id, force: true });
  assert.equal(forcedSwitch.status, 200);
  assert.equal(forcedSwitch.json.switching, true);
  assert.equal(spawnedJobs.length, 1);

  const logText = readFileSync(paths.logPath, 'utf8');
  assert.ok(logText.includes('FORCE_SWITCH_REQUESTED mode=switch'));

  // Re-check once idle succeeds without force (new-login path after switch lock expires)
  busy = false;
  const blockedWhenBusy = await postAuth('/api/accounts/new-login');
  // Hits active switchInProgress lock (409) without ACTIVE_WORK_RUNNING
  assert.equal(blockedWhenBusy.status, 409);
  assert.notEqual(blockedWhenBusy.json.code, 'ACTIVE_WORK_RUNNING');
});

test('switcher-worker helpers parse Windows tasklist CSV titles (including GBK 暂缺) and readRunInBackgroundSetting', (t) => {
  const { root } = makeSandbox(t);
  const gbkPlaceholder = Buffer.from([0xd4, 0xdd, 0xc8, 0xb1]);
  const csvBuf = Buffer.concat([
    Buffer.from('"Antigravity.exe","20028","Console","1","164,148 K","Running","WORKGROUP\\\\alice","0:00:09","Anti-Gravity 2.0"\r\n', 'latin1'),
    Buffer.from('"Antigravity.exe","8008","Console","1","172,128 K","Running","WORKGROUP\\\\alice","0:00:36","', 'latin1'),
    gbkPlaceholder,
    Buffer.from('"\r\n', 'latin1'),
    Buffer.from('"Antigravity.exe","26304","Console","1","65,440 K","Running","WORKGROUP\\\\alice","0:00:00","OleMainThreadWndName"\r\n', 'latin1'),
    Buffer.from('"Antigravity.exe","18960","Console","1","75,768 K","Unknown","WORKGROUP\\\\alice","0:00:00","N/A"\r\n', 'latin1'),
  ]);

  const parsedOpen = parseWindowsTasklistCsv(csvBuf);
  assert.equal(parsedOpen.totalCount, 4);
  assert.deepEqual(parsedOpen.visibleWindowPids, [20028]);

  const headlessOnlyBuf = Buffer.concat([
    Buffer.from('"Antigravity.exe","8008","Console","1","172,128 K","Running","WORKGROUP\\\\alice","0:00:36","', 'latin1'),
    gbkPlaceholder,
    Buffer.from('"\r\n', 'latin1'),
    Buffer.from('"Antigravity.exe","26304","Console","1","65,440 K","Running","WORKGROUP\\\\alice","0:00:00","OleMainThreadWndName"\r\n', 'latin1'),
    Buffer.from('"Antigravity.exe","18960","Console","1","75,768 K","Unknown","WORKGROUP\\\\alice","0:00:00","暂缺"\r\n', 'utf8'),
  ]);
  const parsedTray = parseWindowsTasklistCsv(headlessOnlyBuf);
  assert.equal(parsedTray.totalCount, 3);
  assert.deepEqual(parsedTray.visibleWindowPids, []);

  assert.equal(
    parseWindowsTasklistCsv(Buffer.from('信息: 没有运行的任务匹配指定标准。\r\n', 'utf8')).totalCount,
    0
  );

  const storagePath = join(root, 'app_storage.json');
  assert.equal(
    readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: storagePath }),
    process.platform === 'darwin'
  );
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: storagePath }, 'win32'), false);
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: storagePath }, 'darwin'), true);

  writeFileSync(storagePath, JSON.stringify({ runInBackground: 'true' }), 'utf8');
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: storagePath }), true);

  writeFileSync(storagePath, JSON.stringify({ runInBackground: 'false' }), 'utf8');
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: storagePath }), false);
});

test('active-work isInfrastructureProcess and parsePsOutput classify generic sidecars, MCP servers, and user work', () => {
  assert.equal(isInfrastructureProcess('node main.mjs'), true);
  assert.equal(isInfrastructureProcess('node --use-env-proxy main.mjs'), true);
  assert.equal(
    isInfrastructureProcess(
      '/usr/local/bin/node --import=file:///home/alice/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs'
    ),
    true
  );
  assert.equal(isInfrastructureProcess('node.exe main.mjs'), true);
  assert.equal(isInfrastructureProcess('C:\\Program Files\\nodejs\\node.exe main.mjs --port 9000'), true);
  assert.equal(isInfrastructureProcess('/home/alice/ext/sidecars/foo/main.mjs'), true);
  assert.equal(isInfrastructureProcess('C:\\Users\\alice\\ext\\sidecars\\foo\\main.mjs'), true);
  assert.equal(
    isInfrastructureProcess('/home/alice/.gemini/antigravity/plugin_data/gdrive/bin/gdrive-123456 context-provider'),
    true
  );
  assert.equal(
    isInfrastructureProcess('/opt/custom-daemon --serve', { cwd: '/home/alice/.gemini/config/plugins/gmail' }),
    true
  );
  assert.equal(isInfrastructureProcess('npm exec @modelcontextprotocol/server-everything stdio'), true);
  assert.equal(isInfrastructureProcess('uvx my-tool-mcp'), true);
  assert.equal(isInfrastructureProcess('python3 -m pkg.mcp_server --transport stdio'), true);
  assert.equal(isInfrastructureProcess('npx -y @acme/linear-mcp'), true);
  assert.equal(isInfrastructureProcess('mcp-proxy --port 8080'), true);
  assert.equal(isInfrastructureProcess('fastmcp run server.py'), true);

  assert.equal(isInfrastructureProcess('/usr/bin/python3 -m http.server'), false);
  assert.equal(isInfrastructureProcess('node build.mjs'), false);
  assert.equal(isInfrastructureProcess('node /home/alice/project/main.mjs'), false);
  assert.equal(
    isInfrastructureProcess('npm run dev', { cwd: '/home/alice/project/sidecars/switcher' }),
    false
  );

  const psText = [
    '  100   1 /Applications/Antigravity.app/Contents/Resources/bin/language_server --port 1234',
    '  200   1 /home/alice/.antigravity-server/bin/2.32.1/language_server --port 5678',
    '  101 100 node main.mjs',
    '  102 100 node.exe main.mjs',
    '  103 100 /usr/local/bin/node /home/alice/plugins/demo/sidecars/foo/main.mjs',
    '  104 100 /usr/local/bin/node --use-env-proxy main.mjs',
    '  105 100 /usr/bin/python3 -c SECRET_ARG=nope',
    '  201 200 /bin/bash -c cargo test --secret=abc',
    '  202 200 npx mcp-remote http://127.0.0.1:8080/mcp',
    '  203 200 /usr/local/bin/node --import=file:///tmp/register_loader.js main.mjs',
    '  204 200 uvx some-custom-mcp',
  ].join('\n');

  const detected = parsePsOutput(psText, 104);
  assert.deepEqual(detected, [
    { kind: 'process', pid: 105, label: 'python3 (PID 105)' },
    { kind: 'process', pid: 201, label: 'bash (PID 201)' },
  ]);
});

test('active-work findUserChildProcesses uses cwd to filter plugin daemons while preserving real user child work', () => {
  const detected = findUserChildProcesses(
    [
      {
        pid: 301,
        ppid: 200,
        argv: ['/home/alice/.gemini/antigravity/plugin_data/gdrive/bin/gdrive-123456', 'context-provider'],
        cwd: '/home/alice/.gemini/config/plugins/gdrive',
      },
      {
        pid: 302,
        ppid: 200,
        argv: ['/usr/local/bin/node', '--import=file:///home/alice/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js', 'main.mjs'],
        cwd: '/home/alice/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board',
      },
      {
        pid: 303,
        ppid: 200,
        argv: ['/opt/helper', '--daemon'],
        cwd: '/home/alice/.gemini/config/plugins/custom-plugin',
      },
      {
        pid: 304,
        ppid: 200,
        argv: ['/bin/bash', '-c', 'cargo test'],
        cwd: '/home/alice/project/sidecars/switcher',
      },
      {
        pid: 305,
        ppid: 200,
        argv: ['/usr/bin/python3', '-m', 'http.server'],
        cwd: '/home/alice/project',
      },
    ],
    { lsPids: [200], ownPid: 999 }
  );

  assert.deepEqual(detected, [
    { kind: 'process', pid: 304, label: 'bash (PID 304)' },
    { kind: 'process', pid: 305, label: 'python3 (PID 305)' },
  ]);
});

test('platform helpers handle runtime detection, path conversion, app_storage defaults, and candidate discovery', (t) => {
  const { root } = makeSandbox(t);

  assert.equal(detectRuntime({}, { platform: 'win32' }), 'win32');
  assert.equal(detectRuntime({}, { platform: 'darwin' }), 'darwin');
  assert.equal(detectRuntime({ WSL_DISTRO_NAME: 'Ubuntu' }, { platform: 'linux', procVersion: '' }), 'wsl');
  assert.equal(detectRuntime({ WSL_INTEROP: '/run/WSL/1_interop' }, { platform: 'linux', procVersion: '' }), 'wsl');
  assert.equal(
    detectRuntime({}, { platform: 'linux', procVersion: 'Linux version 5.15.0-microsoft-standard-WSL2' }),
    'wsl'
  );
  assert.equal(detectRuntime({}, { platform: 'linux', procVersion: 'Linux version 6.8.0-generic' }), 'linux');

  assert.equal(winPathToWslPath('C:\\Users\\alice\\AppData\\Local'), '/mnt/c/Users/alice/AppData/Local');
  assert.equal(winPathToWslPath('D:/work/repo'), '/mnt/d/work/repo');
  assert.equal(winPathToWslPath('C:\\'), '/mnt/c');
  assert.equal(winPathToWslPath('/already/unix'), '/already/unix');

  assert.equal(wslPathToWinPath('/mnt/c/Users/alice/AppData/Roaming'), 'C:\\Users\\alice\\AppData\\Roaming');
  assert.equal(wslPathToWinPath('/mnt/d'), 'D:\\');
  assert.equal(wslPathToWinPath('/home/alice'), '/home/alice');

  const overridePath = join(root, 'custom_app_storage.json');
  assert.equal(resolveAppStoragePath({ ANTIGRAVITY_APP_STORAGE_PATH: overridePath }, 'linux'), overridePath);
  assert.equal(
    resolveAppStoragePath({ APPDATA: join(root, 'WinAppData') }, 'win32'),
    join(root, 'WinAppData', 'Antigravity', 'app_storage.json')
  );
  assert.equal(
    resolveAppStoragePath(
      {
        ANTIGRAVITY_WIN_APPDATA: '/mnt/c/Users/alice/AppData/Roaming',
        ANTIGRAVITY_WIN_LOCALAPPDATA: '/mnt/c/Users/alice/AppData/Local',
      },
      'wsl'
    ),
    '/mnt/c/Users/alice/AppData/Roaming/Antigravity/app_storage.json'
  );
  assert.equal(
    resolveAppStoragePath({ PATH: '/usr/bin:/mnt/c/Users/alice/AppData/Local/Microsoft/WindowsApps' }, 'wsl'),
    '/mnt/c/Users/alice/AppData/Roaming/Antigravity/app_storage.json'
  );
  assert.equal(
    resolveAppStoragePath({ XDG_CONFIG_HOME: join(root, 'xdg') }, 'linux'),
    join(root, 'xdg', 'Antigravity', 'app_storage.json')
  );
  assert.ok(
    resolveAppStoragePath({}, 'darwin').endsWith(
      join('Library', 'Application Support', 'Antigravity', 'app_storage.json')
    )
  );

  // readRunInBackgroundSetting defaults and symlink/corrupt guards
  const missingStorage = join(root, 'missing_storage.json');
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: missingStorage }, 'darwin'), true);
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: missingStorage }, 'win32'), false);
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: missingStorage }, 'linux'), false);

  const badJsonStorage = join(root, 'bad_storage.json');
  writeFileSync(badJsonStorage, '{not-json', 'utf8');
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: badJsonStorage }, 'darwin'), true);
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: badJsonStorage }, 'linux'), false);

  const realStorage = join(root, 'real_storage.json');
  writeFileSync(realStorage, JSON.stringify({ runInBackground: true }), 'utf8');
  assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: realStorage }, 'linux'), true);

  if (process.platform !== 'win32') {
    const linkStorage = join(root, 'link_storage.json');
    symlinkSync(realStorage, linkStorage);
    assert.equal(readRunInBackgroundSetting({ ANTIGRAVITY_APP_STORAGE_PATH: linkStorage }, 'linux'), false);
  }

  // resolveLanguageServerCandidates: regular override vs symlink rejection, plus win32/wsl discovery
  const fakeAgentExe = join(root, 'custom_ls');
  writeFileSync(fakeAgentExe, 'binary', 'utf8');
  const winLocal = join(root, 'win-local');
  const winLsExe = join(winLocal, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe');
  mkdirSync(dirname(winLsExe), { recursive: true });
  writeFileSync(winLsExe, 'pe', 'utf8');

  const winCands = resolveLanguageServerCandidates(
    {
      ANTIGRAVITY_AGENTAPI_EXE: fakeAgentExe,
      LOCALAPPDATA: winLocal,
      ProgramFiles: join(root, 'pf-empty'),
    },
    'win32'
  );
  assert.deepEqual(winCands, [fakeAgentExe, winLsExe]);

  if (process.platform !== 'win32') {
    const linkExe = join(root, 'link_ls');
    symlinkSync(fakeAgentExe, linkExe);
    const linkCands = resolveLanguageServerCandidates(
      {
        ANTIGRAVITY_AGENTAPI_EXE: linkExe,
        LOCALAPPDATA: winLocal,
        ProgramFiles: join(root, 'pf-empty'),
      },
      'win32'
    );
    assert.deepEqual(linkCands, [winLsExe]);
  }

  if (process.platform === 'linux') {
    const wslCands = resolveLanguageServerCandidates(
      {
        ANTIGRAVITY_WIN_APPDATA: join(root, 'win-roaming'),
        ANTIGRAVITY_WIN_LOCALAPPDATA: winLocal,
      },
      'wsl'
    );
    assert.ok(wslCands.includes(winLsExe));
  }
});

test('token-store: OS keyring & Windows cmdkey routing, cmdkey invocation, and macOS decoding', (t) => {
  const { env, root } = makeSandbox(t);
  assert.equal(shouldUseOsKeyring({ useKeyring: false }, {}, 'darwin'), false);
  assert.equal(shouldUseOsKeyring({ useKeyring: true }, { SWITCHER_TOKEN_STORE: 'file' }, 'darwin'), false);
  assert.equal(shouldUseOsKeyring({ useKeyring: true }, {}, 'wsl'), false);
  assert.equal(shouldUseOsKeyring({ useKeyring: true }, {}, 'win32'), false);
  assert.equal(shouldUseOsKeyring({ useKeyring: true }, {}, 'darwin'), true);
  assert.equal(shouldUseOsKeyring({ useKeyring: true }, {}, 'linux'), false);
  assert.equal(
    shouldUseOsKeyring({ useKeyring: true }, { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }, 'linux'),
    true
  );

  assert.equal(shouldClearWindowsKeyring({ useKeyring: true }, {}, 'win32'), true);
  assert.equal(shouldClearWindowsKeyring({ useKeyring: false }, {}, 'win32'), false);
  assert.equal(shouldClearWindowsKeyring({ useKeyring: true }, { SWITCHER_TOKEN_STORE: 'file' }, 'win32'), false);
  assert.equal(shouldClearWindowsKeyring({ useKeyring: true }, {}, 'wsl'), false);
  assert.equal(shouldClearWindowsKeyring({ useKeyring: true }, {}, 'darwin'), false);

  // resolvePaths disables OS keyring / cmdkey when isolated in tests or custom tokenPath/geminiDir
  assert.equal(resolvePaths(env).useKeyring, false);
  assert.equal(resolvePaths({ ANTIGRAVITY_APP_DATA_DIR: root }, { tokenPath: join(root, 'custom-token') }).useKeyring, false);
  assert.equal(resolvePaths({ ANTIGRAVITY_APP_DATA_DIR: root, SWITCHER_TOKEN_STORE: 'file' }).useKeyring, false);

  assert.equal(KEYRING_SERVICE, 'gemini');
  assert.equal(KEYRING_USER, 'antigravity');
  assert.equal(WIN_CRED_TARGET, 'gemini:antigravity');
  assert.equal(WIN_CRED_TARGET_LEGACY, 'LegacyGeneric:target=gemini:antigravity');

  // clearWindowsKeyringEntry tries CredDeleteW via Python/PowerShell first, then falls back to cmdkey.exe across all 4 targets
  const winApiCalls = [];
  const clearedByWinApi = clearWindowsKeyringEntry(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn: (bin, args, opts) => {
        winApiCalls.push({ bin, args, opts });
        if (bin === 'python') return 'CRED_CLEAR_RESULT:deleted=1:failed=0\r\n';
        throw new Error('unexpected fallback');
      },
    }
  );
  assert.equal(clearedByWinApi, true);
  assert.equal(winApiCalls.length, 1);
  assert.equal(winApiCalls[0].bin, 'python');

  const cmdCalls = [];
  const clearedOk = clearWindowsKeyringEntry(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn: (bin, args, opts) => {
        if (!String(bin).endsWith('cmdkey.exe')) throw new Error('interpreter unavailable');
        cmdCalls.push({ bin, args, opts });
      },
    }
  );
  assert.equal(clearedOk, true);
  assert.equal(cmdCalls.length, 4);
  assert.equal(cmdCalls[0].bin, join('C:\\Windows', 'System32', 'cmdkey.exe'));
  assert.deepEqual(cmdCalls[0].args, [`/delete:${WIN_CRED_TARGET_LEGACY}`]);
  assert.equal(cmdCalls[0].opts.windowsHide, true);

  const fallbackCalls = [];
  const clearedFallback = clearWindowsKeyringEntry(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn: (bin, args, opts) => {
        if (!String(bin).endsWith('cmdkey.exe')) throw new Error('interpreter unavailable');
        fallbackCalls.push({ bin, args, opts });
        if (args[0] === `/delete:${WIN_CRED_TARGET_LEGACY}`) {
          throw new Error('Element not found');
        }
      },
    }
  );
  assert.equal(clearedFallback, true);
  assert.equal(fallbackCalls.length, 4);
  assert.deepEqual(fallbackCalls[0].args, [`/delete:${WIN_CRED_TARGET_LEGACY}`]);
  assert.deepEqual(fallbackCalls[1].args, [`/delete:${WIN_CRED_TARGET}`]);

  const missCalls = [];
  const clearedMiss = clearWindowsKeyringEntry(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn: (bin, args) => {
        if (!String(bin).endsWith('cmdkey.exe')) throw new Error('interpreter unavailable');
        missCalls.push({ bin, args });
        throw new Error('Element not found');
      },
    }
  );
  assert.equal(clearedMiss, false);
  assert.equal(missCalls.length, 4);

  // macOS Keychain secret decoding: raw JSON, go-keyring-base64, hex-encoded JSON & hex-encoded base64
  assert.equal(decodeMacKeychainSecret('  {"a":1} \n'), '{"a":1}');
  const b64Payload = `go-keyring-base64:${Buffer.from('{"k":"v"}', 'utf8').toString('base64')}`;
  assert.equal(decodeMacKeychainSecret(b64Payload), '{"k":"v"}');
  assert.equal(decodeMacKeychainSecret(Buffer.from('{"hex":true}', 'utf8').toString('hex')), '{"hex":true}');
  assert.equal(decodeMacKeychainSecret(Buffer.from(b64Payload, 'utf8').toString('hex')), '{"k":"v"}');
});

test('Windows credential blob decoding handles UTF-8, UTF-16LE, padding and go-keyring wrappers', () => {
  const raw = '{"label":"测试"}';
  assert.equal(decodeWindowsCredentialBlob(Buffer.alloc(0)), '');
  assert.equal(decodeWindowsCredentialBlob(new Uint8Array(Buffer.from(raw))), raw);
  assert.equal(decodeWindowsCredentialBlob(Buffer.from('\uFEFF \n' + raw + '\t')), raw);
  assert.equal(decodeWindowsCredentialBlob(Buffer.from(raw, 'utf16le')), raw);
  assert.equal(decodeWindowsCredentialBlob(Buffer.from('\uFEFF ' + raw + '\0 \0', 'utf16le')), raw);
  const wrapped = 'go-keyring-base64:' + Buffer.from('\uFEFF' + raw + '\0\n').toString('base64');
  assert.equal(decodeWindowsCredentialBlob(Buffer.from(wrapped)), raw);
});

test('Windows credential readers stop on an explicit result and fall back only on backend failures', () => {
  const raw = '{"source":"fixture"}';
  const found = 'CRED_B64:' + Buffer.from(raw).toString('base64') + '\r\n';
  const commands = ['python', 'py', 'python3', 'pwsh', 'powershell.exe'];
  for (const [workingCommand, marker, expectedRaw, backend] of [
    ['python', found, raw, 'python'],
    ['python', 'CRED_NOT_FOUND\r\n', '', 'python'],
    ['py', found, raw, 'python'],
    ['python3', found, raw, 'python'],
    ['pwsh', found, raw, 'pwsh'],
    ['pwsh', 'CRED_NOT_FOUND\r\n', '', 'pwsh'],
    ['powershell.exe', found, raw, 'powershell'],
    ['powershell.exe', 'CRED_B64:\r\n', '', 'powershell'],
    [null, null, '', 'none'],
  ]) {
    const calls = [];
    const result = readWindowsKeyringEntry({}, {
      execFn(command, args, options) {
        calls.push({ command, args, options });
        if (command === workingCommand) return marker;
        if (command === 'python') return 'Python was not found. Install it from the Microsoft Store.';
        if (command === 'py') return 'CRED_B64:invalid!';
        throw new Error('backend unavailable');
      },
    });
    const expectedCommands = workingCommand ? commands.slice(0, commands.indexOf(workingCommand) + 1) : commands;
    assert.deepEqual(calls.map(call => call.command), expectedCommands);
    for (const { command, args, options } of calls) {
      const flags = args.slice(0, -1);
      if (command === 'pwsh' || command === 'powershell.exe') {
        assert.deepEqual(flags, ['-NoProfile', '-NonInteractive', '-Command']);
      } else {
        assert.deepEqual(flags, command === 'py' ? ['-3', '-c'] : ['-c']);
      }
      assert.match(args.at(-1), /CredReadW/);
      assert.match(args.at(-1), /CredFree/);
      assert.ok(args.at(-1).includes(WIN_CRED_TARGET_LEGACY));
      assert.doesNotMatch(args.join(' '), /-WindowStyle|-EncodedCommand/i);
      assert.equal(options.encoding, 'utf8');
      assert.equal(options.timeout, 5000);
      assert.equal(options.maxBuffer, 128 * 1024);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.ok(!options.windowsHide);
    }
    if (workingCommand) {
      assert.deepEqual(result, { ok: true, found: Boolean(expectedRaw), raw: expectedRaw, backend });
    } else {
      assert.deepEqual(result, { ok: false, found: false, raw: '', backend, blocked: true });
    }
  }
});

test('Windows state stays file-only while explicit saves prefer Credential Manager and tolerate blocked reads', (t) => {
  const { paths } = makeSandbox(t);
  const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
  const absent = { present: false, raw: '', source: 'none' };
  let calls = 0;
  let raw = makeSampleToken('windows@example.com');
  const opts = {
    runtime: 'win32',
    winKeyringRead() {
      calls++;
      return { ok: true, raw };
    },
  };
  assert.deepEqual(readActiveTokenRaw(keyringPaths, {}, opts), absent);
  assert.equal(readActiveToken(keyringPaths, {}, opts).present, false);

  const onDemand = { ...opts, allowWindowsKeyringRead: true };
  assert.deepEqual(readActiveTokenRaw(paths, {}, onDemand), absent);
  assert.deepEqual(readActiveTokenRaw(keyringPaths, { SWITCHER_TOKEN_STORE: 'file' }, onDemand), absent);
  assert.equal(calls, 0);
  assert.deepEqual(readActiveTokenRaw(keyringPaths, {}, onDemand), { present: true, raw, source: 'keyring' });
  raw = '测'.repeat(Math.ceil(MAX_CREDENTIAL_BYTES / 3));
  assert.deepEqual(readActiveTokenRaw(keyringPaths, {}, onDemand), {
    present: true, raw: '', source: 'keyring', oversize: true,
  });
  assert.equal(calls, 2);

  const fileToken = makeSampleToken('file@example.com');
  writeFileSync(paths.tokenPath, fileToken);
  assert.deepEqual(readActiveTokenRaw(keyringPaths, {}, opts), { present: true, raw: fileToken, source: 'file' });
  assert.equal(calls, 2);
  assert.equal(readActiveTokenRaw(keyringPaths, {}, onDemand).oversize, true);
  raw = makeSampleToken('new@example.com');
  assert.deepEqual(readActiveTokenRaw(keyringPaths, {}, onDemand), { present: true, raw, source: 'keyring' });
  const read = result => readActiveTokenRaw(keyringPaths, {}, { ...onDemand, winKeyringRead: () => result });
  assert.equal(read({ ok: true, found: false }).raw, fileToken);
  assert.equal(read({ blocked: true }).raw, fileToken);
  unlinkSync(paths.tokenPath);
  writeFileSync(paths.unifiedTokenPath, fileToken);
  assert.equal(read({ blocked: true }).raw, fileToken);
  unlinkSync(paths.unifiedTokenPath);
  assert.deepEqual(read({ blocked: true }), { present: false, raw: '', source: 'keyring', blocked: true });
});

test('Windows capture distinguishes a blocked read from a missing account and saves a keyring token', (t) => {
  const { paths } = makeSandbox(t);
  const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
  const capture = result => captureCurrentAccount(keyringPaths, {
    env: {}, tokenStoreOpts: { runtime: 'win32', winKeyringRead: () => result }, keyStoreOpts: { runtime: 'linux' },
  });
  assert.throws(() => capture({ ok: false, blocked: true }), { message: 'WINDOWS_KEYRING_READ_BLOCKED' });
  assert.throws(() => capture({ ok: true, found: false, raw: '' }), { message: 'NO_ACTIVE_CREDENTIAL' });
  assert.equal(existsSync(paths.vaultPath), false);
  const raw = makeSampleToken('windows@example.com');
  const stale = makeSampleToken('stale@example.com');
  writeFileSync(paths.tokenPath, stale);
  const saved = capture({ ok: true, found: true, raw });
  const [account] = loadVault(paths).accounts;
  assert.equal(account.id, saved.id);
  assert.deepEqual(JSON.parse(account.tokenRaw), JSON.parse(raw));
  assert.equal(readFileSync(paths.tokenPath, 'utf8'), stale);
});

test('Windows new-login backs up the keyring session before restart', (t) => {
  const { paths } = makeSandbox(t);
  const keyringPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };
  const prepare = result => prepareSwitchJob(keyringPaths, {
    mode: 'new-login', env: {}, tokenStoreOpts: { runtime: 'win32', winKeyringRead: () => result },
    keyStoreOpts: { runtime: 'linux' },
  });
  assert.throws(() => prepare({ ok: false, blocked: true }), { message: 'WINDOWS_KEYRING_READ_BLOCKED' });
  assert.equal(existsSync(paths.backupPath), false);
  const raw = makeSampleToken('outgoing@example.com');
  const { jobPath } = prepare({ ok: true, found: true, raw });
  assert.ok(existsSync(jobPath));
  const backup = JSON.parse(readFileSync(paths.backupPath, 'utf8'));
  assert.equal(decryptPayload(backup, getOrCreateKey(paths)).rawText, raw);
  const [account] = loadVault(paths).accounts;
  assert.equal(account.email, 'outgoing@example.com');
  assert.deepEqual(JSON.parse(account.tokenRaw), JSON.parse(raw));
  assert.equal(existsSync(paths.tokenPath), false);
});

test('token-store: Windows cmdkey clear + file handoff and Darwin/Linux keyring composite behavior', (t) => {
  const { root } = makeSandbox(t);
  const paths = {
    tokenPath: join(root, 'standalone-token'),
    dataDir: join(root, 'store-data'),
    useKeyring: true,
  };

  // Win32: read directly from file (zero subprocesses); write clears cmdkey & writes file; remove clears both
  let winClearCalls = 0;
  const winToken = makeSampleToken('win-user@example.com', '1//win-refresh-000');
  const wWin = writeActiveTokenRaw(paths, winToken, {}, { runtime: 'win32', winKeyringClear: () => ++winClearCalls > 0 });
  assert.deepEqual(wWin, { target: 'file', keyringCleared: true, keyringState: 'cleared', slot: 'legacy' });
  assert.equal(winClearCalls, 1);
  const rWin = readActiveTokenRaw(paths, {}, { runtime: 'win32' });
  assert.equal(rWin.present, true);
  assert.equal(rWin.source, 'file');
  assert.equal(rWin.raw, winToken);
  const rmWin = removeActiveTokenRaw(paths, {}, { runtime: 'win32', winKeyringClear: () => ++winClearCalls > 0 });
  assert.deepEqual(rmWin, { keyringRemoved: true, keyringState: 'cleared', fileRemoved: true });
  assert.equal(winClearCalls, 2);
  assert.equal(existsSync(paths.tokenPath), false);

  // Darwin / Linux D-Bus: keyring priority, stale file cleanup, write fallback + clear, removal
  let keyringValue = makeSampleToken('kr-user@example.com', '1//kr-refresh-111');
  let failWrite = false;
  const backend = {
    read: () => keyringValue,
    write: (val) => {
      if (failWrite) throw new Error('KEYRING_WRITE_ERR');
      keyringValue = val;
    },
    remove: () => {
      const had = Boolean(keyringValue);
      keyringValue = '';
      return had;
    },
  };

  writeFileSync(paths.tokenPath, makeSampleToken('file-stale@example.com', '1//stale-file-222'), 'utf8');
  const rMac = readActiveTokenRaw(paths, {}, { runtime: 'darwin', keyringBackend: backend });
  assert.equal(rMac.present, true);
  assert.equal(rMac.source, 'keyring');
  assert.ok(rMac.raw.includes('kr-user@example.com'));

  const nextToken = makeSampleToken('next@example.com', '1//next-refresh-333');
  const wMac = writeActiveTokenRaw(paths, nextToken, {}, { runtime: 'darwin', keyringBackend: backend });
  assert.deepEqual(wMac, { target: 'keyring', keyringCleared: false, keyringState: 'na', slot: 'legacy' });
  assert.equal(existsSync(paths.tokenPath), false);
  assert.equal(keyringValue, nextToken);

  failWrite = true;
  const fallbackToken = makeSampleToken('fallback@example.com', '1//fallback-444');
  const wLinux = writeActiveTokenRaw(
    paths,
    fallbackToken,
    { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
    { runtime: 'linux', keyringBackend: backend }
  );
  assert.deepEqual(wLinux, { target: 'file', keyringCleared: true, keyringState: 'cleared', slot: 'legacy' });
  assert.equal(keyringValue, '');
  const rLinux = readActiveTokenRaw(
    paths,
    { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
    { runtime: 'linux', keyringBackend: backend }
  );
  assert.equal(rLinux.source, 'file');
  assert.equal(rLinux.raw, fallbackToken);

  failWrite = false;
  keyringValue = makeSampleToken('both@example.com', '1//both-555');
  const rmMac = removeActiveTokenRaw(paths, {}, { runtime: 'darwin', keyringBackend: backend });
  assert.deepEqual(rmMac, { keyringRemoved: true, keyringState: 'cleared', fileRemoved: true });
  assert.equal(keyringValue, '');
  assert.equal(existsSync(paths.tokenPath), false);
});

test('token-store: Antigravity 2.40+ unified keyring routing, go-keyring encoding, and credential-user-scope cleanup', (t) => {
  const { root, geminiDir } = makeSandbox(t);
  const paths = {
    geminiDir,
    tokenPath: join(root, 'standalone-token'),
    dataDir: join(root, 'unified-data'),
    useKeyring: true,
  };

  assert.equal(hasUnifiedSessionMarker(paths), false);
  writeFileSync(join(geminiDir, UNIFIED_SESSION_MARKER), '', { mode: 0o600 });
  assert.equal(hasUnifiedSessionMarker(paths), true);

  const store = new Map();
  const unifiedBackend = {
    supportsUnifiedAccount: true,
    read(account = KEYRING_USER) {
      const raw = store.get(account) || '';
      return raw ? decodeMacKeychainSecret(raw) : '';
    },
    write(secret, account = KEYRING_USER) {
      store.set(account, secret);
    },
    remove(account = KEYRING_USER) {
      return store.delete(account);
    },
  };

  const nativeUnified = JSON.stringify({
    token: {
      access_token: 'ya29.native',
      refresh_token: '1//native-unified-refresh',
      token_type: 'Bearer',
      expiry: '2026-12-18T15:26:19.709417+08:00',
    },
    auth_method: 'consumer',
    unified: true,
    id_token_email: 'unified@example.com',
    writer_id: 'writer-xyz',
  });
  store.set(KEYRING_USER_UNIFIED, encodeGoKeyringSecret(nativeUnified));

  const readUnified = readActiveTokenRaw(paths, {}, { runtime: 'darwin', keyringBackend: unifiedBackend });
  assert.equal(readUnified.present, true);
  assert.equal(readUnified.source, 'keyring');
  assert.equal(JSON.parse(readUnified.raw).id_token_email, 'unified@example.com');
  assert.equal(JSON.parse(readUnified.raw).writer_id, 'writer-xyz');

  // Writing a unified token preserves existing writer_id and uses go-keyring-base64 on macOS, while keeping the session marker.
  const incomingUnified = JSON.stringify({
    token: {
      access_token: 'ya29.next',
      refresh_token: '1//next-refresh-value',
      token_type: 'Bearer',
      expiry: '2026-12-18T16:00:00.000Z',
    },
    auth_method: 'consumer',
    unified: true,
    id_token_email: 'next@example.com',
  });
  const writeRes = writeActiveTokenRaw(paths, incomingUnified, {}, { runtime: 'darwin', keyringBackend: unifiedBackend });
  assert.deepEqual(writeRes, { target: 'keyring', keyringCleared: false, keyringState: 'na', slot: 'unified' });
  assert.ok(store.get(KEYRING_USER_UNIFIED).startsWith('go-keyring-base64:'));
  const writtenUnified = JSON.parse(decodeMacKeychainSecret(store.get(KEYRING_USER_UNIFIED)));
  assert.equal(writtenUnified.id_token_email, 'next@example.com');
  assert.equal(writtenUnified.unified, true);
  assert.equal(writtenUnified.writer_id, 'writer-xyz');
  assert.equal(store.has(KEYRING_USER), false);
  assert.equal(hasUnifiedSessionMarker(paths), true);

  // Writing a legacy token (without unified: true) routes to legacy slot and removes the unified marker instead of forging unified=true.
  const incomingLegacy = JSON.stringify({
    token: {
      access_token: 'ya29.legacy',
      refresh_token: '1//legacy-refresh-value',
      token_type: 'Bearer',
      expiry: '2026-12-18T16:00:00.000Z',
    },
    auth_method: 'consumer',
    id_token_email: 'legacy@example.com',
  });
  const legacyWriteRes = writeActiveTokenRaw(paths, incomingLegacy, {}, { runtime: 'darwin', keyringBackend: unifiedBackend });
  assert.deepEqual(legacyWriteRes, { target: 'keyring', keyringCleared: false, keyringState: 'na', slot: 'legacy' });
  assert.equal(store.has(KEYRING_USER_UNIFIED), false);
  assert.equal(JSON.parse(store.get(KEYRING_USER)).unified, undefined);
  assert.equal(hasUnifiedSessionMarker(paths), false);

  // Removing clears both unified and legacy keyring entries and session markers.
  writeFileSync(join(geminiDir, UNIFIED_SESSION_MARKER), '', { mode: 0o600 });
  store.set(KEYRING_USER_UNIFIED, 'stale-unified');
  store.set(KEYRING_USER, 'stale');
  const rmRes = removeActiveTokenRaw(paths, {}, { runtime: 'darwin', keyringBackend: unifiedBackend });
  assert.deepEqual(rmRes, { keyringRemoved: true, keyringState: 'cleared', fileRemoved: false });
  assert.equal(store.size, 0);
  assert.equal(hasUnifiedSessionMarker(paths), false);

  // Fallback catch on writeActiveTokenRaw still clears legacy entry even if removing unified throws.
  const partialFailStore = new Map([[KEYRING_USER, 'stale-legacy']]);
  const partialFailBackend = {
    supportsUnifiedAccount: true,
    read(account = KEYRING_USER) {
      return partialFailStore.get(account) || '';
    },
    write() {
      throw new Error('KEYRING_WRITE_FAILED');
    },
    remove(account = KEYRING_USER) {
      if (account === KEYRING_USER_UNIFIED) throw new Error('UNIFIED_REMOVE_FAILED');
      return partialFailStore.delete(account);
    },
  };
  const fallbackWriteRes = writeActiveTokenRaw(paths, incomingUnified, {}, {
    runtime: 'darwin',
    keyringBackend: partialFailBackend,
  });
  assert.deepEqual(fallbackWriteRes, { target: 'file', keyringCleared: true, keyringState: 'failed', slot: 'unified' });
  assert.equal(partialFailStore.has(KEYRING_USER), false);

  // Windows read & clear with includeUnified=true includes unified targets and honors unifiedFirst ordering.
  const winReadCalls = [];
  const winRead = readWindowsKeyringEntry({}, {
    includeUnified: true,
    unifiedFirst: true,
    execFn(command, args) {
      winReadCalls.push({ command, args });
      return `CRED_B64:${Buffer.from(nativeUnified).toString('base64')}\r\n`;
    },
  });
  assert.equal(winRead.ok, true);
  assert.ok(winReadCalls[0].args.at(-1).includes(WIN_CRED_TARGET_UNIFIED));

  const winReadLegacyFirstCalls = [];
  const winReadLegacyFirst = readWindowsKeyringEntry({}, {
    includeUnified: true,
    unifiedFirst: false,
    execFn(command, args) {
      winReadLegacyFirstCalls.push({ command, args });
      return `CRED_B64:${Buffer.from(nativeUnified).toString('base64')}\r\n`;
    },
  });
  assert.equal(winReadLegacyFirst.ok, true);
  const pyScript = winReadLegacyFirstCalls[0].args.at(-1);
  assert.ok(pyScript.indexOf(WIN_CRED_TARGET_LEGACY) < pyScript.indexOf(WIN_CRED_TARGET_UNIFIED));

  const winClearedTargets = [];
  const winCleared = clearWindowsKeyringEntry({ SystemRoot: 'C:\\Windows' }, {
    execFn(bin, args) {
      if (!String(bin).toLowerCase().endsWith('cmdkey.exe')) {
        throw new Error('NO_INTERPRETER');
      }
      winClearedTargets.push(args[0]);
    },
  });
  assert.equal(winCleared, true);
  assert.deepEqual(winClearedTargets, [
    `/delete:${WIN_CRED_TARGET_LEGACY}`,
    `/delete:${WIN_CRED_TARGET}`,
    `/delete:${WIN_CRED_TARGET_UNIFIED_LEGACY}`,
    `/delete:${WIN_CRED_TARGET_UNIFIED}`,
  ]);

  // mergeUnifiedPayload keeps explicit incoming fields and fills missing metadata.
  const merged = JSON.parse(mergeUnifiedPayload(nativeUnified, incomingLegacy));
  assert.equal(merged.unified, true);
  assert.equal(merged.writer_id, 'writer-xyz');

  // credential-user-scope cleanup respects sandbox isolation and rejects symlinks.
  assert.equal(resolveCredentialUserScopePath({ ANTIGRAVITY_GEMINI_DIR: geminiDir }, 'darwin'), '');
  const appStoragePath = join(root, 'Antigravity', 'app_storage.json');
  const scopePath = resolveCredentialUserScopePath({ ANTIGRAVITY_APP_STORAGE_PATH: appStoragePath }, 'darwin');
  assert.equal(scopePath, join(root, 'Antigravity', 'credential-user-scope'));
  mkdirSync(join(root, 'Antigravity'), { recursive: true });
  writeFileSync(scopePath, 'u1234567890abcdef', 'utf8');
  assert.deepEqual(clearCredentialUserScope({ ANTIGRAVITY_APP_STORAGE_PATH: appStoragePath }, 'darwin'), {
    removed: true,
    reason: 'ok',
  });
  assert.equal(existsSync(scopePath), false);
  if (process.platform !== 'win32') {
    const outside = join(root, 'outside-scope');
    writeFileSync(outside, 'keep', 'utf8');
    symlinkSync(outside, scopePath);
    assert.deepEqual(clearCredentialUserScope({ ANTIGRAVITY_APP_STORAGE_PATH: appStoragePath }, 'darwin'), {
      removed: false,
      reason: 'unsafe_file',
    });
    assert.equal(existsSync(outside), true);
  }
});

test('switcher-worker --detach-worker double-fork DRY_RUN and runWorker with dataDirArg + job.context', async (t) => {
  const { geminiDir, dataDir, paths, env } = makeSandbox(t);

  // Part A: Double-fork --detach-worker trampoline spawns detached grandchild, exits 0 immediately, grandchild finishes DRY_RUN switch
  const tokenDetach = makeSampleToken('detach-user@example.com', '1//refresh-detach-777');
  const importedDetach = importAccount(paths, { credentialText: tokenDetach, label: 'Detach Account' });
  const detachJob = prepareSwitchJob(paths, {
    mode: 'switch',
    accountId: importedDetach.id,
    context: { geminiDir },
  });
  assert.ok(existsSync(detachJob.jobPath));

  await execFileAsync(NODE_BIN, [WORKER_PATH, '--detach-worker', detachJob.jobPath, dataDir], {
    env: {
      ...process.env,
      ...env,
      SWITCHER_DRY_RUN: '1',
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
      ANTIGRAVITY_GEMINI_DIR: '',
    },
  });

  const deadline = Date.now() + 4000;
  let detachDone = false;
  while (Date.now() < deadline) {
    if (
      !existsSync(detachJob.jobPath) &&
      existsSync(paths.logPath) &&
      readFileSync(paths.logPath, 'utf8').includes('DONE mode=switch DRY_RUN')
    ) {
      detachDone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(detachDone, true);
  const afterDetach = readActiveToken(paths);
  assert.equal(afterDetach.present, true);
  assert.equal(afterDetach.email, 'detach-user@example.com');

  // Part B: Direct runWorker using dataDirArg + job.context WITHOUT ANTIGRAVITY_EXECUTABLE_DATA_DIR or ANTIGRAVITY_GEMINI_DIR
  const tokenC = makeSampleToken('ctx-user@example.com', '1//refresh-ctx-999');
  const importedC = importAccount(paths, { credentialText: tokenC, label: 'Context Account' });
  const ctxJob = prepareSwitchJob(paths, {
    mode: 'switch',
    accountId: importedC.id,
    context: { geminiDir },
  });
  assert.ok(existsSync(ctxJob.jobPath));

  await runWorker(
    ctxJob.jobPath,
    {
      ...process.env,
      ...env,
      SWITCHER_DRY_RUN: '1',
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
      ANTIGRAVITY_GEMINI_DIR: '',
    },
    dataDir
  );

  assert.equal(existsSync(ctxJob.jobPath), false);
  const written = readActiveToken(paths);
  assert.equal(written.present, true);
  assert.equal(written.email, 'ctx-user@example.com');
  const logText = readFileSync(paths.logPath, 'utf8');
  assert.ok(logText.includes('store=file keyringCleared='));
});

test('win32 shutdown helpers resolve tasklist/taskkill paths via path.join and complete cleanly without ReferenceError', async (t) => {
  const { root, paths } = makeSandbox(t);

  const winExecs = resolveWindowsTaskExecutables({ SystemRoot: 'C:\\Windows' }, 'win32');
  assert.equal(winExecs.tasklistExe, join('C:\\Windows', 'System32', 'tasklist.exe'));
  assert.equal(winExecs.taskkillExe, join('C:\\Windows', 'System32', 'taskkill.exe'));

  const wslExecs = resolveWindowsTaskExecutables(
    {
      ANTIGRAVITY_WIN_APPDATA: '/mnt/c/Users/alice/AppData/Roaming',
      ANTIGRAVITY_WIN_LOCALAPPDATA: '/mnt/c/Users/alice/AppData/Local',
    },
    'wsl'
  );
  assert.equal(wslExecs.tasklistExe, '/mnt/c/Windows/System32/tasklist.exe');
  assert.equal(wslExecs.taskkillExe, '/mnt/c/Windows/System32/taskkill.exe');

  await stopWindowsOrWslAntigravity(
    paths,
    {
      SystemRoot: join(root, 'empty-win'),
      APPDATA: join(root, 'empty-appdata'),
    },
    'win32'
  );

  const logText = readFileSync(paths.logPath, 'utf8');
  assert.ok(logText.includes('LS_WAIT_DONE remaining=0'));
});

test('win32 worker excludes self PID under ELECTRON_RUN_AS_NODE, kills via /PID batches, and buildRelaunchEnv strips Electron-as-Node env vars', () => {
  const csvBuf = Buffer.from(
    [
      '"Antigravity.exe","20028","Console","1","164,148 K","Running","WORKGROUP\\\\alice","0:00:09","Anti-Gravity 2.0"',
      '"Antigravity.exe","8008","Console","1","25,000 K","Running","WORKGROUP\\\\alice","0:00:01","N/A"',
      '"Antigravity.exe","26304","Console","1","65,440 K","Running","WORKGROUP\\\\alice","0:00:00","OleMainThreadWndName"',
    ].join('\r\n') + '\r\n',
    'latin1'
  );

  const filtered = parseWindowsTasklistCsv(csvBuf, { excludePids: [20028, 8008] });
  assert.equal(filtered.totalCount, 1);
  assert.deepEqual(filtered.pids, [26304]);
  assert.deepEqual(filtered.visibleWindowPids, []);

  const batches = buildWindowsForceKillArgBatches([101, 202, 101, 303, 404, -1, 0], {
    selfPid: 202,
    chunkSize: 2,
  });
  assert.deepEqual(batches, [
    ['/F', '/PID', '101', '/PID', '303'],
    ['/F', '/PID', '404'],
  ]);
  for (const args of batches) {
    assert.equal(args.includes('/IM'), false);
    assert.equal(args.includes('/T'), false);
    assert.equal(args.includes('202'), false);
  }

  const cleanEnv = buildRelaunchEnv({
    ELECTRON_RUN_AS_NODE: '1',
    Electron_Run_As_Node: '1',
    ANTIGRAVITY_SIDECAR_UI_TOKEN: 'tok',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf',
    ANTIGRAVITY_SIDECAR_ID: 'antigravity-account-switcher/switcher',
    ANTIGRAVITY_SIDECAR_WEB_PORT: '9999',
    ANTIGRAVITY_SIDECAR_GATEWAY_URL: 'http://127.0.0.1:9998',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/data',
    ANTIGRAVITY_AGENTAPI_EXE: '/tmp/ls',
    ANTIGRAVITY_APP_DATA_DIR: '/tmp/appdata',
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:8080',
    EMPTY_UNDEF: undefined,
  });
  assert.deepEqual(cleanEnv, {
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:8080',
  });
});

test('sanitizeActiveState prefers live connected LS email over stale local token file', () => {
  const staleActive = {
    present: true,
    valid: true,
    source: 'file',
    email: 'stale@example.com',
    expiry: '2026-11-20T00:17:54Z',
    hasRefreshToken: true,
  };

  // Connected LS email differs from stale file -> prefer LS identity & mask file mismatch as keyring
  const liveConnected = sanitizeActiveState(
    staleActive,
    { lsConnected: true, email: 'live@example.com', tierName: 'Google AI Pro' },
    { revealEmail: true }
  );
  assert.equal(liveConnected.maskedEmail, 'li***@example.com');
  assert.equal(liveConnected.email, 'live@example.com');
  assert.equal(liveConnected.present, false);
  assert.equal(liveConnected.valid, false);
  assert.equal(liveConnected.source, 'keyring');
  assert.equal(liveConnected.expiry, '');
  assert.equal(liveConnected.hasRefreshToken, false);
  assert.equal(liveConnected.lsConnected, true);

  // Disconnected LS or matching email -> preserve local file metadata
  const offlineFallback = sanitizeActiveState(
    staleActive,
    { lsConnected: false, email: 'live@example.com', tierName: '' },
    { revealEmail: true }
  );
  assert.equal(offlineFallback.maskedEmail, 'st***@example.com');
  assert.equal(offlineFallback.email, 'stale@example.com');
  assert.equal(offlineFallback.present, true);
  assert.equal(offlineFallback.valid, true);
  assert.equal(offlineFallback.source, 'file');
  assert.equal(offlineFallback.expiry, '2026-11-20T00:17:54Z');

  const matched = sanitizeActiveState(
    staleActive,
    { lsConnected: true, email: 'stale@example.com', tierName: 'Google AI Pro' },
    { revealEmail: true }
  );
  assert.equal(matched.maskedEmail, 'st***@example.com');
  assert.equal(matched.present, true);
  assert.equal(matched.valid, true);
  assert.equal(matched.source, 'file');
  assert.equal(matched.expiry, '2026-11-20T00:17:54Z');
});

test('syncActiveAccountTier persists tierName, pins active account first, and UI removes redundant active-account card and source text', async (t) => {
  const { env, paths } = makeSandbox(t);

  // Import alpha first, then beta; when beta is active, listPublicAccounts pins beta first with live tierName
  const alpha = importAccount(paths, {
    credentialText: makeSampleToken('alpha@example.com', '1//refresh-alpha-tier-1'),
    label: 'Alpha',
  });
  const beta = importAccount(paths, {
    credentialText: makeSampleToken('beta@example.com', '1//refresh-beta-tier-2'),
    label: 'Beta',
  });

  // Persist tier on alpha via syncActiveAccountTier; repeated sync with identical tier returns false
  assert.equal(syncActiveAccountTier(paths, { email: 'alpha@example.com', tierName: 'Google AI Pro' }), true);
  assert.equal(syncActiveAccountTier(paths, { email: 'alpha@example.com', tierName: 'Google AI Pro' }), false);
  assert.equal(syncActiveAccountTier(paths, { email: 'unknown@example.com', tierName: 'Free' }), false);

  writeFileSync(paths.tokenPath, makeSampleToken('beta@example.com', '1//refresh-beta-tier-2'), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(),
    env,
    port: 0,
    uiToken: 'tier-ui-token',
    lsAddress: 'test.invalid',
    csrfToken: 'test-csrf',
    getUserStatus: async () => ({
      lsConnected: true,
      email: 'beta@example.com',
      tierName: 'Google AI Ultra',
    }),
  });

  const request = await srv.start();
  t.after(async () => {
    await srv.close();
  });

  const stateRes = await request('/api/state', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': 'tier-ui-token',
    },
    body: '{}',
  });
  assert.equal(stateRes.status, 200);
  const payload = await stateRes.json();
  assert.equal(payload.accounts.length, 2);
  assert.equal(payload.accounts[0].id, beta.id);
  assert.equal(payload.accounts[0].isActive, true);
  assert.equal(payload.accounts[0].tierName, 'Google AI Ultra');
  assert.equal(payload.accounts[1].id, alpha.id);
  assert.equal(payload.accounts[1].isActive, false);
  assert.equal(payload.accounts[1].tierName, 'Google AI Pro');

  // Verify static UI bundle satisfies CSP + removes redundant active-account card & credential source label
  const htmlRes = await request('/');
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.equal(html.includes('当前登录账号'), false);
  assert.equal(html.includes('凭据源'), false);
  assert.equal(html.includes('style='), false);
  assert.equal(html.includes('import-form'), false);
  assert.equal(html.includes('手动导入'), false);

  const cssRes = await request('/styles.css');
  assert.equal(cssRes.status, 200);
  const jsRes = await request('/app.js');
  assert.equal(jsRes.status, 200);
  const js = await jsRes.text();
  assert.equal(js.includes('凭据源'), false);
  assert.equal(js.includes('Token 过期'), false);
  assert.equal(js.includes('/api/accounts/import'), false);
  assert.equal(js.includes('innerHTML'), false);
  assert.equal(js.includes('style='), false);
  assert.equal(/\.style\./.test(js), false);
  assert.ok(js.includes('createUsageCardNode'));
  assert.ok(js.includes('查看用量'));
  assert.ok(js.includes('View Usage'));
  assert.ok(js.includes('USAGE_EXPAND_REFRESH_MS = 10_000'));
  assert.ok(js.includes('usageLastFetchAt'));
  assert.ok(js.includes('forceRefresh: !isInitialExpand'));
  assert.ok(!js.includes('USAGE_AUTO_REFRESH_MS'));
});

test('vault updateAccountSyncFields updates tier/project/token without altering lastUsedAt or exposing internal fields', (t) => {
  const { paths } = makeSandbox(t);
  assert.equal(normalizeProjectId('proj_123-abc/x:1'), 'proj_123-abc/x:1');
  assert.equal(normalizeProjectId('bad proj\nid'), '');

  const imported = importAccount(paths, {
    credentialText: makeSampleToken('sync@example.com', '1//refresh-sync-1'),
    label: 'SyncAcc',
  });
  const beforeVault = loadVault(paths);
  const originalLastUsed = beforeVault.accounts[0].lastUsedAt;

  const updated = updateAccountSyncFields(paths, [
    {
      id: imported.id,
      tierName: 'Google AI Ultra',
      projectId: 'cloudaicompanion-proj-999',
      tokenRaw: makeSampleToken('sync@example.com', '1//refresh-sync-1', 'ya29.updated-token'),
    },
  ]);
  assert.equal(updated, 1);

  const afterVault = loadVault(paths);
  assert.equal(afterVault.accounts[0].tierName, 'Google AI Ultra');
  assert.equal(afterVault.accounts[0].projectId, 'cloudaicompanion-proj-999');
  assert.equal(afterVault.accounts[0].lastUsedAt, originalLastUsed);
  assert.ok(afterVault.accounts[0].tokenRaw.includes('ya29.updated-token'));

  const pub = listPublicAccounts(paths, '', { revealEmails: true });
  assert.equal(pub[0].tierName, 'Google AI Ultra');
  assert.equal('projectId' in pub[0], false);
  assert.equal('tokenRaw' in pub[0], false);
});

function quotaSummary(remainingFraction, resetTime = '') {
  return {
    groups: [{
      displayName: 'Gemini',
      buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction, resetTime }],
    }],
  };
}

function savedAccount(paths, email) {
  return importAccount(paths, { credentialText: makeSampleToken(email) });
}

test('active LS quota is persisted privately and inactive usage is projected without RPC', async (t) => {
  const { env, paths } = makeSandbox(t);
  const active = savedAccount(paths, 'active@example.com');
  const other = savedAccount(paths, 'other@example.com');
  const resetTime = new Date(Date.now() - 60_000).toISOString();
  const rpc = t.mock.fn(async () => ({ response: quotaSummary(0.08, resetTime) }));
  const service = createQuotaService({ paths, env, callLsRpcFn: rpc });
  const live = await service.getAccountUsage({ id: active.id, activeAccountId: active.id, lsConnected: true });
  assert.equal(live.source, 'live');
  assert.equal(live.usage.groups[0].buckets[0].remainingFraction, 0.08);
  assert.deepEqual(rpc.mock.calls.map(c => c.arguments), [
    [env, 'RetrieveUserQuotaSummary', { timeoutMs: 2500, body: {} }],
    [env, 'RetrieveUserQuotaSummary', { timeoutMs: 5000, body: { forceRefresh: true } }],
  ]);
  const record = loadQuotaSnapshots(paths).accounts[active.id];
  assert.equal(record.accountId, active.id);
  assert.equal(record.capturedAt, live.capturedAt);
  assert.ok(Number.isFinite(Date.parse(record.capturedAt)));
  if (process.platform !== 'win32') assert.equal(lstatSync(paths.quotaSnapshotsPath).mode & 0o777, 0o600);

  const inactive = () => service.getAccountUsage({
    id: active.id, activeAccountId: other.id, lsConnected: true, forceRefresh: true,
  });
  const projected = await inactive();
  assert.equal(projected.source, 'snapshot');
  assert.equal(projected.hasSnapshot, true);
  assert.equal(projected.estimatedAnyReset, true);
  assert.equal(projected.capturedAt, live.capturedAt);
  const bucket = projected.usage.groups[0].buckets[0];
  assert.equal(bucket.estimatedReset, true);
  assert.equal(bucket.remainingFraction, 1);
  assert.equal(bucket.snapshotRemainingFraction, 0.08);
  assert.deepEqual(loadQuotaSnapshots(paths).accounts[active.id], record);

  deleteQuotaSnapshot(paths, active.id);
  const missing = await inactive();
  assert.equal(missing.source, 'none');
  assert.equal(missing.hasSnapshot, false);
  assert.equal(missing.usage, null);
  assert.equal(rpc.mock.callCount(), 2);
});

test('snapshot projection applies reset and stale boundaries and preserves disabled buckets', () => {
  const capturedAt = '2026-01-01T00:00:00Z';
  const resetTime = '2026-01-02T00:00:00Z';
  const summary = quotaSummary(0.1, resetTime);
  summary.groups[0].buckets.push({ remainingFraction: 0.2, disabled: true, resetTime });
  const project = offset => projectQuotaSummary({ capturedAt, summary }, { nowMs: Date.parse(resetTime) + offset });
  assert.equal(project(-1).estimatedAnyReset, false);
  assert.equal(project(0).isStale, false);
  assert.equal(project(0).estimatedAnyReset, true);
  assert.equal(project(1).isStale, true);
  const disabled = project(1).usage.groups[0].buckets[1];
  assert.equal(disabled.estimatedReset, false);
  assert.equal(disabled.remainingFraction, 0.2);
});

test('snapshot storage rejects symlinks without reading or overwriting the target', {
  skip: process.platform === 'win32',
}, (t) => {
  const { root, paths } = makeSandbox(t);
  const account = savedAccount(paths, 'sandbox@example.com');
  const record = { accountId: account.id, summary: quotaSummary(0.4) };
  upsertQuotaSnapshot(paths, record);
  const original = readFileSync(paths.quotaSnapshotsPath, 'utf8');
  const target = join(root, 'target.json');
  writeFileSync(target, original);
  rmSync(paths.quotaSnapshotsPath);
  symlinkSync(target, paths.quotaSnapshotsPath);
  assert.deepEqual(loadQuotaSnapshots(paths).accounts, {});
  assert.throws(() => upsertQuotaSnapshot(paths, record), /UNSAFE_FILE_TYPE/);
  assert.equal(readFileSync(target, 'utf8'), original);
  assert.ok(lstatSync(paths.quotaSnapshotsPath).isSymbolicLink());
});

test('active quota coalesces in-flight reads, expires at TTL, and discards invalidated results', async (t) => {
  const { env, paths } = makeSandbox(t);
  const { id: accountId } = savedAccount(paths, 'cache@example.com');
  let now = 1000;
  let finish;
  const rpc = t.mock.fn(() => new Promise(resolve => { finish = resolve; }));
  const service = createQuotaService({ paths, env, callLsRpcFn: rpc, nowFn: () => now, cacheTtlMs: 100 });
  const fetchActive = (forceRefresh = false) => service.fetchActiveQuota({ accountId, forceRefresh });
  const first = fetchActive();
  const concurrent = fetchActive();
  assert.equal(rpc.mock.callCount(), 1);
  finish(quotaSummary(0.5));
  assert.deepEqual(await first, await concurrent);
  now += 99;
  assert.deepEqual(await fetchActive(), await first);
  assert.equal(rpc.mock.callCount(), 1);
  now++;
  const expired = fetchActive();
  assert.equal(rpc.mock.callCount(), 2);
  finish(quotaSummary(0.25));
  assert.equal((await expired).usage.groups[0].buckets[0].remainingFraction, 0.25);
  const forced = fetchActive(true);
  assert.equal(rpc.mock.callCount(), 3);
  assert.deepEqual(rpc.mock.calls[2].arguments[2].body, { forceRefresh: true });
  service.invalidateCache();
  deleteQuotaSnapshot(paths, accountId);
  finish(quotaSummary(0.8));
  assert.equal(await forced, null);
  assert.deepEqual(loadQuotaSnapshots(paths).accounts, {});
});

async function startQuotaSidecar(t, env, options = {}) {
  const srv = await createApp({ sidecarSdk: createTestSidecarSdk(), env, uiToken: 'test-ui', port: 0, ...options });
  const request = await srv.start();
  t.after(() => srv.close());
  return async (path, data = {}) => {
    const res = await request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-ui' },
      body: JSON.stringify(data),
    });
    assert.equal(res.status, 200, path);
    return res.json();
  };
}

test('sidecar Smart Switch ranks local projections and falls back to the oldest unsnapshotted backup without LS RPC', async (t) => {
  const { env, paths } = makeSandbox(t);
  const active = savedAccount(paths, 'active@example.com');
  writeFileSync(paths.tokenPath, makeSampleToken('active@example.com'));
  const rpc = t.mock.fn(async () => null);
  const post = await startQuotaSidecar(t, env, { callLsRpc: rpc, watchTriggers: false });
  const best = (data) => post('/api/accounts/best', data);
  assert.deepEqual(await best(), {
    ok: false, code: 'NO_BACKUP_ACCOUNT', message: '暂无可切换的备用账号。',
  });

  const recent = savedAccount(paths, 'recent@example.com');
  const oldest = importAccount(paths, {
    credentialText: makeSampleToken('oldest@example.com'), label: 'Oldest', tierName: 'Google AI Pro',
  });
  const vault = loadVault(paths);
  vault.accounts.find((acc) => acc.id === oldest.id).lastUsedAt = '';
  vault.accounts.find((acc) => acc.id === recent.id).lastUsedAt = '2026-01-01T00:00:00Z';
  saveVault(paths, vault);

  const now = Date.now();
  const capturedAt = new Date(now - 120_000).toISOString();
  const past = new Date(now - 60_000).toISOString();
  const future = new Date(now + 86_400_000).toISOString();
  const snapshot = (account, weekly, fiveHour, weeklyReset = future) => {
    const summary = quotaSummary(weekly, weeklyReset);
    summary.groups[0].buckets.push({ bucketId: 'gemini-5h', window: '5h', remainingFraction: fiveHour, resetTime: future });
    upsertQuotaSnapshot(paths, { accountId: account.id, capturedAt, summary });
  };

  snapshot(active, 1, 1);
  snapshot(recent, 0.95, 0.4);
  snapshot(oldest, 0.72, 0.64);
  assert.deepEqual(await best(), {
    ok: true, selectionSource: 'snapshot', candidate: {
      id: oldest.id, label: 'Oldest', maskedEmail: maskEmail('oldest@example.com'), tierName: 'Google AI Pro',
      estimatedReset: false, capturedAt, source: 'snapshot', weeklyPercent: 72, fiveHourPercent: 64,
    },
  });

  snapshot(recent, 0.01, 0.92, past);
  const projected = await best({ revealEmails: true });
  assert.equal(projected.selectionSource, 'snapshot');
  assert.equal(projected.candidate.id, recent.id);
  assert.equal(projected.candidate.email, 'recent@example.com');
  assert.equal(projected.candidate.estimatedReset, true);
  assert.equal(projected.candidate.weeklyPercent, 100);
  assert.equal(projected.candidate.fiveHourPercent, 92);

  saveGuardSettings(paths, { thresholdPercent: 30 });
  snapshot(recent, 0.3, 0.9);
  snapshot(oldest, 0.9, 0.2);
  assert.deepEqual(await best(), {
    ok: false, code: 'NO_HEALTHY_BACKUP_ACCOUNT',
    message: '所有备用账号本地估算均处于低额度，建议手动查看用量后再切换。',
  });

  deleteQuotaSnapshot(paths, oldest.id);
  deleteQuotaSnapshot(paths, recent.id);
  const fallback = {
    id: oldest.id, label: 'Oldest', maskedEmail: maskEmail('oldest@example.com'), tierName: 'Google AI Pro',
    estimatedReset: false, capturedAt: '', source: 'none', weeklyPercent: null, fiveHourPercent: null,
  };
  assert.deepEqual(await best(), { ok: true, selectionSource: 'unsnapshotted-fallback', candidate: fallback });
  assert.deepEqual(await best({ revealEmails: true }), {
    ok: true, selectionSource: 'unsnapshotted-fallback', candidate: { ...fallback, email: 'oldest@example.com' },
  });
  assert.equal(rpc.mock.callCount(), 0);
});

test('sidecar Smart Switch reuses panel identity until the local token changes', async (t) => {
  const { env, paths } = makeSandbox(t);
  const first = savedAccount(paths, 'first@example.com');
  const second = savedAccount(paths, 'second@example.com');
  savedAccount(paths, 'third@example.com');
  writeFileSync(paths.tokenPath, makeSampleToken('first@example.com'));
  upsertQuotaSnapshot(paths, { accountId: second.id, summary: quotaSummary(0.9) });
  upsertQuotaSnapshot(paths, { accountId: first.id, summary: quotaSummary(0.8) });
  const rpc = t.mock.fn(async () => ({ userStatus: { email: 'second@example.com' } }));
  const post = await startQuotaSidecar(t, env, { callLsRpc: rpc, watchTriggers: false });

  assert.equal((await post('/api/state')).accounts.find((acc) => acc.isActive).id, second.id);
  assert.equal((await post('/api/accounts/best')).candidate.id, first.id);
  writeFileSync(paths.tokenPath, makeSampleToken('third@example.com'));
  assert.equal((await post('/api/accounts/best')).candidate.id, second.id);
  assert.equal(rpc.mock.callCount(), 1);
  assert.equal(rpc.mock.calls[0].arguments[1], 'GetUserStatus');
});

test('sidecar usage fetches only the active account and removal deletes only its target snapshot', async (t) => {
  const { env, paths } = makeSandbox(t);
  const active = savedAccount(paths, 'active@example.com');
  const backup = savedAccount(paths, 'backup@example.com');
  const missing = savedAccount(paths, 'missing@example.com');
  writeFileSync(paths.tokenPath, makeSampleToken('active@example.com'));
  upsertQuotaSnapshot(paths, { accountId: backup.id, summary: quotaSummary(0.42) });
  const methods = [];
  const post = await startQuotaSidecar(t, env, {
    callLsRpc: async (_env, method) => {
      methods.push(method);
      if (method === 'GetUserStatus') return { userStatus: { email: 'active@example.com' } };
      return quotaSummary(0.73);
    },
  });
  const usage = id => post('/api/accounts/usage', { id, forceRefresh: true });
  assert.equal((await usage(backup.id)).source, 'snapshot');
  assert.equal((await usage(missing.id)).source, 'none');
  assert.deepEqual(methods, []);
  const live = await usage(active.id);
  assert.equal(live.source, 'live');
  assert.equal(live.usage.groups[0].buckets[0].remainingFraction, 0.73);
  assert.deepEqual(methods, ['GetUserStatus', 'RetrieveUserQuotaSummary']);
  await post('/api/accounts/remove', { id: backup.id });
  assert.deepEqual(Object.keys(loadQuotaSnapshots(paths).accounts), [active.id]);
});

for (const optIn of [false, true]) {
  test(`sidecar switch persists outgoing quota before dispatch with onboarding opt-in ${optIn}`, async (t) => {
    const { env, paths } = makeSandbox(t);
    const active = savedAccount(paths, 'active@example.com');
    const backup = savedAccount(paths, 'backup@example.com');
    upsertQuotaSnapshot(paths, { accountId: backup.id, summary: quotaSummary(0.9) });
    const methods = [];
    let outgoing;
    let job;
    const post = await startQuotaSidecar(t, env, {
      callLsRpc: async (_env, method, opts) => {
        methods.push([method, opts.body]);
        if (method === 'GetUserStatus') return { userStatus: { email: 'active@example.com' } };
        return quotaSummary(0.03);
      },
      detectActiveWork: async () => ({ busy: false }),
      spawnWorker: (path) => {
        outgoing = loadQuotaSnapshots(paths).accounts[active.id];
        job = decryptPayload(JSON.parse(readFileSync(path, 'utf8')), getOrCreateKey(paths));
      },
    });
    if (optIn) {
      const updated = await post('/api/settings/update', {
        skipOnboardingPrompt: true, naturalPauseEnabled: false, dynamicThresholdEnabled: false,
      });
      assert.equal(updated.settings.skipOnboardingPrompt, true);
      assert.equal(updated.settings.naturalPauseEnabled, false);
      assert.equal(updated.settings.dynamicThresholdEnabled, false);
      assert.equal(updated.quotaAlert.level, 'hard');
      assert.equal(updated.quotaAlert.bestCandidate.id, backup.id);
      assert.doesNotMatch(JSON.stringify(updated.quotaAlert), /1\/\/|backup@example\.com/);
      if (process.platform !== 'win32') {
        for (const path of [paths.settingsPath, paths.quotaAlertPath]) {
          assert.equal(lstatSync(path).mode & 0o777, 0o600);
        }
      }
    }
    const result = await post('/api/accounts/switch', { id: backup.id });
    assert.equal(result.switching, true);
    assert.deepEqual(methods.at(-1), ['RetrieveUserQuotaSummary', { forceRefresh: true }]);
    assert.equal(outgoing.syncSource, 'pre_switch_snapshot');
    assert.equal(outgoing.summary.groups[0].buckets[0].remainingFraction, 0.03);
    assert.equal(job.syncOnboarding, optIn);
    if (optIn) assert.equal(job.relaunchPauseMs ?? 0, 0);
    else assert.ok(job.relaunchPauseMs >= 3000 && job.relaunchPauseMs <= 8000);
  });
}

test('idle sidecar makes zero LS requests over multiple polling intervals', async (t) => {
  const { env, paths } = makeSandbox(t);
  const rpc = t.mock.fn(async () => null);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const srv = await createApp({ sidecarSdk: createTestSidecarSdk(), env, callLsRpc: rpc });
  t.after(() => srv.close());
  t.mock.timers.tick(180_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rpc.mock.callCount(), 0);
  assert.equal(existsSync(paths.quotaAlertPath), false);
});

test('filesystem trigger refreshes quota, throttles a second write, and accepts a later trigger', async (t) => {
  const { paths, env } = makeSandbox(t);
  const active = savedAccount(paths, 'watch@example.com');
  const methods = [];
  let quota = 0.01;
  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(), env,
    triggerMinIntervalMs: 65_000,
    callLsRpc: async (_env, method) => {
      methods.push(method);
      if (method === 'GetUserStatus') return { userStatus: { email: 'watch@example.com' } };
      return quotaSummary(quota);
    },
  });
  t.after(() => srv.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const trigger = () => writeQuotaRefreshTrigger(paths, { nowMs: now, minIntervalMs: 0 });
  const waitForLevel = async level => {
    for (let i = 0; i < 100; i++) {
      if (readQuotaAlertSnapshot(paths)?.level === level) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('Timed out waiting for quota alert level ' + level);
  };
  await new Promise(resolve => setTimeout(resolve, 50));
  trigger();
  await waitForLevel('hard');
  assert.equal(loadQuotaSnapshots(paths).accounts[active.id].syncSource, 'hook_trigger');
  const confirmedAlertRefresh = ['GetUserStatus', 'RetrieveUserQuotaSummary', 'RetrieveUserQuotaSummary'];
  const healthyRefresh = ['GetUserStatus', 'RetrieveUserQuotaSummary'];
  assert.deepEqual(methods, confirmedAlertRefresh);
  quota = 0.85;
  now += 60_000;
  trigger();
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual(methods, confirmedAlertRefresh);
  now += 30_000;
  trigger();
  await waitForLevel('ok');
  assert.deepEqual(methods, [...confirmedAlertRefresh, ...healthyRefresh]);
});

test('public UI uses external assets and local quota and native account controls', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  for (const asset of [html, js]) {
    assert.doesNotMatch(asset, /innerHTML|outerHTML|insertAdjacentHTML|\/api\/oauth\/|v1internal|antigravity\/hub\//i);
    assert.doesNotMatch(asset, /<style\b|\bstyle\s*=/i);
  }
  assert.doesNotMatch(html, /\bon\w+\s*=/i);
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(attrs, /\ssrc\s*=\s*["']\/(?!\/)/i);
    assert.equal(body.trim(), '');
  }
  for (const asset of [html, js]) {
    assert.doesNotMatch(asset, /\.style\.|\bon\w+\s*=/i);
    assert.doesNotMatch(asset, /\bnew-login-confirm\b/);
  }
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.match(css, /@font-face\s*\{[^}]*font-family:\s*"Google Sans";[^}]*url\("\/fonts\/GoogleSans-Latin\.woff2"\)/);
  assert.doesNotMatch(css, /(?<![-\w])font-weight\s*:\s*(?:[56]\d{2}|700|bold)\b/i);
  const main = html.match(/<main class="main-content">([\s\S]*?)<\/main>/)?.[1];
  assert.ok(main);
  assert.match(main, /<ul id="accounts-list" class="accounts-list"><\/ul>/);
  assert.match(main, /<section id="tools-card"/);
  assert.match(js, /const item = (?:existingItem \|\| )?document\.createElement\('li'\);[\s\S]*?item\.className = acc\.isActive/);
  assert.match(js, /const empty = document\.createElement\('li'\);\s*empty\.className = 'empty-state'/);
  assert.match(js, /t\('switchBtn'\),\s*'btn btn-pill btn-sm'/);
  assert.match(main, /<div class="card-head-actions">\s*<button\b[^>]*id="smart-switch-btn"[^>]*class="btn btn-pill hidden"[^>]*>按余量切换<\/button>\s*<button\b[^>]*id="add-account-btn"/);
  assert.match(css, /\.card-head-actions\s*\{[^}]*\bdisplay:\s*flex;[^}]*\bgap:\s*6px;[^}]*\bflex-wrap:\s*wrap;/);
  assert.match(js, /apiPost\('\/api\/accounts\/best'\)/);
  assert.match(js, /type: 'smart-switch',[\s\S]*?candidate: res\.candidate,[\s\S]*?selectionSource: res\.selectionSource/);
  assert.match(js, /confirmSmartSwitchSnapshotMsg/);
  assert.match(js, /confirmSmartSwitchFallbackMsg/);
  const addAccountButton = main.match(/<button\b[^>]*\sid="add-account-btn"[^>]*>/)?.[0];
  assert.ok(addAccountButton);
  assert.match(addAccountButton, /\sclass="btn btn-pill"/);
  assert.doesNotMatch(addAccountButton, /\saria-(?:controls|expanded)\s*=/);
  const dialog = html.match(/<dialog\b[^>]*\sid="confirm-dialog"[^>]*>[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog);
  assert.match(dialog, /^<dialog\b[^>]*\sclass="confirm-dialog"[^>]*>/);
  assert.match(dialog, /^<dialog\b[^>]*\sclosedby="any"[^>]*>/);
  assert.match(dialog, /^<dialog\b[^>]*\saria-labelledby="confirm-dialog-title"[^>]*>/);
  assert.match(dialog, /<h[1-6]\b[^>]*\sid="confirm-dialog-title"/);
  assert.match(dialog, /<div\b[^>]*\sid="confirm-dialog-content"/);
  assert.match(css, /\.confirm-dialog\s*\{/);
  assert.match(css, /\.confirm-dialog::backdrop\s*\{/);
  assert.match(js, /\.showModal\(\)/);
  const toggleOrder = js.match(/const GUARD_TOGGLES = \[([\s\S]*?)\n  \];/)?.[1];
  assert.match(toggleOrder, /guard-skip-onboarding[\s\S]*guard-auto-switch[\s\S]*guard-dynamic-threshold[\s\S]*guard-auto-resume/);
  const guardSwitches = html.match(/<button\b[^>]*\srole\s*=\s*(["'])switch\1[^>]*>/gi) || [];
  const guardSwitchIds = [
    'guard-watch-weekly',
    'guard-watch-5h',
    'guard-alert-enabled',
    'guard-in-place-switch',
    'guard-natural-pause',
    'guard-skip-onboarding',
    'guard-auto-switch',
    'guard-dynamic-threshold',
    'guard-auto-resume',
  ];
  assert.deepEqual(guardSwitches.map(button => button.match(/\sid\s*=\s*(["'])([^"']+)\1/)?.[2]), guardSwitchIds);
  for (const [index, id] of guardSwitchIds.entries()) {
    const button = guardSwitches[index];
    const label = id === 'guard-alert-enabled' ? 'guard-alert-label' : id + '-label';
    const checked = id === 'guard-natural-pause';
    assert.match(button, /\stype\s*=\s*(["'])button\1/i);
    assert.match(button, /\sclass\s*=\s*(["'])(?:[^"']*\s)?guard-switch(?:\s[^"']*)?\1/i);
    assert.equal(button.match(/\saria-labelledby\s*=\s*(["'])([^"']+)\1/)?.[2], label);
    assert.equal(button.match(/\saria-checked\s*=\s*(["'])(true|false)\1/)?.[2], String(checked));
    assert.match(button, /\sdisabled(?=[\s=>/])/i);
    assert.ok(js.includes(id));
  }
  assert.match(html, /id="guard-threshold-row"/);
  assert.match(html, /id="guard-threshold-label">低额度提醒阈值</);
  assert.match(js, /guardThresholdLabel: '低额度提醒阈值'/);
  assert.match(js, /guardThresholdLabel: 'Low-Quota Alert Threshold'/);
  assert.match(html, /id="guard-in-place-switch-row"[^>]*\bhidden\b/);
  assert.match(html, /id="guard-memory-max-row"[^>]*\bhidden\b/);
  assert.match(html, /id="guard-memory-max"/);
  assert.match(html, /id="guard-in-place-switch-label">免重启切号</);
  assert.doesNotMatch(html, /id="(?:memory-alert-banner|guard-memory-alert)"/);
  assert.match(html, /id="guard-dynamic-threshold-row"[^>]*\bguard-row-disabled\b/);
  assert.match(html, /id="guard-auto-resume-row"[^>]*\bguard-row-disabled\b/);
  const resumeTipButton = html.match(/<button\b[^>]*aria-describedby="guard-auto-resume-tip"[^>]*>/);
  assert.ok(resumeTipButton);
  assert.doesNotMatch(resumeTipButton[0], /\sdisabled\b/);
  assert.ok(js.includes('guard-dynamic-threshold-row'));
  assert.ok(js.includes('guard-auto-resume-row'));
  assert.ok(js.includes('guard-row-disabled'));
  assert.match(css, /\.guard-row-disabled \.guard-row-label > span:first-child\s*\{\s*color: var\(--sw-fg-faint\)/);
  assert.match(css, /\.guard-row-disabled \.guard-switch\s*\{\s*opacity: 0\.48/);
  assert.match(html, /id="guard-auto-switch-label">Agent 自主切号</);
  assert.match(js, /guardAutoSwitchLabel: 'Agent 自主切号'/);
  assert.match(js, /guardAutoSwitchLabel: 'Agent Autonomous Switch'/);
  const posAlertEnabled = html.search(/\sid\s*=\s*(["'])guard-alert-enabled\1/);
  const posThreshold = html.search(/<select\b[^>]*\sid\s*=\s*(["'])guard-threshold\1/);
  const posInPlaceSwitch = html.search(/\sid\s*=\s*(["'])guard-in-place-switch\1/);
  const posMemoryMax = html.search(/<select\b[^>]*\sid\s*=\s*(["'])guard-memory-max\1/);
  const posNaturalPause = html.search(/\sid\s*=\s*(["'])guard-natural-pause\1/);
  const posSkipOnboarding = html.search(/\sid\s*=\s*(["'])guard-skip-onboarding\1/);
  const posAutoSwitch = html.search(/\sid\s*=\s*(["'])guard-auto-switch\1/);
  const posDynamicThreshold = html.search(/\sid\s*=\s*(["'])guard-dynamic-threshold\1/);
  const posAutoResume = html.search(/\sid\s*=\s*(["'])guard-auto-resume\1/);
  const posRelaunchArgs = html.search(/<input\b[^>]*\sid\s*=\s*(["'])guard-relaunch-args\1/);
  const posUpdate = html.search(/\sid\s*=\s*(["'])guard-update-btn\1/);
  assert.ok(posAlertEnabled > 0 && posAlertEnabled < posThreshold);
  assert.ok(posThreshold < posInPlaceSwitch && posInPlaceSwitch < posMemoryMax);
  assert.ok(posMemoryMax < posNaturalPause && posNaturalPause < posSkipOnboarding);
  assert.ok(posSkipOnboarding < posAutoSwitch && posAutoSwitch < posDynamicThreshold);
  assert.ok(posDynamicThreshold < posAutoResume && posAutoResume < posRelaunchArgs && posRelaunchArgs < posUpdate);
  assert.doesNotMatch(html, /<input\b[^>]*\stype\s*=\s*(?:(["'])checkbox\1|checkbox(?=[\s/>]))/i);
  assert.doesNotMatch(html, /\sid\s*=\s*(?:(["'])guard-save-btn\1|guard-save-btn(?=[\s/>]))/i);
  assert.match(html, /<button\b[^>]*\sclass\s*=\s*(["'])(?:[^"']*\s)?info-tip-btn(?:\s[^"']*)?\1/i);
  assert.match(html, /<[^>]+\srole\s*=\s*(["'])tooltip\1/i);
  const noticeStyle = css.match(/^\.notice\s*\{([^}]*)\}/m)?.[1];
  assert.ok(noticeStyle);
  assert.match(noticeStyle, /\bposition:\s*fixed;/);
  assert.match(noticeStyle, /\btop:\s*31px;/);
  assert.match(noticeStyle, /\btranslate:\s*0 -50%;/);
  assert.match(noticeStyle, /\bwhite-space:\s*pre-line;/);
  assert.match(noticeStyle, /\btext-align:\s*left;/);
  assert.match(css, /\.notice-warn\s*\{/);
  assert.doesNotMatch(js, /\bt\('notice(?:GuardSaved|Refreshed(?:Local)?)'\)/);
  assert.match(js, /err\.retryAfterSec\s*=/);
  const cooldown = js.match(/if \(err\?\.status === 429 \|\| err\?\.code === 'RATE_LIMITED'\) \{([\s\S]*?)\n\s*\} else/)?.[1];
  assert.ok(cooldown);
  assert.match(cooldown, /t\('noticeGuardCooldown', \{ sec \}\) : t\('noticeGuardCooldownFallback'\)/);
  assert.match(cooldown, /showNotice\(message, 'warn'/);
  assert.match(js, /if \(res\.switching && res\.message\) \{\s*showNotice\(res\.message, 'ok'\)/);
  assert.match(js, /if \(confirmTarget\.type === 'new-login' && res\?\.switching\) \{\s*showNotice\(t\('noticeNewLoginRestarting'\), 'ok'\)/);
  assert.match(js, /else if \(res\?\.switching && res\.message\) \{\s*showNotice\(res\.message, 'ok'\)/);
  assert.match(js, /showNotice\(t\('errGuardSave'\), 'err'\)/);
  const refresh = js.match(/async function refreshAll\(\) \{([\s\S]*?)\n  \}/)?.[1];
  assert.ok(refresh);
  assert.match(refresh, /showNotice\(err\.message \|\| t\('errReadState'\), 'err'\)/);
  assert.match(js, /showNotice\(err\.message \|\| t\('errActionFailed'\), 'err'\)/);
  assert.match(js, /showNotice\(err\.message \|\| t\('errSwitchFailed'\), 'err'\)/);
  assert.ok(js.includes('/api/accounts/new-login'));
  assert.ok(js.includes('(active.present && active.valid) || (active.lsConnected && Boolean(pickDisplayEmail(active)))'));
  const saveBranch = js.match(/if \(activeDisplayEmail && !hasSavedActive && canCaptureActiveAccount\(active\)\) \{([\s\S]*?)\} else/);
  assert.ok(saveBranch);
  assert.ok(saveBranch[1].includes("banner.className = 'unsaved-banner'"));
  assert.ok(saveBranch[1].includes("captureForm.className = 'inline-form'"));
  assert.ok(saveBranch[1].includes('captureBtn.disabled = switching'));
  assert.ok(js.includes("canCaptureActiveAccount(active) ? t('emptyAccountsWithUnsaved')"));
  assert.ok(js.includes('estimatedReset'));
  assert.doesNotMatch(js, /\b(alert|confirm|prompt)\s*\(/);
});

test('settings hints share their native targets and drawer controls adapt to its width', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const buttons = html.match(/<button\b[^>]*class="info-tip-btn"[^>]*>/g) || [];
  const tips = html.match(/<span\b[^>]*class="info-tip-popover"[^>]*>/g) || [];
  assert.ok(buttons.length > 0);
  const ids = buttons.map(button => {
    const id = button.match(/aria-describedby="([^"]+)"/)?.[1];
    assert.ok(id);
    assert.ok(button.includes('interestfor="' + id + '"'));
    assert.ok(button.includes('popovertarget="' + id + '"'));
    return id;
  });
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(tips.map(tip => {
    assert.match(tip, /popover="hint"/);
    assert.match(tip, /role="tooltip"/);
    return tip.match(/\bid="([^"]+)"/)?.[1];
  }).sort(), ids.sort());
  assert.match(js, /!\('interestForElement' in HTMLButtonElement\.prototype\)/);
  assert.match(css, /position-area:\s*block-start/);
  assert.match(css, /position-try-fallbacks:\s*flip-block, inline-end, flip-inline/);
  assert.match(css, /\.shell\s*\{[^}]*container-type:\s*inline-size/);
  assert.match(css, /@container \(max-width: 420px\)/);
  assert.doesNotMatch(css, /::-webkit-scrollbar|@media \(max-width: (420|440)px\)/);
  assert.match(css, /@media \(prefers-contrast: more\)[^{]*\{\s*:root\s*\{\s*--sw-scrollbar-thumb: var\(--sw-fg\)/);
  assert.match(css, /@supports \(appearance: base-select\)/);
  assert.match(css, /\.tool-item::details-content\s*\{[^}]*transition-behavior: allow-discrete/);
  assert.match(css, /@starting-style/);
  assert.match(js, /setAttribute\('role', kind === 'err' \? 'alert' : 'status'\)/);
  assert.match(js, /setAttribute\('aria-live', kind === 'err' \? 'assertive' : 'polite'\)/);
  assert.match(js, /event\.source && event\.source !== window\.parent && event\.source !== window\) return/);
});

test('account usage uses a native anchored popover with a single borderless bucket column', () => {
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(js, /className = 'usage-popover'/);
  assert.match(js, /`usage-popover-\$\{id\}`/);
  assert.match(js, /\.dataset\.accountId = id/);
  assert.match(js, /setAttribute\('popover', 'auto'\)/);
  const usageToggle = js.match(/\busage-toggle-btn\b[\s\S]*?\.append\(button, popover\)/);
  assert.ok(usageToggle);
  assert.doesNotMatch(usageToggle[0], /button\.setAttribute\(['"]interestfor['"]/);
  for (const attr of ['popovertarget', 'aria-controls']) {
    assert.match(js, new RegExp(`setAttribute\\('${attr}', popover\\.id\\)`));
  }
  assert.match(js, /createIcon\('gauge'\)/);
  assert.match(js, /setAttribute\('viewBox', '0 -960 960 960'\)/);
  assert.match(js, /M473\.5-303\.5Q517-305 537-336l216-339-335 219/);
  assert.match(js, /createIcon\('chevron-right'\)/);
  assert.match(js, /\.append\(button, popover\)/);
  assert.match(js, /document\.addEventListener\('toggle',[\s\S]*?\{ capture: true \}\)/);
  assert.match(js, /className = 'usage-card-title'/);
  assert.match(js, /className = 'usage-card-meta'/);
  assert.match(js, /className = 'usage-buckets'/);
  assert.match(js, /popover\.replaceChildren\(createUsageCardNode\(account, switching\)\)/);
  const load = js.match(/async function loadAccountUsage\([\s\S]*?\n  \}/)?.[0];
  assert.ok(load);
  assert.equal((load.match(/updateUsagePopover\(id\)/g) || []).length, 2);
  assert.doesNotMatch(load, /\brender\(\)/);
  const refresh = js.match(/async function refreshAll\(\) \{[\s\S]*?\n  \}/)?.[0];
  assert.match(refresh, /document\.querySelectorAll\('\.usage-popover:popover-open'\)/);
  assert.doesNotMatch(js, /\busageOpen\b/);

  assert.match(css, /\.usage-toggle-btn\s*\{[^}]*width:\s*100%;/);
  assert.doesNotMatch(css, /\.usage-toggle-open\b/);
  const popover = css.match(/\.usage-popover\[popover\]\s*\{([^}]*)\}/)?.[1];
  assert.match(popover, /position:\s*fixed;/);
  assert.match(popover, /position-area:\s*block-end span-inline-end;/);
  assert.match(popover, /position-try-fallbacks:\s*flip-block, inline-end span-block-end, flip-inline;/);
  assert.match(popover, /width:\s*min\(304px, calc\(100vw - 24px\)\);/);
  assert.match(popover, /transition-behavior:\s*allow-discrete;/);
  assert.match(css, /\.usage-groups\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*gap:\s*14px;/);
  assert.match(css, /\.usage-buckets\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*gap:\s*8px;/);
  const row = css.match(/\.usage-bucket-row\s*\{([^}]*)\}/)?.[1];
  assert.match(row, /padding:\s*0;/);
  assert.match(row, /border:\s*0;/);
  assert.match(row, /background:\s*transparent;/);
  assert.match(row, /justify-content:\s*space-between;/);
  assert.match(css, /\.usage-ring-svg\s*\{[^}]*width:\s*20px;[^}]*height:\s*20px;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.usage-popover\[popover\][^}]*transition:\s*none/);
});

test('inline usage summary matches Gemini buckets honestly and smart-switch dialog avoids duplication', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

  // Inline usage summary: passes item directly, clears stale content, matches Gemini buckets, filters disabled, distinguishes estimatedReset
  assert.match(js, /function renderUsageInlineSummary\(item, acc\)/);
  assert.match(js, /renderUsageInlineSummary\(item, acc\);/);
  assert.match(js, /if \(!hasUsableData\) \{\s*container\.replaceChildren\(\);\s*return;\s*\}/);
  assert.match(js, /bid === 'gemini-weekly'/);
  assert.match(js, /bid === 'gemini-5h'/);
  assert.match(js, /\/gemini\/i\.test/);
  assert.match(js, /bucket\.disabled === true/);
  assert.match(js, /usageInlineWeeklyEst:/);
  assert.match(js, /usageInline5hEst:/);
  assert.match(js, /usage-inline-metric-est/);

  // Narrow container keeps inline usage summary visible and truncates title cleanly
  const narrowBlock = css.match(/@container \(max-width: 420px\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(narrowBlock);
  assert.doesNotMatch(narrowBlock, /\.usage-inline-summary\s*\{[^}]*display:\s*none/);
  assert.match(narrowBlock, /\.title\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/);

  // Smart-switch dialog deduplicates message and shows quota-only summary card
  assert.match(js, /confirmSmartSwitchSnapshotMsg: '推荐切换到「\{name\}」，将先备份当前账号并重启 Antigravity 窗口。'/);
  assert.match(js, /confirmSmartSwitchSnapshotMsg: 'Recommended: switch to "\{name\}"\. Your current session will be backed up before Antigravity restarts\.'/);
  assert.match(js, /summaryCard\.className = 'confirm-summary-card'/);
  assert.doesNotMatch(js, /confirm-summary-name/);

  // Visual restraint & accessibility regressions: flat guard settings, no blue active card/button fill, reduced-motion active transform
  assert.doesNotMatch(html, /guard-group-/);
  assert.doesNotMatch(css, /\.guard-group-heading/);
  assert.doesNotMatch(css, /#add-account-btn\.btn-pill\b/);
  assert.doesNotMatch(css, /\.account-item-active\b/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.btn:active:not\(:disabled\)\s*\{\s*transform:\s*none;/);
});

test('worker changes onboarding only with opt-in and applies the pause only during a real switch', async (t) => {
  const { env, paths, root } = makeSandbox(t);
  const target = savedAccount(paths, 'target@example.com');
  const storage = env.ANTIGRAVITY_APP_STORAGE_PATH;
  const prior = JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'prior@example.com', zoomLevel: 2 });
  writeFileSync(storage, prior);
  // Exercise the normal worker branch against an empty Windows installation.
  // Every desktop and process-management executable resolves inside the fixture.
  const workerEnv = {
    ...env, SystemRoot: join(root, 'Windows'), ProgramFiles: join(root, 'Program Files'),
    APPDATA: join(root, 'Roaming'), LOCALAPPDATA: join(root, 'Local'),
  };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    const run = async (syncOnboarding, dryRun = false) => {
      const { jobPath } = prepareSwitchJob(paths, {
        mode: 'switch', accountId: target.id, env: workerEnv, syncOnboarding, relaunchPauseMs: 10,
      });
      await runWorker(jobPath, { ...workerEnv, SWITCHER_DRY_RUN: dryRun ? '1' : '0' }, '', {}, { notifyFailureFn: () => {} });
      const log = readFileSync(paths.logPath, 'utf8');
      rmSync(paths.logPath);
      return log;
    };
    const disabled = await run(false);
    assert.equal(readFileSync(storage, 'utf8'), prior);
    assert.match(disabled, /ONBOARDING_SYNC skipped=disabled/);
    assert.match(disabled, /NATURAL_PAUSE ms=10[\s\S]*RELAUNCH_SKIPPED_MISSING_BIN/);
    assert.doesNotMatch(await run(true, true), /NATURAL_PAUSE/);
    const enabled = await run(true);
    assert.match(enabled, /ONBOARDING_SYNC updated=1 reason=UPDATED/);
    assert.deepEqual(JSON.parse(readFileSync(storage, 'utf8')), {
      'agy.onboarding.lastLoginUsername': 'target@example.com', 'agy.onboarding.lastLoginIsGcpTos': 'false',
      zoomLevel: 2,
    });
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('tokenless inactive usage is local and live status takes precedence over a stale credential', async (t) => {
  const { env, paths } = makeSandbox(t);
  const active = savedAccount(paths, 'live@example.com');
  const backup = savedAccount(paths, 'old@example.com');
  const rpc = t.mock.fn(async (_env, method) => method === 'GetUserStatus'
    ? { userStatus: { email: 'live@example.com' } } : quotaSummary(0.73));
  const post = await startQuotaSidecar(t, env, { callLsRpc: rpc });
  const usage = id => post('/api/accounts/usage', { id, forceRefresh: true });
  assert.equal((await usage(backup.id)).source, 'none');
  assert.equal(rpc.mock.callCount(), 0);
  writeFileSync(paths.tokenPath, makeSampleToken('old@example.com'));
  const state = await post('/api/state');
  assert.equal(state.accounts.find(a => a.isActive).id, active.id);
  rpc.mock.resetCalls();
  assert.equal((await usage(backup.id)).source, 'none');
  assert.equal(rpc.mock.callCount(), 0);
  assert.equal((await usage(active.id)).source, 'live');
  assert.deepEqual(Object.keys(loadQuotaSnapshots(paths).accounts), [active.id]);
});

test('guard rows stay flush-left and enforce parent-child UI and quota threshold linkages', async (t) => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

  // 1. Every .guard-row is flat and flush-left: zero left-indent CSS overrides and zero '↳' markers
  assert.doesNotMatch(html, /↳/);
  assert.doesNotMatch(js, /↳/);
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/(?:\.guard-row|#guard-[\w-]+-row)\b/.test(selector)) {
      assert.doesNotMatch(
        body,
        /\b(?:padding-left|padding-inline-start|margin-left|margin-inline-start)\s*:/i,
        `Unexpected left indent in selector: ${selector.trim()}`
      );
    }
  }
  const guardForm = html.match(/<div id="guard-settings-form" class="guard-list">([\s\S]*?)\n            <\/div>\s*\n          <\/div>\s*\n        <\/details>/)?.[1];
  assert.ok(guardForm);
  assert.equal((guardForm.match(/<div(?:\s+id="[^"]+")?\s+class="guard-row(?=["\s])/g) || []).length, 13);

  // 2. Backend + UI parent-child linkages
  const { env, paths } = makeSandbox(t);
  savedAccount(paths, 'active@example.com');
  writeFileSync(paths.tokenPath, makeSampleToken('active@example.com'));

  const srv = await createApp({
    sidecarSdk: createTestSidecarSdk(),
    env,
    uiToken: 'linkage-ui-token',
    watchTriggers: false,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 1536 }),
    callLsRpc: async (_env, method) => method === 'GetUserStatus'
      ? { userStatus: { email: 'active@example.com', tierName: 'Google AI Pro' } }
      : quotaSummary(0.11),
  });
  t.after(() => srv.close());

  const elements = new Map();
  const docEvents = new Map();
  const makeElement = (initialClasses = []) => {
    const classes = new Set(initialClasses);
    const attrs = new Map();
    return {
      dataset: {},
      children: [],
      value: '10',
      disabled: true,
      textContent: '',
      options: [{ value: '10' }, { value: '20' }, { value: '4096' }],
      get parentElement() {
        return makeElement();
      },
      classList: {
        toggle(cls, force) {
          const add = force === undefined ? !classes.has(cls) : Boolean(force);
          if (add) classes.add(cls);
          else classes.delete(cls);
          return add;
        },
        contains(cls) {
          return classes.has(cls);
        },
        add(cls) {
          classes.add(cls);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      hasChildNodes: () => false,
      appendChild() {},
      append() {},
      insertBefore() {},
      remove() {},
      replaceChildren() {},
      querySelector: (sel) => (sel.startsWith('[data-saved-') || sel.includes(':popover-open') ? null : makeElement()),
      querySelectorAll: () => [],
      addEventListener(type, handler) {
        this[type] = handler;
      },
    };
  };

  for (const id of ['guard-dynamic-threshold-row', 'guard-auto-resume-row']) {
    elements.set(id, makeElement(['guard-row-disabled']));
  }

  runInNewContext(js, {
    HTMLButtonElement: { prototype: { interestForElement: true } },
    window: {
      addEventListener() {},
      sidecar: {
        fetch: async (path, init = {}) => srv.app.dispatch(new Request('http://127.0.0.1' + path, {
          method: init.method || 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'linkage-ui-token' },
          body: init.body || '{}',
        })),
      },
    },
    navigator: { language: 'zh-CN' },
    document: {
      documentElement: makeElement(),
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
      },
      addEventListener(type, handler) {
        docEvents.set(type, handler);
      },
      createElement: () => makeElement(),
      createElementNS: () => makeElement(),
      createDocumentFragment: () => makeElement(),
      createTextNode: () => makeElement(),
      querySelectorAll: () => [],
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }, { contextCodeGeneration: { strings: false, wasm: false } });

  docEvents.get('DOMContentLoaded')();
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  // Initial state: alertEnabled=true, inPlaceSwitchAvailable=false (dormant rows hidden), autoSwitchEnabled=false, dynamicThresholdEnabled=true (saved)
  assert.equal(elements.get('guard-threshold-label').textContent, '低额度提醒阈值');
  assert.equal(elements.get('guard-threshold-row').classList.contains('guard-row-disabled'), false);
  assert.equal(elements.get('guard-threshold').disabled, false);
  assert.equal(elements.get('guard-in-place-switch-row').classList.contains('hidden'), true);
  assert.equal(elements.get('guard-memory-max-row').classList.contains('hidden'), true);
  assert.equal(elements.get('guard-dynamic-threshold-row').classList.contains('guard-row-disabled'), true);
  assert.equal(elements.get('guard-dynamic-threshold').disabled, true);
  assert.equal(elements.get('guard-dynamic-threshold').getAttribute('aria-checked'), 'false');

  // With autoSwitchEnabled=false, refreshQuotaAlert uses exact thresholdPercent=10 (no floating soft split at 11%)
  const exactAlert = await srv.refreshQuotaAlert({ forceRefresh: true });
  assert.equal(exactAlert.level, 'ok');
  assert.equal(exactAlert.softThresholdPercent, 10);
  assert.equal(exactAlert.hardFloorPercent, 10);

  // Clicking disabled dynamic-threshold switch while autoSwitchEnabled=false does nothing
  await elements.get('guard-dynamic-threshold').click();
  assert.equal(existsSync(paths.settingsPath), false);

  // Turning alertEnabled=false dims #guard-threshold-row and disables #guard-threshold
  await elements.get('guard-alert-enabled').click();
  assert.equal(elements.get('guard-threshold-row').classList.contains('guard-row-disabled'), true);
  assert.equal(elements.get('guard-threshold').disabled, true);

  // Turning alertEnabled back to true restores #guard-threshold-row
  await elements.get('guard-alert-enabled').click();
  assert.equal(elements.get('guard-threshold-row').classList.contains('guard-row-disabled'), false);
  assert.equal(elements.get('guard-threshold').disabled, false);

  // Turning autoSwitchEnabled=true immediately lights up #guard-dynamic-threshold (true) and activates floating thresholds
  await elements.get('guard-auto-switch').click();
  assert.equal(elements.get('guard-dynamic-threshold-row').classList.contains('guard-row-disabled'), false);
  assert.equal(elements.get('guard-dynamic-threshold').disabled, false);
  assert.equal(elements.get('guard-dynamic-threshold').getAttribute('aria-checked'), 'true');
  assert.equal(JSON.parse(readFileSync(paths.settingsPath, 'utf8')).dynamicThresholdEnabled, true);
  const dynamicAlert = readQuotaAlertSnapshot(paths);
  assert.ok(dynamicAlert.softThresholdPercent > dynamicAlert.hardFloorPercent);

  // Turning autoSwitchEnabled=false dims #guard-dynamic-threshold visually while preserving dynamicThresholdEnabled=true on disk
  await elements.get('guard-auto-switch').click();
  assert.equal(elements.get('guard-dynamic-threshold-row').classList.contains('guard-row-disabled'), true);
  assert.equal(elements.get('guard-dynamic-threshold').disabled, true);
  assert.equal(elements.get('guard-dynamic-threshold').getAttribute('aria-checked'), 'false');
  assert.equal(JSON.parse(readFileSync(paths.settingsPath, 'utf8')).dynamicThresholdEnabled, true);
  const revertedAlert = readQuotaAlertSnapshot(paths);
  assert.equal(revertedAlert.softThresholdPercent, 10);
  assert.equal(revertedAlert.hardFloorPercent, 10);
});


test('async token reads await custom keyrings, check both slots, and never cache mock or file values', async (t) => {
  const { paths } = makeSandbox(t);
  paths.useTokenKeyring = true;
  const seen = [];
  let value = makeSampleToken('async@example.com');
  const opts = {
    runtime: 'darwin',
    keyringBackend: {
      async read(user) {
        seen.push(user);
        if (user === KEYRING_USER) throw new Error('unavailable');
        return value;
      },
    },
  };
  assert.equal((await readActiveTokenAsync(paths, {}, opts)).email, 'async@example.com');
  assert.deepEqual(seen, [KEYRING_USER, KEYRING_USER_UNIFIED]);
  value = '测'.repeat(MAX_CREDENTIAL_BYTES / 2);
  assert.equal((await readActiveTokenRawAsync(paths, {}, opts)).oversize, true);
  value = '';
  for (const email of ['first@example.com', 'second@example.com']) {
    writeFileSync(paths.tokenPath, makeSampleToken(email));
    assert.equal((await readActiveTokenAsync(paths, {}, opts)).email, email);
  }
  opts.keyringBackend = { read: () => makeSampleToken('sync@example.com') };
  assert.deepEqual(await readActiveTokenAsync(paths, {}, opts), readActiveToken(paths, {}, opts));
});

test('secret-tool reads share a five-second cache across async and sync calls and invalidate on mutation', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { root, paths } = makeSandbox(t);
  paths.useTokenKeyring = true;
  clearActiveTokenCache();
  t.after(clearActiveTokenCache);
  const env = { PATH: root, DBUS_SESSION_BUS_ADDRESS: 'test', VALUE: 'first' };
  const opts = { runtime: 'linux' };
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  writeFileSync(join(root, 'secret-tool'), '#!/bin/sh\n[ "$1" = lookup ] && echo "$VALUE"\n', { mode: 0o700 });
  const read = () => readActiveTokenRaw(paths, env, opts).raw;
  const readAsync = async () => (await readActiveTokenRawAsync(paths, env, opts)).raw;
  const pending = readAsync();
  assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(resolve, 'pending'))]), 'pending');
  assert.equal(await pending, 'first');
  env.VALUE = 'second';
  now += 4999;
  assert.equal(read(), 'first');
  assert.equal((await readActiveTokenRawAsync(paths, env, { ...opts, bypassCache: true })).raw, 'second');
  assert.equal(readActiveTokenRaw(paths, env, { ...opts, keyringBackend: { read: () => 'mock' } }).raw, 'mock');
  now++;
  assert.equal(read(), 'second');
  env.VALUE = 'third';
  assert.equal(await readAsync(), 'second');
  writeActiveTokenRaw(paths, '{}', env, { ...opts, keyringBackend: { write() {} } });
  assert.equal(await readAsync(), 'third');
  env.VALUE = 'fourth';
  removeActiveTokenRaw(paths, env, { ...opts, keyringBackend: { remove: () => true } });
  assert.equal(read(), 'fourth');
  clearActiveTokenCache();
  const stale = readAsync();
  clearActiveTokenCache();
  env.VALUE = 'fifth';
  assert.equal(await stale, 'fourth');
  assert.equal(read(), 'fifth');
});

test('keyring cleanup reports absent and failed on both file fallback and removal', (t) => {
  const { paths } = makeSandbox(t);
  paths.useTokenKeyring = true;
  for (const runtime of ['darwin', 'linux']) {
    const env = { DBUS_SESSION_BUS_ADDRESS: 'test' };
    for (const state of ['absent', 'failed']) {
      const keyringBackend = {
        write() { throw new Error('write failed'); },
        remove() {
          if (state === 'failed') throw new Error('remove failed');
          return false;
        },
      };
      const opts = { runtime, keyringBackend };
      assert.deepEqual(writeActiveTokenRaw(paths, '{}', env, opts), {
        target: 'file', keyringCleared: false, keyringState: state, slot: 'legacy',
      });
      assert.deepEqual(removeActiveTokenRaw(paths, env, opts), {
        keyringRemoved: false, keyringState: state, fileRemoved: true,
      });
    }
  }
});

test('a successful keyring write still reports failure to clear the inactive slot', (t) => {
  const { paths } = makeSandbox(t);
  paths.useTokenKeyring = true;
  const keyringBackend = {
    supportsSlots: true,
    write() {},
    remove() { throw new Error('locked'); },
  };
  const result = writeActiveTokenRaw(paths, '{}', {}, { runtime: 'darwin', keyringBackend });
  assert.equal(result.target, 'keyring');
  assert.equal(result.keyringState, 'failed');
  assert.equal(existsSync(paths.tokenPath), false);
});

test('settings updates reuse one status RPC and vault read for tier sync, quota and state', async (t) => {
  const { env, paths } = makeSandbox(t);
  const email = 'current@example.com';
  const active = savedAccount(paths, email);
  const getUserStatus = t.mock.fn(async () => ({ email, tierName: 'Pro', lsConnected: true }));
  const callLsRpc = t.mock.fn(async () => quotaSummary(0.08));
  const post = await startQuotaSidecar(t, env, { getUserStatus, callLsRpc, watchTriggers: false });
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    const state = await post('/api/settings/update', { thresholdPercent: 20, revealEmails: true });
    assert.equal(getUserStatus.mock.callCount(), 1);
    assert.deepEqual(callLsRpc.mock.calls.map(c => c.arguments[2]), [
      { timeoutMs: 2500, body: {} },
      { timeoutMs: 5000, body: { forceRefresh: true } },
    ]);
    assert.equal(reads.mock.calls.filter(call => call.arguments[0] === paths.vaultPath).length, 1);
    assert.equal(state.quotaAlert.activeAccountId, active.id);
    assert.equal(state.accounts[0].email, email);
    assert.equal(state.accounts[0].tierName, 'Pro');
    assert.doesNotMatch(JSON.stringify(state.quotaAlert), /current@example\.com/);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(loadVault(paths).accounts[0].tierName, 'Pro');
});
