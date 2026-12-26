import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createMcpHandlers } from '../../../scripts/mcp-server.mjs';
import { createApp } from '../main.mjs';
import {
  MAX_RELAUNCH_ARGS_COUNT,
  MAX_RELAUNCH_ARGS_LENGTH,
  normalizeRelaunchArgs,
  parseRelaunchArgs,
  relaunchAntigravity,
  resolveRelaunchArgList,
} from '../platform.mjs';
import {
  DEFAULT_GUARD_SETTINGS,
  loadGuardSettings,
  readQuotaAlertSnapshot,
  saveGuardSettings,
  writeQuotaAlertSnapshot,
} from '../quota-guard.mjs';
import { runWorker } from '../switcher-worker.mjs';
import { importAccount, prepareSwitchJob, resolvePaths } from '../vault.mjs';

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ag-switcher-relaunch-args-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const geminiDir = join(root, '.gemini');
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

function makeSampleToken(email, refresh = '1//relaunch-args-refresh-123456') {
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
      this.contentType = opts.contentType ?? 'application/json';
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
    async invoke(method, path, data = {}) {
      const handler = this.routes.get(`${String(method).toUpperCase()} ${path}`);
      if (!handler) throw new Error(`Route not found: ${method} ${path}`);
      return await handler(data);
    }
    async run() {}
    async close() {}
  }
  return { SidecarApp: FakeSidecarApp, Response: FakeResponse };
}

function createStubChild() {
  return {
    on() {},
    unref() {},
  };
}

test('parseRelaunchArgs and normalizeRelaunchArgs handle quoting, caps, control chars, and non-dash first args', () => {
  assert.equal(MAX_RELAUNCH_ARGS_LENGTH, 512);
  assert.equal(MAX_RELAUNCH_ARGS_COUNT, 32);

  // Empty / null / undefined / whitespace
  for (const empty of [null, undefined, '', '   ']) {
    assert.deepEqual(parseRelaunchArgs(empty), []);
    assert.equal(normalizeRelaunchArgs(empty), '');
  }

  // Standard flags and values
  assert.deepEqual(
    parseRelaunchArgs('  --remote-debugging-port=0 --remote-debugging-address=127.0.0.1  '),
    ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1']
  );
  assert.equal(
    normalizeRelaunchArgs('  --remote-debugging-port=0 --remote-debugging-address=127.0.0.1  '),
    '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1'
  );
  assert.deepEqual(parseRelaunchArgs('--flag value -v'), ['--flag', 'value', '-v']);

  // Single and double quotes: spaces, nested opposite quotes, adjacent concatenation, empty quoted arg, literal backslashes, embedded //
  assert.deepEqual(
    parseRelaunchArgs('--user-data-dir="/tmp/my profile" --label=\'hello "world"\' --note="it\'s ok" --empty ""'),
    ['--user-data-dir=/tmp/my profile', '--label=hello "world"', "--note=it's ok", '--empty', '']
  );
  assert.deepEqual(
    parseRelaunchArgs('--user-data-dir="C:\\Users\\Alice\\Profile" --proxy-server="http://127.0.0.1:7890"'),
    ['--user-data-dir=C:\\Users\\Alice\\Profile', '--proxy-server=http://127.0.0.1:7890']
  );
  assert.deepEqual(parseRelaunchArgs('"--quoted-flag" value'), ['--quoted-flag', 'value']);
  assert.deepEqual(
    resolveRelaunchArgList(['--user-data-dir=C:\\Users\\Alice\\Profile', '--proxy-server=http://127.0.0.1:7890']),
    ['--user-data-dir=C:\\Users\\Alice\\Profile', '--proxy-server=http://127.0.0.1:7890']
  );

  // Exact boundary caps succeed
  const exact512 = '--' + 'a'.repeat(510);
  assert.equal(exact512.length, 512);
  assert.deepEqual(parseRelaunchArgs(exact512), [exact512]);
  assert.equal(normalizeRelaunchArgs(exact512), exact512);

  const exact32 = Array.from({ length: 32 }, (_, i) => `-f${i}`).join(' ');
  assert.equal(parseRelaunchArgs(exact32).length, 32);

  // Invalid inputs throw INVALID_RELAUNCH_ARGS in strict mode and degrade safely in non-strict mode
  const invalidCases = [
    123,
    true,
    {},
    ['--flag'],
    'foo --bar',
    '/usr/bin/antigravity --flag',
    '"" --flag',
    "'' --flag",
    '--flag //S',
    '--flag //H:CScript',
    '--flag //X',
    '--flag //E:JScript',
    '--user-data-dir "//server/share"',
    '--flag "unclosed double',
    "--flag 'unclosed single",
    '--flag\n--next',
    '--flag\r--next',
    '--flag\t--next',
    '--flag\0--next',
    '--flag\x1b--next',
    '--flag\x7f--next',
    '--flag\u0085--next',
    '--flag\u009f--next',
    '--flag\u2028--next',
    '--flag\u2029--next',
    '--' + 'a'.repeat(511), // 513 chars
    ' ' + exact512, // 513 raw chars despite 512 trimmed
    Array.from({ length: 33 }, (_, i) => `-f${i}`).join(' '), // 33 tokens
  ];

  for (const bad of invalidCases) {
    assert.throws(() => parseRelaunchArgs(bad), { message: 'INVALID_RELAUNCH_ARGS' }, `expected strict parse reject for ${JSON.stringify(bad)}`);
    assert.throws(() => normalizeRelaunchArgs(bad), { message: 'INVALID_RELAUNCH_ARGS' }, `expected strict normalize reject for ${JSON.stringify(bad)}`);
    assert.deepEqual(parseRelaunchArgs(bad, { strict: false }), []);
    assert.equal(normalizeRelaunchArgs(bad, { strict: false }), '');
  }

  // resolveRelaunchArgList rejects standalone // tokens and C1/Unicode line separators in arrays too
  for (const badArr of [
    ['--flag', '//S'],
    ['--flag', '//H:CScript'],
    ['--user-data-dir', '//server/share'],
    ['--flag', 'a\u0085b'],
    ['--flag', 'a\u009fb'],
    ['--flag', 'a\u2028b'],
    ['--flag', 'a\u2029b'],
  ]) {
    assert.deepEqual(resolveRelaunchArgList(badArr), []);
  }
});

