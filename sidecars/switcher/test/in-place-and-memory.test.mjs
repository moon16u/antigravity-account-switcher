import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApp } from '../main.mjs';
import { createMcpHandlers } from '../../../scripts/mcp-server.mjs';
import { createMemoryMonitor, measureAntigravityMemory, shouldForceFullRestartForMemory, parseDarwinPsMemory, parseTasklistMemoryCsv, scanLinuxProcMemory } from '../memory-monitor.mjs';
import { upsertQuotaSnapshot } from '../quota-snapshots.mjs';
import { acquireSwitchLock, decryptPayload, getOrCreateKey, importAccount, isSwitchLockActive, prepareSwitchJob, releaseSwitchLock, resolvePaths } from '../vault.mjs';
import { writeActiveTokenRaw } from '../token-store.mjs';
import { discoverLiveHub, normalizeGuardSettings, saveGuardSettings, DEFAULT_GUARD_SETTINGS } from '../quota-guard.mjs';
import { attemptInPlaceSwitch, findDarwinAntigravityPids, resumeConversationAfterRelaunch, runWorker } from '../switcher-worker.mjs';

const execFileAsync = promisify(execFile);
const workerPath = fileURLToPath(new URL('../switcher-worker.mjs', import.meta.url));

function removeFixture(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) removeFixture(path);
    else unlinkSync(path);
  }
  rmdirSync(dir);
}

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ag-memory-isolated-'));
  const env = {
    ANTIGRAVITY_GEMINI_DIR: join(root, '.gemini'),
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(root, 'data'),
    ANTIGRAVITY_APP_DATA_DIR: join(root, 'app'),
    ANTIGRAVITY_WIN_APPDATA: join(root, 'Roaming'),
    ANTIGRAVITY_WIN_LOCALAPPDATA: join(root, 'Local'),
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    ANTIGRAVITY_CSRF_TOKEN: '',
    SWITCHER_KEY_STORE: 'file',
  };
  mkdirSync(env.ANTIGRAVITY_GEMINI_DIR, { recursive: true, mode: 0o700 });
  const paths = resolvePaths(env);
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  t.after(() => removeFixture(root));
  return { root, env, paths };
}

function mockSidecarSdk() {
  class SidecarApp {
    routes = new Map();
    page(p, h) { this.api(p, h, 'GET'); }
    api(p, h, m = 'POST') { this.routes.set(`${m} ${p}`, h); }
    close() {}
    async dispatch(req) {
      const h = this.routes.get(`${req.method} ${new URL(req.url).pathname}`);
      return h ? h(req.method === 'POST' ? await req.json() : {}) : new Response(null, { status: 404 });
    }
  }
  return { SidecarApp, Response };
}

async function startSidecar(t, env, options = {}) {
  const uiToken = 'fixture-ui-token';
  const srv = await createApp({
    sidecarSdk: mockSidecarSdk(),
    env,
    uiToken,
    watchTriggers: false,
    getUserStatus: async () => ({ lsConnected: false, email: '', tierName: '' }),
    callLsRpc: async () => null,
    detectActiveWork: async () => ({ busy: false, items: [] }),
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 500 }),
    spawnWorker: async () => assert.fail('Unexpected worker dispatch'),
    ...options,
  });
  t.after(() => srv.close());
  return (url, body = {}) => srv.app.dispatch(new Request(`http://127.0.0.1${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sidecar-token': uiToken },
    body: JSON.stringify(body),
  }));
}

function token(email) { return JSON.stringify({ token: { access_token: 'access-token', refresh_token: 'refresh-token-long', token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z' }, auth_method: 'consumer', id_token_email: email }); }

function writeDaemonHub(paths, pid, fields = {}) {
  const daemonDir = join(paths.appDataDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  writeFileSync(join(daemonDir, `hub_${pid}.json`), JSON.stringify({ pid, ...fields }));
}

function hub(pid, name) {
  return { pid, lsAddress: `http://${name}`, csrfToken: `${name}-csrf` };
}

function writeProcIdentity(procRoot, pid, starttime, argv0 = '/opt/Antigravity/resources/bin/language_server') {
  const dir = join(procRoot, String(pid));
  mkdirSync(dir, { recursive: true });
  const fields = ['S', '1', ...Array(17).fill('0'), String(starttime), '8192', '42'];
  writeFileSync(join(dir, 'stat'), `${pid} (process ) name) ${fields.join(' ')}`);
  writeFileSync(join(dir, 'cmdline'), `${argv0}\0--fixture\0`);
}

test('discoverLiveHub requires a unique live PID matching the direct endpoint and CSRF token', async (t) => {
  const { env, paths } = sandbox(t);
  writeDaemonHub(paths, 701, { httpPort: 40401, csrfToken: 'daemon-csrf' });
  writeDaemonHub(paths, 702, { httpsPort: 40402, csrfToken: 'other-csrf' });
  const livePids = new Set([701, 702]);
  const probe = (address, csrfToken) => discoverLiveHub({
    ...env, ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrfToken,
  }, {
    appDataDir: paths.appDataDir,
    rpcFn: async () => ({ userStatus: { email: 'active@example.com' } }),
    isPidAliveFn: (pid) => livePids.has(pid),
  });
  assert.equal((await probe('127.0.0.1:40401', 'daemon-csrf')).pid, 701);
  assert.equal((await probe('https://127.0.0.1:40402/', 'other-csrf')).pid, 702);
  assert.equal((await probe('127.0.0.1:40403', 'daemon-csrf')).pid, 0);
  assert.equal((await probe('127.0.0.1:40401', 'other-csrf')).pid, 0);
  assert.equal((await probe('https://[::1]:40402/', 'other-csrf')).pid, 0);

  writeDaemonHub(paths, 703, { httpPort: 40401, csrfToken: 'daemon-csrf' });
  assert.equal((await probe('127.0.0.1:40401', 'daemon-csrf')).pid, 701);
  livePids.add(703);
  assert.equal((await probe('127.0.0.1:40401', 'daemon-csrf')).pid, 0);
});

test('discoverLiveHub filters out non-hub subclientType entries while accepting hub and legacy files', async (t) => {
  const { env, paths } = sandbox(t);
  writeDaemonHub(paths, 801, { httpPort: 40801, httpsPort: 0, csrfToken: 'legacy-csrf', lsVersion: '2.41.3' });
  writeDaemonHub(paths, 802, { httpPort: 40802, httpsPort: 0, csrfToken: 'hub-csrf', lsVersion: '2.43.0', subclientType: 'hub' });
  writeDaemonHub(paths, 803, { httpPort: 40803, httpsPort: 0, csrfToken: 'cli-csrf', lsVersion: '2.43.0', subclientType: 'cli' });
  const livePids = new Set([801, 802, 803]);
  const probed = [];
  const res = await discoverLiveHub(env, {
    appDataDir: paths.appDataDir,
    excludePids: [801],
    rpcFn: async (rpcEnv) => {
      probed.push(rpcEnv.ANTIGRAVITY_LS_ADDRESS);
      return { userStatus: { email: 'hub@example.com' } };
    },
    isPidAliveFn: (pid) => livePids.has(pid),
  });
  assert.equal(res?.pid, 802);
  assert.equal(res?.lsAddress, 'http://127.0.0.1:40802');
  assert.equal(probed.includes('http://127.0.0.1:40803'), false);

  const legacyOnly = await discoverLiveHub(env, {
    appDataDir: paths.appDataDir,
    excludePids: [802],
    rpcFn: async () => ({ userStatus: { email: 'legacy@example.com' } }),
    isPidAliveFn: (pid) => livePids.has(pid),
  });
  assert.equal(legacyOnly?.pid, 801);
});

test('runWorker excludes pre-existing Hubs and resumes only on the verified successor account', async (t) => {
  const { env, paths } = sandbox(t);
  writeActiveTokenRaw(paths, token('old@example.com'), env);
  const target = importAccount(paths, { credentialText: token('new@example.com'), env });
  writeDaemonHub(paths, 404, { httpPort: 4404, csrfToken: 'existing-daemon' });
  const { jobPath } = prepareSwitchJob(paths, { mode: 'switch', accountId: target.id, env, inPlaceSwitch: true, relaunchPauseMs: 5000, resume: { conversationId: 'conversation-1' } });
  const outgoing = hub(101, 'outgoing');
  const unrelated = hub(303, 'unrelated');
  const wrongAccount = hub(202, 'wrong-account');
  const successor = hub(505, 'successor');
  const candidates = [unrelated, wrongAccount, successor];
  const calls = [];
  const resumed = [];
  const pauses = [];
  await runWorker(jobPath, { ...env, SWITCHER_DRY_RUN: '0' }, paths.dataDir, {}, {
    rpcFn: async (rpcEnv, method) => {
      const addr = rpcEnv.ANTIGRAVITY_LS_ADDRESS;
      calls.push([method, addr]);
      if (method === 'Restart') return null;
      if (method !== 'GetUserStatus') return {};
      return { userStatus: { email: addr === successor.lsAddress ? ' NEW@example.com ' : 'old@example.com' } };
    },
    discoverFn: async (_env, { excludePids }) => {
      if (!excludePids) return outgoing;
      for (const pid of [101, 303, 404]) assert.ok(excludePids.has(pid));
      return candidates.shift();
    },
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [303],
    terminateLsPidsFn: async () => assert.fail('Unrelated process targeted for termination'),
    delayFn: async (ms) => pauses.push(ms),
    resumeFn: async (_paths, _resume, _env, options) => resumed.push(options),
    stopFn: async () => assert.fail('Unexpected full restart'),
    relaunchFn: () => assert.fail('Unexpected relaunch'),
    respawnTimeoutMs: 500,
    respawnPollMs: 0,
  });
  assert.deepEqual(calls, [
    ['AuthLogout', outgoing.lsAddress], ['Restart', outgoing.lsAddress], ['Exit', outgoing.lsAddress],
    ['GetUserStatus', wrongAccount.lsAddress], ['GetUserStatus', successor.lsAddress],
  ]);
  assert.deepEqual(pauses, [3000, 0]);
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].verifiedHub, successor);
  assert.deepEqual(resumed[0].previousHubPids, new Set([101, 303, 404]));
  assert.match(readFileSync(paths.logPath, 'utf8'), /IN_PLACE_SWITCH_OK pid=505/);
});

