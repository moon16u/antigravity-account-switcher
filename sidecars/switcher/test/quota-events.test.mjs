import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createApp } from '../main.mjs';
import {
  DEFAULT_GUARD_SETTINGS,
  writeQuotaAlertSnapshot,
} from '../quota-guard.mjs';
import { loadQuotaSnapshots, upsertQuotaSnapshot } from '../quota-snapshots.mjs';
import { importAccount, maskEmail, resolvePaths } from '../vault.mjs';

const APP_JS_URL = new URL('../public/app.js', import.meta.url);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ag-switcher-quota-events-'));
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
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
  };
  const paths = resolvePaths(env);
  assert.equal(paths.useKeyring, false);
  return { root, geminiDir, dataDir, env, paths };
}

function makeToken(email, tag = 'quota-events') {
  return JSON.stringify({
    token: {
      access_token: `ya29.${tag}`,
      refresh_token: `1//refresh-${tag}`,
      token_type: 'Bearer',
      expiry: '2099-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: email,
    writer_id: 'quota-events-test',
  });
}

function makeQuotaSummary({
  weekly = 0.85,
  fiveHour = 0.9,
  description = 'quota-events-test',
} = {}) {
  return {
    groups: [
      {
        displayName: 'Gemini',
        description,
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            displayName: 'Weekly',
            remainingFraction: weekly,
            resetTime: '2099-01-01T00:00:00.000Z',
          },
          {
            bucketId: 'gemini-5h',
            window: '5h',
            displayName: '5h',
            remainingFraction: fiveHour,
            resetTime: '2099-01-01T00:00:00.000Z',
          },
        ],
      },
    ],
    description,
  };
}