test('relaunchAntigravity passes relaunchArgs across custom, VBS, EXE, macOS, and Linux branches and degrades malformed inputs', (t) => {
  const { root } = makeSandbox(t);
  const sampleArgString = '--remote-debugging-port=0 --user-data-dir="/tmp/my dir"';
  const expectedArgs = ['--remote-debugging-port=0', '--user-data-dir=/tmp/my dir'];

  // 1. Custom non-.vbs executable
  const customExe = join(root, 'custom-bin.exe');
  writeFileSync(customExe, '');
  const customCalls = [];
  const customCode = relaunchAntigravity(
    { ANTIGRAVITY_SWITCHER_RELAUNCH_EXE: customExe },
    'win32',
    {
      relaunchArgs: sampleArgString,
      spawnFn: (bin, args) => {
        customCalls.push({ bin, args });
        return createStubChild();
      },
    }
  );
  assert.equal(customCode, 'RELAUNCH_CUSTOM_EXE_OK');
  assert.deepEqual(customCalls, [{ bin: customExe, args: expectedArgs }]);

  // 2. Custom .vbs on win32 + skipVbs fallback to Antigravity.exe
  const customVbs = join(root, 'custom.vbs');
  const systemRoot = join(root, 'Windows');
  const wscriptPath = join(systemRoot, 'System32', 'wscript.exe');
  const localAppData = join(root, 'Local');
  const exePath = join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe');
  mkdirSync(join(systemRoot, 'System32'), { recursive: true });
  mkdirSync(join(localAppData, 'Programs', 'Antigravity'), { recursive: true });
  writeFileSync(customVbs, 'WScript.Quit 0\n');
  writeFileSync(wscriptPath, '');
  writeFileSync(exePath, '');

  const customVbsCalls = [];
  const customVbsCode = relaunchAntigravity(
    {
      ANTIGRAVITY_SWITCHER_RELAUNCH_EXE: customVbs,
      SystemRoot: systemRoot,
      LOCALAPPDATA: localAppData,
      APPDATA: join(root, 'Roaming-Empty'),
      ProgramFiles: join(root, 'ProgramFiles-Empty'),
    },
    'win32',
    {
      relaunchArgs: expectedArgs,
      spawnFn: (bin, args) => {
        customVbsCalls.push({ bin, args });
        return createStubChild();
      },
    }
  );
  assert.equal(customVbsCode, 'RELAUNCH_CUSTOM_VBS_OK');
  assert.deepEqual(customVbsCalls, [{ bin: wscriptPath, args: [customVbs, ...expectedArgs] }]);

  const customVbsFallbackCalls = [];
  const customVbsFallbackCode = relaunchAntigravity(
    {
      ANTIGRAVITY_SWITCHER_RELAUNCH_EXE: customVbs,
      SystemRoot: systemRoot,
      LOCALAPPDATA: localAppData,
      APPDATA: join(root, 'Roaming-Empty'),
      ProgramFiles: join(root, 'ProgramFiles-Empty'),
    },
    'win32',
    {
      skipVbs: true,
      relaunchArgs: expectedArgs,
      spawnFn: (bin, args) => {
        customVbsFallbackCalls.push({ bin, args });
        return createStubChild();
      },
    }
  );
  assert.equal(customVbsFallbackCode, 'RELAUNCH_EXE_OK');
  assert.deepEqual(customVbsFallbackCalls, [{ bin: exePath, args: expectedArgs }]);

  // 3. Default launch-env-proxy.vbs on win32 and skipVbs fallback to Antigravity.exe
  const appData = join(root, 'Roaming');
  const defaultVbs = join(appData, 'Antigravity', 'launch-env-proxy.vbs');
  mkdirSync(join(appData, 'Antigravity'), { recursive: true });
  writeFileSync(defaultVbs, 'WScript.Quit 0\n');

  const vbsCalls = [];
  const vbsCode = relaunchAntigravity(
    {
      SystemRoot: systemRoot,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      ProgramFiles: join(root, 'ProgramFiles-Empty'),
    },
    'win32',
    {
      relaunchArgs: sampleArgString,
      spawnFn: (bin, args) => {
        vbsCalls.push({ bin, args });
        return createStubChild();
      },
    }
  );
  assert.equal(vbsCode, 'RELAUNCH_VBS_OK');
  assert.deepEqual(vbsCalls, [{ bin: wscriptPath, args: [defaultVbs, ...expectedArgs] }]);

  // 4. WSL launch-env-proxy.vbs & EXE passthrough (real-fs WSL paths only match on Linux hosts)
  if (process.platform === 'linux') {
    const wslVbsCalls = [];
    const wslVbsCode = relaunchAntigravity(
      {
        ANTIGRAVITY_WIN_APPDATA: appData,
        ANTIGRAVITY_WIN_LOCALAPPDATA: localAppData,
      },
      'wsl',
      {
        relaunchArgs: expectedArgs,
        existsFn: (p) => p === '/mnt/c/Windows/System32/wscript.exe',
        spawnFn: (bin, args) => {
          wslVbsCalls.push({ bin, args });
          return createStubChild();
        },
      }
    );
    assert.equal(wslVbsCode, 'RELAUNCH_VBS_OK');
    assert.equal(wslVbsCalls.length, 1);
    assert.equal(wslVbsCalls[0].bin, '/mnt/c/Windows/System32/wscript.exe');
    assert.deepEqual(wslVbsCalls[0].args.slice(1), expectedArgs);

    const wslExeCalls = [];
    const wslExeCode = relaunchAntigravity(
      {
        ANTIGRAVITY_WIN_APPDATA: appData,
        ANTIGRAVITY_WIN_LOCALAPPDATA: localAppData,
      },
      'wsl',
      {
        skipVbs: true,
        relaunchArgs: expectedArgs,
        spawnFn: (bin, args) => {
          wslExeCalls.push({ bin, args });
          return createStubChild();
        },
      }
    );
    assert.equal(wslExeCode, 'RELAUNCH_EXE_OK');
    assert.deepEqual(wslExeCalls, [{ bin: exePath, args: expectedArgs }]);
  }

  // 5. macOS open: with args -> includes --args; without args -> omits --args
  const macApp = join(root, 'Antigravity.app');
  mkdirSync(join(macApp, 'Contents', 'MacOS'), { recursive: true });
  const macAgentExe = `${macApp}/Contents/MacOS/agentapi`;
  const macCalls = [];
  const macWithArgs = relaunchAntigravity(
    { ANTIGRAVITY_AGENTAPI_EXE: macAgentExe },
    'darwin',
    {
      relaunchArgs: expectedArgs,
      existsFn: (p) => p === '/usr/bin/open',
      spawnFn: (bin, args) => {
        macCalls.push({ bin, args });
        return createStubChild();
      },
    }
  );
  assert.equal(macWithArgs, 'RELAUNCH_MACOS_OK');
  assert.deepEqual(macCalls[0], { bin: '/usr/bin/open', args: ['-a', macApp, '--args', ...expectedArgs] });

  const macNoArgs = relaunchAntigravity(
    { ANTIGRAVITY_AGENTAPI_EXE: macAgentExe },
    'darwin',
    {
      relaunchArgs: [],
      existsFn: (p) => p === '/usr/bin/open',
      spawnFn: (bin, args) => {
        macCalls.push({ bin, args });
        return createStubChild();
      },
    }
  );
  assert.equal(macNoArgs, 'RELAUNCH_MACOS_OK');
  assert.deepEqual(macCalls[1], { bin: '/usr/bin/open', args: ['-a', macApp] });

  // 6. Linux binary passthrough
  const linuxBin = join(root, 'antigravity-linux');
  writeFileSync(linuxBin, '#!/bin/sh\n', { mode: 0o700 });
  const linuxCalls = [];
  const linuxCode = relaunchAntigravity({}, 'linux', {
    capturedLinuxExe: linuxBin,
    relaunchArgs: sampleArgString,
    spawnFn: (bin, args) => {
      linuxCalls.push({ bin, args });
      return createStubChild();
    },
  });
  assert.equal(linuxCode, 'RELAUNCH_LINUX_OK');
  assert.deepEqual(linuxCalls, [{ bin: realpathSync(linuxBin), args: expectedArgs }]);

  // 7. Malformed relaunchArgs (string or array) degrades safely to [] without throwing
  for (const malformed of [
    'not-a-flag',
    '--unclosed "quote',
    ['not-a-flag'],
    ['--ok', '--bad\nchar'],
    ['--ok', 42],
    Array.from({ length: 33 }, (_, i) => `-x${i}`),
    ['--' + 'a'.repeat(511)],
  ]) {
    const safeCalls = [];
    const code = relaunchAntigravity({}, 'linux', {
      capturedLinuxExe: linuxBin,
      relaunchArgs: malformed,
      spawnFn: (bin, args) => {
        safeCalls.push({ bin, args });
        return createStubChild();
      },
    });
    assert.equal(code, 'RELAUNCH_LINUX_OK');
    assert.deepEqual(safeCalls, [{ bin: realpathSync(linuxBin), args: [] }]);
  }
});