test('in-place switch waits through blank GetUserStatus results for the target email', async (t) => {
  const { env, paths } = sandbox(t);
  const successor = hub(808, 'successor');
  const statuses = [{}, { userStatus: { email: '   ' } }, { userStatus: { email: ' NEW@example.com ' } }];
  let statusChecks = 0;
  const result = await attemptInPlaceSwitch(paths, {
    mode: 'switch',
    targetEmail: ' new@example.com ',
    validatedTokenRaw: token('new@example.com'),
  }, env, 'linux', {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [],
    discoverFn: async (_env, { excludePids }) => {
      if (!excludePids) return hub(701, 'outgoing');
      return excludePids.has(successor.pid) ? null : successor;
    },
    rpcFn: async (_env, method) => method === 'GetUserStatus' ? statuses[statusChecks++] : {},
    delayFn: async () => {},
    respawnTimeoutMs: 500,
  });
  assert.equal(result.completed, true);
  assert.equal(statusChecks, 3);
});

test('new-login leaves an unattributed PID alone and waits for a confirmed signed-out state', async (t) => {
  const { env, paths } = sandbox(t);
  writeActiveTokenRaw(paths, token('old@example.com'), env);
  const outgoing = hub(0, 'outgoing');
  const successor = hub(808, 'successor');
  const statuses = [
    { userStatus: { email: 'other@example.com' } },
    { userStatus: { email: 'invalid-email' } },
    null,
    {},
  ];
  let statusChecks = 0;
  const result = await attemptInPlaceSwitch(paths, { mode: 'new-login' }, env, 'linux', {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [919],
    terminateLsPidsFn: async () => assert.fail('Unattributed PID targeted for termination'),
    discoverFn: async (_env, { excludePids }) => {
      if (!excludePids) return outgoing;
      assert.ok(excludePids.has(919));
      return excludePids.has(808) ? null : successor;
    },
    rpcFn: async (_env, method) => {
      if (method === 'AuthLogout') return {};
      if (method !== 'GetUserStatus') return null;
      return statuses[statusChecks++];
    },
    delayFn: async () => {},
    respawnTimeoutMs: 500,
  });
  assert.equal(result.completed, true);
  assert.equal(statusChecks, statuses.length);
  assert.equal(existsSync(paths.tokenPath), false);
});

test('auto-resume verifies account status over RPC and tries other Hubs on the same pass', async (t) => {
  const { env, paths } = sandbox(t);
  const previousHub = hub(701, 'previous');
  const wrongHub = { ...hub(702, 'wrong'), userStatus: { email: 'new@example.com' } };
  const blankHub = hub(703, 'blank');
  const targetHub = { ...hub(704, 'target'), userStatus: { email: 'old@example.com' } };
  const candidates = [previousHub, wrongHub, blankHub, targetHub];
  const exclusions = [];
  const verifiedAddresses = [];
  const execFn = t.mock.fn();
  const result = await resumeConversationAfterRelaunch(paths, { conversationId: 'conv-resume' }, env, {
    previousHubPids: new Set([previousHub.pid]),
    targetEmail: 'new@example.com',
    cmdInfo: { bin: 'fake-agentapi', prefixArgs: [] },
    postHubReadyDelayMs: 0,
    discoverFn: async (_env, { excludePids }) => {
      exclusions.push([...excludePids]);
      return candidates.find(({ pid }) => !excludePids.has(pid));
    },
    rpcFn: async (rpcEnv, method) => {
      if (method !== 'GetUserStatus') return {};
      const address = rpcEnv.ANTIGRAVITY_LS_ADDRESS;
      verifiedAddresses.push(address);
      if (address === targetHub.lsAddress) return { userStatus: { email: ' NEW@example.com ' } };
      if (address === blankHub.lsAddress) return {};
      return { userStatus: { email: 'old@example.com' } };
    },
    execFn,
  });
  assert.deepEqual(result, { ok: true, pid: targetHub.pid });
  assert.deepEqual(exclusions, [[701], [701, 702], [701, 702, 703]]);
  assert.deepEqual(verifiedAddresses, [wrongHub.lsAddress, blankHub.lsAddress, targetHub.lsAddress]);
  assert.equal(execFn.mock.callCount(), 1);
  const [, args, opts] = execFn.mock.calls[0].arguments;
  assert.equal(args[0], 'send-message');
  assert.equal(opts.env.ANTIGRAVITY_LS_ADDRESS, targetHub.lsAddress);
  assert.equal(opts.env.ANTIGRAVITY_CSRF_TOKEN, targetHub.csrfToken);
});