function seedSnapshot(paths, accountId, { weekly = 0.72, fiveHour = 0.54, capturedAt = '2026-12-27T01:30:00.000Z', description } = {}) {
  upsertQuotaSnapshot(paths, {
    accountId,
    tierName: 'Google AI Pro',
    capturedAt,
    summary: {
      ...makeQuotaSummary({ weekly, fiveHour, ...(description ? { description } : {}) }),
      fetchedAt: capturedAt,
    },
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
    async json() {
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

async function createTestServer(t, {
  watchTriggers = false,
  uiToken = 'quota-events-token',
  appOptions = {},
  setup = null,
  rpcHandler = null,
} = {}) {
  const sandbox = makeSandbox(t);
  const activeToken = makeToken('active@example.com', 'active');
  writeFileSync(sandbox.paths.tokenPath, activeToken, { mode: 0o600 });
  const active = importAccount(sandbox.paths, { credentialText: activeToken, label: 'Active' });
  const backup = importAccount(sandbox.paths, {
    credentialText: makeToken('backup@example.com', 'backup'),
    label: 'Backup',
  });
  if (typeof setup === 'function') await setup({ ...sandbox, active, backup });

  const rpcCalls = [];
  let currentSummary = makeQuotaSummary();
  const callLsRpc = rpcHandler || (async (_env, method, opts) => {
    rpcCalls.push({ method, opts });
    if (method === 'GetUserStatus') {
      return { userStatus: { email: 'active@example.com', userTier: { name: 'Google AI Pro' } } };
    }
    if (method === 'RetrieveUserQuotaSummary') {
      return currentSummary;
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });

  const srv = await createApp({
    ...appOptions,
    sidecarSdk: createFakeSidecarSdk(),
    env: sandbox.env,
    uiToken,
    watchTriggers,
    callLsRpc,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await srv.close();
  };
  t.after(close);

  const post = async (path, body = {}) => {
    const res = await srv.app.invoke('POST', path, body);
    return { status: res.status, json: await res.json(), res };
  };

  return {
    ...sandbox,
    srv,
    active,
    backup,
    rpcCalls,
    post,
    close,
    setSummary(summary) {
      currentSummary = makeQuotaSummary(summary);
    },
  };
}

test('/api/state returns initial quotaEventVersion and local usageSnapshots', async (t) => {
  const ctx = await createTestServer(t);
  seedSnapshot(ctx.paths, ctx.active.id, { weekly: 0.72, fiveHour: 0.54 });
  seedSnapshot(ctx.paths, ctx.backup.id, { weekly: 0.15, fiveHour: 0.88 });

  const state = await ctx.post('/api/state', {});
  assert.equal(state.status, 200);
  assert.equal(state.json.quotaEventVersion, 1);
  assert.equal(state.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[0].remainingFraction, 0.72);
  assert.equal(state.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[1].remainingFraction, 0.54);
  assert.equal(state.json.usageSnapshots[ctx.backup.id].usage.groups[0].buckets[0].remainingFraction, 0.15);
  assert.equal(ctx.rpcCalls.some((c) => c.method === 'RetrieveUserQuotaSummary'), false);
});

test('POST /api/quota/events fails closed with 403 without security token and uses 0 LS RPC', async (t) => {
  const noToken = await createTestServer(t, { uiToken: '' });
  const blocked = await noToken.post('/api/quota/events', { sinceVersion: 0 });
  assert.equal(blocked.status, 403);
  assert.equal(noToken.rpcCalls.length, 0);

  const ctx = await createTestServer(t, {
    setup: ({ paths, active }) => {
      seedSnapshot(paths, active.id, { weekly: 0.61, fiveHour: 0.42 });
    },
  });
  await ctx.post('/api/state', {});
  ctx.rpcCalls.length = 0;

  const immediate = await ctx.post('/api/quota/events', { sinceVersion: 0 });
  assert.equal(immediate.status, 200);
  assert.equal(immediate.json.changed, true);
  assert.equal(immediate.json.quotaEventVersion, 1);
  assert.equal(ctx.rpcCalls.length, 0);
});

test('sinceVersion < current returns latest projected usageSnapshots and quotaAlert immediately without plaintext emails', async (t) => {
  const ctx = await createTestServer(t, {
    setup: ({ paths, active, backup }) => {
      seedSnapshot(paths, active.id, { weekly: 0.72, fiveHour: 0.54 });
      seedSnapshot(paths, backup.id, { weekly: 0.33, fiveHour: 0.21 });
    },
  });
  writeQuotaAlertSnapshot(ctx.paths, {
    updatedAt: '2026-12-27T10:00:00.000Z',
    activeAccountId: ctx.active.id,
    activeMaskedEmail: maskEmail('active@example.com'),
    activeTierName: 'Google AI Pro',
    triggered: false,
    level: 'ok',
    triggeredBuckets: [],
    weeklyPercent: 72,
    fiveHourPercent: 54,
    thresholdPercent: 10,
    settings: DEFAULT_GUARD_SETTINGS,
  });

  await ctx.post('/api/state', {});
  ctx.rpcCalls.length = 0;

  const res = await ctx.post('/api/quota/events', { sinceVersion: 0 });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.changed, true);
  assert.equal(res.json.quotaEventVersion, 1);
  assert.equal(res.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[0].remainingFraction, 0.72);
  assert.equal(res.json.usageSnapshots[ctx.backup.id].usage.groups[0].buckets[1].remainingFraction, 0.21);
  assert.equal(res.json.quotaAlert.activeAccountId, ctx.active.id);
  assert.equal(res.json.quotaAlert.activeMaskedEmail, maskEmail('active@example.com'));
  assert.equal(res.json.quotaAlert.level, 'ok');

  const serialized = JSON.stringify(res.json);
  assert.equal(serialized.includes('active@example.com'), false);
  assert.equal(serialized.includes('backup@example.com'), false);
  assert.equal(ctx.rpcCalls.length, 0);
});

test('sinceVersion === current hangs until background hook_trigger refresh completes and wakes within milliseconds', async (t) => {
  const ctx = await createTestServer(t, {
    setup: ({ paths, active }) => {
      seedSnapshot(paths, active.id, { weekly: 0.7, fiveHour: 0.5 });
    },
  });
  await ctx.post('/api/state', {});
  ctx.rpcCalls.length = 0;

  let settled = false;
  const waiter = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 5000 });
  waiter.then(() => { settled = true; }, () => { settled = true; });
  await delay(40);
  assert.equal(settled, false);
  assert.equal(ctx.rpcCalls.length, 0);

  ctx.setSummary({ weekly: 0.42, fiveHour: 0.24 });
  const startedAt = Date.now();
  const alert = await ctx.srv.refreshQuotaAlert({ forceRefresh: false, syncSource: 'hook_trigger' });
  const res = await withTimeout(waiter, 1500, 'hook_trigger waiter wake');
  const elapsedMs = Date.now() - startedAt;

  assert.ok(alert);
  assert.equal(res.status, 200);
  assert.equal(res.json.changed, true);
  assert.equal(res.json.quotaEventVersion, 2);
  assert.equal(res.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[0].remainingFraction, 0.42);
  assert.equal(res.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[1].remainingFraction, 0.24);
  assert.ok(elapsedMs < 1000, `expected millisecond wake, took ${elapsedMs}ms`);
  assert.equal(loadQuotaSnapshots(ctx.paths).accounts[ctx.active.id].syncSource, 'hook_trigger');
});

test('external atomic update to quota-snapshots.json wakes waiters via 150ms debounce without duplicate storms or LS RPC', async (t) => {
  const ctx = await createTestServer(t, {
    watchTriggers: true,
    appOptions: { quotaEventDefaultTimeoutMs: 5000 },
    setup: ({ paths, active }) => {
      // Seed before createApp so the watcher baseline matches the initial file.
      seedSnapshot(paths, active.id, { weekly: 0.6, fiveHour: 0.5 });
    },
  });
  const initialState = await ctx.post('/api/state', {});
  assert.equal(initialState.json.quotaEventVersion, 1);
  const activeId = ctx.active.id;
  ctx.rpcCalls.length = 0;

  const waiter = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 5000 });
  await delay(40);
  assert.equal(ctx.rpcCalls.length, 0);

  await delay(30);
  upsertQuotaSnapshot(ctx.paths, {
    accountId: activeId,
    tierName: 'Google AI Pro',
    syncSource: 'mcp_get_quota',
    capturedAt: '2026-12-27T01:40:00.000Z',
    summary: {
      ...makeQuotaSummary({
        weekly: 0.33,
        fiveHour: 0.21,
        description: 'external-process-update-with-a-longer-description-to-change-file-size',
      }),
      fetchedAt: '2026-12-27T01:40:00.000Z',
    },
  });

  const res = await withTimeout(waiter, 2500, 'external snapshot watcher wake');
  assert.equal(res.status, 200);
  assert.equal(res.json.changed, true);
  assert.equal(res.json.quotaEventVersion, 2);
  assert.equal(res.json.usageSnapshots[activeId].usage.groups[0].buckets[0].remainingFraction, 0.33);
  assert.equal(ctx.rpcCalls.length, 0);

  // Debounce/self-fingerprint guards must not emit a duplicate notification storm.
  await delay(350);
  const quiet = await ctx.post('/api/quota/events', { sinceVersion: 2, timeoutMs: 150 });
  assert.equal(quiet.json.changed, false);
  assert.equal(quiet.json.quotaEventVersion, 2);

  // A self-written snapshot from refreshQuotaAlert must also be skipped by the watcher.
  ctx.setSummary({ weekly: 0.44, fiveHour: 0.31 });
  await ctx.srv.refreshQuotaAlert({ forceRefresh: true, syncSource: 'manual' });
  await delay(350);
  const afterSelf = await ctx.post('/api/quota/events', { sinceVersion: 3, timeoutMs: 150 });
  assert.equal(afterSelf.json.changed, false);
  assert.equal(afterSelf.json.quotaEventVersion, 3);
});

test('timeout with no changes returns changed:false and clamps default timeout to [50, 25000]', async (t) => {
  const ctx = await createTestServer(t, {
    appOptions: { quotaEventDefaultTimeoutMs: 10 },
  });
  await ctx.post('/api/state', {});
  ctx.rpcCalls.length = 0;

  const firstStart = Date.now();
  const first = await ctx.post('/api/quota/events', { sinceVersion: 1 });
  const firstElapsed = Date.now() - firstStart;
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.changed, false);
  assert.equal(first.json.quotaEventVersion, 1);
  assert.ok(firstElapsed >= 35, `expected clamped >=50ms wait, took ${firstElapsed}ms`);
  assert.ok(firstElapsed < 1000, `expected fast timeout, took ${firstElapsed}ms`);

  const secondStart = Date.now();
  const second = await ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 1 });
  const secondElapsed = Date.now() - secondStart;
  assert.equal(second.json.changed, false);
  assert.ok(secondElapsed >= 35, `expected explicit timeout clamp, took ${secondElapsed}ms`);
  assert.equal(ctx.rpcCalls.length, 0);
});

