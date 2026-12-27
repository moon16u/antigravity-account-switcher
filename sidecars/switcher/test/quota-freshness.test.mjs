import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../main.mjs';
import {
  DEFAULT_GUARD_SETTINGS,
  evaluateQuotaAlert,
  readQuotaAlertSnapshot,
  saveGuardSettings,
  writeQuotaAlertSnapshot,
  writeQuotaRefreshTrigger,
} from '../quota-guard.mjs';
import {
  createQuotaService,
  hasExpiredQuotaBucket,
  loadQuotaSnapshots,
  upsertQuotaSnapshot,
} from '../quota-snapshots.mjs';
import { importAccount, resolvePaths } from '../vault.mjs';
import { evaluateHookInput } from '../../../scripts/quota-hook.mjs';

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ag-switcher-quota-freshness-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const geminiDir = join(root, '.gemini');
  const dataDir = join(root, 'data');
  mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const env = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: join(geminiDir, 'antigravity'),
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_STORAGE_PATH: join(root, 'app_storage.json'),
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
  };
  const paths = resolvePaths(env);
  assert.equal(paths.useKeyring, false);
  return { root, geminiDir, dataDir, env, paths };
}

function makeSampleToken(email, refresh = '1//refresh-freshness-test') {
  return JSON.stringify({
    token: {
      access_token: 'ya29.freshness-access',
      refresh_token: refresh,
      token_type: 'Bearer',
      expiry: '2099-01-01T00:00:00Z',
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

function makeQuotaSummary({
  weekly = 0.85,
  fiveHour = 0.9,
  weeklyResetTime = '',
  fiveHourResetTime = '',
  weeklyDisabled = false,
  fiveHourDisabled = false,
} = {}) {
  return {
    groups: [
      {
        displayName: 'Gemini',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            remainingFraction: weekly,
            resetTime: weeklyResetTime,
            disabled: weeklyDisabled,
          },
          {
            bucketId: 'gemini-5h',
            window: '5h',
            remainingFraction: fiveHour,
            resetTime: fiveHourResetTime,
            disabled: fiveHourDisabled,
          },
        ],
      },
    ],
  };
}

test('hasExpiredQuotaBucket validates disabled, remainingFraction < 1, and resetTime <= nowMs boundaries', () => {
  const baseMs = Date.parse('2026-12-27T10:00:00.000Z');
  const exactIso = new Date(baseMs).toISOString();
  const pastIso = new Date(baseMs - 1).toISOString();
  const futureIso = new Date(baseMs + 1).toISOString();

  assert.equal(hasExpiredQuotaBucket(null, baseMs), false);
  assert.equal(hasExpiredQuotaBucket({}, baseMs), false);
  assert.equal(hasExpiredQuotaBucket(makeQuotaSummary({ weekly: 0.2, weeklyResetTime: '' }), baseMs), false);
  assert.equal(hasExpiredQuotaBucket(makeQuotaSummary({ weekly: 0.2, weeklyResetTime: 'not-a-date' }), baseMs), false);
  assert.equal(hasExpiredQuotaBucket(makeQuotaSummary({ weekly: 0.2, weeklyResetTime: futureIso }), baseMs), false);
  // Full bucket (remainingFraction === 1) is NOT expired even if resetTime is in the past
  assert.equal(hasExpiredQuotaBucket(makeQuotaSummary({ weekly: 1, fiveHour: 1, weeklyResetTime: pastIso }), baseMs), false);
  // Disabled bucket is ignored
  assert.equal(
    hasExpiredQuotaBucket(makeQuotaSummary({ weekly: 0.05, weeklyResetTime: pastIso, weeklyDisabled: true }), baseMs),
    false
  );
  // Non-finite remainingFraction is ignored
  assert.equal(
    hasExpiredQuotaBucket(
      { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', remainingFraction: null, resetTime: pastIso }] }] },
      baseMs
    ),
    false
  );
  // Exact boundary resetTime === nowMs and past resetTime < nowMs both return true
  assert.equal(hasExpiredQuotaBucket(makeQuotaSummary({ fiveHour: 0.99, fiveHourResetTime: exactIso }), baseMs), true);
  assert.equal(hasExpiredQuotaBucket(makeQuotaSummary({ weekly: 0, weeklyResetTime: pastIso }), baseMs), true);
});

test('createQuotaService uses 5s timeout on forceRefresh, invalidates on clock rollback & expired cache, and separates forced in-flight RPCs', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('service@example.com') });
  let now = Date.parse('2026-12-27T10:00:00.000Z');
  const futureReset = new Date(now + 60_000).toISOString();

  const calls = [];
  let resolvers = [];
  const rpc = async (_env, method, opts) => {
    calls.push({ method, opts });
    return new Promise((resolve) => {
      resolvers.push(resolve);
    });
  };
  const service = createQuotaService({ paths, env, callLsRpcFn: rpc, nowFn: () => now, cacheTtlMs: 30_000 });

  // 1. Unforced in-flight followed by forceRefresh: true MUST issue a separate forced RPC (timeoutMs: 5000)
  const unforcedPromise = service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: false });
  const forcedPromise = service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: true });
  const forcedCoalesced = service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].opts, { timeoutMs: 2500, body: {} });
  assert.deepEqual(calls[1].opts, { timeoutMs: 5000, body: { forceRefresh: true } });

  // Forced resolves FIRST with fresh 0.95; stale unforced resolves SECOND with 0.05 -> must NOT clobber cache or snapshot
  resolvers[1](makeQuotaSummary({ fiveHour: 0.95, fiveHourResetTime: futureReset }));
  const forcedResult = await forcedPromise;
  assert.deepEqual(await forcedCoalesced, forcedResult);
  assert.deepEqual(Object.keys(forcedResult).sort(), ['capturedAt', 'source', 'tierName', 'usage']);
  assert.equal(forcedResult.usage.groups[0].buckets[1].remainingFraction, 0.95);

  resolvers[0](makeQuotaSummary({ fiveHour: 0.05, fiveHourResetTime: futureReset }));
  await unforcedPromise;
  assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 0.95);

  // Subsequent unforced call within TTL serves the cached 0.95 without RPC
  const cachedResult = await service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: false });
  assert.equal(calls.length, 2);
  assert.equal(cachedResult.usage.groups[0].buckets[1].remainingFraction, 0.95);

  // 2. Clock rollback (now < cachedAt) invalidates cache
  now -= 5_000;
  const rollbackPromise = service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: false });
  assert.equal(calls.length, 3);
  resolvers[2](makeQuotaSummary({ fiveHour: 0.88, fiveHourResetTime: futureReset }));
  assert.equal((await rollbackPromise).usage.groups[0].buckets[1].remainingFraction, 0.88);

  // 3. Bucket resetTime passes while still inside cacheTtlMs (wait 10s, set resetTime to now+10s) -> invalidates cache
  const shortReset = new Date(now + 10_000).toISOString();
  const setupShort = service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: true });
  resolvers[3](makeQuotaSummary({ fiveHour: 0.4, fiveHourResetTime: shortReset }));
  await setupShort;
  now += 10_000; // still < 30s cacheTtlMs, but fiveHourResetTime <= now
  const afterReset = service.fetchActiveQuota({ accountId: acc.id, tierName: 'Pro', forceRefresh: false });
  assert.equal(calls.length, 5);
  resolvers[4](makeQuotaSummary({ fiveHour: 1.0, fiveHourResetTime: new Date(now + 18_000_000).toISOString() }));
  assert.equal((await afterReset).usage.groups[0].buckets[1].remainingFraction, 1.0);
});