test('loadGuardSettings degrades malformed relaunchArgs while saveGuardSettings validates strictly', (t) => {
  const { paths } = makeSandbox(t);
  assert.equal(DEFAULT_GUARD_SETTINGS.relaunchArgs, '');
  assert.equal(loadGuardSettings(paths).relaunchArgs, '');

  // Malformed on-disk settings degrade relaunchArgs to "" while preserving valid sibling fields
  for (const badOnDisk of ['foo --bar', '--unclosed "x', '--a\n--b', 12345, ['--a'], '--' + 'x'.repeat(515)]) {
    writeFileSync(
      paths.settingsPath,
      JSON.stringify({ v: 1, thresholdPercent: 25, relaunchArgs: badOnDisk }),
      'utf8'
    );
    const loaded = loadGuardSettings(paths);
    assert.equal(loaded.relaunchArgs, '');
    assert.equal(loaded.thresholdPercent, 25);
  }

  // Corrupt JSON degrades to defaults
  writeFileSync(paths.settingsPath, '{not valid json', 'utf8');
  assert.equal(loadGuardSettings(paths).relaunchArgs, '');

  // Valid save trims and persists
  const saved = saveGuardSettings(paths, {
    relaunchArgs: '  --remote-debugging-port=0 --remote-debugging-address=127.0.0.1  ',
  });
  assert.equal(saved.relaunchArgs, '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1');
  assert.equal(loadGuardSettings(paths).relaunchArgs, '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1');

  // Unrelated patch preserves existing relaunchArgs
  const updatedOther = saveGuardSettings(paths, { thresholdPercent: 20 });
  assert.equal(updatedOther.thresholdPercent, 20);
  assert.equal(updatedOther.relaunchArgs, '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1');

  // Invalid patch throws INVALID_RELAUNCH_ARGS and does not overwrite settings.json
  const beforeDisk = readFileSync(paths.settingsPath, 'utf8');
  for (const invalidPatch of ['foo', '--a "unclosed', '--a\n--b', 999, ['--a']]) {
    assert.throws(
      () => saveGuardSettings(paths, { relaunchArgs: invalidPatch }),
      { message: 'INVALID_RELAUNCH_ARGS' }
    );
  }
  assert.equal(readFileSync(paths.settingsPath, 'utf8'), beforeDisk);

  // Explicit empty / whitespace / null clears relaunchArgs
  assert.equal(saveGuardSettings(paths, { relaunchArgs: '   ' }).relaunchArgs, '');
  assert.equal(loadGuardSettings(paths).relaunchArgs, '');
  saveGuardSettings(paths, { relaunchArgs: '--flag=1' });
  assert.equal(saveGuardSettings(paths, { relaunchArgs: null }).relaunchArgs, '');
  assert.equal(loadGuardSettings(paths).relaunchArgs, '');
});