test('quotaEventMaxWaiters evicts the oldest waiter with changed:false before adding a new one', async (t) => {
  const ctx = await createTestServer(t, {
    appOptions: { quotaEventMaxWaiters: 2, quotaEventDefaultTimeoutMs: 5000 },
    setup: ({ paths, active }) => {
      seedSnapshot(paths, active.id, { weekly: 0.7, fiveHour: 0.5 });
    },
  });
  await ctx.post('/api/state', {});

  let w2Settled = false;
  let w3Settled = false;
  const w1 = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 5000 });
  const w2 = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 5000 });
  w2.then(() => { w2Settled = true; }, () => { w2Settled = true; });
  await delay(30);
  const w3 = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 5000 });
  w3.then(() => { w3Settled = true; }, () => { w3Settled = true; });

  const evicted = await withTimeout(w1, 1000, 'oldest waiter eviction');
  assert.equal(evicted.status, 200);
  assert.equal(evicted.json.changed, false);
  assert.equal(evicted.json.quotaEventVersion, 1);
  await delay(30);
  assert.equal(w2Settled, false);
  assert.equal(w3Settled, false);

  ctx.setSummary({ weekly: 0.52, fiveHour: 0.41 });
  await ctx.srv.refreshQuotaAlert({ forceRefresh: true, syncSource: 'manual' });
  const [r2, r3] = await Promise.all([
    withTimeout(w2, 1500, 'second waiter'),
    withTimeout(w3, 1500, 'third waiter'),
  ]);
  assert.equal(r2.json.changed, true);
  assert.equal(r3.json.changed, true);
  assert.equal(r2.json.quotaEventVersion, 2);
  assert.equal(r3.json.quotaEventVersion, 2);
});

test('srv.close() immediately wakes and releases all pending long-poll waiters', async (t) => {
  const ctx = await createTestServer(t, {
    appOptions: { quotaEventDefaultTimeoutMs: 25_000 },
  });
  const w1 = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 25_000 });
  const w2 = ctx.post('/api/quota/events', { sinceVersion: 1, timeoutMs: 25_000 });
  await delay(40);

  const startedAt = Date.now();
  await ctx.close();
  const [r1, r2] = await Promise.all([
    withTimeout(w1, 1000, 'close waiter 1'),
    withTimeout(w2, 1000, 'close waiter 2'),
  ]);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1000, `close should not wait for long-poll timeout, took ${elapsedMs}ms`);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.json.changed, false);
  assert.equal(r2.json.changed, false);
  assert.equal(r1.json.quotaEventVersion, 1);
  assert.equal(r2.json.quotaEventVersion, 1);
});

// ---------------------------------------------------------------------------
// Frontend app.js integration / DOM tests
// ---------------------------------------------------------------------------

function makeUsagePayload({
  weekly = 0.8,
  fiveHour = 0.6,
  fetchedAt = '2026-12-27T01:30:00.000Z',
} = {}) {
  return {
    groups: [
      {
        displayName: 'Gemini',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            displayName: 'Weekly',
            remainingFraction: weekly,
            resetTime: '2026-12-30T00:00:00.000Z',
          },
          {
            bucketId: 'gemini-5h',
            window: '5h',
            displayName: '5h',
            remainingFraction: fiveHour,
            resetTime: '2026-12-27T06:30:00.000Z',
          },
        ],
      },
    ],
    description: 'test-usage',
    fetchedAt,
  };
}

function makeSnapshot({ weekly = 0.8, fiveHour = 0.6, capturedAt = '2026-12-27T01:30:00.000Z' } = {}) {
  return {
    usage: makeUsagePayload({ weekly, fiveHour, fetchedAt: capturedAt }),
    source: 'snapshot',
    capturedAt,
    isStale: false,
    estimatedAnyReset: false,
    hasSnapshot: true,
  };
}