test('createQuotaService auto-revalidates expired LS cache, drops expired data on failure, and enforces clock-skew cooldown', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('revalidate@example.com') });
  let now = Date.parse('2026-12-27T12:00:00.000Z');
  const pastReset = new Date(now - 60_000).toISOString();
  const futureReset = new Date(now + 18_000_000).toISOString();

  // Case A: expired unforced response -> forced revalidation fails -> returns null, does NOT cache or persist
  let mode = 'fail_forced';
  const seen = [];
  const service = createQuotaService({
    paths,
    env,
    nowFn: () => now,
    cacheTtlMs: 30_000,
    expiredRevalidateCooldownMs: 30_000,
    callLsRpcFn: async (_env, _method, opts) => {
      seen.push(opts);
      if (mode === 'fail_forced') {
        if (opts.body?.forceRefresh) return null;
        return makeQuotaSummary({ fiveHour: 0.04, fiveHourResetTime: pastReset });
      }
      if (mode === 'recover_forced') {
        if (opts.body?.forceRefresh) return makeQuotaSummary({ fiveHour: 1.0, fiveHourResetTime: futureReset });
        return makeQuotaSummary({ fiveHour: 0.04, fiveHourResetTime: pastReset });
      }
      // clock_skew: even forced returns pastReset
      return makeQuotaSummary({ fiveHour: 0.5, fiveHourResetTime: pastReset });
    },
  });

  const failed = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
  assert.equal(failed, null);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { timeoutMs: 2500, body: {} });
  assert.deepEqual(seen[1], { timeoutMs: 5000, body: { forceRefresh: true } });
  assert.equal(Object.hasOwn(loadQuotaSnapshots(paths).accounts, acc.id), false);

  // Within cooldown after failed revalidation: does NOT loop forceRefresh, and still refuses to return expired summary
  now += 5_000;
  const stillRejected = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
  assert.equal(stillRejected, null);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2], { timeoutMs: 2500, body: {} });

  // Case B: after cooldown expires, forced revalidation succeeds -> caches, persists, and returns fresh summary
  now += 30_000;
  mode = 'recover_forced';
  const recovered = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
  assert.equal(recovered?.usage.groups[0].buckets[1].remainingFraction, 1.0);
  assert.equal(seen.length, 5);
  assert.deepEqual(seen[4], { timeoutMs: 5000, body: { forceRefresh: true } });
  assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 1.0);

  // Case C: clock-skew cooldown prevents forced revalidation loops
  service.invalidateCache();
  seen.length = 0;
  mode = 'clock_skew';
  const skewed1 = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
  assert.equal(skewed1?.usage.groups[0].buckets[1].remainingFraction, 0.5);
  assert.equal(seen.filter((o) => o.body?.forceRefresh).length, 1);

  now += 10_000; // within 30s cooldown
  const skewed2 = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
  assert.equal(skewed2?.usage.groups[0].buckets[1].remainingFraction, 0.5);
  assert.equal(seen.filter((o) => o.body?.forceRefresh).length, 1);

  now += 25_000; // past 30s cooldown
  await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
  assert.equal(seen.filter((o) => o.body?.forceRefresh).length, 2);
});

test('quota-guard preserves resetTimes and quota-hook filters expired triggered buckets and clears dedupe state', (t) => {
  const { env, paths } = makeSandbox(t);
  const nowMs = Date.parse('2026-12-27T15:00:00.000Z');
  const expired5h = new Date(nowMs - 1_000).toISOString();
  const future5h = new Date(nowMs + 3_600_000).toISOString();
  const futureWeekly = new Date(nowMs + 86_400_000).toISOString();

  // 1. evaluateQuotaAlert extracts validated weeklyResetTime & fiveHourResetTime
  const evaluated = evaluateQuotaAlert(
    makeQuotaSummary({
      weekly: 0.05,
      fiveHour: 0.04,
      weeklyResetTime: futureWeekly,
      fiveHourResetTime: future5h,
    }),
    DEFAULT_GUARD_SETTINGS
  );
  assert.equal(evaluated.weeklyResetTime, futureWeekly);
  assert.equal(evaluated.fiveHourResetTime, future5h);

  const invalidEvaluated = evaluateQuotaAlert(
    makeQuotaSummary({ weekly: 0.05, weeklyResetTime: 'invalid-ts', fiveHourResetTime: '' }),
    DEFAULT_GUARD_SETTINGS
  );
  assert.equal(invalidEvaluated.weeklyResetTime, '');
  assert.equal(invalidEvaluated.fiveHourResetTime, '');

  // 2. normalizeAlertSnapshot preserves fields and stays backwards-compatible with legacy JSON lacking reset times
  writeFileSync(
    paths.quotaAlertPath,
    JSON.stringify({
      v: 1,
      updatedAt: new Date(nowMs).toISOString(),
      activeAccountId: 'legacy-acc',
      triggered: true,
      level: 'hard',
      triggeredBuckets: ['gemini-weekly'],
      weeklyPercent: 5,
      fiveHourPercent: 90,
      thresholdPercent: 10,
      settings: DEFAULT_GUARD_SETTINGS,
    })
  );
  const legacyRead = readQuotaAlertSnapshot(paths);
  assert.equal(legacyRead.weeklyResetTime, '');
  assert.equal(legacyRead.fiveHourResetTime, '');
  const legacyHook = evaluateHookInput({ conversationId: 'conv-legacy-1' }, env, { nowMs });
  assert.equal(legacyHook.injectSteps.length, 1);
  assert.match(legacyHook.injectSteps[0].systemMessage.systemMessage, /周额度剩余 5%/);

  // 3. Single triggered 5h bucket that already expired -> treated as ok, no injection, clears dedupe state
  saveGuardSettings(paths, { alertEnabled: true, autoSwitchEnabled: false, thresholdPercent: 10 });
  writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(nowMs - 120_000).toISOString(),
    activeAccountId: 'acc-1',
    triggered: true,
    level: 'hard',
    triggeredBuckets: ['gemini-5h'],
    weeklyPercent: 80,
    fiveHourPercent: 3,
    weeklyResetTime: futureWeekly,
    fiveHourResetTime: future5h,
    thresholdPercent: 10,
    settings: DEFAULT_GUARD_SETTINGS,
  });
  // Before reset: injects and records dedupe state
  const beforeReset = evaluateHookInput({ conversationId: 'conv-expire-1' }, env, { nowMs });
  assert.equal(beforeReset.injectSteps.length, 1);
  assert.match(beforeReset.injectSteps[0].systemMessage.systemMessage, /5小时额度剩余 3%/);
  assert.ok(JSON.parse(readFileSync(paths.hookStatePath, 'utf8')).conversations['conv-expire-1']);

  // Now update snapshot so 5h resetTime is <= nowMs: no injection & dedupe cleared
  writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(nowMs).toISOString(),
    activeAccountId: 'acc-1',
    triggered: true,
    level: 'hard',
    triggeredBuckets: ['gemini-5h'],
    weeklyPercent: 80,
    fiveHourPercent: 3,
    weeklyResetTime: futureWeekly,
    fiveHourResetTime: expired5h,
    thresholdPercent: 10,
    settings: DEFAULT_GUARD_SETTINGS,
  });
  const afterReset = evaluateHookInput({ conversationId: 'conv-expire-1' }, env, { nowMs });
  assert.deepEqual(afterReset, { injectSteps: [] });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(paths.hookStatePath, 'utf8')).conversations, 'conv-expire-1'), false);

  // 4. Dual triggered buckets where 5h expired but weekly is still low -> filters to weekly only
  writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(nowMs).toISOString(),
    activeAccountId: 'acc-1',
    triggered: true,
    level: 'hard',
    triggeredBuckets: ['gemini-weekly', 'gemini-5h'],
    weeklyPercent: 6,
    fiveHourPercent: 2,
    weeklyResetTime: futureWeekly,
    fiveHourResetTime: expired5h,
    thresholdPercent: 10,
    settings: DEFAULT_GUARD_SETTINGS,
  });
  const partial = evaluateHookInput({ conversationId: 'conv-partial-1' }, env, { nowMs });
  assert.equal(partial.injectSteps.length, 1);
  const partialMsg = partial.injectSteps[0].systemMessage.systemMessage;
  assert.match(partialMsg, /周额度剩余 6%/);
  assert.doesNotMatch(partialMsg, /5小时额度/);
  // Deduplicates cleanly on second call with same effective sig
  assert.deepEqual(evaluateHookInput({ conversationId: 'conv-partial-1' }, env, { nowMs }), { injectSteps: [] });
  const partialState = JSON.parse(readFileSync(paths.hookStatePath, 'utf8')).conversations['conv-partial-1'];
  assert.match(partialState.sig, /\|gemini-weekly\|/);
  assert.doesNotMatch(partialState.sig, /gemini-5h/);

  // 5. Verify quota-hook.mjs remains 100% Node-builtin dependency-free
  const hookSource = readFileSync(new URL('../../../scripts/quota-hook.mjs', import.meta.url), 'utf8');
  const imports = [...hookSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const spec of imports) {
    assert.ok(spec.startsWith('node:'), `Non-builtin import in quota-hook.mjs: ${spec}`);
  }
});