test('worker passes settings relaunchArgs to primary and VBS fallback relaunch with redacted logging', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('worker-args@example.com'), label: 'WorkerArgs' });
  const secretToken = 'TOP_SECRET_PROXY_CREDENTIAL_987654';
  const configuredArgs = `--proxy-server="http://user:${secretToken}@127.0.0.1:7890" --remote-debugging-port=0`;
  saveGuardSettings(paths, { relaunchArgs: configuredArgs });

  // 1. Primary VBS fails process check -> falls back to skipVbs: true with identical relaunchArgs; log is redacted
  const job1 = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  const calls1 = [];
  await runWorker(job1.jobPath, env, paths.dataDir, {}, {
    runtime: 'win32',
    delayFn: async () => {},
    stopFn: async () => ({}),
    relaunchFn: (_env, _rt, opts) => {
      calls1.push(opts);
      return opts?.skipVbs ? 'RELAUNCH_EXE_OK' : 'RELAUNCH_VBS_OK';
    },
    checkWinRunningFn: () => calls1.length >= 2,
    relaunchVerifyMs: 0,
    relaunchFallbackVerifyMs: 0,
    relaunchPollMs: 10,
  });

  const expectedParsed = [`--proxy-server=http://user:${secretToken}@127.0.0.1:7890`, '--remote-debugging-port=0'];
  assert.equal(calls1.length, 2);
  assert.deepEqual(calls1[0].relaunchArgs, expectedParsed);
  assert.equal(calls1[0].skipVbs, undefined);
  assert.deepEqual(calls1[1].relaunchArgs, expectedParsed);
  assert.equal(calls1[1].skipVbs, true);

  const log1 = readFileSync(paths.logPath, 'utf8');
  assert.match(log1, /RELAUNCH_ARGS count=2/);
  assert.equal(log1.includes(secretToken), false);
  assert.equal(log1.includes('--proxy-server'), false);
  assert.equal(log1.includes('--remote-debugging-port'), false);

  // 2. Restart mode also forwards saved relaunchArgs
  rmSync(paths.logPath, { force: true });
  const jobRestart = prepareSwitchJob(paths, { mode: 'restart', env });
  const restartCalls = [];
  await runWorker(jobRestart.jobPath, env, paths.dataDir, {}, {
    runtime: 'linux',
    delayFn: async () => {},
    stopFn: async () => ({ capturedLinuxExe: '/opt/antigravity/antigravity' }),
    relaunchFn: (_env, _rt, opts) => {
      restartCalls.push(opts);
      return 'RELAUNCH_LINUX_OK';
    },
  });
  assert.equal(restartCalls.length, 1);
  assert.deepEqual(restartCalls[0].relaunchArgs, expectedParsed);
  assert.equal(restartCalls[0].capturedLinuxExe, '/opt/antigravity/antigravity');
  const logRestart = readFileSync(paths.logPath, 'utf8');
  assert.match(logRestart, /RELAUNCH_ARGS count=2/);
  assert.equal(logRestart.includes(secretToken), false);

  // 3. Corrupted on-disk settings.json never aborts switch; empty args omits RELAUNCH_ARGS log line
  rmSync(paths.logPath, { force: true });
  writeFileSync(paths.settingsPath, JSON.stringify({ v: 1, relaunchArgs: 'invalid-no-dash "unclosed' }), 'utf8');
  const jobCorrupt = prepareSwitchJob(paths, { mode: 'switch', accountId: acc.id, env });
  const corruptCalls = [];
  await runWorker(jobCorrupt.jobPath, env, paths.dataDir, {}, {
    runtime: 'linux',
    delayFn: async () => {},
    stopFn: async () => ({}),
    relaunchFn: (_env, _rt, opts) => {
      corruptCalls.push(opts);
      return 'RELAUNCH_LINUX_OK';
    },
  });
  assert.equal(corruptCalls.length, 1);
  assert.deepEqual(corruptCalls[0].relaunchArgs, []);
  assert.doesNotMatch(readFileSync(paths.logPath, 'utf8'), /RELAUNCH_ARGS/);
});