test('auto-resume caps discovery, verification, and polling by the remaining deadline', async (t) => {
  const { env, paths } = sandbox(t);
  let now = 5000;
  t.mock.method(Date, 'now', () => now);
  const budgets = [];
  const candidate = hub(702, 'candidate');
  const execFn = t.mock.fn();
  const result = await resumeConversationAfterRelaunch(paths, { conversationId: 'conv-resume' }, env, {
    targetEmail: 'new@example.com',
    cmdInfo: { bin: 'fake-agentapi', prefixArgs: [] },
    timeoutMs: 100,
    pollIntervalMs: 500,
    discoverFn: async (_env, { excludePids, timeoutMs }) => {
      budgets.push(['discover', timeoutMs]);
      if (excludePids.has(candidate.pid)) {
        now += 5;
        return null;
      }
      now += 60;
      return candidate;
    },
    rpcFn: async (_env, method, { timeoutMs }) => {
      budgets.push([method, timeoutMs]);
      now += 15;
      return {};
    },
    delayFn: async (ms) => {
      budgets.push(['sleep', ms]);
      now += ms;
    },
    execFn,
  });
  assert.deepEqual(result, { ok: false, reason: 'HUB_DISCOVERY_TIMEOUT' });
  assert.deepEqual(budgets, [['discover', 100], ['GetUserStatus', 40], ['discover', 25], ['sleep', 20]]);
  assert.equal(execFn.mock.callCount(), 0);
});

test('Linux identity must still match before SIGTERM and after the SIGKILL grace wait', async (t) => {
  const { root, env, paths } = sandbox(t);
  const procRoot = join(root, 'proc');
  const pid = 701;
  for (const [change, expectedSignals] of [
    ['pid reused before SIGTERM', []],
    ['executable changed before SIGTERM', []],
    ['pid reused during grace wait', ['SIGTERM']],
    ['same process', ['SIGTERM', 'SIGKILL']],
  ]) {
    await t.test(change, async () => {
      writeProcIdentity(procRoot, pid, 100);
      const signals = [];
      const result = await attemptInPlaceSwitch(paths, { mode: 'new-login' }, env, 'linux', {
        procRoot,
        isDesktopGuiRunningFn: () => true,
        getLsPidsFn: () => [pid],
        discoverFn: async () => hub(pid, 'outgoing'),
        rpcFn: async (_env, method) => {
          if (method === 'Restart' && change === 'pid reused before SIGTERM') writeProcIdentity(procRoot, pid, 200);
          if (method === 'Restart' && change === 'executable changed before SIGTERM') {
            writeProcIdentity(procRoot, pid, 100, '/usr/bin/less');
          }
          return method === 'AuthLogout' ? {} : null;
        },
        signalFn: (target, signal) => signals.push([target, signal]),
        delayFn: async (ms) => {
          assert.equal(ms, 1500);
          if (change === 'pid reused during grace wait') writeProcIdentity(procRoot, pid, 300);
        },
        lsKillWaitMs: 0,
        respawnTimeoutMs: 0,
      });
      assert.equal(result.completed, false);
      assert.deepEqual(signals, expectedSignals.map((signal) => [pid, signal]));
    });
  }
});

test('respawn discovery, account verification, and sleep share one deadline', async (t) => {
  const { env, paths } = sandbox(t);
  let now = 5000;
  t.mock.method(Date, 'now', () => now);
  const budgets = [];
  const result = await attemptInPlaceSwitch(paths, { mode: 'new-login' }, env, 'linux', {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [],
    discoverFn: async (_env, { excludePids, timeoutMs }) => {
      if (!excludePids) return { ...hub(701, 'outgoing'), userStatus: { email: 'old@example.com' } };
      budgets.push(['discover', timeoutMs]);
      if (excludePids.has(702)) {
        now += 10;
        return null;
      }
      now += 60;
      return hub(702, 'successor');
    },
    rpcFn: async (_env, method, { timeoutMs }) => {
      if (method !== 'GetUserStatus') return {};
      budgets.push(['verify', timeoutMs]);
      now += 15;
      return { userStatus: { email: 'old@example.com' } };
    },
    delayFn: async (ms) => {
      budgets.push(['sleep', ms]);
      now += ms;
    },
    respawnTimeoutMs: 100,
    respawnPollMs: 500,
  });
  assert.equal(result.completed, false);
  assert.deepEqual(budgets, [['discover', 100], ['verify', 40], ['discover', 25], ['sleep', 15]]);
  assert.equal(now, 5100);
});

test('respawn aborts a discovery that does not settle within the remaining time', { timeout: 2000 }, async (t) => {
  const { env, paths } = sandbox(t);
  let signal;
  const result = await attemptInPlaceSwitch(paths, { mode: 'new-login' }, env, 'linux', {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [],
    rpcFn: async () => ({}),
    discoverFn: async (_env, options) => {
      if (!options.excludePids) return hub(701, 'outgoing');
      signal = options.signal;
      return new Promise(() => {});
    },
    respawnTimeoutMs: 20,
  });
  assert.equal(result.completed, false);
  assert.equal(signal?.aborted, true);
});

test('a failed credential write after AuthLogout restores the outgoing raw credential and reloads it', async (t) => {
  const { env, paths } = sandbox(t);
  const outgoing = token('old@example.com') + '\n';
  writeActiveTokenRaw(paths, outgoing, env);
  const target = importAccount(paths, { credentialText: token('new@example.com'), env });
  const { jobPath } = prepareSwitchJob(paths, { mode: 'switch', accountId: target.id, env, inPlaceSwitch: true });
  const calls = [];
  let reloaded;
  await assert.rejects(runWorker(jobPath, env, paths.dataDir, {}, {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [],
    discoverFn: async () => hub(701, 'outgoing'),
    rpcFn: async (_env, method) => {
      calls.push(method);
      if (method === 'AuthLogout') unlinkSync(paths.tokenPath);
      if (method === 'Restart') reloaded = readFileSync(paths.tokenPath, 'utf8');
      return {};
    },
    applyCredentialsFn: () => {
      writeActiveTokenRaw(paths, token('new@example.com'), env);
      throw new Error('MOCK_CREDENTIAL_WRITE_FAILED');
    },
    stopFn: async () => assert.fail('Unexpected full restart'),
    relaunchFn: () => assert.fail('Unexpected relaunch'),
  }), /MOCK_CREDENTIAL_WRITE_FAILED/);
  assert.deepEqual(calls, ['AuthLogout', 'Restart']);
  assert.equal(reloaded, outgoing);
  assert.equal(readFileSync(paths.tokenPath, 'utf8'), outgoing);
  assert.match(readFileSync(paths.logPath, 'utf8'), /IN_PLACE_CREDENTIAL_WRITE_FAILED/);
});

test('rollback restores prior absence and reloads via Exit even if logging fails after AuthLogout', async (t) => {
  const { env, paths } = sandbox(t);
  const calls = [];
  let hadTokenOnExit;
  await assert.rejects(attemptInPlaceSwitch(paths, { mode: 'new-login' }, env, 'linux', {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [],
    discoverFn: async () => hub(701, 'outgoing'),
    rpcFn: async (_env, method) => {
      calls.push(method);
      if (method === 'AuthLogout') mkdirSync(paths.logPath);
      if (method === 'Restart') return null;
      if (method === 'Exit') hadTokenOnExit = existsSync(paths.tokenPath);
      return {};
    },
    applyCredentialsFn: () => {
      writeActiveTokenRaw(paths, token('new@example.com'), env);
      throw new Error('MOCK_CREDENTIAL_WRITE_FAILED');
    },
  }), /MOCK_CREDENTIAL_WRITE_FAILED/);
  assert.deepEqual(calls, ['AuthLogout', 'Restart', 'Exit']);
  assert.equal(hadTokenOnExit, false);
  assert.equal(existsSync(paths.tokenPath), false);
});