test('main.mjs detects post-sleep clock drift & long idle, retains forced wake on failure, and recovers on next trigger', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('sleep@example.com') });
  let wallMs = Date.parse('2026-12-27T08:00:00.000Z');
  let monoMs = 10_000;
  let wakeBehavior = 'healthy';
  const quotaCalls = [];

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    sleepIdleForceRefreshMs: 30 * 60_000,
    sleepClockDriftMs: 60_000,
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'sleep@example.com', userTier: { name: 'Pro' } } };
      quotaCalls.push(opts);
      const future = new Date(wallMs + 18_000_000).toISOString();
      if (wakeBehavior === 'offline_forced' && opts.body?.forceRefresh) return null;
      if (wakeBehavior === 'recovered') return makeQuotaSummary({ weekly: 0.9, fiveHour: 1.0, fiveHourResetTime: future });
      return makeQuotaSummary({ weekly: 0.8, fiveHour: 0.75, fiveHourResetTime: future });
    },
  });
  t.after(() => srv.close());

  // 1. Initial normal hook_trigger refresh establishes lastRefreshWallMs/lastRefreshMonoMs
  const initial = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(initial.level, 'ok');
  assert.equal(quotaCalls.length, 1);
  assert.deepEqual(quotaCalls[0], { timeoutMs: 2500, body: {} });
  const initialUpdatedAt = initial.updatedAt;

  // 2. Simulate 10m sleep (wall +10m, mono +1s -> drift 599s >= 60s) with offline network on wake
  wallMs += 10 * 60_000;
  monoMs += 1_000;
  wakeBehavior = 'offline_forced';
  const failedWake = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(quotaCalls.length, 2);
  assert.deepEqual(quotaCalls[1], { timeoutMs: 5000, body: { forceRefresh: true } });
  // Failed wake must NOT rewrite quota-alert.json or advance updatedAt
  assert.equal(failedWake.updatedAt, initialUpdatedAt);

  // 3. 30s later network returns -> because lastRefreshWallMs/MonoMs were NOT advanced, it STILL upgrades to forceRefresh: true
  wallMs += 30_000;
  monoMs += 30_000;
  wakeBehavior = 'recovered';
  const recoveredWake = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(quotaCalls.length, 3);
  assert.deepEqual(quotaCalls[2], { timeoutMs: 5000, body: { forceRefresh: true } });
  assert.equal(recoveredWake.fiveHourPercent, 100);
  assert.notEqual(recoveredWake.updatedAt, initialUpdatedAt);

  // 4. Simulate 30m long idle where monotonic clock ALSO advances 30m (0 drift, wallDelta >= sleepIdleForceRefreshMs)
  wallMs += 30 * 60_000;
  monoMs += 30 * 60_000;
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(quotaCalls.length, 4);
  assert.deepEqual(quotaCalls[3], { timeoutMs: 5000, body: { forceRefresh: true } });
});

test('Confirm-Before-Alert prevents false alarms, preserves real low-quota on transient blip, and skips high-risk failures for saved & unsaved accounts', async (t) => {
  for (const isSaved of [true, false]) {
    await t.test(isSaved ? 'saved active account' : 'unsaved active account', async (st) => {
      const { env, paths } = makeSandbox(st);
      const email = isSaved ? 'saved@example.com' : 'unsaved@example.com';
      if (isSaved) {
        importAccount(paths, { credentialText: makeSampleToken(email) });
      }
      saveGuardSettings(paths, { alertEnabled: true, thresholdPercent: 10, dynamicThresholdEnabled: false });

      let wallMs = Date.parse('2026-12-27T09:00:00.000Z');
      let monoMs = 5_000;
      let scenario = 'healthy';
      const quotaCalls = [];

      const srv = await createApp({
        sidecarSdk: createFakeSidecarSdk(),
        env,
        uiToken: 'tok',
        watchTriggers: false,
        nowFn: () => wallMs,
        monotonicNowFn: () => monoMs,
        quotaServiceOptions: { cacheTtlMs: 1_000, expiredRevalidateCooldownMs: 30_000 },
        callLsRpc: async (_env, method, opts) => {
          if (method === 'GetUserStatus') return { userStatus: { email, userTier: { name: 'Pro' } } };
          quotaCalls.push(opts);
          const future = new Date(wallMs + 7_200_000).toISOString();
          const past = new Date(wallMs - 60_000).toISOString();
          if (scenario === 'healthy') {
            return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.9, weeklyResetTime: future, fiveHourResetTime: future });
          }
          if (scenario === 'stale_false_alarm') {
            if (opts.body?.forceRefresh) {
              return makeQuotaSummary({ weekly: 0.9, fiveHour: 1.0, weeklyResetTime: future, fiveHourResetTime: future });
            }
            return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: future });
          }
          if (scenario === 'transient_blip_real_low') {
            if (opts.body?.forceRefresh) return null;
            return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.04, weeklyResetTime: future, fiveHourResetTime: future });
          }
          if (scenario === 'high_risk_post_sleep_settings') {
            if (opts.body?.forceRefresh) return null;
            return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.02, weeklyResetTime: future, fiveHourResetTime: future });
          }
          if (scenario === 'high_risk_expired_bucket') {
            if (opts.body?.forceRefresh) return null;
            return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.02, weeklyResetTime: future, fiveHourResetTime: past });
          }
          return null;
        },
      });
      st.after(() => srv.close());

      // Seed healthy baseline
      const base = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
      assert.equal(base.level, 'ok');
      assert.equal(quotaCalls.length, 1);

      // A. Stale unforced low quota -> Confirm-Before-Alert revalidates with forceRefresh: true -> recovers to ok (no false alarm)
      wallMs += 5_000;
      monoMs += 5_000;
      scenario = 'stale_false_alarm';
      const confirmedOk = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
      assert.equal(confirmedOk.level, 'ok');
      assert.equal(confirmedOk.fiveHourPercent, 100);
      assert.equal(quotaCalls.length, 3);
      assert.deepEqual(quotaCalls[1], { timeoutMs: 2500, body: {} });
      assert.deepEqual(quotaCalls[2], { timeoutMs: 5000, body: { forceRefresh: true } });

      // B. Continuous active session + future resetTime + forced revalidation fails (transient blip) -> trusts same-window low quota
      wallMs += 5_000;
      monoMs += 5_000;
      scenario = 'transient_blip_real_low';
      const trustedLow = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
      assert.equal(trustedLow.level, 'hard');
      assert.deepEqual(trustedLow.triggeredBuckets, ['gemini-5h']);
      assert.equal(trustedLow.fiveHourPercent, 4);
      const lowUpdatedAt = trustedLow.updatedAt;

      // C. High-risk untrustworthy: post-sleep on non-hook syncSource='settings' + forced revalidation fails -> skips writing
      wallMs += 35 * 60_000;
      monoMs += 5_000;
      scenario = 'high_risk_post_sleep_settings';
      const skippedPostSleep = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'settings' });
      assert.equal(skippedPostSleep.updatedAt, lowUpdatedAt);
      assert.equal(skippedPostSleep.fiveHourPercent, 4);

      // D. High-risk untrustworthy: expired bucket + forced revalidation fails -> skips writing
      wallMs += 5_000;
      monoMs += 5_000;
      scenario = 'high_risk_expired_bucket';
      const skippedExpired = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'manual' });
      assert.equal(skippedExpired.updatedAt, lowUpdatedAt);
      assert.equal(skippedExpired.fiveHourPercent, 4);
    });
  }
});