function createFakeDomHarness({ fetchImpl, lang = 'zh-CN', nowFn = () => Date.now() } = {}) {
  const idIndex = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let activeElement = null;

  class FakeClassList {
    constructor(node) {
      this._node = node;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _toString() {
      return Array.from(this._set).join(' ');
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    contains(name) {
      return this._set.has(name);
    }
    toggle(name, force) {
      const shouldAdd = force === undefined ? !this._set.has(name) : Boolean(force);
      if (shouldAdd) this._set.add(name);
      else this._set.delete(name);
      return shouldAdd;
    }
  }

  class FakeNode {
    constructor(tagName = 'div') {
      this.tagName = String(tagName).toUpperCase();
      this._id = '';
      this.dataset = {};
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.disabled = false;
      this.hidden = false;
      this.readOnly = false;
      this.value = '';
      this.placeholder = '';
      this.title = '';
      this.options = [{ value: '10' }, { value: '20' }, { value: '4096' }];
      this._textContent = '';
      this._attrs = new Map();
      this._listeners = new Map();
      this._popoverOpen = false;
      this.classList = new FakeClassList(this);
    }

    get id() {
      return this._id;
    }

    set id(val) {
      const next = String(val || '');
      if (this._id && idIndex.get(this._id) === this) idIndex.delete(this._id);
      this._id = next;
      if (next) idIndex.set(next, this);
    }

    get className() {
      return this.classList._toString();
    }

    set className(val) {
      this.classList._syncFromString(val);
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }

    set textContent(val) {
      this.children = [];
      this._textContent = String(val ?? '');
    }

    setAttribute(name, value) {
      this._attrs.set(name, String(value));
    }

    getAttribute(name) {
      return this._attrs.get(name) ?? null;
    }

    hasAttribute(name) {
      return this._attrs.has(name);
    }

    removeAttribute(name) {
      this._attrs.delete(name);
    }

    hasChildNodes() {
      return this.children.length > 0;
    }

    _detachChild(child) {
      if (!child || !child.parentElement) return;
      const idx = child.parentElement.children.indexOf(child);
      if (idx >= 0) child.parentElement.children.splice(idx, 1);
      child.parentElement = null;
    }

    _expandNodes(items) {
      const out = [];
      for (const item of items) {
        if (!item) continue;
        if (item.tagName === '#FRAGMENT') {
          const kids = item.children.splice(0);
          for (const k of kids) {
            k.parentElement = null;
            out.push(k);
          }
        } else {
          out.push(item);
        }
      }
      return out;
    }

    appendChild(child) {
      for (const node of this._expandNodes([child])) {
        this._detachChild(node);
        node.parentElement = this;
        this.children.push(node);
      }
      return child;
    }

    append(...nodes) {
      for (const node of this._expandNodes(nodes)) {
        this._detachChild(node);
        node.parentElement = this;
        this.children.push(node);
      }
    }

    insertBefore(newNode, refNode) {
      const expanded = this._expandNodes([newNode]);
      let idx = refNode ? this.children.indexOf(refNode) : -1;
      for (const node of expanded) {
        this._detachChild(node);
        node.parentElement = this;
        if (idx >= 0) {
          this.children.splice(idx, 0, node);
          idx += 1;
        } else {
          this.children.push(node);
        }
      }
      return newNode;
    }

    replaceChildren(...nodes) {
      for (const old of this.children) old.parentElement = null;
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }

    remove() {
      this._detachChild(this);
    }

    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      for (const child of this.children) {
        if (child.contains?.(target)) return true;
      }
      return false;
    }

    focus() {
      activeElement = this;
    }

    addEventListener(type, handler) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(handler);
    }

    dispatchEvent(type, event = {}) {
      const handlers = this._listeners.get(type) || [];
      const payload = { target: this, preventDefault() {}, ...event };
      for (const h of handlers) h(payload);
    }

    click() {
      if (this.disabled) return;
      this.dispatchEvent('click');
    }

    matches(selector) {
      if (selector === '.usage-popover:popover-open') {
        return this.classList.contains('usage-popover') && this._popoverOpen;
      }
      if (selector.startsWith('.usage-toggle-btn[aria-controls="') && selector.endsWith('"]')) {
        const expected = selector.slice('.usage-toggle-btn[aria-controls="'.length, -2);
        return this.classList.contains('usage-toggle-btn') && this.getAttribute('aria-controls') === expected;
      }
      if (selector === 'button:not(:disabled)') {
        return this.tagName === 'BUTTON' && !this.disabled;
      }
      if (selector.startsWith('[data-saved-')) return false;
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      return this.tagName === selector.toUpperCase();
    }

    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const root = new FakeNode('html');
  const body = new FakeNode('body');
  root.appendChild(body);
  activeElement = body;

  function ensureId(id, tag = 'div') {
    if (!idIndex.has(id)) {
      const node = new FakeNode(tag);
      node.id = id;
      body.appendChild(node);
    }
    return idIndex.get(id);
  }

  for (const [id, tag] of [
    ['app-title', 'h1'],
    ['ls-badge', 'span'],
    ['ls-badge-text', 'span'],
    ['toggle-lang-btn', 'button'],
    ['toggle-reveal-btn', 'button'],
    ['refresh-btn', 'button'],
    ['notice', 'div'],
    ['saved-heading', 'h2'],
    ['saved-count', 'span'],
    ['smart-switch-btn', 'button'],
    ['add-account-btn', 'button'],
    ['unsaved-banner', 'div'],
    ['unsaved-info', 'div'],
    ['capture-form', 'form'],
    ['capture-label', 'input'],
    ['capture-btn', 'button'],
    ['switch-result-banner', 'div'],
    ['switch-result-message', 'div'],
    ['switch-result-dismiss', 'button'],
    ['accounts-list', 'ul'],
    ['tools-card', 'section'],
    ['guard-summary', 'summary'],
    ['guard-settings-form', 'div'],
    ['guard-watch-weekly-label', 'span'],
    ['guard-watch-weekly', 'button'],
    ['guard-watch-5h-label', 'span'],
    ['guard-watch-5h', 'button'],
    ['guard-alert-label', 'span'],
    ['guard-alert-tip', 'span'],
    ['guard-alert-enabled', 'button'],
    ['guard-threshold-row', 'div'],
    ['guard-threshold-label', 'span'],
    ['guard-threshold-tip', 'span'],
    ['guard-threshold', 'select'],
    ['guard-in-place-switch-row', 'div'],
    ['guard-in-place-switch-label', 'span'],
    ['guard-in-place-switch-tip', 'span'],
    ['guard-in-place-switch', 'button'],
    ['guard-memory-max-row', 'div'],
    ['guard-memory-max-label', 'span'],
    ['guard-memory-current', 'span'],
    ['guard-memory-max-tip', 'span'],
    ['guard-memory-max', 'select'],
    ['guard-natural-pause-label', 'span'],
    ['guard-natural-pause-tip', 'span'],
    ['guard-natural-pause', 'button'],
    ['guard-skip-onboarding-label', 'span'],
    ['guard-skip-onboarding-tip', 'span'],
    ['guard-skip-onboarding', 'button'],
    ['guard-auto-switch-label', 'span'],
    ['guard-auto-switch-tip', 'span'],
    ['guard-auto-switch', 'button'],
    ['guard-dynamic-threshold-row', 'div'],
    ['guard-dynamic-threshold-label', 'span'],
    ['guard-dynamic-threshold-tip', 'span'],
    ['guard-dynamic-threshold', 'button'],
    ['guard-auto-resume-row', 'div'],
    ['guard-auto-resume-label', 'span'],
    ['guard-auto-resume-tip', 'span'],
    ['guard-auto-resume', 'button'],
    ['guard-relaunch-args-row', 'div'],
    ['guard-relaunch-args-label', 'span'],
    ['guard-relaunch-args-badge', 'span'],
    ['guard-relaunch-args-tip', 'span'],
    ['guard-relaunch-args-edit', 'button'],
    ['guard-relaunch-args-editor', 'div'],
    ['guard-relaunch-args', 'input'],
    ['guard-relaunch-args-save', 'button'],
    ['guard-update-label', 'span'],
    ['guard-update-version', 'span'],
    ['guard-update-tip', 'span'],
    ['guard-update-status', 'span'],
    ['guard-update-btn', 'button'],
    ['logs-summary', 'summary'],
    ['logs-view', 'pre'],
    ['footer-note', 'footer'],
    ['confirm-dialog', 'dialog'],
    ['confirm-dialog-title', 'h3'],
    ['confirm-dialog-content', 'div'],
  ]) {
    ensureId(id, tag);
  }

  const documentObj = {
    documentElement: root,
    body,
    hidden: false,
    visibilityState: 'visible',
    title: '',
    get activeElement() {
      return activeElement;
    },
    getElementById(id) {
      return idIndex.get(id) || null;
    },
    createElement(tag) {
      return new FakeNode(tag);
    },
    createElementNS(_ns, tag) {
      return new FakeNode(tag);
    },
    createDocumentFragment() {
      return new FakeNode('#FRAGMENT');
    },
    createTextNode(text) {
      const n = new FakeNode('#TEXT');
      n.textContent = text;
      return n;
    },
    querySelector(sel) {
      return root.querySelector(sel);
    },
    querySelectorAll(sel) {
      return root.querySelectorAll(sel);
    },
    addEventListener(type, handler) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(handler);
    },
  };

  class MockDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowFn());
      else super(...args);
    }
    static now() {
      return nowFn();
    }
  }

  const calls = [];
  const sidecarFetch = (path, init = {}) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    const record = { path, body, init, signal: init?.signal || null, aborted: false };
    calls.push(record);
    const abortError = () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      return err;
    };
    if (record.signal) {
      if (record.signal.aborted) record.aborted = true;
      else {
        record.signal.addEventListener('abort', () => {
          record.aborted = true;
        }, { once: true });
      }
    }
    return (async () => {
      if (record.signal?.aborted) throw abortError();
      const abortPromise = record.signal
        ? new Promise((_, reject) => {
            record.signal.addEventListener('abort', () => reject(abortError()), { once: true });
          })
        : new Promise(() => {});
      const result = await Promise.race([
        Promise.resolve().then(() => fetchImpl(path, body, { ...init, signal: record.signal, record })),
        abortPromise,
      ]);
      return {
        ok: result?.ok !== false,
        status: result?.status ?? 200,
        json: async () => result?.json ?? result,
      };
    })();
  };

  const appSource = readFileSync(APP_JS_URL, 'utf8');
  runInNewContext(
    appSource,
    {
      Date: MockDate,
      setTimeout: (fn, ms = 0) => {
        const id = nextTimerId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      },
      AbortController,
      HTMLButtonElement: { prototype: { interestForElement: true } },
      window: {
        addEventListener(type, handler) {
          if (!winListeners.has(type)) winListeners.set(type, []);
          winListeners.get(type).push(handler);
        },
        sidecar: { fetch: sidecarFetch },
      },
      navigator: { language: lang },
      document: documentObj,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
    },
    { contextCodeGeneration: { strings: false, wasm: false } }
  );

  function fireDocumentEvent(type, event = {}) {
    for (const h of docListeners.get(type) || []) h(event);
  }

  function fireWindowEvent(type, event = {}) {
    for (const h of winListeners.get(type) || []) h(event);
  }

  function openPopover(accountId) {
    const popover = documentObj.getElementById(`usage-popover-${accountId}`);
    assert.ok(popover, `expected popover for ${accountId}`);
    popover._popoverOpen = true;
    fireDocumentEvent('toggle', { target: popover, newState: 'open' });
    return popover;
  }

  function closePopover(accountId) {
    const popover = documentObj.getElementById(`usage-popover-${accountId}`);
    assert.ok(popover, `expected popover for ${accountId}`);
    popover._popoverOpen = false;
    fireDocumentEvent('toggle', { target: popover, newState: 'closed' });
    return popover;
  }

  function getInlineMetrics(accountId) {
    const item = documentObj.getElementById(`account-item-${accountId}`);
    assert.ok(item, `expected account item for ${accountId}`);
    const summary = item.querySelector('.usage-inline-summary');
    assert.ok(summary, `expected inline summary for ${accountId}`);
    return summary.children.map((metric) => {
      const dot = metric.querySelector('.usage-inline-dot');
      const tone = dot?.classList.contains('usage-inline-dot-ok')
        ? 'ok'
        : dot?.classList.contains('usage-inline-dot-warn')
          ? 'warn'
          : dot?.classList.contains('usage-inline-dot-low')
            ? 'low'
            : 'none';
      return {
        text: metric.textContent,
        tone,
        estimated: metric.classList.contains('usage-inline-metric-est'),
      };
    });
  }

  function getTimerDelays() {
    return Array.from(timers.values()).map((t) => t.ms);
  }

  function runScheduledTimers() {
    const entries = Array.from(timers.entries());
    timers.clear();
    for (const [, entry] of entries) entry.fn();
    return entries.map(([, entry]) => entry.ms);
  }

  return {
    document: documentObj,
    calls,
    boot: () => fireDocumentEvent('DOMContentLoaded'),
    fireDocumentEvent,
    fireWindowEvent,
    openPopover,
    closePopover,
    getInlineMetrics,
    getTimerDelays,
    runScheduledTimers,
    pendingTimers: () => timers.size,
  };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const ACTIVE_ID = '11111111-1111-4111-8111-111111111111';