test('worker reports CREDENTIAL_ROLLBACK_FAILED when it cannot restore the active token', async (t) => {
  const { env, paths } = sandbox(t);
  writeActiveTokenRaw(paths, token('old@example.com'), env);
  const { jobPath } = prepareSwitchJob(paths, { mode: 'new-login', env, inPlaceSwitch: true });
  const rpcFn = t.mock.fn(async () => ({}));
  await assert.rejects(runWorker(jobPath, env, paths.dataDir, {}, {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [],
    discoverFn: async () => hub(701, 'outgoing'),
    rpcFn,
    applyCredentialsFn: () => {
      unlinkSync(paths.tokenPath);
      mkdirSync(paths.tokenPath);
      throw new Error('MOCK_CREDENTIAL_WRITE_FAILED');
    },
    stopFn: async () => assert.fail('Unexpected full restart'),
    relaunchFn: () => assert.fail('Unexpected relaunch'),
  }), { message: 'CREDENTIAL_ROLLBACK_FAILED' });
  assert.deepEqual(rpcFn.mock.calls.map(({ arguments: args }) => args[1]), ['AuthLogout']);
  assert.equal(isSwitchLockActive(paths), false);
});

test('tasklist memory CSV handles locale separators, duplicate PIDs, and win32 versus WSL images', () => {
  const csv = '"Antigravity.exe","41","Console","1","1.234 K"\r\n"language_server.exe","42","Console","1","2,345 K"\r\n"ANTIGRAVITY.EXE","41","Console","1","9 K"';
  const win = parseTasklistMemoryCsv(csv, { imageNames: ['antigravity.exe', 'language_server.exe'] });
  assert.deepEqual(win.pids, [41, 42]);
  assert.equal(win.totalKb, 3579);
  assert.equal(parseTasklistMemoryCsv(csv).totalKb, 1234);
  assert.equal(parseTasklistMemoryCsv(csv.replaceAll('1.234 K', '1 234 K')).totalKb, 1234);
});

test('Linux proc scan walks orphan sidecar and language server descendants once', (t) => {
  const { root } = sandbox(t); const proc = join(root, 'proc'); mkdirSync(proc);
  const add = (pid, ppid, argv, rss) => { const d = join(proc, String(pid)); mkdirSync(d); writeFileSync(join(d, 'stat'), `${pid} (fake) S ${ppid} 0`); writeFileSync(join(d, 'cmdline'), argv.join('\0')); writeFileSync(join(d, 'status'), `Name:\tfake\nVmRSS:\t${rss} kB\n`); };
  add(10, 1, ['/opt/Antigravity/resources/bin/language_server'], 100);
  add(11, 10, ['/opt/Antigravity/antigravity'], 40);
  add(12, 1, ['/usr/bin/node', '/x/sidecar_sdk/register_loader.js'], 30);
  add(13, 12, ['/usr/bin/node', '/x/child.js'], 20);
  add(14, 13, ['/usr/bin/worker'], 10);
  add(15, 10, ['/usr/bin/node', '/x/sidecar_sdk/register_loader.js'], 5);
  add(16, 15, ['/usr/bin/worker'], 3);
  const result = scanLinuxProcMemory({ procRoot: proc, uid: -1, includeDesktop: true });
  assert.deepEqual(result, { serverKb: 208, appKb: 0, totalKb: 208, processCount: 7 });
});

test('Darwin process scans recognize scoped language servers with spaces in the path', () => {
  const appServer = '/Users/Jane Doe/Applications/Antigravity.app/Contents/Resources/bin/language_server';
  const processes = [
    [50010, 1, 100, '/Antigravity.app/Contents/MacOS/Antigravity'],
    [50011, 50010, 40, appServer + ' --fixture'],
    [50012, 50011, 5, 'child'],
    [50013, 1, 800, 'less ' + appServer],
    [50014, 1, 800, '/usr/bin/less ' + appServer],
    [50015, 1, 800, '/opt/other-editor/bin/language_server --fixture'],
    [50016, 1, 30, '/Users/Jane Doe/.antigravity-server/bin/stable/language_server'],
    [50017, 1, 800, '/Users/Jane Doe/.antigravity-server/bin/language_server-helper'],
    [50018, 1, 800, '/usr/bin/less --file=' + appServer],
  ];
  const result = parseDarwinPsMemory(processes.map((entry) => entry.join(' ')).join('\n'));
  assert.deepEqual(result, { serverKb: 75, appKb: 100, totalKb: 175, processCount: 4 });
  assert.deepEqual(findDarwinAntigravityPids({
    execFn: (bin, args) => {
      assert.equal(bin, '/bin/ps');
      assert.deepEqual(args, ['-ww', '-eo', 'pid=,args=']);
      return processes.map(([pid, , , command]) => pid + ' ' + command).join('\n');
    },
  }), { guiPids: [50010], lsPids: [50011, 50016] });
});

test('WSL memory accounts for Windows language_server.exe as well as Linux servers', async (t) => {
  const { root, env } = sandbox(t);
  const procRoot = join(root, 'proc');
  writeProcIdentity(procRoot, 42, 100);
  writeFileSync(join(procRoot, '42', 'status'), 'VmRSS:\t3072 kB\n');
  const sample = await measureAntigravityMemory(env, {
    runtime: 'wsl', procRoot, uid: -1,
    execFileAsyncFn: async (exe, args) => {
      assert.match(exe, /\/tasklist\.exe$/);
      assert.deepEqual(args, ['/FO', 'CSV', '/NH']);
      return { stdout: '"Antigravity.exe","41","Console","1","1,024 K"\n"language_server.exe","42","Console","1","2,048 K"' };
    },
  });
  assert.deepEqual(sample, { runtime: 'wsl', totalMb: 6, appMb: 1, serverMb: 5, processCount: 3 });
});

test('guard settings parse explicit boolean strings and fall back for other input', () => {
  const result = normalizeGuardSettings({
    alertEnabled: 'false', autoSwitchEnabled: 'false', autoResumeEnabled: 'true',
    inPlaceSwitchEnabled: 'false', watchWeekly: 'false', watch5h: 0, skipOnboardingPrompt: 'true',
  });
  assert.equal(result.alertEnabled, false);
  assert.equal(result.autoSwitchEnabled, false);
  assert.equal(result.autoResumeEnabled, false);
  assert.equal(result.inPlaceSwitchEnabled, false);
  assert.equal(result.watchWeekly, false);
  assert.equal(result.watch5h, true);
  assert.equal(result.skipOnboardingPrompt, true);
  assert.equal(normalizeGuardSettings({ autoSwitchEnabled: 'true', autoResumeEnabled: 'false' }).autoResumeEnabled, false);
  assert.equal(normalizeGuardSettings({ autoSwitchEnabled: 'true' }, { autoSwitchEnabled: 'false', autoResumeEnabled: 'true' }).autoResumeEnabled, false);
});

test('memory cap forces full restart at the configured boundary and migrates legacy settings', () => {
  const settings = { inPlaceSwitchEnabled: true, memoryMaxMb: 4096 };
  assert.equal(shouldForceFullRestartForMemory({ totalMb: 4095 }, settings), false);
  assert.equal(shouldForceFullRestartForMemory({ totalMb: 4096 }, settings), true);
  assert.equal(shouldForceFullRestartForMemory({ totalMb: 4200 }, settings), true);
  assert.equal(shouldForceFullRestartForMemory({ totalMb: 4200 }, { ...settings, inPlaceSwitchEnabled: false }), false);
  assert.equal(shouldForceFullRestartForMemory({ totalMb: 0 }, settings), false);
  assert.equal(normalizeGuardSettings({ memoryThresholdMb: 6144 }).memoryMaxMb, 6144);
  assert.equal(DEFAULT_GUARD_SETTINGS.memoryMaxMb, 4096);
});