test('triggerWatcher recovers cleanly after clock rollback without staying throttled', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('rollback@example.com') });
  let wallMs = Date.parse('2026-12-27T11:00:00.000Z');
  let quotaCalls = 0;

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    triggerMinIntervalMs: 60_000,
    nowFn: () => wallMs,
    monotonicNowFn: () => 1_000,
    callLsRpc: async (_env, method) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'rollback@example.com' } };
      quotaCalls += 1;
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.9 });
    },
  });
  t.after(() => srv.close());

  const waitForQuotaCalls = async (target) => {
    for (let i = 0; i < 80; i++) {
      if (quotaCalls >= target) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail(`Timed out waiting for quotaCalls >= ${target}, got ${quotaCalls}`);
  };

  writeQuotaRefreshTrigger(paths, { nowMs: wallMs, minIntervalMs: 0 });
  await waitForQuotaCalls(1);

  // Roll clock backward by 2 hours: watcher MUST NOT remain throttled
  wallMs -= 2 * 3600_000;
  writeQuotaRefreshTrigger(paths, { nowMs: wallMs, minIntervalMs: 0 });
  await waitForQuotaCalls(2);
  assert.equal(quotaCalls, 2);
});

test('POST /api/state exposes local projected usageSnapshots without live override or quota RPCs', async (t) => {
  const { env, paths } = makeSandbox(t);
  const active = importAccount(paths, { credentialText: makeSampleToken('active@example.com'), label: 'Active' });
  const backup = importAccount(paths, { credentialText: makeSampleToken('backup@example.com'), label: 'Backup' });
  const empty = importAccount(paths, { credentialText: makeSampleToken('empty@example.com'), label: 'Empty' });
  writeFileSync(paths.tokenPath, makeSampleToken('active@example.com'));

  const nowMs = Date.parse('2026-12-27T18:00:00.000Z');
  const freshCapturedAt = new Date(nowMs - 60_000).toISOString();
  const staleCapturedAt = new Date(nowMs - 25 * 3600_000).toISOString();
  const pastReset = new Date(nowMs - 30_000).toISOString();
  const futureReset = new Date(nowMs + 3_600_000).toISOString();

  upsertQuotaSnapshot(paths, {
    accountId: active.id,
    capturedAt: freshCapturedAt,
    summary: makeQuotaSummary({ weekly: 0.65, fiveHour: 0.4, weeklyResetTime: futureReset, fiveHourResetTime: futureReset }),
  });
  upsertQuotaSnapshot(paths, {
    accountId: backup.id,
    capturedAt: staleCapturedAt,
    summary: makeQuotaSummary({ weekly: 0.05, fiveHour: 0.8, weeklyResetTime: pastReset, fiveHourResetTime: futureReset }),
  });

  const rpcMethods = [];
  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => nowMs,
    callLsRpc: async (_env, method) => {
      rpcMethods.push(method);
      if (method === 'GetUserStatus') return { userStatus: { email: 'active@example.com', userTier: { name: 'Pro' } } };
      throw new Error(`Unexpected RPC during /api/state: ${method}`);
    },
  });
  t.after(() => srv.close());

  const res = await srv.app.invoke('POST', '/api/state', {});
  assert.equal(res.status, 200);
  const state = res.json();

  // Zero RetrieveUserQuotaSummary RPCs
  assert.deepEqual(rpcMethods, ['GetUserStatus']);
  assert.equal(typeof state.usageSnapshots, 'object');
  assert.equal(Array.isArray(state.usageSnapshots), false);

  // Active account uses local snapshot (NO activeAccountId live override)
  const activeSnap = state.usageSnapshots[active.id];
  assert.equal(activeSnap.source, 'snapshot');
  assert.equal(activeSnap.hasSnapshot, true);
  assert.equal(activeSnap.capturedAt, freshCapturedAt);
  assert.equal(activeSnap.isStale, false);
  assert.equal(activeSnap.estimatedAnyReset, false);
  assert.equal(activeSnap.usage.groups[0].buckets[0].remainingFraction, 0.65);

  // Backup account projects expired reset and reports stale
  const backupSnap = state.usageSnapshots[backup.id];
  assert.equal(backupSnap.source, 'snapshot');
  assert.equal(backupSnap.hasSnapshot, true);
  assert.equal(backupSnap.capturedAt, staleCapturedAt);
  assert.equal(backupSnap.isStale, true);
  assert.equal(backupSnap.estimatedAnyReset, true);
  assert.equal(backupSnap.usage.groups[0].buckets[0].remainingFraction, 1);
  assert.equal(backupSnap.usage.groups[0].buckets[0].estimatedReset, true);

  // Unsnapshotted account is omitted
  assert.equal(Object.hasOwn(state.usageSnapshots, empty.id), false);
  assert.equal(existsSync(paths.quotaAlertPath), false);
});

test('normal expired-bucket recovery clears cooldown so a second bucket expiring within 30s still revalidates (saved & unsaved)', async (t) => {
  // 1. Saved account via createQuotaService
  {
    const { env, paths } = makeSandbox(t);
    const acc = importAccount(paths, { credentialText: makeSampleToken('second-expire@example.com') });
    let now = Date.parse('2026-12-27T14:00:00.000Z');
    const reset1 = new Date(now - 1_000).toISOString();
    const reset2 = new Date(now + 10_000).toISOString();
    const resetFuture = new Date(now + 3_600_000).toISOString();
    const calls = [];
    let phase = 1;

    const service = createQuotaService({
      paths,
      env,
      nowFn: () => now,
      cacheTtlMs: 30_000,
      expiredRevalidateCooldownMs: 30_000,
      callLsRpcFn: async (_env, _method, opts) => {
        calls.push(opts);
        if (phase === 1) {
          if (opts.body?.forceRefresh) {
            // 5h recovered (future), weekly will expire at now + 10s
            return makeQuotaSummary({ weekly: 0.4, fiveHour: 1.0, weeklyResetTime: reset2, fiveHourResetTime: resetFuture });
          }
          return makeQuotaSummary({ weekly: 0.4, fiveHour: 0.05, weeklyResetTime: reset2, fiveHourResetTime: reset1 });
        }
        if (opts.body?.forceRefresh) {
          return makeQuotaSummary({ weekly: 1.0, fiveHour: 1.0, weeklyResetTime: resetFuture, fiveHourResetTime: resetFuture });
        }
        return makeQuotaSummary({ weekly: 0.4, fiveHour: 1.0, weeklyResetTime: reset2, fiveHourResetTime: resetFuture });
      },
    });

    const first = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
    assert.equal(first.usage.groups[0].buckets[1].remainingFraction, 1.0);
    assert.equal(calls.filter((c) => c.body?.forceRefresh).length, 1);

    // 10s later (still within 30s cooldown window), weekly bucket expires -> MUST force-revalidate instead of returning expired weekly=0.4
    now += 10_000;
    phase = 2;
    const second = await service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
    assert.equal(second.usage.groups[0].buckets[0].remainingFraction, 1.0);
    assert.equal(calls.filter((c) => c.body?.forceRefresh).length, 2);
  }

  // 2. Unsaved account via main.mjs refreshQuotaAlert
  {
    const { env, paths } = makeSandbox(t);
    let wallMs = Date.parse('2026-12-27T14:00:00.000Z');
    let monoMs = 1_000;
    const reset1 = new Date(wallMs - 1_000).toISOString();
    const reset2 = new Date(wallMs + 10_000).toISOString();
    const resetFuture = new Date(wallMs + 3_600_000).toISOString();
    const calls = [];
    let phase = 1;

    const srv = await createApp({
      sidecarSdk: createFakeSidecarSdk(),
      env,
      uiToken: 'tok',
      watchTriggers: false,
      nowFn: () => wallMs,
      monotonicNowFn: () => monoMs,
      quotaServiceOptions: { expiredRevalidateCooldownMs: 30_000 },
      callLsRpc: async (_env, method, opts) => {
        if (method === 'GetUserStatus') return { userStatus: { email: 'unsaved-recover@example.com' } };
        calls.push(opts);
        if (phase === 1) {
          if (opts.body?.forceRefresh) {
            return makeQuotaSummary({ weekly: 0.4, fiveHour: 1.0, weeklyResetTime: reset2, fiveHourResetTime: resetFuture });
          }
          return makeQuotaSummary({ weekly: 0.4, fiveHour: 0.05, weeklyResetTime: reset2, fiveHourResetTime: reset1 });
        }
        if (opts.body?.forceRefresh) {
          return makeQuotaSummary({ weekly: 1.0, fiveHour: 1.0, weeklyResetTime: resetFuture, fiveHourResetTime: resetFuture });
        }
        return makeQuotaSummary({ weekly: 0.4, fiveHour: 1.0, weeklyResetTime: reset2, fiveHourResetTime: resetFuture });
      },
    });
    t.after(() => srv.close());

    const r1 = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
    assert.equal(r1.fiveHourPercent, 100);
    assert.equal(calls.filter((c) => c.body?.forceRefresh).length, 1);

    // 10s later (within 30s), weekly bucket expires -> MUST force-revalidate instead of treating as clock-skew cooldown
    wallMs += 10_000;
    monoMs += 10_000;
    phase = 2;
    const r2 = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
    assert.equal(r2.weeklyPercent, 100);
    assert.equal(calls.filter((c) => c.body?.forceRefresh).length, 2);
  }
});