test('Sidecar /api/state and /api/settings/update validate, persist, clear, and return relaunchArgs', async (t) => {
  const { env, paths } = makeSandbox(t);
  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    uiToken: 'relaunch-api-token',
    env,
    watchTriggers: false,
    getUserStatus: async () => ({ lsConnected: false, email: '', tierName: '' }),
    detectActiveWork: async () => ({ busy: false, count: 0, items: [] }),
  });
  t.after(() => srv.close());

  const initial = await srv.app.invoke('POST', '/api/state', {});
  assert.equal(initial.status, 200);
  assert.equal(initial.json().settings.relaunchArgs, '');

  const updated = await srv.app.invoke('POST', '/api/settings/update', {
    relaunchArgs: '  --remote-debugging-port=0 --remote-debugging-address=127.0.0.1  ',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json().settings.relaunchArgs, '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1');

  // Invalid update returns HTTP 400 with code INVALID_RELAUNCH_ARGS and preserves saved setting
  const bad = await srv.app.invoke('POST', '/api/settings/update', { relaunchArgs: 'invalid "unclosed' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json().code, 'INVALID_RELAUNCH_ARGS');
  assert.match(bad.json().error, /附加启动参数格式无效/);
  assert.match(bad.json().error, /\/\//);

  const badWsh = await srv.app.invoke('POST', '/api/settings/update', { relaunchArgs: '--flag //H:CScript' });
  assert.equal(badWsh.status, 400);
  assert.equal(badWsh.json().code, 'INVALID_RELAUNCH_ARGS');

  const afterBad = await srv.app.invoke('POST', '/api/state', {});
  assert.equal(afterBad.json().settings.relaunchArgs, '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1');

  // Clearing to empty string persists ""
  const cleared = await srv.app.invoke('POST', '/api/settings/update', { relaunchArgs: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json().settings.relaunchArgs, '');
  assert.equal(loadGuardSettings(paths).relaunchArgs, '');
});

test('quota-alert.json and MCP get_switcher_status redact raw relaunchArgs and report configured metadata accurately', async (t) => {
  const { env, paths } = makeSandbox(t);
  const mcp = createMcpHandlers({
    env,
    discoverLiveHub: async () => null,
  });

  // 1. Default empty relaunchArgs
  const emptyStatus = JSON.parse((await mcp.handleToolCall('get_switcher_status')).content[0].text);
  assert.equal(Object.hasOwn(emptyStatus.settings, 'relaunchArgs'), false);
  assert.equal(emptyStatus.settings.relaunchArgsConfigured, false);
  assert.equal(emptyStatus.settings.relaunchArgsCount, 0);

  // 2. Configured relaunchArgs with sensitive proxy credential
  const secretCred = 'MCP_SECRET_PROXY_PASS_424242';
  const rawArgs = `--proxy-server="http://alice:${secretCred}@127.0.0.1:7890" --remote-debugging-port=0`;
  const savedSettings = saveGuardSettings(paths, { relaunchArgs: rawArgs });

  // Persist quota-alert.json with full settings and verify raw relaunchArgs is omitted on disk and when read back
  const writtenAlert = writeQuotaAlertSnapshot(paths, {
    level: 'ok',
    settings: savedSettings,
    triggeredBuckets: [],
  });
  assert.equal(Object.hasOwn(writtenAlert.settings, 'relaunchArgs'), false);
  const diskAlertText = readFileSync(paths.quotaAlertPath, 'utf8');
  assert.equal(diskAlertText.includes(secretCred), false);
  assert.equal(diskAlertText.includes('relaunchArgs'), false);
  const readAlert = readQuotaAlertSnapshot(paths);
  assert.equal(Object.hasOwn(readAlert.settings, 'relaunchArgs'), false);

  // Verify MCP get_switcher_status omits raw relaunchArgs across both settings and quotaAlert
  const configuredRaw = (await mcp.handleToolCall('get_switcher_status')).content[0].text;
  assert.equal(configuredRaw.includes(secretCred), false);
  assert.equal(configuredRaw.includes('--proxy-server'), false);
  const configuredStatus = JSON.parse(configuredRaw);
  assert.equal(Object.hasOwn(configuredStatus.settings, 'relaunchArgs'), false);
  assert.equal(configuredStatus.settings.relaunchArgsConfigured, true);
  assert.equal(configuredStatus.settings.relaunchArgsCount, 2);
  assert.equal(Object.hasOwn(configuredStatus.quotaAlert.settings, 'relaunchArgs'), false);
});

test('UI relaunchArgs collapsible row enforces markup hygiene, badge, Edit/Cancel, auto-focus, Enter/Escape, zh/en i18n, and 400 retention', async (t) => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

  // Static markup & security hygiene
  assert.doesNotMatch(js, /\.innerHTML\b|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(html, /\sstyle\s*=|\bon\w+\s*=/i);
  const inputTag = html.match(/<input\b[^>]*id="guard-relaunch-args"[^>]*>/)?.[0];
  assert.ok(inputTag);
  assert.match(inputTag, /\bmaxlength="512"/);
  assert.match(inputTag, /\bspellcheck="false"/);
  assert.match(inputTag, /\bautocomplete="off"/);
  assert.doesNotMatch(inputTag, /\bplaceholder=/i);
  assert.match(html, /<span id="guard-relaunch-args-label">重启附加参数<\/span>/);
  assert.doesNotMatch(html, /<label[^>]*id="guard-relaunch-args-label"/);
  assert.match(html, /id="guard-relaunch-args-row"[^>]*class="guard-row guard-row-expandable"/);
  assert.match(html, /id="guard-relaunch-args-badge"[^>]*class="guard-version-tag hidden"[^>]*\bhidden\b/);
  assert.match(html, /id="guard-relaunch-args-edit"[^>]*class="btn btn-pill btn-sm"[^>]*aria-expanded="false"[^>]*aria-controls="guard-relaunch-args-editor"/);
  assert.match(html, /id="guard-relaunch-args-editor"[^>]*class="guard-relaunch-args-controls hidden"[^>]*\bhidden\b/);
  assert.match(html, /id="guard-relaunch-args-save"[^>]*class="btn btn-pill btn-sm"/);
  assert.match(html, /id="guard-relaunch-args-tip"[^>]*role="tooltip"[^>]*popover="hint"[^>]*>[^<]*WScript\.Arguments/);
  assert.match(css, /\.guard-row-expandable\s*\{/);
  assert.match(css, /\.guard-relaunch-args-controls\s*\{[^}]*grid-column:\s*1 \/ -1;/);
  assert.match(css, /input\[type="text"\]\.guard-text-input\s*\{/);

  // Interactive VM test wired to real createApp
  const { env } = makeSandbox(t);
  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    uiToken: 'ui-relaunch-token',
    env,
    watchTriggers: false,
    getUserStatus: async () => ({ lsConnected: false, email: '', tierName: '' }),
    detectActiveWork: async () => ({ busy: false, count: 0, items: [] }),
  });
  t.after(() => srv.close());

  const elements = new Map();
  const docEvents = new Map();
  const bodyNode = { id: 'body' };
  let activeElement = bodyNode;
  const makeElement = (id = '') => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    let isDisabled = false;
    const node = {
      id,
      dataset: {},
      children: [],
      value: '',
      placeholder: '',
      title: '',
      hidden: false,
      get disabled() {
        return isDisabled;
      },
      set disabled(val) {
        isDisabled = Boolean(val);
        // Simulate real Chromium behavior: disabling a focused control blurs it to document.body.
        if (isDisabled && activeElement === node) {
          activeElement = bodyNode;
        }
      },
      readOnly: false,
      textContent: '',
      options: [{ value: '10' }, { value: '4096' }],
      classList: {
        toggle(cls, force) {
          const add = force === undefined ? !classes.has(cls) : Boolean(force);
          if (add) classes.add(cls);
          else classes.delete(cls);
          return add;
        },
        contains: (cls) => classes.has(cls),
        add: (cls) => classes.add(cls),
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute: (k) => attrs.get(k) ?? null,
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      hasChildNodes: () => false,
      appendChild() {},
      append() {},
      insertBefore() {},
      remove() {},
      replaceChildren() {},
      contains: (other) => other === node,
      focus() {
        if (!isDisabled) activeElement = node;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, handler) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(handler);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      click() {
        if (!isDisabled) this.dispatch('click', {});
      },
    };
    return node;
  };

  let forceSwitching = false;
  const timers = new Set();
  t.after(() => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  });
  runInNewContext(
    js,
    {
      HTMLButtonElement: { prototype: { interestForElement: true } },
      setTimeout(fn, ms) {
        const id = setTimeout(() => {
          timers.delete(id);
          fn();
        }, Math.min(Number(ms) || 0, 5));
        timers.add(id);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
        clearTimeout(id);
      },
      window: {
        addEventListener() {},
        sidecar: {
          fetch: async (path, init = {}) => {
            const payload = init.body ? JSON.parse(init.body) : {};
            const res = await srv.app.invoke(init.method || 'POST', path, payload);
            const jsonObj = res.json();
            if (forceSwitching && path === '/api/state') {
              jsonObj.switching = true;
            }
            return {
              ok: res.status >= 200 && res.status < 300,
              status: res.status,
              json: async () => jsonObj,
            };
          },
        },
      },
      navigator: { language: 'zh-CN' },
      document: {
        documentElement: makeElement('html'),
        body: bodyNode,
        get activeElement() {
          return activeElement;
        },
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, makeElement(id));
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
    },
    { contextCodeGeneration: { strings: false, wasm: false } }
  );

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise(setImmediate);
    }
  };

  docEvents.get('DOMContentLoaded')();
  await flush();

  const input = elements.get('guard-relaunch-args');
  const saveBtn = elements.get('guard-relaunch-args-save');
  const editBtn = elements.get('guard-relaunch-args-edit');
  const editor = elements.get('guard-relaunch-args-editor');
  const badge = elements.get('guard-relaunch-args-badge');
  const label = elements.get('guard-relaunch-args-label');
  const tip = elements.get('guard-relaunch-args-tip');
  const getNoticeText = () => elements.get('notice')?.textContent || '';

  // 1. Default collapsed zh state: editor & badge hidden, Edit button enabled
  assert.equal(label.textContent, '重启附加参数');
  assert.match(tip.textContent, /--remote-debugging-port=0/);
  assert.match(tip.textContent, /WScript\.Arguments/);
  assert.match(input.placeholder, /--remote-debugging-port=0/);
  assert.equal(saveBtn.textContent, '保存');
  assert.equal(editBtn.textContent, '编辑');
  assert.equal(editBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(editBtn.disabled, false);
  assert.equal(editor.hidden, true);
  assert.equal(editor.classList.contains('hidden'), true);
  assert.equal(badge.hidden, true);
  assert.equal(badge.textContent, '');
  assert.equal(badge.title, '');
  assert.equal(input.value, '');
  assert.equal(saveBtn.disabled, true);

  // 2. Click Edit -> expands editor, switches button to Cancel, auto-focuses input
  editBtn.click();
  assert.equal(editor.hidden, false);
  assert.equal(editor.classList.contains('hidden'), false);
  assert.equal(editBtn.textContent, '取消');
  assert.equal(editBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(activeElement, input);
  assert.equal(saveBtn.disabled, true);

  // 3. Cancel discards unsaved draft and collapses back to single row
  input.value = '--draft-discard';
  input.dispatch('input');
  assert.equal(saveBtn.disabled, false);
  editBtn.click();
  assert.equal(editor.hidden, true);
  assert.equal(editBtn.textContent, '编辑');
  assert.equal(editBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(input.value, '');

  // 4. Escape discards unsaved draft, collapses editor, and restores focus to Edit
  editBtn.click();
  assert.equal(editor.hidden, false);
  input.value = '--escape-discard';
  input.dispatch('input');
  let escPrevented = false;
  input.dispatch('keydown', { key: 'Escape', isComposing: false, preventDefault: () => { escPrevented = true; } });
  assert.equal(escPrevented, true);
  assert.equal(editor.hidden, true);
  assert.equal(editBtn.textContent, '编辑');
  assert.equal(input.value, '');
  assert.equal(activeElement, editBtn);

  // 5. Expanded editor survives language switch + unrelated guard save without collapsing or clobbering draft
  editBtn.click();
  input.value = '  --remote-debugging-port=0  ';
  input.dispatch('input');
  assert.equal(saveBtn.disabled, false);

  elements.get('toggle-lang-btn').click();
  assert.equal(editor.hidden, false);
  assert.equal(label.textContent, 'Relaunch Extra Arguments');
  assert.match(tip.textContent, /CLI flags passed when restarting Antigravity/);
  assert.match(tip.textContent, /WScript\.Arguments/);
  assert.equal(editBtn.textContent, 'Cancel');
  assert.equal(saveBtn.textContent, 'Save');
  assert.equal(input.placeholder, 'e.g. --remote-debugging-port=0');
  assert.equal(input.value, '  --remote-debugging-port=0  ');

  activeElement = null;
  elements.get('guard-natural-pause').click();
  await flush();
  assert.equal(editor.hidden, false);
  assert.equal(input.value, '  --remote-debugging-port=0  ');
  assert.equal(saveBtn.disabled, false);

  // 6. Save succeeds -> auto-collapses, updates configured badge + title, restores focus to Edit, shows notice
  activeElement = saveBtn;
  saveBtn.click();
  await flush();
  assert.equal(editor.hidden, true);
  assert.equal(editBtn.textContent, 'Edit');
  assert.equal(editBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(activeElement, editBtn);
  assert.equal(badge.hidden, false);
  assert.equal(badge.classList.contains('hidden'), false);
  assert.equal(badge.textContent, 'Configured');
  assert.equal(badge.title, '--remote-debugging-port=0');
  assert.equal(input.value, '--remote-debugging-port=0');
  assert.equal(getNoticeText(), 'Relaunch extra arguments saved');

  // Language switch while collapsed updates badge to zh
  elements.get('toggle-lang-btn').click();
  assert.equal(badge.textContent, '已配置');
  assert.equal(badge.title, '--remote-debugging-port=0');
  assert.equal(editBtn.textContent, '编辑');

  // 7. Invalid input + Enter -> HTTP 400 keeps editor EXPANDED and retains user input in both zh and en
  editBtn.click();
  assert.equal(input.value, '--remote-debugging-port=0');
  input.value = 'bad-no-dash "unclosed';
  input.dispatch('input');
  assert.equal(saveBtn.disabled, false);
  let enterPrevented = false;
  input.dispatch('keydown', { key: 'Enter', isComposing: false, preventDefault: () => { enterPrevented = true; } });
  await flush();
  assert.equal(enterPrevented, true);
  assert.equal(editor.hidden, false);
  assert.equal(input.value, 'bad-no-dash "unclosed');
  assert.equal(saveBtn.disabled, false);
  assert.match(getNoticeText(), /附加启动参数格式无效/);

  elements.get('toggle-lang-btn').click();
  saveBtn.click();
  await flush();
  assert.equal(editor.hidden, false);
  assert.equal(input.value, 'bad-no-dash "unclosed');
  assert.match(getNoticeText(), /must start with "-", no "\/\/"-prefixed arguments, balanced quotes, no control characters, and at most 32 items \/ 512 characters/);

  // 7b. Cancel clears sticky relaunch-args validation error; Escape clears it too, while unrelated notices are preserved
  editBtn.click();
  assert.equal(editor.hidden, true);
  assert.equal(getNoticeText(), '');

  editBtn.click();
  input.value = '--flag //H:CScript';
  input.dispatch('input');
  saveBtn.click();
  await flush();
  assert.equal(editor.hidden, false);
  assert.match(getNoticeText(), /Invalid relaunch arguments/);
  input.dispatch('keydown', { key: 'Escape', isComposing: false, preventDefault() {} });
  assert.equal(editor.hidden, true);
  assert.equal(getNoticeText(), '');
  assert.equal(activeElement, editBtn);

  // Unrelated notice must NOT be cleared when cancelling out of editor
  editBtn.click();
  elements.get('notice').textContent = 'Unrelated status notice';
  editBtn.click();
  assert.equal(editor.hidden, true);
  assert.equal(getNoticeText(), 'Unrelated status notice');

  // 8. Clearing input and pressing Enter persists "", auto-collapses, hides badge, and shows cleared notice
  elements.get('toggle-lang-btn').click();
  editBtn.click();
  input.value = '';
  input.dispatch('input');
  assert.equal(saveBtn.disabled, false);
  input.dispatch('keydown', { key: 'Enter', isComposing: false, preventDefault() {} });
  await flush();
  assert.equal(editor.hidden, true);
  assert.equal(input.value, '');
  assert.equal(badge.hidden, true);
  assert.equal(badge.textContent, '');
  assert.equal(badge.title, '');
  assert.equal(getNoticeText(), '已清除重启附加参数');

  // 9. Switching state disables Edit, input, and Save cleanly
  forceSwitching = true;
  elements.get('refresh-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await flush();
  assert.equal(editBtn.disabled, true);
  assert.equal(input.disabled, true);
  assert.equal(saveBtn.disabled, true);
});
