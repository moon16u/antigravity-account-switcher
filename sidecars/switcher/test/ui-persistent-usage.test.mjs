import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createApp } from '../main.mjs';
import { readQuotaAlertSnapshot } from '../quota-guard.mjs';
import { upsertQuotaSnapshot } from '../quota-snapshots.mjs';
import { importAccount, resolvePaths } from '../vault.mjs';
import { evaluateHookInput } from '../../../scripts/quota-hook.mjs';

const APP_JS_URL = new URL('../public/app.js', import.meta.url);
const STYLES_CSS_URL = new URL('../public/styles.css', import.meta.url);
const INDEX_HTML_URL = new URL('../public/index.html', import.meta.url);

function makeUsagePayload({
  weekly = 0.8,
  fiveHour = 0.6,
  weeklyEst = false,
  fiveHourEst = false,
  weeklyDisabled = false,
  fiveHourDisabled = false,
  includeClaude = true,
  fetchedAt = '2026-12-27T01:30:00.000Z',
} = {}) {
  const geminiBuckets = [];
  if (weekly !== null) {
    geminiBuckets.push({
      bucketId: 'gemini-weekly',
      window: 'weekly',
      displayName: 'Weekly',
      remainingFraction: weekly,
      estimatedReset: weeklyEst,
      disabled: weeklyDisabled,
      resetTime: '2026-12-30T00:00:00.000Z',
    });
  }
  if (fiveHour !== null) {
    geminiBuckets.push({
      bucketId: 'gemini-5h',
      window: '5h',
      displayName: '5h',
      remainingFraction: fiveHour,
      estimatedReset: fiveHourEst,
      disabled: fiveHourDisabled,
      resetTime: '2026-12-27T06:30:00.000Z',
    });
  }
  const groups = [
    {
      displayName: 'Gemini 2.5 Pro',
      buckets: geminiBuckets,
    },
  ];
  if (includeClaude) {
    groups.push({
      displayName: 'Claude Sonnet',
      buckets: [
        {
          bucketId: 'claude-5h',
          window: '5h',
          displayName: '5h',
          remainingFraction: 0.12,
          resetTime: '2026-12-27T06:00:00.000Z',
        },
      ],
    });
  }
  return { groups, description: 'test-usage', fetchedAt };
}