test('stale or invalidated unforced expired RPC never triggers spurious or duplicate forced revalidation', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('race@example.com') });
  const now = Date.parse('2026-12-27T16:00:00.000Z');
  const pastReset = new Date(now - 60_000).toISOString();
  const futureReset = new Date(now + 3_600_000).toISOString();

  // Case 1: invalidateCache() runs while unforced RPC is in flight -> expired unforced result MUST NOT fire forceRefresh
  {
    const calls = [];
    const resolvers = [];
    const service = createQuotaService({
      paths,
      env,
      nowFn: () => now,
      callLsRpcFn: async (_env, _method, opts) => {
        calls.push(opts);
        return new Promise((resolve) => resolvers.push(resolve));
      },
    });
    const pending = service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
    assert.equal(calls.length, 1);
    service.invalidateCache();
    resolvers[0](makeQuotaSummary({ fiveHour: 0.05, fiveHourResetTime: pastReset }));
    assert.equal(await pending, null);
    assert.equal(calls.length, 1);
  }

  // Case 2: newer forceRefresh: true completes BEFORE stale expired unforced RPC resolves -> MUST NOT fire second forceRefresh
  {
    const calls = [];
    const resolvers = [];
    const service = createQuotaService({
      paths,
      env,
      nowFn: () => now,
      callLsRpcFn: async (_env, _method, opts) => {
        calls.push(opts);
        return new Promise((resolve) => resolvers.push(resolve));
      },
    });
    const unforced = service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
    const forced = service.fetchActiveQuota({ accountId: acc.id, forceRefresh: true });
    assert.equal(calls.length, 2);
    resolvers[1](makeQuotaSummary({ fiveHour: 0.92, fiveHourResetTime: futureReset }));
    assert.equal((await forced).usage.groups[0].buckets[1].remainingFraction, 0.92);
    // Now stale expired unforced resolves -> fetchActiveQuota compat returns latest trusted 0.92 (never stale 0.05) and does NOT issue a 3rd RPC
    resolvers[0](makeQuotaSummary({ fiveHour: 0.05, fiveHourResetTime: pastReset }));
    const staleResult = await unforced;
    assert.equal(staleResult.usage.groups[0].buckets[1].remainingFraction, 0.92);
    assert.equal(calls.length, 2);
  }

  // Case 3: newer forceRefresh: true is STILL in flight when expired unforced RPC resolves -> coalesces onto in-flight forced RPC
  {
    const calls = [];
    const resolvers = [];
    const service = createQuotaService({
      paths,
      env,
      nowFn: () => now,
      callLsRpcFn: async (_env, _method, opts) => {
        calls.push(opts);
        return new Promise((resolve) => resolvers.push(resolve));
      },
    });
    const unforced = service.fetchActiveQuota({ accountId: acc.id, forceRefresh: false });
    const forced = service.fetchActiveQuota({ accountId: acc.id, forceRefresh: true });
    assert.equal(calls.length, 2);
    // Unforced resolves FIRST with expired bucket while forced is still pending
    resolvers[0](makeQuotaSummary({ fiveHour: 0.05, fiveHourResetTime: pastReset }));
    await Promise.resolve();
    await Promise.resolve();
    // Must NOT have started a 3rd RPC
    assert.equal(calls.length, 2);
    // Now forced resolves -> both unforced and forced receive the fresh forced result
    resolvers[1](makeQuotaSummary({ fiveHour: 0.97, fiveHourResetTime: futureReset }));
    const [resUnforced, resForced] = await Promise.all([unforced, forced]);
    assert.equal(resForced.usage.groups[0].buckets[1].remainingFraction, 0.97);
    assert.equal(resUnforced.usage.groups[0].buckets[1].remainingFraction, 0.97);
    assert.equal(calls.length, 2);
  }
});

test('P0-1: POST /api/accounts/usage runs Confirm-Before-Alert (stale 3% -> forced 95% -> no false hard alert) and protects snapshot/alert on high-risk failure', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('usage-confirm@example.com') });
  writeFileSync(paths.tokenPath, makeSampleToken('usage-confirm@example.com'));
  saveGuardSettings(paths, { alertEnabled: true, thresholdPercent: 10, dynamicThresholdEnabled: false });

  let wallMs = Date.parse('2026-12-27T10:00:00.000Z');
  let monoMs = 1_000;
  let mode = 'stale_then_95';
  const rpcCalls = [];

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    quotaServiceOptions: { cacheTtlMs: 1_000 },
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'usage-confirm@example.com', userTier: { name: 'Pro' } } };
      rpcCalls.push(opts);
      const future = new Date(wallMs + 3_600_000).toISOString();
      const past = new Date(wallMs - 60_000).toISOString();
      if (mode === 'stale_then_95') {
        if (opts.body?.forceRefresh) {
          return makeQuotaSummary({ weekly: 0.95, fiveHour: 0.95, weeklyResetTime: future, fiveHourResetTime: future });
        }
        return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: future });
      }
      // High-risk expired low quota whose forced confirmation fails
      if (opts.body?.forceRefresh) return null;
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.02, weeklyResetTime: future, fiveHourResetTime: past });
    },
  });
  t.after(() => srv.close());

  // 1. Boot unforced /api/accounts/usage returns stale 3% -> revalidates forced 95% -> returns 95% and writes ok alert
  const resp = await srv.app.invoke('POST', '/api/accounts/usage', { id: acc.id, forceRefresh: false });
  assert.equal(resp.status, 200);
  const body = resp.json();
  assert.equal(body.source, 'live');
  assert.equal(body.usage.groups[0].buckets[1].remainingFraction, 0.95);
  assert.equal(rpcCalls.length, 2);
  assert.deepEqual(rpcCalls[0], { timeoutMs: 2500, body: {} });
  assert.deepEqual(rpcCalls[1], { timeoutMs: 5000, body: { forceRefresh: true } });

  const alert = readQuotaAlertSnapshot(paths);
  assert.equal(alert.level, 'ok');
  assert.equal(alert.triggered, false);
  assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 0.95);
  assert.deepEqual(evaluateHookInput({ conversationId: 'conv-p01-1' }, env, { nowMs: wallMs }), { injectSteps: [] });

  // 2. Later high-risk expired failure on /api/accounts/usage -> must NOT write false hard alert or overwrite 95% snapshot
  wallMs += 5_000;
  monoMs += 5_000;
  mode = 'high_risk_fail';
  const fallbackResp = await srv.app.invoke('POST', '/api/accounts/usage', { id: acc.id, forceRefresh: false });
  assert.equal(fallbackResp.status, 200);
  const fallbackBody = fallbackResp.json();
  assert.equal(fallbackBody.source, 'snapshot');
  assert.equal(fallbackBody.usage.groups[0].buckets[1].remainingFraction, 0.95);
  assert.equal(readQuotaAlertSnapshot(paths).level, 'ok');
  assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 0.95);
});

