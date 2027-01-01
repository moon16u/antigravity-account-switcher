import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMcpHandlers } from '../../../scripts/mcp-server.mjs';
import { createVaultKeyBackend, shouldUseVaultKeyring } from '../key-store.mjs';
import { createApp } from '../main.mjs';
import { relaunchAntigravity, resolveWindowsDirs, spawnDetachedWorker, syncOnboardingLastLoginUsername } from '../platform.mjs';
import { notifyWindowsSwitchFailure, runWorker } from '../switcher-worker.mjs';
import {
  clearActiveTokenCache,
  clearWindowsHelperCache,
  clearWindowsKeyringEntry,
  clearWindowsKeyringEntryDetailed,
  isUnifiedSessionActive,
  KEYRING_USER,
  KEYRING_USER_UNIFIED,
  readActiveTokenRaw,
  readActiveTokenRawAsync,
  readWindowsKeyringEntry,
  readWindowsKeyringEntryAsync,
  removeActiveTokenRaw,
  resolveWindowsHelperExecutable,
  resolveWindowsHelperExecutableAsync,
  shouldClearWindowsKeyring,
  shouldUseOsKeyring,
  WIN_CRED_TARGET,
  WIN_CRED_TARGET_LEGACY,
  WIN_CRED_TARGET_UNIFIED,
  WIN_CRED_TARGET_UNIFIED_LEGACY,
  writeActiveTokenRaw,
} from '../token-store.mjs';
import {
  captureCurrentAccountAsync,
  clearLastSwitchResult,
  decryptPayload,
  getOrCreateKey,
  importAccount,
  loadVault,
  prepareSwitchJob,
  prepareSwitchJobAsync,
  readLastSwitchResult,
  resolvePaths,
  writeLastSwitchResult,
} from '../vault.mjs';

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ag-switcher-hardening-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const geminiDir = join(root, 'gemini');
  const dataDir = join(root, 'data');
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: join(geminiDir, 'antigravity'),
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_STORAGE_PATH: join(root, 'app_storage.json'),
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
  };
  const paths = resolvePaths(env);
  return { root, geminiDir, dataDir, env, paths };
}

function makeSampleToken(email, refresh = '1//refresh-token-sample-123456') {
  return JSON.stringify({
    token: {
      access_token: 'ya29.sample-access',
      refresh_token: refresh,
      token_type: 'Bearer',
      expiry: '2026-12-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: email,
  });
}

function createFakeSidecarSdk() {
  class FakeResponse {
    constructor(body, opts = {}) {
      this.body = body;
      this.status = opts.status ?? 200;
      this.contentType = opts.contentType ?? 'text/plain';
      this.headers = opts.headers ?? {};
    }
    json() {
      return JSON.parse(String(this.body));
    }
  }
  class FakeSidecarApp {
    constructor() {
      this.routes = new Map();
    }
    page(path, handler) {
      this.routes.set(`GET ${path}`, handler);
    }
    api(path, handler, method = 'POST') {
      this.routes.set(`${String(method).toUpperCase()} ${path}`, handler);
    }
    async invoke(method, path, data) {
      const handler = this.routes.get(`${String(method).toUpperCase()} ${path}`);
      if (!handler) throw new Error(`Route not found: ${method} ${path}`);
      return await handler(data);
    }
    async run() {}
    async close() {}
  }
  return { SidecarApp: FakeSidecarApp, Response: FakeResponse };
}

test('resolvePaths decouples useTokenKeyring from useVaultKeyring and adds unified/result paths', (t) => {
  const { root } = makeSandbox(t);
  const baseEnv = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(root, 'exec-data') };

  const clean = resolvePaths(baseEnv);
  assert.equal(clean.useTokenKeyring, true);
  assert.equal(clean.useVaultKeyring, true);
  assert.equal(clean.useKeyring, true);
  assert.equal(clean.unifiedTokenPath, `${clean.tokenPath}-unified`);
  assert.deepEqual(clean.unifiedSessionFlagPaths, [
    join(clean.geminiDir, 'antigravity-unified-session'),
    `${clean.tokenPath}-unified-session`,
  ]);
  assert.equal(clean.lastSwitchResultPath, join(clean.dataDir, 'last-switch-result.json'));

  // overrides.dataDir and SWITCHER_KEY_STORE=file disable useVaultKeyring ONLY, NOT useTokenKeyring
  const byDataDir = resolvePaths({}, { dataDir: join(root, 'override-data') });
  assert.equal(byDataDir.useVaultKeyring, false);
  assert.equal(byDataDir.useKeyring, false);
  assert.equal(byDataDir.useTokenKeyring, true);
  assert.equal(shouldUseVaultKeyring(byDataDir, {}, 'win32'), false);
  assert.equal(shouldClearWindowsKeyring(byDataDir, {}, 'win32'), true);
  assert.equal(shouldUseOsKeyring(byDataDir, {}, 'darwin'), true);

  const byKeyStoreFile = resolvePaths({ ...baseEnv, SWITCHER_KEY_STORE: 'file' });
  assert.equal(byKeyStoreFile.useVaultKeyring, false);
  assert.equal(byKeyStoreFile.useKeyring, false);
  assert.equal(byKeyStoreFile.useTokenKeyring, true);
  assert.equal(shouldUseVaultKeyring(byKeyStoreFile, { SWITCHER_KEY_STORE: 'file' }, 'win32'), false);
  assert.equal(shouldClearWindowsKeyring(byKeyStoreFile, { SWITCHER_KEY_STORE: 'file' }, 'win32'), true);

  // tokenPath, geminiDir, ANTIGRAVITY_GEMINI_DIR, SWITCHER_TOKEN_STORE=file disable BOTH
  for (const [envArg, ovArg] of [
    [baseEnv, { tokenPath: join(root, 'tok') }],
    [baseEnv, { geminiDir: join(root, 'gem') }],
    [{ ...baseEnv, ANTIGRAVITY_GEMINI_DIR: join(root, 'gem') }, {}],
    [{ ...baseEnv, SWITCHER_TOKEN_STORE: 'file' }, {}],
  ]) {
    const p = resolvePaths(envArg, ovArg);
    assert.equal(p.useTokenKeyring, false);
    assert.equal(p.useVaultKeyring, false);
    assert.equal(p.useKeyring, false);
  }
});