test('createMemoryMonitor caches for 30 seconds, coalesces, force refreshes, protects invalidation epochs, and writes no files', async (t) => {
  const { env, paths } = sandbox(t); let now = 100; let probes = 0; let release;
  const monitor = createMemoryMonitor({ env, nowFn: () => now, measureFn: async () => { probes++; if (probes === 1) await new Promise(r => { release = r; }); return { runtime: 'test', totalMb: probes * 100, appMb: 50, serverMb: 50, processCount: 2 }; } });
  const first = monitor.sample(); const second = monitor.sample();
  await new Promise(r => setTimeout(r, 0)); assert.equal(probes, 1); release();
  assert.deepEqual(await first, await second); assert.equal(probes, 1);
  now += 29_999; await monitor.sample(); assert.equal(probes, 1);
  await monitor.sample({ forceRefresh: true }); assert.equal(probes, 2);
  now += 30_000; await monitor.sample(); assert.equal(probes, 3);
  now += 5_001;
  await monitor.sample();
  assert.equal(probes, 3);
  await monitor.sample({ maxAgeMs: 5_000 });
  assert.equal(probes, 4);
  let staleProbes = 0;
  let finishFirst;
  let finishSecond;
  const stale = createMemoryMonitor({
    env,
    measureFn: () => {
      staleProbes += 1;
      if (staleProbes === 1) return new Promise((r) => { finishFirst = r; });
      return new Promise((r) => { finishSecond = r; });
    },
  });
  const pending = stale.sample();
  await new Promise((r) => setTimeout(r, 0));
  stale.invalidate();
  const fresh = stale.sample();
  await Promise.resolve();
  assert.equal(staleProbes, 2);
  finishFirst({ runtime: 'test', totalMb: 999, appMb: 500, serverMb: 499, processCount: 3 });
  await pending;
  const coalesced = stale.sample();
  await Promise.resolve();
  assert.equal(staleProbes, 2);
  finishSecond({ runtime: 'test', totalMb: 222, appMb: 122, serverMb: 100, processCount: 3 });
  assert.equal((await fresh).totalMb, 222);
  assert.deepEqual(await fresh, await coalesced);
  assert.equal((await stale.sample()).totalMb, 222);
  assert.deepEqual(readdirSync(paths.dataDir), []);
});

test('in-place switch targets only the attributed PID and falls back once on respawn timeout', async (t) => {
  const { root, env, paths } = sandbox(t);
  const procRoot = join(root, 'proc');
  writeProcIdentity(procRoot, 501, 100);
  writeActiveTokenRaw(paths, token('old@example.com'), env);
  const target = importAccount(paths, { credentialText: token('new@example.com'), env });
  const { jobPath } = prepareSwitchJob(paths, {
    mode: 'switch',
    accountId: target.id,
    env,
    inPlaceSwitch: true,
    relaunchPauseMs: 4500,
  });
  const terminated = [];
  let stopped = 0;
  let relaunched = 0;
  const pauses = [];
  await runWorker(jobPath, { ...env, SWITCHER_DRY_RUN: '0' }, paths.dataDir, {}, {
    procRoot,
    rpcFn: async (_env, method) => (method === 'Restart' ? null : {}),
    discoverFn: async (_env, opts) => (opts?.excludePids ? null : { pid: 501, lsAddress: 'http://old', csrfToken: 'csrf' }),
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => [501, 999],
    terminateLsPidsFn: async (pids) => { terminated.push(...pids); },
    delayFn: async (ms) => { pauses.push(ms); },
    stopFn: async () => { stopped++; return {}; },
    relaunchFn: () => { relaunched++; return 'RELAUNCH_OK'; },
    lsExitWaitMs: 0,
    lsKillWaitMs: 0,
    respawnTimeoutMs: 0,
    respawnPollMs: 0,
  });
  assert.deepEqual(terminated, [501]);
  assert.equal(stopped, 1);
  assert.equal(relaunched, 1);
  assert.deepEqual(pauses, [2500]);
});

test('worker rechecks the persisted memory cap after a fixed delay or an idle wait', async (t) => {
  for (const wait of ['delay', 'conversation']) {
    await t.test(wait, async (t) => {
      const { env, paths } = sandbox(t);
      const target = importAccount(paths, { credentialText: token('new@example.com'), env });
      const { jobPath } = prepareSwitchJob(paths, {
        mode: 'switch',
        accountId: target.id,
        env,
        inPlaceSwitch: true,
        memoryMaxMb: 3072,
        ...(wait === 'delay' ? { delayMs: 4000 } : { waitConversationIdle: { conversationId: 'conv-idle', minDelayMs: 0 } }),
      });
      const key = getOrCreateKey(paths, env);
      assert.equal(decryptPayload(JSON.parse(readFileSync(jobPath, 'utf8')), key).memoryMaxMb, 3072);

      const events = [];
      await runWorker(jobPath, env, paths.dataDir, {}, {
        delayFn: async (ms) => { events.push('delay ' + ms); },
        rpcFn: async (_env, method) => {
          events.push(method);
          return { trajectorySummaries: {} };
        },
        measureMemoryFn: async () => {
          events.push('measure');
          return { totalMb: 3072 };
        },
        isDesktopGuiRunningFn: () => assert.fail('Unexpected in-place switch'),
        stopFn: async () => { events.push('stop'); },
        relaunchFn: () => { events.push('relaunch'); return 'RELAUNCH_OK'; },
      });
      assert.deepEqual(events, [wait === 'delay' ? 'delay 4000' : 'GetAllCascadeTrajectories', 'measure', 'stop', 'relaunch']);
      assert.match(readFileSync(paths.logPath, 'utf8'), /MEMORY_CAP_FALLBACK totalMb=3072 maxMb=3072/);
    });
  }
});