test('P0-2: late superseded unforced response returns status=superseded and never overwrites newer forced alert or snapshot', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('supersede@example.com') });
  writeFileSync(paths.tokenPath, makeSampleToken('supersede@example.com'));
  const wallMs = Date.parse('2026-12-27T10:00:00.000Z');
  const future = new Date(wallMs + 3_600_000).toISOString();

  // Part A: createQuotaService fetchActiveQuotaDetailed vs fetchActiveQuota
  {
    const resolvers = [];
    const service = createQuotaService({
      paths,
      env,
      nowFn: () => wallMs,
      callLsRpcFn: () => new Promise((resolve) => resolvers.push(resolve)),
    });
    const unforcedDetailed = service.fetchActiveQuotaDetailed({ accountId: acc.id, forceRefresh: false });
    const forcedDetailed = service.fetchActiveQuotaDetailed({ accountId: acc.id, forceRefresh: true });
    resolvers[1](makeQuotaSummary({ weekly: 0.95, fiveHour: 0.95, weeklyResetTime: future, fiveHourResetTime: future }));
    const forcedRes = await forcedDetailed;
    assert.equal(forcedRes.status, 'ok');
    assert.equal(forcedRes.usage.groups[0].buckets[1].remainingFraction, 0.95);
    // Late unforced resolves with stale non-expired 0.03
    resolvers[0](makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: future }));
    const unforcedRes = await unforcedDetailed;
    assert.equal(unforcedRes.status, 'superseded');
    assert.equal(unforcedRes.usage, null);
    assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 0.95);
  }

  // Part B: concurrent /api/accounts/usage (unforced vs forced) -> late unforced NEVER overwrites forced ok alert
  {
    const resolvers = [];
    const srv = await createApp({
      sidecarSdk: createFakeSidecarSdk(),
      env,
      uiToken: 'tok',
      watchTriggers: false,
      nowFn: () => wallMs,
      monotonicNowFn: () => 1_000,
      callLsRpc: async (_env, method) => {
        if (method === 'GetUserStatus') return { userStatus: { email: 'supersede@example.com', userTier: { name: 'Pro' } } };
        return new Promise((resolve) => resolvers.push(resolve));
      },
    });
    t.after(() => srv.close());

    const pUnforced = srv.app.invoke('POST', '/api/accounts/usage', { id: acc.id, forceRefresh: false });
    // Let pUnforced start its RPC
    for (let i = 0; i < 10 && resolvers.length < 1; i++) await new Promise((r) => setImmediate(r));
    const pForced = srv.app.invoke('POST', '/api/accounts/usage', { id: acc.id, forceRefresh: true });
    for (let i = 0; i < 10 && resolvers.length < 2; i++) await new Promise((r) => setImmediate(r));
    assert.equal(resolvers.length, 2);

    // Forced finishes first with 95% -> commits ok alert
    resolvers[1](makeQuotaSummary({ weekly: 0.95, fiveHour: 0.95, weeklyResetTime: future, fiveHourResetTime: future }));
    const forcedHttp = await pForced;
    assert.equal(forcedHttp.json().usage.groups[0].buckets[1].remainingFraction, 0.95);
    assert.equal(readQuotaAlertSnapshot(paths).level, 'ok');

    // Late unforced resolves with stale 3% -> superseded, MUST NOT overwrite ok alert or 95% snapshot
    resolvers[0](makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: future }));
    await pUnforced;
    assert.equal(readQuotaAlertSnapshot(paths).level, 'ok');
    assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 0.95);
  }
});

test('P1-1: account removal or switch during Confirm-Before-Alert aborts without writing alert or snapshot', async (t) => {
  for (const action of ['remove', 'switch']) {
    await t.test(action, async (st) => {
      const { env, paths } = makeSandbox(st);
      const active = importAccount(paths, { credentialText: makeSampleToken('active-p11@example.com') });
      const backup = importAccount(paths, { credentialText: makeSampleToken('backup-p11@example.com') });
      writeFileSync(paths.tokenPath, makeSampleToken('active-p11@example.com'));
      const wallMs = Date.parse('2026-12-27T10:00:00.000Z');
      const future = new Date(wallMs + 3_600_000).toISOString();

      let resolvePending;
      let pendingStartedResolve;
      const pendingStarted = new Promise((r) => { pendingStartedResolve = r; });

      const srv = await createApp({
        sidecarSdk: createFakeSidecarSdk(),
        env,
        uiToken: 'tok',
        watchTriggers: false,
        nowFn: () => wallMs,
        monotonicNowFn: () => 1_000,
        detectActiveWork: async () => ({ busy: false }),
        spawnWorker: async () => {},
        callLsRpc: async (_env, method, opts) => {
          if (method === 'GetUserStatus') return { userStatus: { email: 'active-p11@example.com', userTier: { name: 'Pro' } } };
          if (action === 'remove') {
            if (!opts.body?.forceRefresh) {
              return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: future });
            }
            return new Promise((resolve) => {
              resolvePending = resolve;
              pendingStartedResolve();
            });
          }
          // action === 'switch': hold the unforced refresh while switch performs its own pre-switch snapshot & bumps lifecycleGeneration
          if (!opts.body?.forceRefresh) {
            return new Promise((resolve) => {
              resolvePending = resolve;
              pendingStartedResolve();
            });
          }
          return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.9, weeklyResetTime: future, fiveHourResetTime: future });
        },
      });
      st.after(() => srv.close());

      const refreshPromise = srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
      await pendingStarted;

      if (action === 'remove') {
        const rmRes = await srv.app.invoke('POST', '/api/accounts/remove', { id: active.id });
        assert.equal(rmRes.status, 200);
        // Forced confirm returns null (would look like transient failure if not aborted by lifecycleGeneration/invalidated)
        resolvePending(null);
      } else {
        const swRes = await srv.app.invoke('POST', '/api/accounts/switch', { id: backup.id, force: true });
        assert.equal(swRes.status, 200);
        // Stale unforced returns 3% after switch invalidated lifecycleGeneration -> must abort cleanly
        resolvePending(makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: future }));
      }

      await refreshPromise;

      // Must NOT have written a false hard alert for the removed/switched account
      assert.equal(existsSync(paths.quotaAlertPath), false);
      if (action === 'remove') {
        assert.equal(Object.hasOwn(loadQuotaSnapshots(paths).accounts, active.id), false);
      }
    });
  }
});

test('P1-2: forced refresh still returning expired bucket never clears wake or emits false expired alert while evaluating non-expired buckets', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('stillexpired@example.com') });
  let wallMs = Date.parse('2026-12-27T12:00:00.000Z');
  let monoMs = 1_000;
  const pastReset = new Date(wallMs - 60_000).toISOString();
  const futureReset = new Date(wallMs + 3_600_000).toISOString();
  const calls = [];
  let weeklyFrac = 0.85;
  let fiveHourReset = pastReset;

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'stillexpired@example.com', userTier: { name: 'Pro' } } };
      calls.push(opts);
      return makeQuotaSummary({
        weekly: weeklyFrac,
        fiveHour: 0.03,
        weeklyResetTime: futureReset,
        fiveHourResetTime: fiveHourReset,
      });
    },
  });
  t.after(() => srv.close());

  // 1. Seed a healthy non-expired baseline first
  fiveHourReset = futureReset;
  const baseline = await srv.refreshQuotaAlert({ forceRefresh: true, syncSource: 'manual' });
  assert.equal(baseline.level, 'hard');
  assert.equal(calls.length, 1);

  // 2. Simulate sleep, then wake forced refresh returns STILL-EXPIRED 5h (3%, pastReset) + healthy weekly (85%, futureReset)
  wallMs += 35 * 60_000;
  monoMs += 1_000;
  fiveHourReset = pastReset;
  const afterExpiredForced = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { timeoutMs: 5000, body: { forceRefresh: true } });
  // Expired 5h bucket MUST NOT trigger a false hard alert!
  assert.equal(afterExpiredForced.level, 'ok');
  assert.equal(afterExpiredForced.triggered, false);

  // 3. Because stillExpired did NOT clear pendingWakeForceRefresh, next trigger STILL upgrades to forceRefresh: true
  // Also verify non-expired weekly=0.05 STILL triggers independently even while 5h is expired
  wallMs += 5_000;
  monoMs += 5_000;
  weeklyFrac = 0.05;
  const partialExpired = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { timeoutMs: 5000, body: { forceRefresh: true } });
  assert.equal(partialExpired.level, 'hard');
  assert.deepEqual(partialExpired.triggeredBuckets, ['gemini-weekly']);
});