const BACKUP_ID = '22222222-2222-4222-8222-222222222222';

function makeFrontendState({
  quotaEventVersion = 1,
  quotaEventEpoch = 'epoch-a',
  activeUsageSnapshots = {
    [ACTIVE_ID]: makeSnapshot({ weekly: 0.6, fiveHour: 0.4, capturedAt: '2026-12-27T01:30:00.000Z' }),
    [BACKUP_ID]: makeSnapshot({ weekly: 0.9, fiveHour: 0.85, capturedAt: '2026-12-27T01:25:00.000Z' }),
  },
  lsConnected = true,
  switching = false,
} = {}) {
  const state = {
    active: { lsConnected, present: true, valid: true, maskedEmail: 'ac***@example.com' },
    switching,
    accounts: [
      { id: ACTIVE_ID, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
      { id: BACKUP_ID, label: '备号', maskedEmail: 'bk***@example.com', isActive: false },
    ],
    usageSnapshots: activeUsageSnapshots,
    settings: { alertEnabled: true, thresholdPercent: 20 },
    logs: [],
  };
  if (quotaEventEpoch !== undefined) state.quotaEventEpoch = quotaEventEpoch;
  if (quotaEventVersion !== undefined) state.quotaEventVersion = quotaEventVersion;
  return state;
}

test('frontend push updates inline summary and open popover with no extra /api/accounts/usage RPC and preserves focus', async () => {
  const pendingEvents = [];
  let now = Date.parse('2026-12-27T01:35:00.000Z');
  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    nowFn: () => now,
    fetchImpl: async (path, body) => {
      if (path === '/api/state') return makeFrontendState();
      if (path === '/api/accounts/usage') {
        return {
          id: body.id,
          usage: makeUsagePayload({ weekly: 0.48, fiveHour: 0.18, fetchedAt: '2026-12-27T01:35:00.000Z' }),
          source: 'live',
          capturedAt: '2026-12-27T01:35:00.000Z',
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      if (path === '/api/quota/events') {
        return await new Promise((resolve) => pendingEvents.push({ body, resolve }));
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks(12);

  // Boot: 1 state call, 1 silent live usage call, and 1 long-poll subscription.
  assert.equal(harness.calls.filter((c) => c.path === '/api/accounts/usage').length, 1);
  const eventsCalls = () => harness.calls.filter((c) => c.path === '/api/quota/events');
  assert.equal(eventsCalls().length, 1);
  assert.equal(eventsCalls()[0].body.sinceVersion, 1);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 48%', tone: 'ok', estimated: false },
    { text: '5h 18%', tone: 'warn', estimated: false },
  ]);

  const popover = harness.openPopover(ACTIVE_ID);
  await flushMicrotasks();
  assert.equal(harness.calls.filter((c) => c.path === '/api/accounts/usage').length, 1);
  assert.ok(popover.textContent.includes('实时'));

  const watchBtn = harness.document.getElementById('guard-watch-weekly');
  watchBtn.focus();
  assert.equal(harness.document.activeElement, watchBtn);

  // Backend PostInvocation refresh produced a strictly newer snapshot for the active account.
  pendingEvents[0].resolve({
    ok: true,
    changed: true,
    quotaEventVersion: 2,
    usageSnapshots: {
      [ACTIVE_ID]: makeSnapshot({ weekly: 0.33, fiveHour: 0.14, capturedAt: '2026-12-27T01:40:00.000Z' }),
      [BACKUP_ID]: makeSnapshot({ weekly: 0.9, fiveHour: 0.85, capturedAt: '2026-12-27T01:25:00.000Z' }),
    },
    quotaAlert: { level: 'ok', triggered: false },
  });
  await flushMicrotasks(12);

  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 33%', tone: 'ok', estimated: false },
    { text: '5h 14%', tone: 'warn', estimated: false },
  ]);
  assert.ok(popover.textContent.includes('剩余 33%'));
  assert.ok(popover.textContent.includes('剩余 14%'));
  assert.equal(popover._popoverOpen, true);
  assert.equal(harness.document.activeElement, watchBtn);
  assert.equal(harness.calls.filter((c) => c.path === '/api/accounts/usage').length, 1);
  assert.equal(eventsCalls().length, 2);
  assert.equal(eventsCalls()[1].body.sinceVersion, 2);

  harness.fireWindowEvent('pagehide');
  await flushMicrotasks();
});

test('frontend visibilitychange hidden aborts subscription, visible resumes and syncs new version, pagehide stops it', async () => {
  const pendingEvents = [];
  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      if (path === '/api/state') {
        return makeFrontendState({
          activeUsageSnapshots: {
            [ACTIVE_ID]: makeSnapshot({ weekly: 0.6, fiveHour: 0.4, capturedAt: '2026-12-27T01:30:00.000Z' }),
          },
          lsConnected: false,
        });
      }
      if (path === '/api/quota/events') {
        return await new Promise((resolve) => pendingEvents.push({ body, resolve }));
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks(10);
  const eventsCalls = () => harness.calls.filter((c) => c.path === '/api/quota/events');
  assert.equal(eventsCalls().length, 1);
  assert.equal(eventsCalls()[0].signal.aborted, false);

  harness.document.visibilityState = 'hidden';
  harness.fireDocumentEvent('visibilitychange');
  await flushMicrotasks();
  assert.equal(eventsCalls()[0].signal.aborted, true);
  assert.equal(eventsCalls().length, 1);

  harness.document.visibilityState = 'visible';
  harness.fireDocumentEvent('visibilitychange');
  await flushMicrotasks();
  assert.equal(eventsCalls().length, 2);
  assert.equal(eventsCalls()[1].body.sinceVersion, 1);

  pendingEvents[1].resolve({
    ok: true,
    changed: true,
    quotaEventVersion: 2,
    usageSnapshots: {
      [ACTIVE_ID]: makeSnapshot({ weekly: 0.21, fiveHour: 0.09, capturedAt: '2026-12-27T01:42:00.000Z' }),
    },
  });
  await flushMicrotasks(10);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 21%', tone: 'warn', estimated: false },
    { text: '5h 9%', tone: 'low', estimated: false },
  ]);
  assert.equal(eventsCalls().length, 3);
  assert.equal(eventsCalls()[2].body.sinceVersion, 2);

  harness.fireWindowEvent('pagehide');
  await flushMicrotasks();
  assert.equal(eventsCalls()[2].signal.aborted, true);
  assert.equal(eventsCalls().length, 3);

  // beforeunload also tears down a restored subscription.
  harness.document.visibilityState = 'visible';
  harness.fireDocumentEvent('visibilitychange');
  await flushMicrotasks();
  assert.equal(eventsCalls().length, 4);
  harness.fireWindowEvent('beforeunload');
  await flushMicrotasks();
  assert.equal(eventsCalls()[3].signal.aborted, true);
});