test('sidecar and MCP switch without restart below memoryMaxMb and auto-fallback to full restart at cap', async (t) => {
  const { env, paths } = sandbox(t);
  writeActiveTokenRaw(paths, token('active@example.com'), env);
  importAccount(paths, { credentialText: token('active@example.com'), label: 'Active', env });
  const backup = importAccount(paths, { credentialText: token('backup@example.com'), label: 'Backup', env });
  saveGuardSettings(paths, { inPlaceSwitchEnabled: true, memoryMaxMb: 3800, autoSwitchEnabled: true });

  let currentMb = 1800;
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  let probeCount = 0;
  const spawnedJobs = [];
  const dispatch = await startSidecar(t, env, {
    allowInPlaceSwitch: true,
    getUserStatus: async () => ({ lsConnected: true, email: 'active@example.com', tierName: 'Google AI Pro' }),
    measureMemoryFn: async () => {
      probeCount += 1;
      return { runtime: 'wsl', totalMb: currentMb, appMb: 1200, serverMb: currentMb - 1200, processCount: 12 };
    },
    spawnWorker: async (jobPath, dataDir, workerEnv) => spawnedJobs.push({ jobPath, dataDir, workerEnv }),
  });
  const post = async (url, body) => (await dispatch(url, body)).json();

  const stateBelow = await post('/api/state', { forceMemoryRefresh: true });
  assert.equal(stateBelow.memoryUsage.totalMb, 1800);
  const swBelow = await post('/api/accounts/switch', { id: backup.id });
  assert.equal(swBelow.inPlaceSwitch, true);
  assert.equal(swBelow.memoryCapReached, false);
  const key = getOrCreateKey(paths, env, { useKeyring: false });
  const jobBelow = decryptPayload(JSON.parse(readFileSync(spawnedJobs[0].jobPath, 'utf8')), key);
  assert.equal(jobBelow.inPlaceSwitch, true);
  assert.equal(jobBelow.memoryMaxMb, 3800);
  assert.equal(probeCount, 1);
  assert.equal(stateBelow.memoryUsage.fetchedAtMs, now);

  await runWorker(spawnedJobs[0].jobPath, { ...spawnedJobs[0].workerEnv, SWITCHER_DRY_RUN: '1' }, spawnedJobs[0].dataDir);
  currentMb = 4300;
  now += 5_001;
  assert.equal((await post('/api/state')).memoryUsage.totalMb, 1800);
  const swCap = await post('/api/accounts/switch', { id: backup.id });
  assert.equal(swCap.inPlaceSwitch, false);
  assert.equal(swCap.memoryCapReached, true);
  assert.match(swCap.message, /已达上限/);
  const jobCap = decryptPayload(JSON.parse(readFileSync(spawnedJobs[1].jobPath, 'utf8')), key);
  assert.equal(jobCap.inPlaceSwitch, false);
  assert.equal(Object.hasOwn(jobCap, 'memoryMaxMb'), false);
  assert.match(readFileSync(paths.logPath, 'utf8'), /MEMORY_CAP_FALLBACK totalMb=4300 maxMb=3800/);
  assert.equal(probeCount, 2);
  await runWorker(spawnedJobs[1].jobPath, { ...spawnedJobs[1].workerEnv, SWITCHER_DRY_RUN: '1' }, spawnedJobs[1].dataDir);

  // When inPlaceSwitchEnabled is false, /api/state makes 0 memory probes
  await post('/api/settings/update', { inPlaceSwitchEnabled: false });
  const probesBefore = probeCount;
  const stateDisabled = await post('/api/state', { forceMemoryRefresh: true });
  assert.equal(stateDisabled.memoryUsage, null);
  assert.equal(probeCount, probesBefore);

  // MCP get_switcher_status and switch_account honor memoryMaxMb cap too
  saveGuardSettings(paths, { inPlaceSwitchEnabled: true, memoryMaxMb: 3800, autoSwitchEnabled: true });
  const mcpJobs = [];
  currentMb = 1800;
  const mcp = createMcpHandlers({
    env,
    allowInPlaceSwitch: true,
    discoverLiveHub: async () => null,
    detectActiveWork: async () => ({ busy: false, items: [] }),
    callLsRpc: async () => null,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: currentMb }),
    spawnWorker: async (jobPath, dataDir, workerEnv) => { mcpJobs.push({ jobPath, dataDir, workerEnv }); },
  });
  const callMcp = async (name, args = {}) => {
    const res = await mcp.handleToolCall(name, args);
    return JSON.parse(res.content[0].text);
  };
  const statusRes = await callMcp('get_switcher_status');
  assert.equal(statusRes.memoryUsage.totalMb, 1800);
  assert.equal((await callMcp('switch_account', { accountId: backup.id })).inPlaceSwitch, true);
  const [mcpBelow] = mcpJobs;
  assert.equal(decryptPayload(JSON.parse(readFileSync(mcpBelow.jobPath, 'utf8')), key).memoryMaxMb, 3800);
  await runWorker(mcpBelow.jobPath, { ...mcpBelow.workerEnv, SWITCHER_DRY_RUN: '1' }, mcpBelow.dataDir);
  currentMb = 5120;
  now += 5_001;
  const mcpSwitch = await callMcp('switch_account', { accountId: backup.id });
  assert.equal(mcpSwitch.inPlaceSwitch, false);
  assert.equal(mcpSwitch.memoryCapReached, true);
  const mcpJob = decryptPayload(JSON.parse(readFileSync(mcpJobs[1].jobPath, 'utf8')), key);
  assert.equal(mcpJob.inPlaceSwitch, false);
});

test('expired switch locks respect live owners and EPERM, but can reclaim dead owners', async (t) => {
  const { env, paths } = sandbox(t);
  const first = acquireSwitchLock(paths, { owner: 'sidecar' });
  assert.equal(first.ok, true);
  assert.deepEqual(acquireSwitchLock(paths, { owner: 'mcp' }), { ok: false });

  const stale = JSON.parse(readFileSync(paths.switchLockPath, 'utf8'));
  const job = prepareSwitchJob(paths, { mode: 'restart', env });
  writeFileSync(paths.switchLockPath, JSON.stringify({ ...stale, createdAtMs: Date.now() - 30_001 }));
  assert.deepEqual(acquireSwitchLock(paths, { owner: 'mcp' }), { ok: false });
  let killError = 'EPERM';
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, stale.pid);
    assert.equal(signal, 0);
    throw Object.assign(new Error(killError), { code: killError });
  });
  assert.equal(isSwitchLockActive(paths, { ttlMs: 30_000 }), true);
  assert.deepEqual(acquireSwitchLock(paths, { owner: 'mcp' }), { ok: false });

  killError = 'ESRCH';
  assert.equal(isSwitchLockActive(paths, { ttlMs: 30_000 }), false);
  const next = acquireSwitchLock(paths, { owner: 'mcp' });
  assert.equal(next.ok, true);
  assert.notEqual(next.token, first.token);
  assert.equal(releaseSwitchLock(paths, first.token), false);
  await assert.rejects(runWorker(job.jobPath, {
    ...env, SWITCHER_DRY_RUN: '1', SWITCHER_SWITCH_LOCK_TOKEN: first.token,
  }), /SWITCH_LOCK_LOST/);
  assert.equal(existsSync(job.jobPath), true);
  assert.equal(JSON.parse(readFileSync(paths.switchLockPath, 'utf8')).owner, 'mcp');
  assert.equal(releaseSwitchLock(paths, next.token), true);
  assert.equal(existsSync(paths.switchLockPath), false);

  acquireSwitchLock(paths);
  const oldOwner = JSON.parse(readFileSync(paths.switchLockPath, 'utf8'));
  writeFileSync(paths.switchLockPath, JSON.stringify({ ...oldOwner, createdAtMs: Date.now() - 10 * 60_000 - 1 }));
  killError = 'EPERM';
  const reclaimed = acquireSwitchLock(paths);
  assert.equal(reclaimed.ok, true);
  assert.equal(releaseSwitchLock(paths, reclaimed.token), true);

  mkdirSync(paths.switchLockPath);
  assert.deepEqual(acquireSwitchLock(paths), { ok: false });
  assert.equal(releaseSwitchLock(paths, next.token), false);
});

test('a directly launched worker must acquire the lock and recheck it before writing credentials', async (t) => {
  const { env, paths } = sandbox(t);
  const outgoing = token('old@example.com');
  writeActiveTokenRaw(paths, outgoing, env);
  const target = importAccount(paths, { credentialText: token('new@example.com'), env });
  const { jobPath } = prepareSwitchJob(paths, { mode: 'switch', accountId: target.id, env });
  const dispatcher = acquireSwitchLock(paths, { owner: 'sidecar' });
  await assert.rejects(runWorker(jobPath, { ...env, SWITCHER_DRY_RUN: '1' }), /SWITCH_IN_PROGRESS/);
  assert.equal(existsSync(jobPath), true);
  assert.equal(releaseSwitchLock(paths, dispatcher.token), true);

  const replacement = 'fixture-replacement-token';
  await assert.rejects(runWorker(jobPath, env, paths.dataDir, {}, {
    stopFn: async () => {
      const lock = JSON.parse(readFileSync(paths.switchLockPath, 'utf8'));
      assert.equal(lock.owner, 'worker');
      assert.equal(lock.pid, process.pid);
      writeFileSync(paths.switchLockPath, JSON.stringify({ ...lock, token: replacement }));
    },
    relaunchFn: () => assert.fail('Unexpected relaunch'),
  }), /SWITCH_LOCK_LOST/);
  assert.equal(readFileSync(paths.tokenPath, 'utf8'), outgoing);
  assert.equal(JSON.parse(readFileSync(paths.switchLockPath, 'utf8')).token, replacement);
});