test('P1-3: hook rejects future-dated snapshots after clock rollback, negative wall drift triggers wake, and rate limiter uses monotonic time', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('rollback-p13@example.com') });
  let wallMs = Date.parse('2026-12-27T15:00:00.000Z');
  let monoMs = 10_000;

  // 1. Hook future updatedAt check (> 5s future rejected, <= 5s jitter accepted)
  writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(wallMs).toISOString(),
    activeAccountId: 'acc-1',
    triggered: true,
    level: 'hard',
    triggeredBuckets: ['gemini-weekly'],
    weeklyPercent: 4,
    fiveHourPercent: 80,
    thresholdPercent: 10,
    settings: DEFAULT_GUARD_SETTINGS,
  });
  assert.deepEqual(evaluateHookInput({ conversationId: 'conv-future-1' }, env, { nowMs: wallMs - 60_000 }), { injectSteps: [] });
  assert.equal(evaluateHookInput({ conversationId: 'conv-jitter-1' }, env, { nowMs: wallMs - 3_000 }).injectSteps.length, 1);

  // 2. Negative wall rollback triggers wake forceRefresh + monotonic rate limiter never locks out on wall rollback
  const calls = [];
  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    readLimit: 2,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'rollback-p13@example.com' } };
      calls.push(opts);
      const future = new Date(wallMs + 3_600_000).toISOString();
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.9, weeklyResetTime: future, fiveHourResetTime: future });
    },
  });
  t.after(() => srv.close());

  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.deepEqual(calls[0], { timeoutMs: 2500, body: {} });

  // Roll wall clock backward 2 hours while monotonic clock advances normally -> wake forceRefresh triggered
  wallMs -= 2 * 3600_000;
  monoMs += 5_000;
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.deepEqual(calls[1], { timeoutMs: 5000, body: { forceRefresh: true } });

  // Exhaust readLimit (2), roll wall clock backward 1 hour, advance monotonic 61s -> must NOT be locked out
  assert.equal((await srv.app.invoke('POST', '/api/state', {})).status, 200);
  assert.equal((await srv.app.invoke('POST', '/api/state', {})).status, 200);
  assert.equal((await srv.app.invoke('POST', '/api/state', {})).status, 429);
  wallMs -= 3600_000;
  monoMs += 61_000;
  assert.equal((await srv.app.invoke('POST', '/api/state', {})).status, 200);
});

test('P1-4: post-sleep settings save cannot silently clear pendingWakeForceRefresh, and mid-request sleep is detected', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('wake-p14@example.com') });
  let wallMs = Date.parse('2026-12-27T08:00:00.000Z');
  let monoMs = 5_000;
  const calls = [];
  let mode = 'healthy';
  let midSleepResolve;

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'wake-p14@example.com' } };
      calls.push(opts);
      const future = new Date(wallMs + 3_600_000).toISOString();
      if (mode === 'offline_forced' && opts.body?.forceRefresh) return null;
      if (mode === 'mid_request_sleep') {
        return new Promise((resolve) => {
          midSleepResolve = () => resolve(makeQuotaSummary({ weekly: 0.04, fiveHour: 0.04, weeklyResetTime: future, fiveHourResetTime: future }));
        });
      }
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.9, weeklyResetTime: future, fiveHourResetTime: future });
    },
  });
  t.after(() => srv.close());

  // 1. Seed baseline
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(calls.length, 1);

  // 2. Sleep 40m -> settings update runs while offline -> upgrades to forced, fails -> pendingWakeForceRefresh stays true!
  wallMs += 40 * 60_000;
  monoMs += 2_000;
  mode = 'offline_forced';
  const settingsResp = await srv.app.invoke('POST', '/api/settings/update', { thresholdPercent: 12 });
  assert.equal(settingsResp.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { timeoutMs: 5000, body: { forceRefresh: true } });

  // 3. Network returns 10s later -> hook_trigger STILL forces because pendingWakeForceRefresh was NOT cleared
  wallMs += 10_000;
  monoMs += 10_000;
  mode = 'healthy';
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { timeoutMs: 5000, body: { forceRefresh: true } });

  // 4. Mid-request sleep during a forced refresh -> response rejected & pendingWakeForceRefresh stays true for next trigger
  wallMs += 5_000;
  monoMs += 5_000;
  mode = 'mid_request_sleep';
  const midPromise = srv.refreshQuotaAlert({ forceRefresh: true, syncSource: 'manual' });
  for (let i = 0; i < 10 && !midSleepResolve; i++) await new Promise((r) => setImmediate(r));
  // Laptop sleeps while RPC is in flight
  wallMs += 15 * 60_000;
  monoMs += 1_000;
  midSleepResolve();
  const midAlert = await midPromise;
  // Must NOT have committed the stale mid-sleep 4% low quota
  assert.equal(midAlert.level, 'ok');

  // Next unforced hook_trigger immediately afterwards MUST upgrade to forceRefresh: true
  wallMs += 2_000;
  monoMs += 2_000;
  mode = 'healthy';
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.deepEqual(calls.at(-1), { timeoutMs: 5000, body: { forceRefresh: true } });
});

test('P1-5: deferred snapshot persistence leaves both quota-alert.json and quota-snapshots.json unpolluted on high-risk confirmation failure', async (t) => {
  const { env, paths } = makeSandbox(t);
  const acc = importAccount(paths, { credentialText: makeSampleToken('defer-p15@example.com') });
  let wallMs = Date.parse('2026-12-27T11:00:00.000Z');
  let monoMs = 1_000;
  const future = new Date(wallMs + 3_600_000).toISOString();
  const past = new Date(wallMs - 60_000).toISOString();

  // Seed trusted 80% snapshot + ok alert
  upsertQuotaSnapshot(paths, {
    accountId: acc.id,
    capturedAt: new Date(wallMs - 30_000).toISOString(),
    summary: makeQuotaSummary({ weekly: 0.8, fiveHour: 0.8, weeklyResetTime: future, fiveHourResetTime: future }),
  });
  const initialAlert = writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(wallMs - 30_000).toISOString(),
    activeAccountId: acc.id,
    triggered: false,
    level: 'ok',
    triggeredBuckets: [],
    weeklyPercent: 80,
    fiveHourPercent: 80,
    thresholdPercent: 10,
    settings: DEFAULT_GUARD_SETTINGS,
  });

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'defer-p15@example.com' } };
      if (opts.body?.forceRefresh) return null;
      // Expired low quota -> high-risk when confirmation fails
      return makeQuotaSummary({ weekly: 0.8, fiveHour: 0.02, weeklyResetTime: future, fiveHourResetTime: past });
    },
  });
  t.after(() => srv.close());

  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(readQuotaAlertSnapshot(paths).updatedAt, initialAlert.updatedAt);
  assert.equal(readQuotaAlertSnapshot(paths).fiveHourPercent, 80);
  assert.equal(loadQuotaSnapshots(paths).accounts[acc.id].summary.groups[0].buckets[1].remainingFraction, 0.8);
});