function createFakeDomHarness({ fetchImpl, lang = 'zh-CN', nowFn = () => Date.now() } = {}) {
  const idIndex = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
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

    get isConnected() {
      return this === root || Boolean(this.parentElement?.isConnected);
    }

    set id(val) {
      const next = String(val || '');
      if (this._id && idIndex.get(this._id) === this) {
        idIndex.delete(this._id);
      }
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
      if (child.contains(activeElement)) activeElement = body;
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
      for (const old of [...this.children]) this._detachChild(old);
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
      if (!this.isConnected || this.disabled || activeElement === this) return;
      activeElement = this;
      this.dispatchEvent('focus');
    }

    select() {
      this.setSelectionRange(0, this.value.length);
    }

    setSelectionRange(start, end, direction = 'none') {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    }

    addEventListener(type, handler) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(handler);
    }

    dispatchEvent(type, event = {}) {
      const payload = { target: this, preventDefault() { this.defaultPrevented = true; }, ...event };
      for (const handler of this._listeners.get(type) || []) handler(payload);
      if (type === 'keydown') fireDocumentEvent(type, payload);
      if (!payload.defaultPrevented && type === 'keydown' && this.tagName === 'BUTTON' &&
          (payload.key === 'Enter' || payload.key === ' ')) this.click();
      return !payload.defaultPrevented;
    }

    click() {
      if (this.disabled || !this.dispatchEvent('click')) return;
      const popover = documentObj.getElementById(this.getAttribute('popovertarget'));
      if (popover?._popoverOpen) popover.hidePopover();
      else popover?.showPopover();
    }

    showPopover() {
      if (this._popoverOpen) return;
      this.dispatchEvent('beforetoggle', { newState: 'open' });
      this._popoverOpen = true;
      fireDocumentEvent('toggle', { target: this, newState: 'open' });
    }

    hidePopover() {
      if (!this._popoverOpen) return;
      this.dispatchEvent('beforetoggle', { newState: 'closed' });
      this._popoverOpen = false;
      fireDocumentEvent('toggle', { target: this, newState: 'closed' });
    }

    showModal() {
      this.setAttribute('open', '');
      this.querySelectorAll('button').find((button) => button.autofocus)?.focus();
    }

    close() {
      this.removeAttribute('open');
      if (this.contains(activeElement)) activeElement = body;
      setImmediate(() => this.dispatchEvent('close'));
    }

    matches(selector) {
      if (selector === ':popover-open') return this._popoverOpen;
      if (selector === ':focus-visible') return activeElement === this;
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
      if (selector.startsWith('[data-saved-')) {
        return false;
      }
      if (selector.startsWith('.')) {
        return this.classList.contains(selector.slice(1));
      }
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

  // Pre-seed core IDs from index.html
  for (const [id, tag] of [
    ['app-title', 'h1'],
    ['ls-badge', 'span'],
    ['ls-badge-text', 'span'],
    ['toggle-lang-btn', 'button'],
    ['toggle-reveal-btn', 'button'],
    ['refresh-btn', 'button'],
    ['notice', 'div'],
    ['notice-message', 'span'],
    ['notice-dismiss', 'button'],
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
    ['confirm-dialog-title', 'h2'],
    ['confirm-dialog-content', 'div'],
  ]) {
    ensureId(id, tag);
  }
  ensureId('notice').append(ensureId('notice-message'), ensureId('notice-dismiss'));
  ensureId('confirm-dialog').append(ensureId('confirm-dialog-title'), ensureId('confirm-dialog-content'));

  const documentObj = {
    documentElement: root,
    body,
    hidden: false,
    title: '',
    get activeElement() {
      return activeElement;
    },
    getElementById(id) {
      const node = idIndex.get(id);
      return node?.isConnected ? node : null;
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

  // Custom Date proxy so tests can advance Date.now() deterministically
  class MockDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowFn());
      else super(...args);
    }
    static now() {
      return nowFn();
    }
  }

  const pendingTimers = new Set();
  const appSource = readFileSync(APP_JS_URL, 'utf8');
  runInNewContext(
    appSource,
    {
      Date: MockDate,
      setTimeout: (fn, ms = 0) => {
        // Resolve short UI debounce/spinner delays immediately; ignore background switch-polling timers in unit tests
        if (ms <= 1000) {
          const id = setImmediate(() => {
            pendingTimers.delete(id);
            fn();
          });
          pendingTimers.add(id);
          return id;
        }
        return Symbol('ignored-long-timer');
      },
      clearTimeout: (id) => {
        if (pendingTimers.delete(id)) clearImmediate(id);
      },
      HTMLButtonElement: { prototype: { interestForElement: true } },
      window: {
        addEventListener(type, handler) {
          if (!winListeners.has(type)) winListeners.set(type, []);
          winListeners.get(type).push(handler);
        },
        sidecar: {
          fetch: async (path, init = {}) => {
            const parsedBody = init?.body ? JSON.parse(init.body) : {};
            const result = await fetchImpl(path, parsedBody);
            return {
              ok: result?.ok !== false,
              status: result?.status ?? 200,
              json: async () => result?.json ?? result,
            };
          },
        },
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

  function openPopover(accountId) {
    const popover = documentObj.getElementById(`usage-popover-${accountId}`);
    assert.ok(popover, `expected popover for ${accountId}`);
    popover.showPopover();
    return popover;
  }

  function closePopover(accountId) {
    const popover = documentObj.getElementById(`usage-popover-${accountId}`);
    assert.ok(popover, `expected popover for ${accountId}`);
    popover.hidePopover();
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

  return {
    document: documentObj,
    boot: () => fireDocumentEvent('DOMContentLoaded'),
    openPopover,
    closePopover,
    getInlineMetrics,
  };
}

async function flushMicrotasks(turns = 5) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function bootInteractionPanel({ lastSwitchResult } = {}) {
  const calls = [];
  const data = {
    active: { lsConnected: false },
    accounts: [{ id: 'backup', label: '工作号', maskedEmail: 'wo***@example.com', isActive: false }],
    lastSwitchResult,
  };
  const harness = createFakeDomHarness({
    fetchImpl: async (path, body) => {
      calls.push(path);
      switch (path) {
        case '/api/state': return data;
        case '/api/accounts/usage': return { source: 'none' };
        case '/api/accounts/rename':
          return { ...data, accounts: [{ ...data.accounts[0], label: body.label }] };
        case '/api/accounts/switch': return { ok: false, status: 500, error: '切换失败' };
        case '/api/accounts/remove': return { ...data, accounts: [] };
        case '/api/switch-result/dismiss': return { ...data, lastSwitchResult: null };
        default: throw new Error(`Unexpected call: ${path}`);
      }
    },
  });
  harness.boot();
  await flushMicrotasks();
  const doc = harness.document;
  return { doc, get: (id) => doc.getElementById(id), calls };
}

test('usage focus is inert, native button activation loads usage, and Escape returns to the trigger', async () => {
  const { doc, get, calls } = await bootInteractionPanel();
  const button = get('account-item-backup').querySelector('.usage-toggle-btn');
  const popover = get('usage-popover-backup');
  assert.equal(popover.getAttribute('popover'), 'auto');
  assert.equal(button.hasAttribute('interestfor'), false);
  assert.equal(button.getAttribute('popovertarget'), popover.id);
  button.focus();
  await flushMicrotasks();
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(calls, ['/api/state']);

  button.dispatchEvent('keydown', { key: 'Enter' });
  await flushMicrotasks();
  assert.deepEqual(calls, ['/api/state', '/api/accounts/usage']);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  popover.focus();
  popover.dispatchEvent('keydown', { key: 'Escape' });
  assert.equal(doc.activeElement, button);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  button.dispatchEvent('keydown', { key: ' ' });
  button.dispatchEvent('pointerleave');
  await flushMicrotasks();
  assert.equal(popover.matches(':popover-open'), true);
  button.dispatchEvent('keydown', { key: 'Escape' });
  assert.equal(popover.matches(':popover-open'), false);
  assert.equal(calls.length, 2);
});

test('usage preview ignores touch and fleeting hover, bridges the gap, and supports click to pin', async () => {
  const { get, calls } = await bootInteractionPanel();
  const button = get('account-item-backup').querySelector('.usage-toggle-btn');
  const popover = get('usage-popover-backup');
  const hover = () => button.dispatchEvent('pointerenter', { pointerType: 'mouse' });
  button.dispatchEvent('pointerenter', { pointerType: 'touch' });
  await flushMicrotasks();
  hover();
  button.dispatchEvent('pointerleave');
  await flushMicrotasks();
  assert.deepEqual(calls, ['/api/state']);
  hover();
  assert.equal(popover.matches(':popover-open'), false);
  await flushMicrotasks();
  assert.deepEqual(calls, ['/api/state', '/api/accounts/usage']);
  button.dispatchEvent('pointerleave');
  popover.dispatchEvent('pointerenter');
  await flushMicrotasks();
  assert.equal(popover.matches(':popover-open'), true);
  popover.dispatchEvent('pointerleave');
  await flushMicrotasks();
  assert.equal(popover.matches(':popover-open'), false);
  hover();
  await flushMicrotasks();
  button.click();
  button.dispatchEvent('pointerleave');
  await flushMicrotasks();
  assert.equal(popover.matches(':popover-open'), true);
  button.click();
  assert.equal(popover.matches(':popover-open'), false);
});

test('row refresh preserves button focus, rename draft and selection, and all rename exits restore edit focus', async () => {
  const { doc, get, calls } = await bootInteractionPanel();
  const edit = () => get('rename-account-backup');
  const refresh = async () => {
    get('toggle-reveal-btn').click();
    await flushMicrotasks();
  };
  for (const id of ['confirm-switch-backup', 'rename-account-backup', 'confirm-remove-backup', 'usage-toggle-backup']) {
    const control = get(id);
    assert.ok(control.getAttribute('aria-label').includes('工作号'));
    control.focus();
    await refresh();
    assert.equal(doc.activeElement, get(id));
    assert.ok(doc.activeElement.isConnected);
  }
  edit().click();
  const input = get('rename-input-backup');
  assert.equal(doc.activeElement, input);
  assert.match(input.getAttribute('aria-label'), /重命名 工作号/);
  assert.deepEqual([input.selectionStart, input.selectionEnd], [0, input.value.length]);
  input.value = '我的账号';
  input.dispatchEvent('input');
  input.setSelectionRange(1, 3, 'backward');
  await refresh();
  const next = get('rename-input-backup');
  assert.notEqual(next, input);
  assert.equal(doc.activeElement, next);
  assert.equal(next.value, '我的账号');
  assert.deepEqual([next.selectionStart, next.selectionEnd, next.selectionDirection], [1, 3, 'backward']);
  next.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  assert.equal(doc.activeElement, next);
  next.dispatchEvent('keydown', { key: 'Escape' });
  assert.equal(get('rename-input-backup'), null);
  assert.equal(doc.activeElement, edit());
  edit().click();
  get('rename-cancel-backup').focus();
  get('rename-cancel-backup').click();
  assert.equal(doc.activeElement, edit());
  assert.equal(calls.includes('/api/accounts/rename'), false);
  edit().click();
  const draft = get('rename-input-backup');
  draft.value = '新备注';
  draft.dispatchEvent('input');
  get('rename-save-backup').focus();
  draft.parentElement.dispatchEvent('submit');
  assert.equal(doc.activeElement, get('rename-input-backup'));
  assert.equal(doc.activeElement.readOnly, true);
  await flushMicrotasks();
  assert.equal(doc.activeElement, edit());
  assert.match(edit().getAttribute('aria-label'), /新备注/);
  edit().click();
  get('rename-input-backup').parentElement.dispatchEvent('submit');
  get('toggle-lang-btn').focus();
  await flushMicrotasks();
  assert.equal(doc.activeElement, get('toggle-lang-btn'));
});

test('language label includes visible text, the main landmark contains a dismissible notice, and dialog heading is h2', async () => {
  const html = readFileSync(INDEX_HTML_URL, 'utf8');
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
  assert.match(main, /^\s*<div id="notice"[^>]*>[\s\S]*?<button id="notice-dismiss"/);
  assert.match(html, /<h2 id="confirm-dialog-title"[^>]*><\/h2>/);
  assert.match(html, /class="info-tip-btn"[^>]*interestfor="guard-alert-tip"/);
  assert.match(html, /id="guard-alert-tip"[^>]*popover="hint"/);
  const { doc, get } = await bootInteractionPanel();
  const lang = get('toggle-lang-btn');
  for (const [label, locale] of [['EN', 'en'], ['中', 'zh-CN']]) {
    assert.equal(lang.textContent, label);
    assert.equal(lang.getAttribute('lang'), locale);
    assert.ok(lang.getAttribute('aria-label').startsWith(label));
    lang.click();
  }
  get('confirm-switch-backup').focus();
  get('confirm-switch-backup').click();
  get('confirm-dialog-content').querySelector('.btn-primary').click();
  await flushMicrotasks();
  assert.equal(get('confirm-dialog').hasAttribute('open'), false);
  assert.equal(doc.activeElement, get('confirm-switch-backup'));
  assert.equal(get('notice').classList.contains('hidden'), false);
  assert.equal(get('notice-message').textContent, '切换失败');
  get('notice-dismiss').focus();
  get('notice-dismiss').click();
  assert.equal(get('notice').classList.contains('hidden'), true);
  assert.equal(get('notice-message').textContent, '');
  assert.equal(doc.activeElement, get('smart-switch-btn'));
});

test('dismissed banner and removed dialog opener hand focus to an available panel action', async () => {
  const { doc, get } = await bootInteractionPanel({ lastSwitchResult: { ok: false, at: new Date().toISOString() } });
  const dismiss = get('switch-result-dismiss');
  dismiss.focus();
  dismiss.click();
  await flushMicrotasks();
  assert.equal(get('switch-result-banner').classList.contains('hidden'), true);
  assert.equal(doc.activeElement, get('smart-switch-btn'));
  get('confirm-remove-backup').focus();
  get('confirm-remove-backup').click();
  get('confirm-dialog').close();
  await flushMicrotasks();
  assert.equal(doc.activeElement, get('confirm-remove-backup'));
  get('confirm-remove-backup').click();
  get('confirm-dialog-content').querySelector('.btn-pill').click();
  assert.equal(doc.activeElement, get('confirm-remove-backup'));
  get('confirm-remove-backup').click();
  get('confirm-dialog-content').querySelector('.btn-danger').click();
  await flushMicrotasks();
  assert.equal(get('account-item-backup'), null);
  assert.equal(get('confirm-dialog').hasAttribute('open'), false);
  assert.equal(doc.activeElement, get('add-account-btn'));
});

test('initial /api/state hydrates usageSnapshots and renders inline Gemini metrics immediately without hover', async () => {
  const calls = [];
  const activeId = '11111111-1111-4111-8111-111111111111';
  const backupNormalId = '22222222-2222-4222-8222-222222222222';
  const backupResetId = '33333333-3333-4333-8333-333333333333';
  const backupNoSnapId = '44444444-4444-4444-8444-444444444444';

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') {
        return {
          active: { lsConnected: false, present: true, valid: true, maskedEmail: 'ac***@example.com' },
          switching: false,
          accounts: [
            { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
            { id: backupNormalId, label: '备1', maskedEmail: 'b1***@example.com', isActive: false },
            { id: backupResetId, label: '备2', maskedEmail: 'b2***@example.com', isActive: false },
            { id: backupNoSnapId, label: '备3', maskedEmail: 'b3***@example.com', isActive: false },
          ],
          usageSnapshots: {
            [activeId]: {
              usage: makeUsagePayload({ weekly: 0.62, fiveHour: 0.24 }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:31:12.903Z',
              isStale: false,
              estimatedAnyReset: false,
              hasSnapshot: true,
            },
            [backupNormalId]: {
              usage: makeUsagePayload({ weekly: 0.8, fiveHour: 0.09 }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:20:00.000Z',
              isStale: false,
              estimatedAnyReset: false,
              hasSnapshot: true,
            },
            [backupResetId]: {
              usage: makeUsagePayload({ weekly: 0.1, weeklyEst: true, fiveHour: 0.5 }),
              source: 'snapshot',
              capturedAt: '2026-12-26T01:00:00.000Z',
              isStale: true,
              estimatedAnyReset: true,
              hasSnapshot: true,
            },
          },
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks();

  // Offline boot must not issue any /api/accounts/usage calls
  assert.deepEqual(calls.map((c) => c.path), ['/api/state']);

  // Active account immediately shows snapshot inline metrics (Gemini only, not Claude)
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 62%', tone: 'ok', estimated: false },
    { text: '5h 24%', tone: 'warn', estimated: false },
  ]);

  // Inactive account with normal snapshot
  assert.deepEqual(harness.getInlineMetrics(backupNormalId), [
    { text: '周 80%', tone: 'ok', estimated: false },
    { text: '5h 9%', tone: 'low', estimated: false },
  ]);

  // Inactive account with estimatedReset shows green ~100%
  assert.deepEqual(harness.getInlineMetrics(backupResetId), [
    { text: '周 ~100%', tone: 'ok', estimated: true },
    { text: '5h 50%', tone: 'ok', estimated: false },
  ]);

  // Unsnapshotted account stays cleanly blank
  assert.deepEqual(harness.getInlineMetrics(backupNoSnapId), []);

  // Toggling language re-renders inline metrics in English with zero extra fetches
  harness.document.getElementById('toggle-lang-btn').click();
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: 'Wk 62%', tone: 'ok', estimated: false },
    { text: '5h 24%', tone: 'warn', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(backupResetId), [
    { text: 'Wk ~100%', tone: 'ok', estimated: true },
    { text: '5h 50%', tone: 'ok', estimated: false },
  ]);
  assert.equal(calls.length, 1);
});

test('initial boot silently fetches live usage for active account once without flicker and never fetches inactive accounts', async () => {
  const calls = [];
  let resolveLiveUsage;
  const liveUsageGate = new Promise((resolve) => {
    resolveLiveUsage = resolve;
  });

  const activeId = '11111111-1111-4111-8111-111111111111';
  const backupId = '22222222-2222-4222-8222-222222222222';
  let now = Date.parse('2026-12-27T01:35:00.000Z');

  const baseState = {
    active: { lsConnected: true, present: true, valid: true, maskedEmail: 'ac***@example.com' },
    switching: false,
    accounts: [
      { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
      { id: backupId, label: '备号', maskedEmail: 'bk***@example.com', isActive: false },
    ],
    usageSnapshots: {
      [activeId]: {
        usage: makeUsagePayload({ weekly: 0.6, fiveHour: 0.4, fetchedAt: '2026-12-27T01:30:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:30:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
      [backupId]: {
        usage: makeUsagePayload({ weekly: 0.9, fiveHour: 0.85, fetchedAt: '2026-12-27T01:25:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:25:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
    },
    settings: { alertEnabled: true, thresholdPercent: 20 },
    logs: [],
  };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    nowFn: () => now,
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') return baseState;
      if (path === '/api/accounts/usage') {
        await liveUsageGate;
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
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks();

  // While live fetch is still in flight, snapshot inline metrics remain visible (no flicker)
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 60%', tone: 'ok', estimated: false },
    { text: '5h 40%', tone: 'ok', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(backupId), [
    { text: '周 90%', tone: 'ok', estimated: false },
    { text: '5h 85%', tone: 'ok', estimated: false },
  ]);

  // Exactly one silent live usage fetch for the active account with forceRefresh: false
  const usageCalls = calls.filter((c) => c.path === '/api/accounts/usage');
  assert.equal(usageCalls.length, 1);
  assert.equal(usageCalls[0].body.id, activeId);
  assert.equal(usageCalls[0].body.forceRefresh, false);

  // Resolve the live fetch and verify smooth upgrade to live values
  resolveLiveUsage();
  await flushMicrotasks();

  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 48%', tone: 'ok', estimated: false },
    { text: '5h 18%', tone: 'warn', estimated: false },
  ]);

  // Opening active account popover within 10s uses cached live data with zero extra fetch
  now += 2_000;
  const popover = harness.openPopover(activeId);
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 1);
  const sourceBadge = popover.querySelector('.usage-source-badge');
  assert.ok(sourceBadge);
  assert.equal(sourceBadge.classList.contains('usage-source-live'), true);
  assert.equal(sourceBadge.textContent, '实时');

  // Calling refreshState via toggle-reveal-btn must not re-fire initial silent boot fetch
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 1);
});

test('never downgrades a newer live active entry with an older or equal snapshot, but accepts strictly newer snapshots and updates inactive accounts', async () => {
  const activeId = '11111111-1111-4111-8111-111111111111';
  const backupId = '22222222-2222-4222-8222-222222222222';
  let stateResponse = {
    active: { lsConnected: true, present: true, valid: true, maskedEmail: 'ac***@example.com' },
    switching: false,
    accounts: [
      { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
      { id: backupId, label: '备号', maskedEmail: 'bk***@example.com', isActive: false },
    ],
    usageSnapshots: {
      [activeId]: {
        usage: makeUsagePayload({ weekly: 0.7, fiveHour: 0.5, fetchedAt: '2026-12-27T01:30:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:30:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
      [backupId]: {
        usage: makeUsagePayload({ weekly: 0.2, fiveHour: 0.15, fetchedAt: '2026-12-27T01:00:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:00:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
    },
    settings: { alertEnabled: true, thresholdPercent: 20 },
    logs: [],
  };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      if (path === '/api/state') return stateResponse;
      if (path === '/api/accounts/usage') {
        return {
          id: body.id,
          usage: makeUsagePayload({ weekly: 0.45, fiveHour: 0.22, fetchedAt: '2026-12-27T01:35:00.000Z' }),
          source: 'live',
          capturedAt: '2026-12-27T01:35:00.000Z',
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks();

  // Active account upgraded to live 45% / 22% at 01:35
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 45%', tone: 'ok', estimated: false },
    { text: '5h 22%', tone: 'warn', estimated: false },
  ]);

  // 1) Next /api/state carries an OLDER active snapshot (01:31) and a newly projected reset on backup
  stateResponse = {
    ...stateResponse,
    usageSnapshots: {
      [activeId]: {
        usage: makeUsagePayload({ weekly: 0.99, fiveHour: 0.99, fetchedAt: '2026-12-27T01:31:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:31:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
      [backupId]: {
        usage: makeUsagePayload({ weekly: 0.2, weeklyEst: true, fiveHour: 0.15, fiveHourEst: true }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:00:00.000Z',
        isStale: false,
        estimatedAnyReset: true,
        hasSnapshot: true,
      },
    },
  };
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();

  // Active must stay at live 45% / 22%; backup must update to projected ~100%
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 45%', tone: 'ok', estimated: false },
    { text: '5h 22%', tone: 'warn', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(backupId), [
    { text: '周 ~100%', tone: 'ok', estimated: true },
    { text: '5h ~100%', tone: 'ok', estimated: true },
  ]);

  // 2) Equal-timestamp snapshot (01:35) must also NOT downgrade live active entry
  stateResponse = {
    ...stateResponse,
    usageSnapshots: {
      ...stateResponse.usageSnapshots,
      [activeId]: {
        usage: makeUsagePayload({ weekly: 0.88, fiveHour: 0.88, fetchedAt: '2026-12-27T01:35:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:35:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
    },
  };
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 45%', tone: 'ok', estimated: false },
    { text: '5h 22%', tone: 'warn', estimated: false },
  ]);

  // 3) Strictly newer snapshot (01:40) DOES update active entry
  stateResponse = {
    ...stateResponse,
    usageSnapshots: {
      ...stateResponse.usageSnapshots,
      [activeId]: {
        usage: makeUsagePayload({ weekly: 0.35, fiveHour: 0.12, fetchedAt: '2026-12-27T01:40:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:40:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
    },
  };
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 35%', tone: 'ok', estimated: false },
    { text: '5h 12%', tone: 'warn', estimated: false },
  ]);
});

test('top-right refreshAll() refreshes active account with forceRefresh: true and deduplicates open popovers', async () => {
  const calls = [];
  const activeId = '11111111-1111-4111-8111-111111111111';
  const backupId = '22222222-2222-4222-8222-222222222222';
  let liveWeekly = 0.55;
  let lsConnected = true;
  let switching = false;

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') {
        return {
          active: { lsConnected, present: true, valid: true, maskedEmail: 'ac***@example.com' },
          switching,
          accounts: [
            { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
            { id: backupId, label: '备号', maskedEmail: 'bk***@example.com', isActive: false },
          ],
          usageSnapshots: {
            [activeId]: {
              usage: makeUsagePayload({ weekly: 0.6, fiveHour: 0.4, fetchedAt: '2026-12-27T01:00:00.000Z' }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:00:00.000Z',
              isStale: false,
              estimatedAnyReset: false,
              hasSnapshot: true,
            },
            [backupId]: {
              usage: makeUsagePayload({ weekly: 0.75, fiveHour: 0.5, fetchedAt: '2026-12-27T01:00:00.000Z' }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:00:00.000Z',
              isStale: false,
              estimatedAnyReset: false,
              hasSnapshot: true,
            },
          },
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      if (path === '/api/accounts/usage') {
        if (body.id === activeId) {
          return {
            id: activeId,
            usage: makeUsagePayload({ weekly: liveWeekly, fiveHour: 0.3, fetchedAt: '2026-12-27T01:35:00.000Z' }),
            source: 'live',
            capturedAt: '2026-12-27T01:35:00.000Z',
            isStale: false,
            estimatedAnyReset: false,
            hasSnapshot: true,
          };
        }
        return {
          id: backupId,
          usage: makeUsagePayload({ weekly: 0.75, fiveHour: 0.5, fetchedAt: '2026-12-27T01:00:00.000Z' }),
          source: 'snapshot',
          capturedAt: '2026-12-27T01:00:00.000Z',
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks();

  // Case A: Click top-right Refresh with NO popovers open -> fetches active with forceRefresh: true
  calls.length = 0;
  liveWeekly = 0.42;
  harness.document.getElementById('refresh-btn').click();
  await flushMicrotasks(8);

  const stateCallsA = calls.filter((c) => c.path === '/api/state');
  const usageCallsA = calls.filter((c) => c.path === '/api/accounts/usage');
  assert.equal(stateCallsA.length, 1);
  assert.equal(stateCallsA[0].body.forceMemoryRefresh, true);
  assert.equal(usageCallsA.length, 1);
  assert.equal(usageCallsA[0].body.id, activeId);
  assert.equal(usageCallsA[0].body.forceRefresh, true);
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 42%', tone: 'ok', estimated: false },
    { text: '5h 30%', tone: 'warn', estimated: false },
  ]);

  // Case B: Open BOTH active and inactive popovers, then click Refresh -> active fetched ONCE (deduped), inactive fetched ONCE
  harness.openPopover(activeId);
  harness.openPopover(backupId);
  await flushMicrotasks();
  calls.length = 0;
  liveWeekly = 0.39;
  harness.document.getElementById('refresh-btn').click();
  await flushMicrotasks(8);

  const usageCallsB = calls.filter((c) => c.path === '/api/accounts/usage');
  assert.equal(usageCallsB.length, 2);
  const activeCallB = usageCallsB.find((c) => c.body.id === activeId);
  const backupCallB = usageCallsB.find((c) => c.body.id === backupId);
  assert.ok(activeCallB);
  assert.equal(activeCallB.body.forceRefresh, true);
  assert.ok(backupCallB);
  assert.equal(backupCallB.body.forceRefresh, false);

  // Case C: When offline or switching with popovers closed, refreshAll does not fetch active usage
  harness.closePopover(activeId);
  harness.closePopover(backupId);
  lsConnected = false;
  calls.length = 0;
  harness.document.getElementById('refresh-btn').click();
  await flushMicrotasks(8);
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 0);

  lsConnected = true;
  switching = true;
  calls.length = 0;
  harness.document.getElementById('refresh-btn').click();
  await flushMicrotasks(8);
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 0);
});

test('first hover on state-hydrated active account uses forceRefresh: false and subsequent hover after cooldown uses forceRefresh: true', async () => {
  const calls = [];
  const activeId = '11111111-1111-4111-8111-111111111111';
  let lsConnected = false;
  let now = Date.parse('2026-12-27T01:35:00.000Z');

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    nowFn: () => now,
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') {
        return {
          active: { lsConnected, present: true, valid: true, maskedEmail: 'ac***@example.com' },
          switching: false,
          accounts: [
            { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
          ],
          usageSnapshots: {
            [activeId]: {
              usage: makeUsagePayload({ weekly: 0.7, fiveHour: 0.5 }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:30:00.000Z',
              isStale: false,
              estimatedAnyReset: false,
              hasSnapshot: true,
            },
          },
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      if (path === '/api/accounts/usage') {
        return {
          id: body.id,
          usage: makeUsagePayload({ weekly: 0.65, fiveHour: 0.45 }),
          source: 'live',
          capturedAt: new Date(now).toISOString(),
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  // Boot offline: hydrates from state only (hydratedFromState: true), 0 usage fetches
  harness.boot();
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 0);

  // First hover on hydrated active account -> isInitialExpand is true -> forceRefresh: false
  lsConnected = true;
  harness.openPopover(activeId);
  await flushMicrotasks();
  let usageCalls = calls.filter((c) => c.path === '/api/accounts/usage');
  assert.equal(usageCalls.length, 1);
  assert.equal(usageCalls[0].body.forceRefresh, false);

  // Reopen within cooldown -> 0 extra fetches
  harness.closePopover(activeId);
  now += 5_000;
  harness.openPopover(activeId);
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 1);

  // Reopen after USAGE_EXPAND_REFRESH_MS -> forceRefresh: true
  harness.closePopover(activeId);
  now += 15_000;
  harness.openPopover(activeId);
  await flushMicrotasks();
  usageCalls = calls.filter((c) => c.path === '/api/accounts/usage');
  assert.equal(usageCalls.length, 2);
  assert.equal(usageCalls[1].body.forceRefresh, true);
});

test('boot skips silent live fetch when switching is true or when no saved active account exists, and state-returning actions hydrate snapshots', async () => {
  const calls = [];
  const activeId = '11111111-1111-4111-8111-111111111111';

  // Subcase 1: switching: true on boot
  const switchingHarness = createFakeDomHarness({
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      return {
        active: { lsConnected: true, present: true, valid: true, maskedEmail: 'ac***@example.com' },
        switching: true,
        accounts: [{ id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true }],
        usageSnapshots: {
          [activeId]: {
            usage: makeUsagePayload({ weekly: 0.5, fiveHour: 0.5 }),
            source: 'snapshot',
            capturedAt: '2026-12-27T01:30:00.000Z',
            hasSnapshot: true,
          },
        },
        settings: { alertEnabled: true, thresholdPercent: 20 },
        logs: [],
      };
    },
  });
  switchingHarness.boot();
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 0);
  assert.deepEqual(switchingHarness.getInlineMetrics(activeId), [
    { text: '周 50%', tone: 'ok', estimated: false },
    { text: '5h 50%', tone: 'ok', estimated: false },
  ]);

  // Subcase 2: unsaved active account on boot -> 0 live fetch, then capture returns usageSnapshots and hydrates immediately
  calls.length = 0;
  const captureHarness = createFakeDomHarness({
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') {
        return {
          active: { lsConnected: true, present: true, valid: true, maskedEmail: 'ac***@example.com' },
          switching: false,
          accounts: [],
          usageSnapshots: {},
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      if (path === '/api/accounts/capture') {
        return {
          active: { lsConnected: true, present: true, valid: true, maskedEmail: 'ac***@example.com' },
          switching: false,
          accounts: [{ id: activeId, label: '新保存', maskedEmail: 'ac***@example.com', isActive: true }],
          usageSnapshots: {
            [activeId]: {
              usage: makeUsagePayload({ weekly: 0.77, fiveHour: 0.66 }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:32:00.000Z',
              hasSnapshot: true,
            },
          },
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });
  captureHarness.boot();
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 0);

  // Submit capture form -> executeAction hydrates usageSnapshots from response
  captureHarness.document.getElementById('capture-label').value = '新保存';
  captureHarness.document.getElementById('capture-form').dispatchEvent('submit');
  await flushMicrotasks();
  assert.deepEqual(captureHarness.getInlineMetrics(activeId), [
    { text: '周 77%', tone: 'ok', estimated: false },
    { text: '5h 66%', tone: 'ok', estimated: false },
  ]);
});

test('UI assets stay UTF-8 without BOM and enforce zero innerHTML / inline scripts / inline styles', () => {
  for (const url of [APP_JS_URL, STYLES_CSS_URL, INDEX_HTML_URL]) {
    const buf = readFileSync(url);
    assert.equal(
      buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
      false,
      `Unexpected UTF-8 BOM in ${url.pathname}`
    );
  }
  const js = readFileSync(APP_JS_URL, 'utf8');
  const html = readFileSync(INDEX_HTML_URL, 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|\.style\./);
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|\sstyle\s*=|\bon\w+\s*=/i);
});

test('end-to-end with real createApp: /api/state usageSnapshots render inline immediately and silent active refresh upgrades to live', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-ui-usage-e2e-'));
  const geminiDir = join(root, '.gemini');
  const dataDir = join(root, 'data');
  mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const env = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: join(geminiDir, 'antigravity'),
    ANTIGRAVITY_APP_STORAGE_PATH: join(root, 'app_storage.json'),
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
  };
  const paths = resolvePaths(env);

  const makeToken = (email, tag) => JSON.stringify({
    token: {
      access_token: `ya29.${tag}`,
      refresh_token: `1//refresh-${tag}`,
      token_type: 'Bearer',
      expiry: '2026-12-30T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: email,
    writer_id: 'e2e-test',
  });

  writeFileSync(paths.tokenPath, makeToken('active@example.com', 'active'), { mode: 0o600 });
  const activeAcc = importAccount(paths, { credentialText: makeToken('active@example.com', 'active'), label: 'Active' });
  const backupResetAcc = importAccount(paths, { credentialText: makeToken('backup1@example.com', 'b1'), label: 'Backup1' });
  const backupEmptyAcc = importAccount(paths, { credentialText: makeToken('backup2@example.com', 'b2'), label: 'Backup2' });

  const nowMs = Date.parse('2026-12-27T02:00:00.000Z');
  // Seed local snapshots for active (older) and backup1 (past weekly resetTime -> projected estimatedReset)
  upsertQuotaSnapshot(paths, {
    accountId: activeAcc.id,
    tierName: 'Google AI Pro',
    capturedAt: '2026-12-27T01:30:00.000Z',
    summary: {
      fetchedAt: '2026-12-27T01:30:00.000Z',
      groups: [{
        displayName: 'Gemini',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.72, resetTime: '2026-12-30T00:00:00.000Z' },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.54, resetTime: '2026-12-27T06:00:00.000Z' },
        ],
      }],
    },
  });
  upsertQuotaSnapshot(paths, {
    accountId: backupResetAcc.id,
    tierName: 'Google AI Pro',
    capturedAt: '2026-12-27T00:00:00.000Z',
    summary: {
      fetchedAt: '2026-12-27T00:00:00.000Z',
      groups: [{
        displayName: 'Gemini',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.15, resetTime: '2026-12-27T01:00:00.000Z' },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.88, resetTime: '2026-12-27T05:00:00.000Z' },
        ],
      }],
    },
  });

  const rpcCalls = [];
  class FakeSidecarApp {
    routes = new Map();
    page(path, handler) { this.api(path, handler, 'GET'); }
    api(path, handler, method = 'POST') { this.routes.set(`${method} ${path}`, handler); }
    async dispatch(request) {
      const { pathname } = new URL(request.url);
      const handler = this.routes.get(`${request.method} ${pathname}`);
      if (!handler) return new Response(null, { status: 404 });
      return handler(request.method === 'POST' ? await request.json() : {});
    }
    async run() { return (path, init) => this.dispatch(new Request(`http://127.0.0.1${path}`, init)); }
    async close() {}
  }
  class FakeSdkResponse extends Response {
    constructor(body, { contentType, status, headers }) {
      super(body, { status, headers: { ...headers, 'Content-Type': contentType } });
    }
  }

  let liveQuotaCalls = 0;
  const srv = await createApp({
    sidecarSdk: { SidecarApp: FakeSidecarApp, Response: FakeSdkResponse },
    env,
    uiToken: 'e2e-ui-token',
    watchTriggers: false,
    nowFn: () => nowMs,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 1024 }),
    callLsRpc: async (_env, method, opts) => {
      rpcCalls.push({ method, body: opts?.body });
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'active@example.com', tierName: 'Google AI Pro' } };
      }
      if (method === 'RetrieveUserQuotaSummary') {
        liveQuotaCalls += 1;
        return {
          groups: [{
            displayName: 'Gemini',
            buckets: [
              {
                bucketId: 'gemini-weekly',
                window: 'weekly',
                remainingFraction: liveQuotaCalls === 1 ? 0.61 : 0.59,
                resetTime: '2026-12-30T00:00:00.000Z',
              },
              {
                bucketId: 'gemini-5h',
                window: '5h',
                remainingFraction: liveQuotaCalls === 1 ? 0.43 : 0.41,
                resetTime: '2026-12-27T06:00:00.000Z',
              },
            ],
          }],
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  });
  t.after(() => srv.close());

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    nowFn: () => nowMs,
    fetchImpl: async (path, body) => {
      const res = await srv.app.dispatch(new Request(`http://127.0.0.1${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'e2e-ui-token' },
        body: JSON.stringify(body),
      }));
      return { ok: res.ok, status: res.status, json: await res.json() };
    },
  });

  harness.boot();
  await flushMicrotasks(10);

  // Active account upgraded to live 61% / 43%, backup1 shows projected reset ~100% / 88%, backup2 stays empty
  assert.deepEqual(harness.getInlineMetrics(activeAcc.id), [
    { text: '周 61%', tone: 'ok', estimated: false },
    { text: '5h 43%', tone: 'ok', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(backupResetAcc.id), [
    { text: '周 ~100%', tone: 'ok', estimated: true },
    { text: '5h 88%', tone: 'ok', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(backupEmptyAcc.id), []);
  assert.equal(rpcCalls.filter((c) => c.method === 'RetrieveUserQuotaSummary').length, 1);

  // Clicking top-right Refresh forces a fresh RetrieveUserQuotaSummary with forceRefresh: true
  harness.document.getElementById('refresh-btn').click();
  await flushMicrotasks(10);
  const quotaRpcs = rpcCalls.filter((c) => c.method === 'RetrieveUserQuotaSummary');
  assert.equal(quotaRpcs.length, 2);
  assert.equal(quotaRpcs[1].body?.forceRefresh, true);
  assert.deepEqual(harness.getInlineMetrics(activeAcc.id), [
    { text: '周 59%', tone: 'ok', estimated: false },
    { text: '5h 41%', tone: 'ok', estimated: false },
  ]);
});

test('/api/settings/update and its /api/state fallback hydrate usageSnapshots, update inline summaries & open popovers, and preserve drawer focus', async () => {
  const activeId = '11111111-1111-4111-8111-111111111111';
  const backupId = '22222222-2222-4222-8222-222222222222';
  let settingsFailNext = false;
  let stateUsageSnapshots = {
    [activeId]: {
      usage: makeUsagePayload({ weekly: 0.7, fiveHour: 0.5, fetchedAt: '2026-12-27T01:30:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:30:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
    [backupId]: {
      usage: makeUsagePayload({ weekly: 0.8, fiveHour: 0.6, fetchedAt: '2026-12-27T01:20:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:20:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
  };
  let savedSettings = { alertEnabled: true, thresholdPercent: 20, watchWeekly: true, watch5h: true, relaunchArgs: '' };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      if (path === '/api/state') {
        return {
          active: { lsConnected: false, present: true, valid: true, maskedEmail: 'ac***@example.com' },
          switching: false,
          accounts: [
            { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
            { id: backupId, label: '备号', maskedEmail: 'bk***@example.com', isActive: false },
          ],
          usageSnapshots: stateUsageSnapshots,
          settings: savedSettings,
          logs: [],
        };
      }
      if (path === '/api/settings/update') {
        if (settingsFailNext) {
          settingsFailNext = false;
          return { ok: false, status: 500, json: { error: 'boom' } };
        }
        savedSettings = { ...savedSettings, ...body };
        return {
          ok: true,
          settings: savedSettings,
          logs: [],
          quotaAlert: null,
          usageSnapshots: {
            [activeId]: {
              usage: makeUsagePayload({ weekly: 0.33, fiveHour: 0.14, fetchedAt: '2026-12-27T01:45:00.000Z' }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:45:00.000Z',
              isStale: false,
              estimatedAnyReset: false,
              hasSnapshot: true,
            },
            [backupId]: {
              usage: makeUsagePayload({ weekly: 0.8, weeklyEst: true, fiveHour: 0.6, fetchedAt: '2026-12-27T01:20:00.000Z' }),
              source: 'snapshot',
              capturedAt: '2026-12-27T01:20:00.000Z',
              isStale: false,
              estimatedAnyReset: true,
              hasSnapshot: true,
            },
          },
        };
      }
      if (path === '/api/accounts/usage') {
        return {
          id: body.id,
          usage: stateUsageSnapshots[body.id]?.usage ?? null,
          source: 'snapshot',
          capturedAt: stateUsageSnapshots[body.id]?.capturedAt ?? '',
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  harness.boot();
  await flushMicrotasks();

  // Open backup popover so we also verify open popover updates without stealing drawer focus
  const backupPopover = harness.openPopover(backupId);
  await flushMicrotasks();
  const watchBtn = harness.document.getElementById('guard-watch-weekly');
  watchBtn.focus();
  assert.equal(harness.document.activeElement, watchBtn);

  // 1) Successful /api/settings/update via saveGuardSetting hydrates usageSnapshots & updates inline + open popover
  watchBtn.click();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 33%', tone: 'ok', estimated: false },
    { text: '5h 14%', tone: 'warn', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(backupId), [
    { text: '周 ~100%', tone: 'ok', estimated: true },
    { text: '5h 60%', tone: 'ok', estimated: false },
  ]);
  assert.ok(backupPopover.textContent.includes('预计 100%'));
  assert.equal(harness.document.activeElement, watchBtn);

  // 2) Failed /api/settings/update falls back to /api/state and hydrates usageSnapshots from fallback
  stateUsageSnapshots = {
    [activeId]: {
      usage: makeUsagePayload({ weekly: 0.25, fiveHour: 0.08, fetchedAt: '2026-12-27T01:50:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:50:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
  };
  settingsFailNext = true;
  harness.document.getElementById('guard-watch-5h').click();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 25%', tone: 'warn', estimated: false },
    { text: '5h 8%', tone: 'low', estimated: false },
  ]);

  // 3) saveRelaunchArgs also hydrates usageSnapshots from /api/settings/update
  harness.document.getElementById('guard-relaunch-args-edit').click();
  const argsInput = harness.document.getElementById('guard-relaunch-args');
  argsInput.value = '--remote-debugging-port=0';
  argsInput.dispatchEvent('input');
  harness.document.getElementById('guard-relaunch-args-save').click();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 33%', tone: 'ok', estimated: false },
    { text: '5h 14%', tone: 'warn', estimated: false },
  ]);
});

test('account role transitions clear stale source=none and live usageLastFetchAt cooldowns', async () => {
  const accA = '11111111-1111-4111-8111-111111111111';
  const accB = '22222222-2222-4222-8222-222222222222';
  const calls = [];
  let now = Date.parse('2026-12-27T01:35:00.000Z');
  let activeId = accA;
  let snapshots = {
    [accA]: {
      usage: makeUsagePayload({ weekly: 0.7, fiveHour: 0.5, fetchedAt: '2026-12-27T01:30:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:30:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
  };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    nowFn: () => now,
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') {
        return {
          active: { lsConnected: true, present: true, valid: true, maskedEmail: activeId === accA ? 'a***@example.com' : 'b***@example.com' },
          switching: false,
          accounts: [
            { id: accA, label: 'A', maskedEmail: 'a***@example.com', isActive: activeId === accA },
            { id: accB, label: 'B', maskedEmail: 'b***@example.com', isActive: activeId === accB },
          ],
          usageSnapshots: snapshots,
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      if (path === '/api/accounts/usage') {
        if (body.id === activeId) {
          return {
            id: body.id,
            usage: makeUsagePayload({ weekly: body.id === accA ? 0.65 : 0.91, fiveHour: 0.82, fetchedAt: new Date(now).toISOString() }),
            source: 'live',
            capturedAt: new Date(now).toISOString(),
            isStale: false,
            estimatedAnyReset: false,
            hasSnapshot: true,
          };
        }
        const snap = snapshots[body.id];
        if (!snap) {
          return {
            id: body.id,
            usage: null,
            source: 'none',
            capturedAt: '',
            isStale: false,
            estimatedAnyReset: false,
            hasSnapshot: false,
          };
        }
        return { id: body.id, ...snap };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  // Boot with A active (live) and B inactive without snapshot
  harness.boot();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(accA), [
    { text: '周 65%', tone: 'ok', estimated: false },
    { text: '5h 82%', tone: 'ok', estimated: false },
  ]);
  assert.deepEqual(harness.getInlineMetrics(accB), []);

  // Hover unsnapshotted inactive B -> populates source: 'none' and usageLastFetchAt[accB] = now
  harness.openPopover(accB);
  await flushMicrotasks();
  harness.closePopover(accB);

  // Within 2s (< 10s cooldown), B becomes active (still no local snapshot yet) and A becomes inactive (with snapshot)
  now += 2_000;
  activeId = accB;
  snapshots = {
    [accA]: {
      usage: makeUsagePayload({ weekly: 0.64, fiveHour: 0.8, fetchedAt: '2026-12-27T01:35:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:35:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
  };
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();

  // Hover newly active B within 10s -> must NOT be blocked by stale source='none' / cooldown; must fetch live usage!
  calls.length = 0;
  const popB = harness.openPopover(accB);
  await flushMicrotasks();
  const usageCallsB = calls.filter((c) => c.path === '/api/accounts/usage' && c.body.id === accB);
  assert.equal(usageCallsB.length, 1);
  assert.equal(usageCallsB[0].body.forceRefresh, false);
  assert.deepEqual(harness.getInlineMetrics(accB), [
    { text: '周 91%', tone: 'ok', estimated: false },
    { text: '5h 82%', tone: 'ok', estimated: false },
  ]);
  assert.equal(popB.querySelector('.usage-source-badge')?.classList.contains('usage-source-live'), true);

  // Hover newly inactive A within 10s -> live->inactive cleared usageLastFetchAt[accA], so initial snapshot expand fetches cleanly (forceRefresh: false)
  calls.length = 0;
  harness.openPopover(accA);
  await flushMicrotasks();
  const usageCallsA = calls.filter((c) => c.path === '/api/accounts/usage' && c.body.id === accA);
  assert.equal(usageCallsA.length, 1);
  assert.equal(usageCallsA[0].body.forceRefresh, false);
});

test('P1-6: refreshAll() forced refresh supersedes in-flight boot unforced fetch, awaits forced result, and ignores late boot completion', async () => {
  const activeId = '11111111-1111-4111-8111-111111111111';
  const calls = [];
  let resolveBootUnforced;
  let resolveForced;
  const bootUnforcedGate = new Promise((resolve) => { resolveBootUnforced = resolve; });
  const forcedGate = new Promise((resolve) => { resolveForced = resolve; });

  const statePayload = {
    active: { lsConnected: true, present: true, valid: true, maskedEmail: 'ac***@example.com' },
    switching: false,
    accounts: [
      { id: activeId, label: '主号', maskedEmail: 'ac***@example.com', isActive: true },
    ],
    usageSnapshots: {
      [activeId]: {
        usage: makeUsagePayload({ weekly: 0.6, fiveHour: 0.4, fetchedAt: '2026-12-27T01:30:00.000Z' }),
        source: 'snapshot',
        capturedAt: '2026-12-27T01:30:00.000Z',
        isStale: false,
        estimatedAnyReset: false,
        hasSnapshot: true,
      },
    },
    settings: { alertEnabled: true, thresholdPercent: 20 },
    logs: [],
  };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/state') return statePayload;
      if (path === '/api/accounts/usage') {
        if (body.forceRefresh === false) {
          await bootUnforcedGate;
          return {
            id: body.id,
            usage: makeUsagePayload({ weekly: 0.03, fiveHour: 0.03, fetchedAt: '2026-12-27T01:31:00.000Z' }),
            source: 'live',
            capturedAt: '2026-12-27T01:31:00.000Z',
            isStale: false,
            estimatedAnyReset: false,
            hasSnapshot: true,
          };
        }
        await forcedGate;
        return {
          id: body.id,
          usage: makeUsagePayload({ weekly: 0.95, fiveHour: 0.92, fetchedAt: '2026-12-27T01:35:00.000Z' }),
          source: 'live',
          capturedAt: '2026-12-27T01:35:00.000Z',
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      throw new Error(`Unexpected call: ${path}`);
    },
  });

  // 1) Boot starts unforced fetch (kept pending)
  harness.boot();
  await flushMicrotasks();
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage').length, 1);
  assert.equal(calls.filter((c) => c.path === '/api/accounts/usage')[0].body.forceRefresh, false);

  // 2) User clicks top-right Refresh while boot unforced fetch is still pending
  const refreshBtn = harness.document.getElementById('refresh-btn');
  refreshBtn.click();
  await flushMicrotasks();

  // Forced request MUST be issued (not dropped!) and refreshAll MUST still be awaiting it (refreshBtn spinning/busy)
  const usageCalls = calls.filter((c) => c.path === '/api/accounts/usage');
  assert.equal(usageCalls.length, 2);
  assert.equal(usageCalls[1].body.id, activeId);
  assert.equal(usageCalls[1].body.forceRefresh, true);
  assert.equal(refreshBtn.getAttribute('aria-busy'), 'true');

  // 3) Forced request resolves with 95% / 92% -> refreshAll completes and UI updates to 95% / 92%
  resolveForced();
  await flushMicrotasks(8);
  assert.equal(refreshBtn.getAttribute('aria-busy'), 'false');
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 95%', tone: 'ok', estimated: false },
    { text: '5h 92%', tone: 'ok', estimated: false },
  ]);

  // 4) Stale boot unforced fetch resolves LATE with 3% / 3% -> MUST be ignored and NEVER overwrite 95% / 92%
  resolveBootUnforced();
  await flushMicrotasks(8);
  assert.deepEqual(harness.getInlineMetrics(activeId), [
    { text: '周 95%', tone: 'ok', estimated: false },
    { text: '5h 92%', tone: 'ok', estimated: false },
  ]);
});

test('P1-7: active -> inactive role transition while live fetch is in-flight preserves persistent snapshot inline metrics', async () => {
  const accA = '11111111-1111-4111-8111-111111111111';
  const accB = '22222222-2222-4222-8222-222222222222';
  let resolveLiveA;
  const liveAGate = new Promise((resolve) => { resolveLiveA = resolve; });
  let activeId = accA;
  let snapshots = {
    [accA]: {
      usage: makeUsagePayload({ weekly: 0.72, fiveHour: 0.54, fetchedAt: '2026-12-27T01:30:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:30:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
    [accB]: {
      usage: makeUsagePayload({ weekly: 0.88, fiveHour: 0.77, fetchedAt: '2026-12-27T01:25:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:25:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
  };

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    fetchImpl: async (path, body) => {
      if (path === '/api/state') {
        return {
          active: { lsConnected: true, present: true, valid: true, maskedEmail: activeId === accA ? 'a***@example.com' : 'b***@example.com' },
          switching: false,
          accounts: [
            { id: accA, label: 'A', maskedEmail: 'a***@example.com', isActive: activeId === accA },
            { id: accB, label: 'B', maskedEmail: 'b***@example.com', isActive: activeId === accB },
          ],
          usageSnapshots: snapshots,
          settings: { alertEnabled: true, thresholdPercent: 20 },
          logs: [],
        };
      }
      if (path === '/api/accounts/usage' && body.id === accA) {
        await liveAGate;
        return {
          id: accA,
          usage: makeUsagePayload({ weekly: 0.11, fiveHour: 0.11, fetchedAt: '2026-12-27T01:35:00.000Z' }),
          source: 'live',
          capturedAt: '2026-12-27T01:35:00.000Z',
          isStale: false,
          estimatedAnyReset: false,
          hasSnapshot: true,
        };
      }
      throw new Error(`Unexpected call: ${path} (${JSON.stringify(body)})`);
    },
  });

  // 1) Boot with A active -> silent live fetch for A is in-flight
  harness.boot();
  await flushMicrotasks();
  assert.deepEqual(harness.getInlineMetrics(accA), [
    { text: '周 72%', tone: 'ok', estimated: false },
    { text: '5h 54%', tone: 'ok', estimated: false },
  ]);

  // 2) While A's live fetch is still pending, /api/state switches active account to B and gives A a fresh projected snapshot
  activeId = accB;
  snapshots = {
    ...snapshots,
    [accA]: {
      usage: makeUsagePayload({ weekly: 0.68, fiveHour: 0.49, fetchedAt: '2026-12-27T01:33:00.000Z' }),
      source: 'snapshot',
      capturedAt: '2026-12-27T01:33:00.000Z',
      isStale: false,
      estimatedAnyReset: false,
      hasSnapshot: true,
    },
  };
  harness.document.getElementById('toggle-reveal-btn').click();
  await flushMicrotasks();

  // A immediately reflects its projected snapshot while inactive
  assert.deepEqual(harness.getInlineMetrics(accA), [
    { text: '周 68%', tone: 'ok', estimated: false },
    { text: '5h 49%', tone: 'ok', estimated: false },
  ]);

  // 3) Old live fetch for A resolves LATE with source: 'live' -> MUST be discarded so A NEVER blanks out!
  resolveLiveA();
  await flushMicrotasks(8);
  assert.deepEqual(harness.getInlineMetrics(accA), [
    { text: '周 68%', tone: 'ok', estimated: false },
    { text: '5h 49%', tone: 'ok', estimated: false },
  ]);
});

test('P0-1 E2E: boot /api/accounts/usage stale 3% -> forced revalidation 95% upgrades UI and prevents false hard alert in quota-alert.json & PreInvocation hook', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-ui-p01-e2e-'));
  const geminiDir = join(root, '.gemini');
  const dataDir = join(root, 'data');
  mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const env = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: join(geminiDir, 'antigravity'),
    ANTIGRAVITY_APP_STORAGE_PATH: join(root, 'app_storage.json'),
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
  };
  const paths = resolvePaths(env);

  const token = JSON.stringify({
    token: {
      access_token: 'ya29.p01',
      refresh_token: '1//refresh-p01',
      token_type: 'Bearer',
      expiry: '2026-12-30T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: 'p01@example.com',
    writer_id: 'p01-e2e',
  });
  writeFileSync(paths.tokenPath, token, { mode: 0o600 });
  const activeAcc = importAccount(paths, { credentialText: token, label: 'P01' });

  const nowMs = Date.parse('2026-12-27T02:00:00.000Z');
  const rpcCalls = [];

  class FakeSidecarApp {
    routes = new Map();
    page(path, handler) { this.api(path, handler, 'GET'); }
    api(path, handler, method = 'POST') { this.routes.set(`${method} ${path}`, handler); }
    async dispatch(request) {
      const { pathname } = new URL(request.url);
      const handler = this.routes.get(`${request.method} ${pathname}`);
      if (!handler) return new Response(null, { status: 404 });
      return handler(request.method === 'POST' ? await request.json() : {});
    }
    async run() { return (path, init) => this.dispatch(new Request(`http://127.0.0.1${path}`, init)); }
    async close() {}
  }
  class FakeSdkResponse extends Response {
    constructor(body, { contentType, status, headers }) {
      super(body, { status, headers: { ...headers, 'Content-Type': contentType } });
    }
  }

  const srv = await createApp({
    sidecarSdk: { SidecarApp: FakeSidecarApp, Response: FakeSdkResponse },
    env,
    uiToken: 'p01-ui-token',
    watchTriggers: false,
    nowFn: () => nowMs,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 1024 }),
    callLsRpc: async (_env, method, opts) => {
      rpcCalls.push({ method, body: opts?.body });
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'p01@example.com', tierName: 'Google AI Pro' } };
      }
      if (method === 'RetrieveUserQuotaSummary') {
        const isForced = Boolean(opts?.body?.forceRefresh);
        return {
          groups: [{
            displayName: 'Gemini',
            buckets: [
              {
                bucketId: 'gemini-weekly',
                window: 'weekly',
                remainingFraction: isForced ? 0.95 : 0.03,
                resetTime: '2026-12-30T00:00:00.000Z',
              },
              {
                bucketId: 'gemini-5h',
                window: '5h',
                remainingFraction: isForced ? 0.95 : 0.03,
                resetTime: '2026-12-27T06:00:00.000Z',
              },
            ],
          }],
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  });
  t.after(() => srv.close());

  const harness = createFakeDomHarness({
    lang: 'zh-CN',
    nowFn: () => nowMs,
    fetchImpl: async (path, body) => {
      const res = await srv.app.dispatch(new Request(`http://127.0.0.1${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'p01-ui-token' },
        body: JSON.stringify(body),
      }));
      return { ok: res.ok, status: res.status, json: await res.json() };
    },
  });

  harness.boot();
  await flushMicrotasks(12);

  // Confirm-Before-Alert revalidated stale 3% -> forced 95%; UI shows 95%
  assert.deepEqual(harness.getInlineMetrics(activeAcc.id), [
    { text: '周 95%', tone: 'ok', estimated: false },
    { text: '5h 95%', tone: 'ok', estimated: false },
  ]);
  assert.ok(rpcCalls.some((c) => c.method === 'RetrieveUserQuotaSummary' && c.body?.forceRefresh === true));

  // quota-alert.json must NOT contain a false hard alert
  const alertSnap = readQuotaAlertSnapshot(paths);
  assert.ok(alertSnap);
  assert.equal(alertSnap.level, 'ok');
  assert.equal(alertSnap.triggered, false);

  // PreInvocation hook must NOT emit any alert message
  const hookOut = evaluateHookInput(
    { hookEventName: 'PreInvocation', conversationId: 'conv-p01-e2e' },
    env,
    { nowMs }
  );
  assert.equal(Boolean(hookOut?.additionalContext || hookOut?.systemMessage), false);
});