test('frontend retries with exponential backoff up to 30s, prefers 429 retryAfterSec, and resets on success', async () => {
  const eventResponses = [
    { ok: false, status: 500, json: { error: 'boom-1' } },
    { ok: false, status: 500, json: { error: 'boom-2' } },
    { ok: false, status: 500, json: { error: 'boom-3' } },
    { ok: false, status: 500, json: { error: 'boom-4' } },
    { ok: false, status: 500, json: { error: 'boom-5' } },
    { ok: false, status: 500, json: { error: 'boom-6' } },
    { ok: false, status: 429, json: { code: 'RATE_LIMITED', retryAfterSec: 2, error: 'slow down' } },
    { ok: true, json: { ok: true, changed: true, quotaEventVersion: 1 } },
    { ok: false, status: 500, json: { error: 'boom-7' } },
  ];
  let eventIndex = 0;
  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path) => {
      if (path === '/api/state') return makeFrontendState({ lsConnected: false });
      if (path === '/api/quota/events') {
        const next = eventResponses[eventIndex];
        eventIndex += 1;
        if (!next) return await new Promise(() => {});
        return next;
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks(10);
  // Calls 1-6 fail with 500 (exponential backoff), call 7 is a 429 using retryAfterSec,
  // then call 8 succeeds (resetting backoff) and immediately issues call 9 which fails with the base delay.
  const expectedDelays = [2000, 4000, 8000, 16000, 30000, 30000, 2000];
  const eventsCalls = () => harness.calls.filter((c) => c.path === '/api/quota/events');

  for (let i = 0; i < expectedDelays.length; i += 1) {
    await flushMicrotasks(8);
    assert.equal(eventsCalls().length, i + 1, `expected event call ${i + 1}`);
    assert.deepEqual(harness.getTimerDelays(), [expectedDelays[i]], `retry delay at step ${i + 1}`);
    harness.runScheduledTimers();
  }
  await flushMicrotasks(10);
  // After the 9th call errors, the next retry delay is again the reset 2000ms base.
  assert.equal(eventsCalls().length, 9);
  assert.deepEqual(harness.getTimerDelays(), [2000]);

  harness.fireWindowEvent('pagehide');
  await flushMicrotasks();
  assert.equal(harness.pendingTimers(), 0);
});

test('frontend legacy mock without quotaEventVersion never issues /api/quota/events', async () => {
  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path) => {
      if (path === '/api/state') {
        const state = makeFrontendState({ lsConnected: false });
        delete state.quotaEventEpoch;
        delete state.quotaEventVersion;
        return state;
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks(10);
  assert.deepEqual(harness.calls.map((c) => c.path), ['/api/state']);
  assert.equal(harness.calls.some((c) => c.path === '/api/quota/events'), false);

  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks(10);
  assert.deepEqual(harness.calls.map((c) => c.path), ['/api/state', '/api/state']);
});

test('P1-1 backend: epoch mismatch or cursor ahead is treated as Sidecar restart and returns changed:true immediately', async (t) => {
  const ctx = await createTestServer(t, {
    appOptions: { quotaEventEpoch: 'new' },
    setup: ({ paths, active }) => {
      seedSnapshot(paths, active.id, { weekly: 0.33, fiveHour: 0.22 });
    },
  });
  const state = await ctx.post('/api/state', {});
  assert.equal(state.json.quotaEventEpoch, 'new');
  assert.equal(state.json.quotaEventVersion, 1);

  const restarted = await ctx.post('/api/quota/events', {
    sinceEpoch: 'old',
    sinceVersion: 15,
    timeoutMs: 5000,
  });
  assert.equal(restarted.status, 200);
  assert.equal(restarted.json.changed, true);
  assert.equal(restarted.json.quotaEventEpoch, 'new');
  assert.equal(restarted.json.quotaEventVersion, 1);
  assert.equal(restarted.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[0].remainingFraction, 0.33);

  const ahead = await ctx.post('/api/quota/events', {
    sinceEpoch: 'new',
    sinceVersion: 99,
    timeoutMs: 5000,
  });
  assert.equal(ahead.status, 200);
  assert.equal(ahead.json.changed, true);
  assert.equal(ahead.json.quotaEventEpoch, 'new');
  assert.equal(ahead.json.quotaEventVersion, 1);

  const equal = await ctx.post('/api/quota/events', {
    sinceEpoch: 'new',
    sinceVersion: 1,
    timeoutMs: 50,
  });
  assert.equal(equal.json.changed, false);
  assert.equal(equal.json.quotaEventEpoch, 'new');
  assert.equal(equal.json.quotaEventVersion, 1);
});

test('P1-1 frontend: old epoch/version cursor resets on new Sidecar epoch and receives version 2 push', async () => {
  const pendingEvents = [];
  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      if (path === '/api/state') {
        return makeFrontendState({
          quotaEventEpoch: 'old',
          quotaEventVersion: 15,
          lsConnected: false,
          activeUsageSnapshots: {
            [ACTIVE_ID]: makeSnapshot({ weekly: 0.6, fiveHour: 0.4, capturedAt: '2026-12-27T01:30:00.000Z' }),
          },
        });
      }
      if (path === '/api/quota/events') {
        return await new Promise((resolve) => pendingEvents.push({ body, resolve }));
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks(10);
  const eventsCalls = () => harness.calls.filter((c) => c.path === '/api/quota/events');
  assert.equal(eventsCalls().length, 1);
  assert.equal(eventsCalls()[0].body.sinceEpoch, 'old');
  assert.equal(eventsCalls()[0].body.sinceVersion, 15);

  pendingEvents[0].resolve({
    ok: true,
    changed: true,
    quotaEventEpoch: 'new',
    quotaEventVersion: 1,
    usageSnapshots: {
      [ACTIVE_ID]: makeSnapshot({ weekly: 0.33, fiveHour: 0.22, capturedAt: '2026-12-27T01:45:00.000Z' }),
    },
    quotaAlert: { level: 'ok', triggered: false },
  });
  await flushMicrotasks(10);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 33%', tone: 'ok', estimated: false },
    { text: '5h 22%', tone: 'warn', estimated: false },
  ]);
  assert.equal(eventsCalls().length, 2);
  assert.equal(eventsCalls()[1].body.sinceEpoch, 'new');
  assert.equal(eventsCalls()[1].body.sinceVersion, 1);

  pendingEvents[1].resolve({
    ok: true,
    changed: true,
    quotaEventEpoch: 'new',
    quotaEventVersion: 2,
    usageSnapshots: {
      [ACTIVE_ID]: makeSnapshot({ weekly: 0.44, fiveHour: 0.31, capturedAt: '2026-12-27T01:50:00.000Z' }),
    },
  });
  await flushMicrotasks(10);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 44%', tone: 'ok', estimated: false },
    { text: '5h 31%', tone: 'ok', estimated: false },
  ]);
  assert.equal(eventsCalls().length, 3);
  assert.equal(eventsCalls()[2].body.sinceEpoch, 'new');
  assert.equal(eventsCalls()[2].body.sinceVersion, 2);

  harness.fireWindowEvent('pagehide');
  await flushMicrotasks();
});