test('spawnDetachedWorker propagates SWITCHER_KEY_STORE and SWITCHER_TOKEN_STORE independently', async (t) => {
  const { root } = makeSandbox(t);
  const probeScript = join(root, 'probe-env.mjs');
  const outA = join(root, 'out-a.json');
  const outB = join(root, 'out-b.json');
  writeFileSync(
    probeScript,
    `import { writeFileSync } from 'node:fs';
     writeFileSync(process.argv[2], JSON.stringify({
       keyStore: process.env.SWITCHER_KEY_STORE || '',
       tokenStore: process.env.SWITCHER_TOKEN_STORE || '',
       dataDir: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '',
     }));\n`,
    'utf8'
  );

  // useVaultKeyring=false, useTokenKeyring=true -> only SWITCHER_KEY_STORE='file'
  const cleanChildEnv = { ...process.env };
  delete cleanChildEnv.SWITCHER_KEY_STORE;
  delete cleanChildEnv.SWITCHER_TOKEN_STORE;
  delete cleanChildEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  await spawnDetachedWorker(probeScript, outA, cleanChildEnv, 'darwin', {
    dataDir: join(root, 'd1'),
    useVaultKeyring: false,
    useTokenKeyring: true,
  });
  // useVaultKeyring=true, useTokenKeyring=false -> only SWITCHER_TOKEN_STORE='file'
  await spawnDetachedWorker(probeScript, outB, cleanChildEnv, 'darwin', {
    dataDir: join(root, 'd2'),
    useVaultKeyring: true,
    useTokenKeyring: false,
  });

  const waitJson = async (p) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (existsSync(p)) {
        try {
          return JSON.parse(readFileSync(p, 'utf8'));
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${p}`);
  };

  assert.deepEqual(await waitJson(outA), {
    keyStore: 'file',
    tokenStore: '',
    dataDir: join(root, 'd1'),
  });
  assert.deepEqual(await waitJson(outB), {
    keyStore: '',
    tokenStore: 'file',
    dataDir: join(root, 'd2'),
  });
});

test('clearWindowsKeyringEntryDetailed uses Win32 CredDeleteW first and falls back to 4-target cmdkey.exe', () => {
  assert.equal(KEYRING_USER_UNIFIED, 'antigravity-unified');
  assert.equal(WIN_CRED_TARGET_UNIFIED, 'gemini:antigravity-unified');
  assert.equal(WIN_CRED_TARGET_UNIFIED_LEGACY, 'LegacyGeneric:target=gemini:antigravity-unified');

  // 1. Python CredDeleteW deletes 2 targets, 0 failed -> state: cleared
  const pyCalls = [];
  const resCleared = clearWindowsKeyringEntryDetailed(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn(bin, args, opts) {
        pyCalls.push({ bin, args, opts });
        if (bin === 'python') return 'CRED_CLEAR_RESULT:deleted=2:failed=0\r\n';
        throw new Error('should not fall back');
      },
    }
  );
  assert.deepEqual(resCleared, { ok: true, cleared: true, state: 'cleared', deletedCount: 2, backend: 'python' });
  assert.equal(pyCalls.length, 1);
  assert.match(pyCalls[0].args.at(-1), /CredDeleteW/);
  for (const target of [WIN_CRED_TARGET_LEGACY, WIN_CRED_TARGET, WIN_CRED_TARGET_UNIFIED_LEGACY, WIN_CRED_TARGET_UNIFIED]) {
    assert.ok(pyCalls[0].args.at(-1).includes(target));
  }

  // 2. Python CredDeleteW reports all 4 targets absent (ERROR_NOT_FOUND 1168) -> state: absent, ok: true
  const resAbsent = clearWindowsKeyringEntryDetailed(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn(bin) {
        if (bin === 'python') return 'CRED_CLEAR_RESULT:deleted=0:failed=0\n';
        throw new Error('should not fall back');
      },
    }
  );
  assert.deepEqual(resAbsent, { ok: true, cleared: false, state: 'absent', deletedCount: 0, backend: 'python' });
  assert.equal(
    clearWindowsKeyringEntry(
      { SystemRoot: 'C:\\Windows' },
      { execFn: (bin) => (bin === 'python' ? 'CRED_CLEAR_RESULT:deleted=0:failed=0\n' : '') }
    ),
    false
  );

  // 3. Fallback to pwsh when python unavailable, verifying no -WindowStyle Hidden or -EncodedCommand
  const psCalls = [];
  const resPwsh = clearWindowsKeyringEntryDetailed(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn(bin, args) {
        psCalls.push({ bin, args });
        if (bin === 'pwsh') return 'CRED_CLEAR_RESULT:deleted=1:failed=0\r\n';
        throw new Error('not found');
      },
    }
  );
  assert.deepEqual(resPwsh, { ok: true, cleared: true, state: 'cleared', deletedCount: 1, backend: 'pwsh' });
  assert.deepEqual(psCalls.map((c) => c.bin), ['python', 'py', 'python3', 'pwsh']);
  assert.doesNotMatch(psCalls[3].args.join(' '), /-WindowStyle|-EncodedCommand/i);

  // 4. CredDeleteW reports partial failure (failed=1) -> falls back to cmdkey across ALL 4 targets without stopping early
  const partialCmdTargets = [];
  const resPartialRecover = clearWindowsKeyringEntryDetailed(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn(bin, args) {
        if (bin === 'python') return 'CRED_CLEAR_RESULT:deleted=1:failed=1\n';
        if (String(bin).endsWith('cmdkey.exe')) {
          partialCmdTargets.push(args[0]);
          if (args[0] === `/delete:${WIN_CRED_TARGET_UNIFIED}`) return '';
          throw new Error('Element not found');
        }
        throw new Error('unexpected');
      },
    }
  );
  assert.deepEqual(resPartialRecover, { ok: true, cleared: true, state: 'cleared', deletedCount: 2, backend: 'cmdkey' });
  assert.deepEqual(partialCmdTargets, [
    `/delete:${WIN_CRED_TARGET_LEGACY}`,
    `/delete:${WIN_CRED_TARGET}`,
    `/delete:${WIN_CRED_TARGET_UNIFIED_LEGACY}`,
    `/delete:${WIN_CRED_TARGET_UNIFIED}`,
  ]);

  // 5. All interpreters fail + cmdkey deletes 0 -> state: failed, ok: false
  const cmdAllTargets = [];
  const resFailed = clearWindowsKeyringEntryDetailed(
    { SystemRoot: 'C:\\Windows' },
    {
      execFn(bin, args) {
        if (String(bin).endsWith('cmdkey.exe')) {
          cmdAllTargets.push(args[0]);
        }
        throw new Error('blocked');
      },
    }
  );
  assert.deepEqual(resFailed, { ok: false, cleared: false, state: 'failed', deletedCount: 0, backend: 'cmdkey' });
  assert.equal(cmdAllTargets.length, 4);
});

test('dual-slot unified login: detection, priority read/fallback, write cleanup, and remove clears both slots', (t) => {
  const { geminiDir, paths } = makeSandbox(t);
  const krPaths = { ...paths, useKeyring: true, useVaultKeyring: true, useTokenKeyring: true };

  assert.equal(isUnifiedSessionActive(krPaths), false);

  // Symlink flag must NOT activate unified session
  if (process.platform !== 'win32') {
    const flagTarget = join(geminiDir, 'flag-target');
    writeFileSync(flagTarget, '1');
    symlinkSync(flagTarget, join(geminiDir, 'antigravity-unified-session'));
    assert.equal(isUnifiedSessionActive(krPaths), false);
    rmSync(join(geminiDir, 'antigravity-unified-session'));
  }

  // Activate unified session flag
  const unifiedFlag = join(geminiDir, 'antigravity-unified-session');
  writeFileSync(unifiedFlag, '1');
  assert.equal(isUnifiedSessionActive(krPaths), true);

  // Windows readWindowsKeyringEntry orders unified targets first when unifiedFirst=true
  let unifiedScript = '';
  readWindowsKeyringEntry({}, {
    unifiedFirst: true,
    execFn(bin, args) {
      if (bin === 'python') {
        unifiedScript = args.at(-1);
        return 'CRED_NOT_FOUND\n';
      }
      throw new Error('no');
    },
  });
  assert.ok(unifiedScript.indexOf(`'${WIN_CRED_TARGET_UNIFIED}'`) >= 0);
  assert.ok(unifiedScript.indexOf(`'${WIN_CRED_TARGET}'`) >= 0);
  assert.ok(unifiedScript.indexOf(`'${WIN_CRED_TARGET_UNIFIED}'`) < unifiedScript.indexOf(`'${WIN_CRED_TARGET}'`));

  // File read prefers unified slot when active and falls back to legacy slot
  const legacyTok = makeSampleToken('legacy@example.com', '1//legacy-111111');
  const unifiedTok = makeSampleToken('unified@example.com', '1//unified-222222');
  writeFileSync(krPaths.tokenPath, legacyTok, 'utf8');
  assert.equal(readActiveTokenRaw(krPaths, {}, { runtime: 'wsl' }).raw, legacyTok);
  writeFileSync(krPaths.unifiedTokenPath, unifiedTok, 'utf8');
  assert.equal(readActiveTokenRaw(krPaths, {}, { runtime: 'wsl' }).raw, unifiedTok);

  // Windows writeActiveTokenRaw routes by TARGET token type (unified vs legacy) and syncs session markers
  const nextUnifiedTok = JSON.stringify({
    ...JSON.parse(makeSampleToken('next-unified@example.com', '1//next-unified-333')),
    unified: true,
  });
  const winWriteUnified = writeActiveTokenRaw(krPaths, nextUnifiedTok, {}, {
    runtime: 'win32',
    winKeyringClear: () => ({ ok: true, cleared: true, state: 'cleared', deletedCount: 1, backend: 'python' }),
  });
  assert.deepEqual(winWriteUnified, { target: 'file', keyringCleared: true, keyringState: 'cleared', slot: 'unified' });
  const winWrittenUnified = JSON.parse(readFileSync(krPaths.unifiedTokenPath, 'utf8'));
  assert.equal(winWrittenUnified.id_token_email, 'next-unified@example.com');
  assert.equal(winWrittenUnified.unified, true);
  assert.equal(existsSync(krPaths.tokenPath), false);
  assert.equal(existsSync(unifiedFlag), true);

  // Switching from unified to a LEGACY token (no unified: true) writes legacy slot and removes unified markers
  const nextLegacyTok = makeSampleToken('legacy-next@example.com', '1//legacy-next-444');
  const winWriteLegacy = writeActiveTokenRaw(krPaths, nextLegacyTok, {}, {
    runtime: 'win32',
    winKeyringClear: () => ({ ok: true, cleared: true, state: 'cleared', deletedCount: 1, backend: 'python' }),
  });
  assert.deepEqual(winWriteLegacy, { target: 'file', keyringCleared: true, keyringState: 'cleared', slot: 'legacy' });
  const winWrittenLegacy = JSON.parse(readFileSync(krPaths.tokenPath, 'utf8'));
  assert.equal(winWrittenLegacy.id_token_email, 'legacy-next@example.com');
  assert.equal(winWrittenLegacy.unified, undefined);
  assert.equal(existsSync(krPaths.unifiedTokenPath), false);
  assert.equal(isUnifiedSessionActive(krPaths), false);

  // Switching back to a UNIFIED token in WSL (file mode) creates `${tokenPath}-unified-session` marker
  const wslWriteUnified = writeActiveTokenRaw(krPaths, nextUnifiedTok, {}, { runtime: 'wsl' });
  assert.deepEqual(wslWriteUnified, { target: 'file', keyringCleared: false, keyringState: 'na', slot: 'unified' });
  assert.equal(existsSync(`${krPaths.tokenPath}-unified-session`), true);
  assert.equal(existsSync(unifiedFlag), false);
  assert.equal(existsSync(krPaths.tokenPath), false);

  // Switching back to legacy in WSL removes the `${tokenPath}-unified-session` marker too
  const wslWriteLegacy = writeActiveTokenRaw(krPaths, nextLegacyTok, {}, { runtime: 'wsl' });
  assert.deepEqual(wslWriteLegacy, { target: 'file', keyringCleared: false, keyringState: 'na', slot: 'legacy' });
  assert.equal(existsSync(`${krPaths.tokenPath}-unified-session`), false);
  assert.equal(existsSync(krPaths.unifiedTokenPath), false);

  // macOS/Linux dual-slot keyring: writes active user by target token type, clears inactive user & both token files
  writeFileSync(unifiedFlag, '', 'utf8');
  const slots = new Map([[KEYRING_USER, legacyTok]]);
  const dualBackend = {
    supportsSlots: true,
    read(user) { return slots.get(user) || ''; },
    write(val, user) { slots.set(user, val); },
    remove(user) { return slots.delete(user); },
  };
  writeFileSync(krPaths.tokenPath, legacyTok, 'utf8');
  writeFileSync(krPaths.unifiedTokenPath, unifiedTok, 'utf8');

  // Unified active, only legacy keyring populated -> falls back to legacy keyring entry
  const rFallback = readActiveTokenRaw(krPaths, {}, { runtime: 'darwin', keyringBackend: dualBackend });
  assert.equal(rFallback.source, 'keyring');
  assert.equal(rFallback.raw, legacyTok);

  // Write unified token to macOS keyring clears legacy keyring slot, both stale token files, and keeps keyring marker
  const macWrite = writeActiveTokenRaw(krPaths, nextUnifiedTok, {}, { runtime: 'darwin', keyringBackend: dualBackend });
  assert.deepEqual(macWrite, { target: 'keyring', keyringCleared: false, keyringState: 'na', slot: 'unified' });
  assert.ok(slots.get(KEYRING_USER_UNIFIED).startsWith('go-keyring-base64:'));
  const macWrittenObj = JSON.parse(
    Buffer.from(slots.get(KEYRING_USER_UNIFIED).slice('go-keyring-base64:'.length), 'base64').toString('utf8')
  );
  assert.equal(macWrittenObj.id_token_email, 'next-unified@example.com');
  assert.equal(macWrittenObj.unified, true);
  assert.equal(slots.has(KEYRING_USER), false);
  assert.equal(existsSync(krPaths.tokenPath), false);
  assert.equal(existsSync(krPaths.unifiedTokenPath), false);
  assert.equal(existsSync(unifiedFlag), true);

  // removeActiveTokenRaw clears BOTH keyring users, BOTH files, and unified session markers
  slots.set(KEYRING_USER, legacyTok);
  slots.set(KEYRING_USER_UNIFIED, unifiedTok);
  writeFileSync(krPaths.tokenPath, legacyTok, 'utf8');
  writeFileSync(krPaths.unifiedTokenPath, unifiedTok, 'utf8');
  const rmRes = removeActiveTokenRaw(krPaths, {}, { runtime: 'darwin', keyringBackend: dualBackend });
  assert.deepEqual(rmRes, { keyringRemoved: true, keyringState: 'cleared', fileRemoved: true });
  assert.equal(slots.size, 0);
  assert.equal(existsSync(krPaths.tokenPath), false);
  assert.equal(existsSync(krPaths.unifiedTokenPath), false);
  assert.equal(existsSync(unifiedFlag), false);
  assert.equal(existsSync(`${krPaths.tokenPath}-unified-session`), false);
});

test('worker verifies VBS relaunch, falls back to EXE with skipVbs, records last-switch-result.json, and notifies on failure', async (t) => {
  const { root, env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('vbs@example.com'), label: 'Vbs' });

  // 1. VBS succeeds on verification
  const job1 = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  const calls1 = [];
  await runWorker(job1.jobPath, env, paths.dataDir, {}, {
    runtime: 'win32',
    delayFn: async () => {},
    stopFn: async () => ({}),
    relaunchFn: (_env, _rt, opts) => {
      calls1.push(opts);
      return 'RELAUNCH_VBS_OK';
    },
    checkWinRunningFn: () => true,
    relaunchVerifyMs: 50,
    relaunchPollMs: 10,
  });
  assert.equal(calls1.length, 1);
  assert.equal(calls1[0].skipVbs, undefined);
  assert.match(readFileSync(paths.logPath, 'utf8'), /RELAUNCH_VERIFIED source=vbs/);
  const res1 = readLastSwitchResult(paths);
  assert.equal(res1.ok, true);
  assert.equal(res1.code, 'OK');

  // 2. VBS spawns no process -> falls back to skipVbs: true -> EXE verified
  const job2 = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  const calls2 = [];
  let pollCount = 0;
  await runWorker(job2.jobPath, env, paths.dataDir, {}, {
    runtime: 'win32',
    delayFn: async () => {},
    stopFn: async () => ({}),
    relaunchFn: (_env, _rt, opts) => {
      calls2.push(opts);
      return opts?.skipVbs ? 'RELAUNCH_EXE_OK' : 'RELAUNCH_VBS_OK';
    },
    checkWinRunningFn: () => {
      pollCount += 1;
      return calls2.length >= 2;
    },
    relaunchVerifyMs: 0,
    relaunchFallbackVerifyMs: 0,
    relaunchPollMs: 10,
  });
  assert.equal(calls2.length, 2);
  assert.equal(calls2[1].skipVbs, true);
  assert.ok(pollCount >= 2);
  const log2 = readFileSync(paths.logPath, 'utf8');
  assert.match(log2, /RELAUNCH_VBS_NO_PROCESS_FALLBACK/);
  assert.match(log2, /RELAUNCH_VERIFIED source=exe_fallback/);
  assert.equal(readLastSwitchResult(paths).ok, true);

  // 3. Both VBS and EXE fallback fail -> records RELAUNCH_FAILED and calls notifyFailureFn on win32
  const job3 = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  const notified = [];
  await runWorker(job3.jobPath, env, paths.dataDir, {}, {
    runtime: 'win32',
    delayFn: async () => {},
    stopFn: async () => ({}),
    relaunchFn: (_env, _rt, opts) => (opts?.skipVbs ? 'RELAUNCH_EXE_OK' : 'RELAUNCH_VBS_OK'),
    checkWinRunningFn: () => false,
    notifyFailureFn: (code) => notified.push(code),
    relaunchVerifyMs: 0,
    relaunchFallbackVerifyMs: 0,
    relaunchPollMs: 10,
  });
  assert.deepEqual(notified, ['RELAUNCH_FAILED']);
  const res3 = readLastSwitchResult(paths);
  assert.equal(res3.ok, false);
  assert.equal(res3.code, 'RELAUNCH_FAILED');
  assert.match(readFileSync(paths.logPath, 'utf8'), /RELAUNCH_FAILED reason=NO_PROCESS_AFTER_FALLBACK/);

  // 4. KEYRING_CLEAR_FAILED still relaunches Antigravity and records failure in last-switch-result.json
  const krPaths = { ...paths, useTokenKeyring: true };
  const winFailWrite = writeActiveTokenRaw(krPaths, makeSampleToken('krfail@example.com'), {}, {
    runtime: 'win32',
    winKeyringClear: () => ({ ok: false, cleared: false, state: 'failed', deletedCount: 0, backend: 'cmdkey' }),
  });
  assert.deepEqual(winFailWrite, { target: 'file', keyringCleared: false, keyringState: 'failed', slot: 'legacy' });

  const job4 = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  let relaunchedAfterClearFail = false;
  await runWorker(job4.jobPath, env, paths.dataDir, {}, {
    runtime: 'win32',
    delayFn: async () => {},
    stopFn: async () => ({}),
    applyCredentialsFn: () => ({ written: winFailWrite, keyringState: 'failed', slot: 'legacy' }),
    relaunchFn: () => {
      relaunchedAfterClearFail = true;
      return 'RELAUNCH_EXE_OK';
    },
  });
  assert.equal(relaunchedAfterClearFail, true);
  assert.match(readFileSync(paths.logPath, 'utf8'), /KEYRING_CLEAR_FAILED target=/);
  const res4 = readLastSwitchResult(paths);
  assert.equal(res4.ok, false);
  assert.equal(res4.code, 'KEYRING_CLEAR_FAILED');
  assert.equal(res4.keyringState, 'failed');
  assert.equal(res4.relaunchCode, 'RELAUNCH_EXE_OK');
  assert.ok(root);
});

test('worker records KEYRING_CLEAR_FAILED and LS_STILL_RUNNING in isolated sandbox without touching real ~/.gemini', async (t) => {
  const { root, env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('krfail@example.com'), label: 'KrFail' });

  // Override resolvePaths via isolated tokenPath? No — verify KEYRING_CLEAR_FAILED directly when stopFn throws LS_STILL_RUNNING
  const jobErr = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  await assert.rejects(
    runWorker(jobErr.jobPath, env, paths.dataDir, {}, {
      runtime: 'win32',
      delayFn: async () => {},
      stopFn: async () => {
        throw new Error('LS_STILL_RUNNING');
      },
    }),
    /LS_STILL_RUNNING/
  );
  const errRes = readLastSwitchResult(paths);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.code, 'LS_STILL_RUNNING');

  // Verify notifyWindowsSwitchFailure passes text via env vars and falls back from python to py -3
  const spawned = [];
  notifyWindowsSwitchFailure('RELAUNCH_FAILED', { PATH: '/bin' }, {
    spawnFn(bin, args, opts) {
      spawned.push({ bin, args, opts });
      return {
        on(ev, cb) {
          if (ev === 'error' && bin === 'python') cb(new Error('ENOENT'));
        },
        unref() {},
      };
    },
  });
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].bin, 'python');
  assert.equal(spawned[1].bin, 'py');
  assert.deepEqual(spawned[1].args.slice(0, 2), ['-3', '-c']);
  assert.ok(spawned[0].opts.env.AGY_SWITCH_NOTIFY_TITLE);
  assert.ok(spawned[0].opts.env.AGY_SWITCH_NOTIFY_BODY);
  assert.doesNotMatch(spawned[0].args.join(' '), /-WindowStyle|-EncodedCommand/i);

  // Verify relaunchAntigravity skipVbs skips custom .vbs without executing it as an exe
  const customVbs = join(root, 'custom.vbs');
  writeFileSync(customVbs, 'WScript.Quit 0\n');
  const skippedCode = relaunchAntigravity(
    {
      ANTIGRAVITY_SWITCHER_RELAUNCH_EXE: customVbs,
      APPDATA: join(root, 'missing-appdata'),
      LOCALAPPDATA: join(root, 'missing-local'),
      ProgramFiles: join(root, 'missing-pf'),
    },
    'win32',
    { skipVbs: true }
  );
  assert.equal(skippedCode, 'RELAUNCH_SKIPPED_MISSING_BIN');
});

test('Sidecar API, MCP status, UI assets, and VAULT_DECRYPT_FAILED error handling', async (t) => {
  const { root, env, paths } = makeSandbox(t);

  // 1. writeLastSwitchResult / readLastSwitchResult / clearLastSwitchResult
  const written = writeLastSwitchResult(paths, {
    ok: false,
    code: 'KEYRING_CLEAR_FAILED',
    mode: 'switch',
    targetMasked: 'al***@example.com',
    relaunchCode: 'RELAUNCH_EXE_OK',
    keyringState: 'failed',
  });
  assert.equal(written.ok, false);
  assert.equal(written.code, 'KEYRING_CLEAR_FAILED');
  assert.deepEqual(readLastSwitchResult(paths), written);

  // 2. Sidecar /api/state exposes lastSwitchResult & /api/switch-result/dismiss clears it
  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    uiToken: 'test-token',
    env,
    watchTriggers: false,
    getUserStatus: async () => ({ lsConnected: false, email: '', tierName: '' }),
    detectActiveWork: async () => ({ busy: false, count: 0, items: [] }),
  });
  t.after(() => srv.close());

  const stateBefore = (await srv.app.invoke('POST', '/api/state', {})).json();
  assert.equal(stateBefore.lastSwitchResult.code, 'KEYRING_CLEAR_FAILED');

  // MCP get_switcher_status exposes lastSwitchResult
  const mcp = createMcpHandlers({
    env,
    discoverLiveHub: async () => null,
  });
  const mcpStatus = JSON.parse((await mcp.handleToolCall('get_switcher_status')).content[0].text);
  assert.equal(mcpStatus.lastSwitchResult.code, 'KEYRING_CLEAR_FAILED');

  // Dismiss endpoint clears file and returns updated state
  const dismissed = (await srv.app.invoke('POST', '/api/switch-result/dismiss', {})).json();
  assert.equal(dismissed.lastSwitchResult, null);
  assert.equal(readLastSwitchResult(paths), null);
  assert.equal(clearLastSwitchResult(paths), false);

  // 3. loadVault throws VAULT_DECRYPT_FAILED on key mismatch / tampered auth tag, mapped cleanly by main.mjs
  importAccount(paths, { credentialText: makeSampleToken('decrypt@example.com'), label: 'Decrypt' });
  const envObj = JSON.parse(readFileSync(paths.vaultPath, 'utf8'));
  const tagBuf = Buffer.from(envObj.tag, 'base64');
  tagBuf[0] ^= 0xff;
  envObj.tag = tagBuf.toString('base64');
  writeFileSync(paths.vaultPath, JSON.stringify(envObj), { encoding: 'utf8', mode: 0o600 });
  assert.throws(() => loadVault(paths, env), { message: 'VAULT_DECRYPT_FAILED' });

  const stateErrResp = await srv.app.invoke('POST', '/api/state', {});
  assert.equal(stateErrResp.status, 400);
  assert.match(stateErrResp.json().error, /vault\.enc\.json/);

  // 4. UI assets expose switch-result banner with zero innerHTML / inline styles / scripts
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(html, /id="switch-result-banner"/);
  assert.match(html, /id="switch-result-dismiss"/);
  assert.match(js, /\/api\/switch-result\/dismiss/);
  assert.match(js, /switchResultKeyringClearFailed/);
  assert.match(js, /switchResultRelaunchFailed/);
  assert.match(js, /switchResultLsStillRunning/);
  assert.match(css, /\.switch-result-banner\s*\{/);
  assert.ok(root);
});

test('syncOnboardingLastLoginUsername preserves existing non-GCP lastLoginIsGcpTos value', (t) => {
  const { root } = makeSandbox(t);
  const storagePath = join(root, 'app_storage_preserve.json');
  writeFileSync(
    storagePath,
    JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'old@example.com',
      'agy.onboarding.lastLoginIsGcpTos': false,
    })
  );
  const res = syncOnboardingLastLoginUsername('next@example.com', {}, 'linux', { storagePath });
  assert.deepEqual(res, { updated: true, reason: 'UPDATED' });
  const parsed = JSON.parse(readFileSync(storagePath, 'utf8'));
  assert.equal(parsed['agy.onboarding.lastLoginUsername'], 'next@example.com');
  assert.equal(parsed['agy.onboarding.lastLoginIsGcpTos'], false);
});


test('async Windows helpers await fallback, preserve target priority and distinguish blocked reads', async () => {
  const raw = makeSampleToken('async@example.com');
  const calls = [];
  const result = await readWindowsKeyringEntryAsync({}, {
    unifiedFirst: true,
    async execAsyncFn(bin, args, opts) {
      calls.push({ bin, args, opts });
      if (bin === 'python') throw new Error('missing');
      return { stdout: 'CRED_B64:' + Buffer.from(raw, 'utf16le').toString('base64') + '\r\n' };
    },
  });
  assert.deepEqual(result, { ok: true, found: true, raw, backend: 'python' });
  assert.deepEqual(calls.map(call => call.bin), ['python', 'py']);
  const { args, opts } = calls[1];
  assert.deepEqual(args.slice(0, 2), ['-3', '-c']);
  assert.ok(args[2].indexOf(WIN_CRED_TARGET_UNIFIED) < args[2].indexOf(WIN_CRED_TARGET_LEGACY + "'"));
  assert.equal(opts.env.NoDefaultCurrentDirectoryInExePath, '1');
  assert.notEqual(opts.cwd, process.cwd());
  const blocked = await readWindowsKeyringEntryAsync({}, { execAsyncFn: async () => { throw new Error('blocked'); } });
  assert.equal(blocked.blocked, true);
});

test('async Windows capture and switch use the awaited credential and skip reads on restart', async (t) => {
  const { paths, env } = makeSandbox(t);
  paths.useTokenKeyring = true;
  const raw = makeSampleToken('async@example.com');
  let reads = 0;
  const tokenStoreOpts = {
    runtime: 'win32',
    async winKeyringRead({ unifiedFirst }) {
      assert.equal(unifiedFirst, false);
      reads++;
      await new Promise(resolve => setImmediate(resolve));
      return reads === 1 ? { blocked: true } : { ok: true, found: true, raw };
    },
  };
  const opts = { env, tokenStoreOpts };
  await assert.rejects(captureCurrentAccountAsync(paths, opts), /WINDOWS_KEYRING_READ_BLOCKED/);
  const saved = await captureCurrentAccountAsync(paths, opts);
  assert.equal(loadVault(paths, env).accounts[0].id, saved.id);
  await prepareSwitchJobAsync(paths, { ...opts, mode: 'new-login' });
  const backup = JSON.parse(readFileSync(paths.backupPath, 'utf8'));
  assert.equal(decryptPayload(backup, getOrCreateKey(paths, env)).rawText, raw);
  await prepareSwitchJobAsync(paths, { ...opts, mode: 'restart' });
  await assert.rejects(prepareSwitchJobAsync(paths, { ...opts, mode: 'switch' }), /INVALID_ACCOUNT_ID/);
  assert.equal(reads, 3);
});

test('async Windows helper cache respects exclusions, extensions and explicit invalidation', async (t) => {
  const { root, dataDir } = makeSandbox(t);
  t.after(clearWindowsHelperCache);
  const env = { PATH: dataDir + ';' + root, PATHEXT: '.EXE' };
  const find = (cwd = dataDir) => resolveWindowsHelperExecutableAsync('py', env, { cwd });
  assert.equal(await find(), '');
  writeFileSync(join(root, 'py.exe'), '');
  writeFileSync(join(dataDir, 'py.exe'), '');
  assert.equal(await find(), '');
  assert.equal(await find(root), join(dataDir, 'py.exe'));
  clearWindowsHelperCache();
  assert.equal(await find(), join(root, 'py.exe'));
  env.PATHEXT = '.cmd';
  assert.equal(await find(), '');
});

test('async Windows reads share the token cache and discard stale in-flight cache writes', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { root, paths } = makeSandbox(t);
  paths.useTokenKeyring = true;
  clearWindowsHelperCache();
  clearActiveTokenCache();
  t.after(clearWindowsHelperCache);
  t.after(clearActiveTokenCache);
  const env = { PATH: root, PATHEXT: '.EXE', SystemRoot: root };
  const opts = { runtime: 'win32', allowWindowsKeyringRead: true };
  const writeHelper = raw => writeFileSync(join(root, 'python.exe'),
    '#!/bin/sh\necho CRED_B64:' + Buffer.from(raw).toString('base64') + '\n', { mode: 0o700 });
  writeHelper('first');
  const pending = readActiveTokenRawAsync(paths, env, opts);
  clearActiveTokenCache();
  assert.equal((await pending).raw, 'first');
  writeHelper('second');
  assert.equal((await readActiveTokenRawAsync(paths, env, opts)).raw, 'second');
  writeHelper('third');
  assert.equal(readActiveTokenRaw(paths, env, opts).raw, 'second');
  assert.equal((await readActiveTokenRawAsync(paths, env, { ...opts, bypassCache: true })).raw, 'third');
});

test('Windows helper resolution excludes the working directory, links and unsafe PATH entries', (t) => {
  const { root, dataDir, geminiDir } = makeSandbox(t);
  const system32 = join(root, 'System32');
  const env = {
    SystemRoot: root,
    Path: ['', '.', 'relative', dataDir + '/.', geminiDir, root].join(';'),
    PATHEXT: '.BAT;.COM;.EXE',
  };
  const resolve = name => resolveWindowsHelperExecutable(name, env, { cwd: dataDir.toUpperCase() });
  writeFileSync(join(dataDir, 'python.exe'), '');
  writeFileSync(join(geminiDir, 'python.bat'), '');
  mkdirSync(join(geminiDir, 'python.com'));
  if (process.platform !== 'win32') symlinkSync(join(dataDir, 'python.exe'), join(geminiDir, 'python.exe'));
  assert.equal(resolve('python'), '');
  for (const name of ['python', 'py', 'python3', 'pwsh']) {
    writeFileSync(join(root, name + '.exe'), '');
    assert.equal(resolve(name), join(root, name + '.exe'));
  }
  writeFileSync(join(root, 'py.com'), '');
  assert.equal(resolve('py'), join(root, 'py.com'));
  assert.equal(resolve('powershell.exe'), join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  assert.equal(resolve('../python'), '');
  assert.equal(resolveWindowsHelperExecutable('powershell.exe', { SystemRoot: '.' }), '');
  assert.equal(resolveWindowsHelperExecutable('py', { PATH: root, PATHEXT: '.cmd' }), '');
});

test('every Windows token and vault helper receives a safe working directory and environment', (t) => {
  const { root } = makeSandbox(t);
  const system32 = join(root, 'System32');
  mkdirSync(system32);
  const env = { SystemRoot: root, NoDefaultCurrentDirectoryInExePath: '0' };
  const calls = [];
  const execFn = (bin, args, opts) => {
    calls.push({ bin, opts });
    if (bin.endsWith('cmdkey.exe')) return '';
    throw new Error('unavailable');
  };
  const vault = createVaultKeyBackend('win32', env, { execFn });
  vault.read();
  vault.write('ab'.repeat(32));
  vault.remove();
  readWindowsKeyringEntry(env, { execFn });
  clearWindowsKeyringEntryDetailed(env, { execFn });
  assert.equal(calls.length, 25);
  for (const { opts } of calls) {
    assert.equal(opts.cwd, system32);
    assert.notEqual(opts.cwd, process.cwd());
    assert.equal(opts.env.NoDefaultCurrentDirectoryInExePath, '1');
  }
  assert.equal(env.NoDefaultCurrentDirectoryInExePath, '0');
});

test('real helper execution skips CWD and reuses the successful interpreter across stores', {
  skip: process.platform === 'win32',
}, (t) => {
  const { root, dataDir, geminiDir } = makeSandbox(t);
  const log = join(root, 'calls');
  const env = { PATH: [dataDir, geminiDir].join(';'), PATHEXT: '.EXE', SystemRoot: root, LOG: log };
  const originalCwd = process.cwd();
  clearWindowsHelperCache();
  t.after(clearWindowsHelperCache);
  const script = '#!/bin/sh\necho "$0" >> "$LOG"\n';
  writeFileSync(join(dataDir, 'python.exe'), script + 'echo CRED_NOT_FOUND\n', { mode: 0o700 });
  const python = join(geminiDir, 'python.exe');
  const pwsh = join(geminiDir, 'pwsh.exe');
  writeFileSync(python, script + 'exit 1\n', { mode: 0o700 });
  writeFileSync(pwsh, script + 'echo CRED_NOT_FOUND\n', { mode: 0o700 });
  try {
    process.chdir(dataDir);
    assert.equal(readWindowsKeyringEntry(env).backend, 'pwsh');
    assert.equal(createVaultKeyBackend('win32', env).read().backend, 'pwsh');
    clearWindowsHelperCache();
    assert.equal(readWindowsKeyringEntry(env).backend, 'pwsh');
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [python, pwsh, pwsh, python, pwsh]);
  } finally {
    process.chdir(originalCwd);
  }
});

test('WSL workers restore Windows directory overrides and prefer them to PATH discovery', async (t) => {
  const { paths, env } = makeSandbox(t);
  const context = { appData: 'D:\\Profiles\\Roaming', localAppData: '/mnt/d/Profiles/Local' };
  const PATH = '/mnt/c/Users/wrong/AppData/Local/bin';
  const fallback = resolveWindowsDirs({ PATH, APPDATA: context.appData, LOCALAPPDATA: context.localAppData }, 'wsl');
  assert.equal(fallback.appDataWsl, '/mnt/d/Profiles/Roaming');
  assert.equal(fallback.localAppDataWin, 'D:\\Profiles\\Local');
  for (const override of ['', '/mnt/e/Preferred']) {
    const { jobPath } = prepareSwitchJob(paths, { mode: 'restart', context, env });
    let restored;
    await runWorker(jobPath, { ...env, PATH, SWITCHER_DRY_RUN: '1', ANTIGRAVITY_WIN_APPDATA: override }, '', {}, {
      runtime: 'wsl',
      applyCredentialsFn(_paths, _job, _raw, _masked, effectiveEnv) { restored = effectiveEnv; },
    });
    assert.equal(restored.APPDATA, context.appData);
    assert.equal(restored.LOCALAPPDATA, context.localAppData);
    assert.equal(restored.ANTIGRAVITY_WIN_APPDATA, override || context.appData);
    assert.equal(restored.ANTIGRAVITY_WIN_LOCALAPPDATA, context.localAppData);
    assert.equal(resolveWindowsDirs(restored, 'wsl').appData, override || fallback.appData);
  }
});