test('P2-1: expired-bucket auto-revalidation counts as forced and never causes N -> F -> F double forced refresh', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('cap-p21@example.com') });
  const wallMs = Date.parse('2026-12-27T11:00:00.000Z');
  const past = new Date(wallMs - 60_000).toISOString();
  const future = new Date(wallMs + 3_600_000).toISOString();
  const calls = [];

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => 1_000,
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'cap-p21@example.com' } };
      calls.push(opts);
      if (!opts.body?.forceRefresh) {
        return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.03, weeklyResetTime: future, fiveHourResetTime: past });
      }
      // Forced response returns fresh non-expired genuinely low 5% quota
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.05, weeklyResetTime: future, fiveHourResetTime: future });
    },
  });
  t.after(() => srv.close());

  const alert = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(alert.level, 'hard');
  assert.equal(alert.fiveHourPercent, 5);
  // Exactly 1 unforced + 1 forced (NEVER 2 forced!)
  assert.equal(calls.length, 2);
  assert.deepEqual(calls, [
    { timeoutMs: 2500, body: {} },
    { timeoutMs: 5000, body: { forceRefresh: true } },
  ]);
});

test('P2-2: unsaved-account expired-revalidation cooldown is keyed per normalized email', async (t) => {
  const { env, paths } = makeSandbox(t);
  let wallMs = Date.parse('2026-12-27T13:00:00.000Z');
  let activeEmail = 'alpha-unsaved@example.com';
  const past = new Date(wallMs - 60_000).toISOString();
  const calls = [];

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => 1_000,
    quotaServiceOptions: { expiredRevalidateCooldownMs: 30_000 },
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: activeEmail } };
      calls.push({ email: activeEmail, opts });
      // Clock-skew expired response
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.5, fiveHourResetTime: past });
    },
  });
  t.after(() => srv.close());

  // 1. Alpha enters clock-skew cooldown (1 unforced + 1 forced)
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(calls.filter((c) => c.email === 'alpha-unsaved@example.com' && c.opts.body?.forceRefresh).length, 1);

  // 2. Switch to unsaved Beta within 5s -> Beta MUST NOT inherit Alpha's cooldown; Beta must force-revalidate!
  wallMs += 5_000;
  activeEmail = 'beta-unsaved@example.com';
  await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(calls.filter((c) => c.email === 'beta-unsaved@example.com' && c.opts.body?.forceRefresh).length, 1);
});

test('P2-3: malformed or empty forced confirmation response never clears real low-quota alert or advances baseline', async (t) => {
  const { env, paths } = makeSandbox(t);
  importAccount(paths, { credentialText: makeSampleToken('malformed-p23@example.com') });
  let wallMs = Date.parse('2026-12-27T14:00:00.000Z');
  let monoMs = 1_000;
  const future = new Date(wallMs + 3_600_000).toISOString();
  const calls = [];
  let mode = 'malformed_empty_buckets';

  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    env,
    uiToken: 'tok',
    watchTriggers: false,
    nowFn: () => wallMs,
    monotonicNowFn: () => monoMs,
    quotaServiceOptions: { cacheTtlMs: 30_000 },
    callLsRpc: async (_env, method, opts) => {
      if (method === 'GetUserStatus') return { userStatus: { email: 'malformed-p23@example.com' } };
      calls.push(opts);
      if (mode === 'malformed_empty_buckets') {
        if (opts.body?.forceRefresh) {
          // Malformed forced response: Gemini group exists but buckets array is empty!
          return { groups: [{ displayName: 'Gemini', buckets: [] }] };
        }
        return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.04, weeklyResetTime: future, fiveHourResetTime: future });
      }
      return makeQuotaSummary({ weekly: 0.9, fiveHour: 0.9, weeklyResetTime: future, fiveHourResetTime: future });
    },
  });
  t.after(() => srv.close());

  // Unforced returns real low 4% (future reset, continuous session); forced returns malformed empty buckets ->
  // MUST NOT treat malformed response as 'ok'! Falls back to preserving the real 4% hard alert.
  const alert = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(alert.level, 'hard');
  assert.deepEqual(alert.triggeredBuckets, ['gemini-5h']);
  assert.equal(alert.fiveHourPercent, 4);
  assert.equal(calls.length, 2);

  // Follow-up unforced call within cacheTtlMs (5s < 30s): malformed confirmed.summary MUST have been evicted from cache
  // so it cannot poison the next refresh into emitting level: 'ok'.
  wallMs += 5_000;
  monoMs += 5_000;
  const followUp = await srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  assert.equal(followUp.level, 'hard');
  assert.deepEqual(followUp.triggeredBuckets, ['gemini-5h']);
  assert.equal(followUp.fiveHourPercent, 4);
  assert.equal(calls.length, 4);
});

test('P2-4: mixed hard + soft alert downgrades cleanly to soft when hard bucket expires, then to ok when soft expires', (t) => {
  const { env, paths } = makeSandbox(t);
  const nowMs = Date.parse('2026-12-27T16:00:00.000Z');
  const fiveHourReset = new Date(nowMs + 60_000).toISOString();
  const weeklyReset = new Date(nowMs + 3_600_000).toISOString();

  saveGuardSettings(paths, { alertEnabled: true, autoSwitchEnabled: false, thresholdPercent: 10 });
  const evaluated = evaluateQuotaAlert(
    makeQuotaSummary({
      weekly: 0.15,
      fiveHour: 0.05,
      weeklyResetTime: weeklyReset,
      fiveHourResetTime: fiveHourReset,
    }),
    DEFAULT_GUARD_SETTINGS,
    { sessionThresholds: { baseThreshold: 10, hardFloor: 10, softThreshold: 18, jittered: true } }
  );
  assert.equal(evaluated.level, 'hard');
  assert.deepEqual(evaluated.triggeredBuckets, ['gemini-5h']);
  assert.deepEqual(evaluated.hardBuckets, ['gemini-5h']);
  assert.deepEqual(evaluated.softBuckets, ['gemini-weekly']);

  const saved = writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(nowMs).toISOString(),
    activeAccountId: 'acc-mixed',
    ...evaluated,
    settings: DEFAULT_GUARD_SETTINGS,
  });
  assert.deepEqual(saved.hardBuckets, ['gemini-5h']);
  assert.deepEqual(saved.softBuckets, ['gemini-weekly']);

  // 1. Before 5h resets: hard alert for gemini-5h
  const hardOut = evaluateHookInput({ conversationId: 'conv-mixed-1' }, env, { nowMs });
  assert.equal(hardOut.injectSteps.length, 1);
  assert.match(hardOut.injectSteps[0].systemMessage.systemMessage, /^\[Account Switcher 低额度预警\]/);
  assert.match(hardOut.injectSteps[0].systemMessage.systemMessage, /5小时额度剩余 5%/);

  // 2. After 5h resets (nowMs + 120s), weekly (15%) is still active in softBuckets -> downgrades to soft alert!
  const after5hMs = nowMs + 120_000;
  const softOut = evaluateHookInput({ conversationId: 'conv-mixed-1' }, env, { nowMs: after5hMs });
  assert.equal(softOut.injectSteps.length, 1);
  const softMsg = softOut.injectSteps[0].systemMessage.systemMessage;
  assert.match(softMsg, /^\[Account Switcher 软性收尾预警\]/);
  assert.match(softMsg, /周额度剩余 15%/);
  assert.doesNotMatch(softMsg, /5小时额度/);
  const hookState = JSON.parse(readFileSync(paths.hookStatePath, 'utf8')).conversations['conv-mixed-1'];
  assert.match(hookState.sig, /\|soft\|gemini-weekly\|/);

  // 3. After weekly also resets (within snapshot freshness window by writing fresh updatedAt): downgrades to ok & clears dedupe
  const afterWeeklyMs = Date.parse(weeklyReset) + 1_000;
  writeQuotaAlertSnapshot(paths, {
    updatedAt: new Date(afterWeeklyMs).toISOString(),
    activeAccountId: 'acc-mixed',
    ...evaluated,
    settings: DEFAULT_GUARD_SETTINGS,
  });
  assert.deepEqual(evaluateHookInput({ conversationId: 'conv-mixed-1' }, env, { nowMs: afterWeeklyMs }), { injectSteps: [] });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(paths.hookStatePath, 'utf8')).conversations, 'conv-mixed-1'), false);
});