test('P1-2 frontend: late lower-version /api/state response cannot overwrite newer pushed usageSnapshots or quotaAlert', async () => {
  let stateCallCount = 0;
  let resolveSlowState = null;
  const pendingEvents = [];
  const oldState = makeFrontendState({
    quotaEventEpoch: 'epoch-a',
    quotaEventVersion: 1,
    lsConnected: false,
    activeUsageSnapshots: {
      [ACTIVE_ID]: makeSnapshot({ weekly: 0.6, fiveHour: 0.4, capturedAt: '2026-12-27T01:30:00.000Z' }),
      [BACKUP_ID]: makeSnapshot({ weekly: 0.9, fiveHour: 0.85, capturedAt: '2026-12-27T01:25:00.000Z' }),
    },
  });
  oldState.quotaAlert = { level: 'ok', marker: 'old-alert' };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      if (path === '/api/state') {
        stateCallCount += 1;
        if (stateCallCount === 1) return oldState;
        return await new Promise((resolve) => {
          resolveSlowState = resolve;
        });
      }
      if (path === '/api/quota/events') {
        return await new Promise((resolve) => pendingEvents.push({ body, resolve }));
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks(10);
  const eventsCalls = () => harness.calls.filter((c) => c.path === '/api/quota/events');
  assert.equal(eventsCalls().length, 1);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 60%', tone: 'ok', estimated: false },
    { text: '5h 40%', tone: 'ok', estimated: false },
  ]);

  // Start a slow /api/state request (version 1) that will resolve after the newer push.
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();
  assert.ok(resolveSlowState);

  // Newer long-poll push arrives first (same epoch, version 2).
  pendingEvents[0].resolve({
    ok: true,
    changed: true,
    quotaEventEpoch: 'epoch-a',
    quotaEventVersion: 2,
    usageSnapshots: {
      [ACTIVE_ID]: makeSnapshot({ weekly: 0.28, fiveHour: 0.15, capturedAt: '2026-12-27T01:45:00.000Z' }),
      [BACKUP_ID]: makeSnapshot({ weekly: 0.77, fiveHour: 0.66, capturedAt: '2026-12-27T01:44:00.000Z' }),
    },
    quotaAlert: { level: 'ok', marker: 'new-alert' },
  });
  await flushMicrotasks(10);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 28%', tone: 'warn', estimated: false },
    { text: '5h 15%', tone: 'warn', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(BACKUP_ID), [
    { text: '周 77%', tone: 'ok', estimated: false },
    { text: '5h 66%', tone: 'ok', estimated: false },
  ]);
  assert.equal(eventsCalls().length, 2);
  assert.equal(eventsCalls()[1].body.sinceEpoch, 'epoch-a');
  assert.equal(eventsCalls()[1].body.sinceVersion, 2);

  // Old /api/state response now resolves late; it must not roll back snapshots or cursor.
  resolveSlowState(oldState);
  await flushMicrotasks(12);
  assert.deepEqual(harness.getInlineMetrics(ACTIVE_ID), [
    { text: '周 28%', tone: 'warn', estimated: false },
    { text: '5h 15%', tone: 'warn', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(BACKUP_ID), [
    { text: '周 77%', tone: 'ok', estimated: false },
    { text: '5h 66%', tone: 'ok', estimated: false },
  ]);
  assert.equal(eventsCalls().length, 2);

  harness.fireWindowEvent('pagehide');
  await flushMicrotasks();
});

test('P2-1 backend: sha256 fingerprint detects same-size same-mtime external snapshot replacement', async (t) => {
  const fixedDate = new Date('2026-01-01T00:00:00.000Z');
  const ctx = await createTestServer(t, {
    watchTriggers: true,
    appOptions: { quotaEventDefaultTimeoutMs: 5000 },
    setup: ({ paths, active }) => {
      seedSnapshot(paths, active.id, { weekly: 0.72, fiveHour: 0.54 });
      utimesSync(paths.quotaSnapshotsPath, fixedDate, fixedDate);
    },
  });
  const state = await ctx.post('/api/state', {});
  ctx.rpcCalls.length = 0;
  const beforeStat = statSync(ctx.paths.quotaSnapshotsPath);
  const beforeText = readFileSync(ctx.paths.quotaSnapshotsPath, 'utf8');
  assert.ok(beforeText.includes('0.72'));
  const afterText = beforeText.replace('0.72', '0.33');
  assert.notEqual(afterText, beforeText);
  assert.equal(Buffer.byteLength(afterText), beforeStat.size);

  const waiter = ctx.post('/api/quota/events', {
    sinceEpoch: state.json.quotaEventEpoch,
    sinceVersion: state.json.quotaEventVersion,
    timeoutMs: 5000,
  });
  await delay(40);

  writeFileSync(ctx.paths.quotaSnapshotsPath, afterText);
  utimesSync(ctx.paths.quotaSnapshotsPath, fixedDate, fixedDate);
  const afterStat = statSync(ctx.paths.quotaSnapshotsPath);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, fixedDate.getTime());

  const res = await withTimeout(waiter, 2500, 'same-size same-mtime sha256 watcher wake');
  assert.equal(res.status, 200);
  assert.equal(res.json.changed, true);
  assert.equal(res.json.quotaEventVersion, 2);
  assert.equal(res.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[0].remainingFraction, 0.33);
  assert.equal(ctx.rpcCalls.length, 0);
});