test('force "false" respects active-work guards on Sidecar and MCP', async (t) => {
  const { env, paths } = sandbox(t);
  const target = importAccount(paths, { credentialText: token('backup@example.com'), env });
  saveGuardSettings(paths, { autoSwitchEnabled: true });
  const spawnWorker = t.mock.fn();
  const detectActiveWork = t.mock.fn(async () => ({ busy: true, count: 1, items: [{ kind: 'conversation' }] }));
  const post = await startSidecar(t, env, { spawnWorker, detectActiveWork });
  for (const route of ['/api/accounts/switch', '/api/accounts/new-login', '/api/app/restart']) {
    const response = await post(route, { id: target.id, force: 'false' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'ACTIVE_WORK_RUNNING');
  }

  const mcp = createMcpHandlers({
    env, spawnWorker, detectActiveWork,
    discoverLiveHub: async () => null,
    callLsRpc: async () => null,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 500 }),
  });
  const result = await mcp.handleToolCall('switch_account', { accountId: target.id, force: 'false' });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, 'ACTIVE_WORK_RUNNING');
  assert.equal(detectActiveWork.mock.callCount(), 4);
  assert.equal(spawnWorker.mock.callCount(), 0);
  assert.equal(isSwitchLockActive(paths), false);
});

test('Sidecar and MCP contend for one file lock across processes and workers release it on success or failure', async (t) => {
  const { root, env, paths } = sandbox(t);
  const target = importAccount(paths, { credentialText: token('backup@example.com'), env });
  saveGuardSettings(paths, { autoSwitchEnabled: true });
  const jobs = [];
  const spawnWorker = async (jobPath, dataDir, workerEnv) => jobs.push({ jobPath, dataDir, workerEnv });
  const post = await startSidecar(t, env, { spawnWorker });
  const args = { accountId: target.id };
  assert.equal((await post('/api/accounts/switch', { id: target.id })).status, 200);
  assert.equal(JSON.parse(readFileSync(paths.switchLockPath, 'utf8')).owner, 'sidecar');
  assert.equal((await (await post('/api/state')).json()).switching, true);

  const responsePath = join(root, 'mcp-response.json');
  await execFileAsync(process.execPath, [
    '--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs';
      const { createMcpHandlers } = await import(process.argv[1]);
      const mcp = createMcpHandlers({
        discoverLiveHub: async () => null,
        detectActiveWork: async () => ({ busy: false }),
        measureMemoryFn: async () => ({ runtime: 'test', totalMb: 500 }),
        spawnWorker: async () => { throw new Error('Unexpected worker dispatch'); },
      });
      const result = await mcp.handleToolCall('switch_account', { accountId: process.argv[2] });
      writeFileSync(process.argv[3], JSON.stringify(result));
    `, new URL('../../../scripts/mcp-server.mjs', import.meta.url).href, target.id, responsePath,
  ], { env: { ...process.env, ...env }, timeout: 5000 });
  const blockedMcp = JSON.parse(readFileSync(responsePath, 'utf8'));
  assert.equal(blockedMcp.isError, true);
  assert.equal(JSON.parse(blockedMcp.content[0].text).code, 'SWITCH_IN_PROGRESS');
  assert.equal(readdirSync(paths.jobsDir).length, 1);

  const [sidecarJob] = jobs;
  await execFileAsync(process.execPath, [workerPath, sidecarJob.jobPath, sidecarJob.dataDir], {
    env: { ...sidecarJob.workerEnv, SWITCHER_DRY_RUN: '1' }, timeout: 5000,
  });
  assert.equal(existsSync(paths.switchLockPath), false);
  assert.equal((await (await post('/api/state')).json()).switching, false);

  const mcp = createMcpHandlers({
    env, spawnWorker,
    discoverLiveHub: async () => null,
    detectActiveWork: async () => ({ busy: false }),
    callLsRpc: async () => null,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 500 }),
  });
  const mcpResult = await mcp.handleToolCall('switch_account', args);
  assert.equal(JSON.parse(mcpResult.content[0].text).switching, true);
  assert.equal(JSON.parse(readFileSync(paths.switchLockPath, 'utf8')).owner, 'mcp');
  assert.equal((await (await post('/api/state')).json()).switching, true);

  const otherSidecar = await startSidecar(t, env);
  const blockedSidecar = await otherSidecar('/api/accounts/switch', { id: target.id });
  assert.equal(blockedSidecar.status, 409);
  assert.equal((await blockedSidecar.json()).code, 'SWITCH_IN_PROGRESS');
  assert.equal(jobs.length, 2);

  const [, mcpJob] = jobs;
  writeFileSync(mcpJob.jobPath, '{}');
  await assert.rejects(runWorker(mcpJob.jobPath, { ...mcpJob.workerEnv, SWITCHER_DRY_RUN: '1' }, mcpJob.dataDir), /INVALID_ENCRYPTED_ENVELOPE/);
  assert.equal(existsSync(paths.switchLockPath), false);
  unlinkSync(paths.logPath);
  mkdirSync(paths.logPath);
  const finalState = await post('/api/state');
  assert.equal(finalState.status, 200);
  const { switching, logs } = await finalState.json();
  assert.equal(switching, false);
  assert.deepEqual(logs, []);
});

test('job preparation and dispatch failures release the Sidecar and MCP lock', async (t) => {
  const { env, paths } = sandbox(t);
  const target = importAccount(paths, { credentialText: token('backup@example.com'), env });
  saveGuardSettings(paths, { autoSwitchEnabled: true });
  const spawnWorker = t.mock.fn(async () => { throw new Error('MOCK_SPAWN_FAILED'); });
  const post = await startSidecar(t, env, { spawnWorker });
  assert.equal((await post('/api/accounts/switch', { id: 'invalid-id' })).status, 400);
  assert.equal(spawnWorker.mock.callCount(), 0);
  assert.equal(existsSync(paths.switchLockPath), false);
  assert.equal((await post('/api/accounts/switch', { id: target.id })).status, 500);
  assert.equal(spawnWorker.mock.callCount(), 1);
  assert.equal(existsSync(paths.switchLockPath), false);

  const mcp = createMcpHandlers({
    env, spawnWorker,
    discoverLiveHub: async () => null,
    detectActiveWork: async () => ({ busy: false }),
    callLsRpc: async () => null,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 500 }),
  });
  await assert.rejects(mcp.handleToolCall('switch_account', { accountId: target.id }), /MOCK_SPAWN_FAILED/);
  assert.equal(spawnWorker.mock.callCount(), 2);
  assert.equal(existsSync(paths.switchLockPath), false);
});

test('account usage preserves the quota alert for a saved snapshot and tolerates a failed alert write', async (t) => {
  const { env, paths } = sandbox(t);
  const credentials = token('active@example.com');
  writeActiveTokenRaw(paths, credentials, env);
  const active = importAccount(paths, { credentialText: credentials, env });
  const summary = { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.02 }] }] };
  upsertQuotaSnapshot(paths, { accountId: active.id, summary });
  const original = JSON.stringify({ v: 1, activeAccountId: active.id, weeklyPercent: 95 }) + '\n';
  writeFileSync(paths.quotaAlertPath, original);
  let liveQuota = null;
  const post = await startSidecar(t, env, {
    getUserStatus: async () => ({ lsConnected: true, email: 'active@example.com', tierName: 'Pro' }),
    callLsRpc: async () => liveQuota,
  });
  const usage = () => post('/api/accounts/usage', { id: active.id, forceRefresh: true });
  const saved = await usage();
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).source, 'snapshot');
  assert.equal(readFileSync(paths.quotaAlertPath, 'utf8'), original);

  liveQuota = summary;
  assert.equal((await (await usage()).json()).source, 'live');
  assert.equal(JSON.parse(readFileSync(paths.quotaAlertPath, 'utf8')).weeklyPercent, 2);
  unlinkSync(paths.quotaAlertPath);
  mkdirSync(paths.quotaAlertPath);
  const live = await usage();
  assert.equal(live.status, 200);
  assert.equal((await live.json()).source, 'live');
});

test('in-place switch succeeds when Electron reuses ANTIGRAVITY_SERVER_CSRF_TOKEN and OS recycles a stale historical daemon hub_*.json PID', async (t) => {
  const { env, paths } = sandbox(t);
  const daemonDir = join(paths.appDataDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
  // Simulate a 3-week-old stale hub file whose Windows PID (24620) is recycled by the respawned LS
  writeFileSync(join(daemonDir, 'hub_13292.json'), JSON.stringify({
    pid: 24620,
    httpsPort: 13291,
    httpPort: 13292,
    lsVersion: '2.32.1',
    csrfToken: 'stale-november-csrf',
  }));
  writeFileSync(join(daemonDir, 'hub_5229.json'), JSON.stringify({
    pid: 11111,
    httpsPort: 5228,
    httpPort: 5229,
    lsVersion: '2.39.0',
    csrfToken: 'shared-electron-session-csrf',
  }));
  writeActiveTokenRaw(paths, token('old@example.com'), env);
  const target = importAccount(paths, { credentialText: token('fr@example.com'), env });
  const { jobPath } = prepareSwitchJob(paths, { mode: 'switch', accountId: target.id, env, inPlaceSwitch: true });

  let exited = false;
  let stopped = 0;
  let postExitStatusPolls = 0;
  await runWorker(jobPath, { ...env, SWITCHER_DRY_RUN: '0' }, paths.dataDir, {}, {
    isDesktopGuiRunningFn: () => true,
    getLsPidsFn: () => (exited ? [24620] : [11111]),
    rpcFn: async (rpcEnv, method) => {
      if (method === 'AuthLogout') return {};
      if (method === 'Restart') return null;
      if (method === 'Exit') {
        exited = true;
        // Electron passes the exact same ANTIGRAVITY_SERVER_CSRF_TOKEN across in-place LS restarts
        writeFileSync(join(daemonDir, 'hub_13023.json'), JSON.stringify({
          pid: 24620,
          httpsPort: 13022,
          httpPort: 13023,
          lsVersion: '2.39.0',
          csrfToken: 'shared-electron-session-csrf',
        }));
        return {};
      }
      if (method === 'GetUserStatus') {
        if (rpcEnv.ANTIGRAVITY_LS_ADDRESS === 'http://127.0.0.1:5229' && !exited) {
          return { userStatus: { email: 'old@example.com' } };
        }
        if (rpcEnv.ANTIGRAVITY_LS_ADDRESS === 'http://127.0.0.1:13023' && exited) {
          postExitStatusPolls += 1;
          // Simulate loadCodeAssist still hydrating on initial discovery + first verification poll
          return postExitStatusPolls >= 3 ? { userStatus: { email: 'fr@example.com' } } : {};
        }
        throw new Error('ECONNREFUSED');
      }
      return {};
    },
    discoverFn: (dEnv, opts) => discoverLiveHub(dEnv, { ...opts, isPidAliveFn: (p) => (exited ? p === 24620 : p === 11111) }),
    delayFn: async () => {},
    stopFn: async () => { stopped += 1; return {}; },
    relaunchFn: () => 'RELAUNCH_OK',
    respawnPollMs: 0,
  });

  assert.equal(stopped, 0);
  const log = readFileSync(paths.logPath, 'utf8');
  assert.match(log, /IN_PLACE_NEW_HUB_DETECTED pid=24620/);
  assert.match(log, /IN_PLACE_SWITCH_OK pid=24620/);
});

test('v0.8.1 keeps in-place switching dormant by default even when legacy settings.json has inPlaceSwitchEnabled=true', async (t) => {
  const { env, paths } = sandbox(t);
  writeActiveTokenRaw(paths, token('active@example.com'), env);
  importAccount(paths, { credentialText: token('active@example.com'), label: 'Active', env });
  const backup = importAccount(paths, { credentialText: token('backup@example.com'), label: 'Backup', env });
  saveGuardSettings(paths, { inPlaceSwitchEnabled: true, memoryMaxMb: 4096, autoSwitchEnabled: true });

  let memoryProbes = 0;
  const sidecarJobs = [];
  const dispatch = await startSidecar(t, env, {
    getUserStatus: async () => ({ lsConnected: true, email: 'active@example.com', tierName: 'Google AI Pro' }),
    measureMemoryFn: async () => {
      memoryProbes += 1;
      return { runtime: 'wsl', totalMb: 2048, appMb: 1200, serverMb: 848, processCount: 8 };
    },
    spawnWorker: async (jobPath, dataDir, workerEnv) => sidecarJobs.push({ jobPath, dataDir, workerEnv }),
  });
  const post = async (url, body) => (await dispatch(url, body)).json();

  assert.equal(DEFAULT_GUARD_SETTINGS.inPlaceSwitchEnabled, false);
  const state = await post('/api/state', { forceMemoryRefresh: true });
  assert.equal(state.inPlaceSwitchAvailable, false);
  assert.equal(state.settings.inPlaceSwitchEnabled, false);
  assert.equal(state.memoryUsage, null);
  assert.equal(memoryProbes, 0);

  const sw = await post('/api/accounts/switch', { id: backup.id });
  assert.equal(sw.inPlaceSwitch, false);
  assert.equal(sw.memoryCapReached, false);
  assert.equal(memoryProbes, 0);
  const key = getOrCreateKey(paths, env, { useKeyring: false });
  const sidecarJob = decryptPayload(JSON.parse(readFileSync(sidecarJobs[0].jobPath, 'utf8')), key);
  assert.equal(sidecarJob.inPlaceSwitch, false);
  await runWorker(sidecarJobs[0].jobPath, { ...sidecarJobs[0].workerEnv, SWITCHER_DRY_RUN: '1' }, sidecarJobs[0].dataDir);

  const mcpJobs = [];
  const mcp = createMcpHandlers({
    env,
    discoverLiveHub: async () => null,
    detectActiveWork: async () => ({ busy: false, items: [] }),
    callLsRpc: async () => null,
    measureMemoryFn: async () => {
      memoryProbes += 1;
      return { runtime: 'wsl', totalMb: 2048, appMb: 1200, serverMb: 848, processCount: 8 };
    },
    spawnWorker: async (jobPath, dataDir, workerEnv) => mcpJobs.push({ jobPath, dataDir, workerEnv }),
  });
  const mcpStatus = JSON.parse((await mcp.handleToolCall('get_switcher_status')).content[0].text);
  assert.equal(mcpStatus.inPlaceSwitchAvailable, false);
  assert.equal(mcpStatus.settings.inPlaceSwitchEnabled, false);
  assert.equal(mcpStatus.memoryUsage, null);
  const mcpSwitch = JSON.parse((await mcp.handleToolCall('switch_account', { accountId: backup.id })).content[0].text);
  assert.equal(mcpSwitch.inPlaceSwitch, false);
  assert.equal(memoryProbes, 0);
  const mcpJob = decryptPayload(JSON.parse(readFileSync(mcpJobs[0].jobPath, 'utf8')), key);
  assert.equal(mcpJob.inPlaceSwitch, false);
});