test('P2-2 backend: fs.watch error reconnects with backoff, inactive fallback detects hash change, and close clears retry timers', async (t) => {
  const watcherInstances = [];
  const originalWatch = fs.watch;
  fs.watch = (...args) => {
    const instance = new EventEmitter();
    instance.closed = false;
    instance.close = () => {
      instance.closed = true;
    };
    watcherInstances.push(instance);
    return instance;
  };
  syncBuiltinESMExports();
  let ctx = null;
  try {
    ctx = await createTestServer(t, {
      watchTriggers: true,
      appOptions: { watcherRetryDelayMs: 250, quotaEventDefaultTimeoutMs: 5000 },
      setup: ({ paths, active }) => {
        seedSnapshot(paths, active.id, { weekly: 0.6, fiveHour: 0.5 });
      },
    });
    assert.equal(watcherInstances.length, 1);
    const state = await ctx.post('/api/state', {});
    assert.equal(state.json.quotaEventVersion, 1);

    // Simulate a watcher error: old handle closes, retry is scheduled, watcherActive becomes false.
    watcherInstances[0].emit('error', new Error('simulated watch failure'));
    assert.equal(watcherInstances[0].closed, true);

    // While inactive (before the retry fires), external snapshot update is detected by the
    // /api/quota/events local hash fallback and returns changed:true immediately.
    await delay(20);
    upsertQuotaSnapshot(ctx.paths, {
      accountId: ctx.active.id,
      tierName: 'Google AI Pro',
      syncSource: 'mcp_get_quota',
      capturedAt: '2026-12-27T02:00:00.000Z',
      summary: {
        ...makeQuotaSummary({ weekly: 0.33, fiveHour: 0.21, description: 'fallback-hash-detection' }),
        fetchedAt: '2026-12-27T02:00:00.000Z',
      },
    });
    const fallbackStartedAt = Date.now();
    const fallback = await ctx.post('/api/quota/events', {
      sinceEpoch: state.json.quotaEventEpoch,
      sinceVersion: state.json.quotaEventVersion,
      timeoutMs: 5000,
    });
    assert.ok(Date.now() - fallbackStartedAt < 200, 'fallback should return immediately');
    assert.equal(fallback.json.changed, true);
    assert.equal(fallback.json.quotaEventVersion, 2);
    assert.equal(fallback.json.usageSnapshots[ctx.active.id].usage.groups[0].buckets[0].remainingFraction, 0.33);
    assert.equal(watcherInstances.length, 1);

    // Retry timer rebuilds the watcher automatically.
    await delay(350);
    assert.equal(watcherInstances.length, 2);
    assert.equal(watcherInstances[1].closed, false);

    // Trigger another error to arm a retry timer, then close: timer must be cleared (no reconnect after close).
    watcherInstances[1].emit('error', new Error('simulated watch failure 2'));
    assert.equal(watcherInstances[1].closed, true);
    await ctx.close();
    await delay(400);
    assert.equal(watcherInstances.length, 2);
  } finally {
    if (ctx) await ctx.close();
    fs.watch = originalWatch;
    syncBuiltinESMExports();
  }
});
