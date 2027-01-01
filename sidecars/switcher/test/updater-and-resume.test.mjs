import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createApp } from '../main.mjs';
import { attemptInPlaceSwitch, resumeConversationAfterRelaunch, runWorker } from '../switcher-worker.mjs';
import {
  applyPluginUpdate,
  checkForPluginUpdate,
  compareSemver,
  parseTarArchive,
  validateTarEntries,
} from '../updater.mjs';
import {
  decryptPayload,
  getOrCreateKey,
  isValidConversationId,
  prepareSwitchJob,
  readRecentLogs,
  resolvePaths,
} from '../vault.mjs';

function makeTempDir(t, prefix = 'agy-updater-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSandboxPaths(t) {
  const root = makeTempDir(t, 'agy-resume-test-');
  const geminiDir = join(root, '.gemini');
  const dataDir = join(root, 'data');
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = {
    ...process.env,
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: join(root, 'app'),
    ANTIGRAVITY_WIN_APPDATA: join(root, 'Roaming'),
    ANTIGRAVITY_WIN_LOCALAPPDATA: join(root, 'Local'),
    SWITCHER_DRY_RUN: '1',
  };
  const paths = resolvePaths(env, { dataDir, useKeyring: false });
  return { root, env, paths };
}

function buildTarHeader({ name, size = 0, typeflag = '0', linkname = '', mode = '0000644' }) {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100);
  Buffer.from(`${mode}\0`, 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(`${size.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    Buffer.from(linkname, 'utf8').copy(header, 157, 0, 100);
  }
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const content = entry.content ? Buffer.from(entry.content) : Buffer.alloc(0);
    chunks.push(
      buildTarHeader({
        name: entry.name,
        size: content.length,
        typeflag: entry.typeflag ?? '0',
        linkname: entry.linkname ?? '',
        mode: entry.typeflag === '5' ? '0000755' : '0000644',
      })
    );
    if (content.length > 0) {
      chunks.push(content);
      const rem = content.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function buildTarGz(entries) {
  return gzipSync(buildTar(entries));
}

function createFakeSidecarSdk() {
  class SdkResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.headers = init.headers ?? {};
      this.contentType = init.contentType ?? 'application/json';
    }
    json() {
      return JSON.parse(String(this.body));
    }
  }
  class SidecarApp {
    routes = new Map();
    page(path, handler) {
      this.api(path, handler, 'GET');
    }
    api(path, handler, method = 'POST') {
      this.routes.set(`${method} ${path}`, handler);
    }
    async invoke(method, path, body = {}) {
      const handler = this.routes.get(`${method} ${path}`);
      assert.ok(handler, `missing route ${method} ${path}`);
      return await handler(body);
    }
    async run() {}
    async close() {}
  }
  return { SidecarApp, Response: SdkResponse };
}

test('isValidConversationId accepts standard and prefixed IDs while rejecting traversal and prototype keys', () => {
  assert.equal(isValidConversationId('conv-1234'), true);
  assert.equal(isValidConversationId('ws:conv.1234'), true);
  assert.equal(isValidConversationId('1234'), true);
  assert.equal(isValidConversationId('abc'), false);
  assert.equal(isValidConversationId('ws..evil'), false);
  assert.equal(isValidConversationId('conv-1\ninject'), false);
  assert.equal(isValidConversationId('__proto__'), false);
  assert.equal(isValidConversationId('constructor'), false);
});

test('resume reuses discovery status and rejects the wrong account without a second GetUserStatus', async (t) => {
  const { env, paths } = makeSandboxPaths(t);
  const targetEmail = 'standby@example.com';
  const methods = [];
  const sent = [];
  const candidates = [
    { pid: 9101, userStatus: null },
    { pid: 9102, statusPayload: { userStatus: { email: 'other@example.com' } }, userStatus: { email: targetEmail } },
    { pid: 9103, userStatus: { email: targetEmail } },
  ];
  const result = await resumeConversationAfterRelaunch(paths, { conversationId: 'conv-reuse' }, env, {
    targetEmail,
    timeoutMs: 1000,
    postHubReadyDelayMs: 0,
    cmdInfo: { bin: 'agentapi', prefixArgs: [] },
    discoverFn: async () => ({
      lsAddress: 'http://127.0.0.1:41234', csrfToken: 'local', ...candidates.shift(),
    }),
    rpcFn: async (_env, method) => {
      methods.push(method);
      return { trajectorySummaries: {} };
    },
    execFn: (...args) => sent.push(args),
  });
  assert.equal(result.ok, true);
  assert.equal(candidates.length, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(methods, ['GetAllCascadeTrajectories']);
});

test('in-place switch verifies the successor using discovery payload, including a signed-out user', async (t) => {
  const { env, paths } = makeSandboxPaths(t);
  const targetEmail = 'standby@example.com';
  for (const mode of ['switch', 'new-login']) {
    const methods = [];
    let pid = 9200;
    const status = mode === 'switch' ? { statusPayload: { userStatus: { email: targetEmail } } } : { userStatus: null };
    const result = await attemptInPlaceSwitch(paths, { mode, targetEmail }, env, 'linux', {
      isDesktopGuiRunningFn: () => true,
      getLsPidsFn: () => [],
      applyCredentialsFn: () => ({}),
      respawnTimeoutMs: 500,
      discoverFn: async () => ({
        lsAddress: 'http://127.0.0.1:41235', csrfToken: 'local', pid: ++pid, ...status,
      }),
      rpcFn: async (_env, method) => {
        methods.push(method);
        return {};
      },
    });
    assert.equal(result.completed, true);
    assert.deepEqual(methods, ['AuthLogout', 'Restart']);
  }
});

test('resumeConversationAfterRelaunch skips send-message when native startup resume is already running', async (t) => {
  const { env, paths } = makeSandboxPaths(t);
  let execCalled = false;
  const res = await resumeConversationAfterRelaunch(
    paths,
    { conversationId: 'ws:conv.1001', message: '继续任务' },
    env,
    {
      postHubReadyDelayMs: 0,
      targetEmail: 'standby@example.com',
      cmdInfo: { bin: 'agentapi', prefixArgs: [] },
      discoverFn: async () => ({ lsAddress: 'http://127.0.0.1:41234', csrfToken: 'tok-1', pid: 9001 }),
      rpcFn: async (_env, method) => {
        if (method === 'GetUserStatus') return { userStatus: { email: 'standby@example.com' } };
        assert.equal(method, 'GetAllCascadeTrajectories');
        return {
          trajectorySummaries: {
            'ws:conv.1001': { status: 'CASCADE_RUN_STATUS_RUNNING' },
          },
        };
      },
      execFn: () => {
        execCalled = true;
      },
      delayFn: async () => {},
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'ALREADY_RUNNING');
  assert.equal(execCalled, false);
  const logs = readRecentLogs(paths, 20).join('\n');
  assert.match(logs, /AUTO_RESUME_SKIPPED_ALREADY_RUNNING cid=ws:conv\.1001 status=CASCADE_RUN_STATUS_RUNNING/);
});

test('resumeConversationAfterRelaunch sends message when idle and fails open when trajectory probe errors', async (t) => {
  const { env, paths } = makeSandboxPaths(t);
  const calls = [];
  const baseOpts = {
    postHubReadyDelayMs: 0,
    targetEmail: 'standby@example.com',
    cmdInfo: { bin: 'agentapi', prefixArgs: [] },
    discoverFn: async () => ({ lsAddress: 'http://127.0.0.1:41234', csrfToken: 'tok-1', pid: 9002 }),
    execFn: (bin, args) => calls.push({ bin, args }),
    delayFn: async () => {},
  };

  const idleRes = await resumeConversationAfterRelaunch(
    paths,
    { conversationId: 'conv-idle-1', message: '继续任务' },
    env,
    {
      ...baseOpts,
      rpcFn: async (_env, method) => method === 'GetUserStatus'
        ? { userStatus: { email: 'standby@example.com' } }
        : { trajectorySummaries: { 'conv-idle-1': { status: 'CASCADE_RUN_STATUS_IDLE' } } },
    }
  );
  assert.equal(idleRes.ok, true);
  assert.equal(idleRes.skipped, undefined);
  assert.equal(calls.length, 1);

  const probeFailRes = await resumeConversationAfterRelaunch(
    paths,
    { conversationId: 'conv-failopen-1', message: '继续任务' },
    env,
    {
      ...baseOpts,
      rpcFn: async (_env, method) => {
        if (method === 'GetUserStatus') return { userStatus: { email: 'standby@example.com' } };
        throw new Error('RPC_TIMEOUT');
      },
    }
  );
  assert.equal(probeFailRes.ok, true);
  assert.equal(calls.length, 2);
});

test('prepareSwitchJob and runWorker support mode=restart without modifying active credentials', async (t) => {
  const { env, paths } = makeSandboxPaths(t);
  writeFileSync(paths.tokenPath, JSON.stringify({ refresh_token: 'keep-me', email: 'keep@example.com' }));

  const job = prepareSwitchJob(paths, { mode: 'restart', env });
  await runWorker(job.jobPath, env, paths.dataDir, { useKeyring: false });

  const tokenAfter = JSON.parse(readFileSync(paths.tokenPath, 'utf8'));
  assert.equal(tokenAfter.refresh_token, 'keep-me');
  const logs = readRecentLogs(paths, 20).join('\n');
  assert.match(logs, /START mode=restart/);
  assert.match(logs, /DONE mode=restart/);
});

test('compareSemver and validateTarEntries enforce strict semver and safe archive boundaries', () => {
  assert.equal(compareSemver('v0.7.3', '0.7.2'), 1);
  assert.equal(compareSemver('0.7.2', 'v0.7.2'), 0);
  assert.equal(compareSemver('0.7.2-beta.1', '0.7.2'), -1);

  assert.equal(validateTarEntries(['repo-v0.7.3/plugin.json', 'repo-v0.7.3/scripts/quota-hook.mjs']), 'repo-v0.7.3');
  assert.throws(() => validateTarEntries(['../escape.txt']), /UPDATE_ARCHIVE_UNSAFE_PATH/);
  assert.throws(() => validateTarEntries(['/etc/passwd']), /UPDATE_ARCHIVE_UNSAFE_PATH/);
  assert.throws(() => validateTarEntries(['C:\\evil.txt']), /UPDATE_ARCHIVE_UNSAFE_PATH/);
  assert.throws(() => validateTarEntries(['root-a/a.txt', 'root-b/b.txt']), /UPDATE_ARCHIVE_INVALID/);
});

test('parseTarArchive rejects symlink and hardlink entries before touching disk', () => {
  const symlinkTar = buildTar([
    { name: 'repo-v0.7.3/', typeflag: '5' },
    { name: 'repo-v0.7.3/escape', typeflag: '2', linkname: '/tmp' },
    { name: 'repo-v0.7.3/escape/pwned.txt', typeflag: '0', content: 'evil' },
  ]);
  assert.throws(() => parseTarArchive(symlinkTar), /UPDATE_ARCHIVE_UNSAFE_SYMLINK/);

  const hardlinkTar = buildTar([
    { name: 'repo-v0.7.3/', typeflag: '5' },
    { name: 'repo-v0.7.3/hard', typeflag: '1', linkname: '/etc/passwd' },
  ]);
  assert.throws(() => parseTarArchive(hardlinkTar), /UPDATE_ARCHIVE_UNSAFE_SYMLINK/);

  const paxComment = '52 comment=1234567890abcdef1234567890abcdef12345678\n';
  const paxTar = buildTar([
    { name: 'pax_global_header', typeflag: 'g', content: paxComment },
    { name: 'repo-v0.7.3/', typeflag: '5' },
    {
      name: 'repo-v0.7.3/plugin.json',
      typeflag: '0',
      content: JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' }),
    },
  ]);
  const parsed = parseTarArchive(paxTar);
  assert.equal(parsed.topDir, 'repo-v0.7.3');
  assert.equal(parsed.files.has('plugin.json'), true);
});

test('parseTarArchive filters .git and .github entries case-insensitively', () => {
  const tar = buildTar([
    { name: 'repo-v0.7.3/', typeflag: '5' },
    {
      name: 'repo-v0.7.3/plugin.json',
      typeflag: '0',
      content: JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' }),
    },
    { name: 'repo-v0.7.3/.git/config', typeflag: '0', content: 'git-config' },
    { name: 'repo-v0.7.3/.GIT/HEAD', typeflag: '0', content: 'git-head' },
    { name: 'repo-v0.7.3/.Git/index', typeflag: '0', content: 'git-index' },
    { name: 'repo-v0.7.3/.github/workflows/ci.yml', typeflag: '0', content: 'github-ci' },
    { name: 'repo-v0.7.3/.GitHub/workflows/ci.yml', typeflag: '0', content: 'github-ci-upper' },
    { name: 'repo-v0.7.3/.GiThUb/SECURITY.md', typeflag: '0', content: 'github-mixed' },
  ]);

  const parsed = parseTarArchive(tar);
  assert.deepEqual([...parsed.files.keys()], ['plugin.json']);
  assert.equal(parsed.files.get('plugin.json').toString('utf8').includes('0.7.3'), true);
});

test('applyPluginUpdate awaits custom async execFn on the git update path', async (t) => {
  const work = makeTempDir(t, 'agy-plugin-git-async-');
  const pluginDir = join(work, 'plugin');
  mkdirSync(join(pluginDir, '.git'), { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );

  const calls = [];
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
  }, 5);
  t.after(() => clearTimeout(timer));

  const res = await applyPluginUpdate({
    pluginRoot: pluginDir,
    targetTag: 'v0.7.3',
    execFn: async (bin, args) => {
      assert.equal(bin, 'git');
      calls.push(args.join(' '));
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (args[0] === 'status') return '';
      if (args[0] === 'symbolic-ref') return 'main\n';
      if (args[0] === 'merge') {
        writeFileSync(
          join(pluginDir, 'plugin.json'),
          JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' })
        );
      }
      return '';
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.alreadyLatest, false);
  assert.equal(res.previousVersion, '0.7.2');
  assert.equal(res.updatedVersion, '0.7.3');
  assert.equal(res.restartRequired, true);
  assert.equal(res.installMethod, 'git');
  assert.deepEqual(calls, [
    'status --porcelain',
    'fetch --tags origin',
    'symbolic-ref --short HEAD',
    'merge --ff-only refs/tags/v0.7.3',
  ]);
  assert.equal(timerFired, true);
});

test('applyPluginUpdate uses non-blocking async git execution by default', async (t) => {
  let gitAvailable = true;
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
  } catch {
    gitAvailable = false;
  }
  if (!gitAvailable) {
    t.skip('git executable is not available');
    return;
  }

  const work = makeTempDir(t, 'agy-plugin-git-default-');
  const originDir = join(work, 'origin.git');
  const seedDir = join(work, 'seed');
  const pluginDir = join(work, 'plugin');
  const runGit = (cwd, args) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

  mkdirSync(originDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  runGit(work, ['init', '--bare', originDir]);
  runGit(seedDir, ['init']);
  runGit(seedDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  runGit(seedDir, ['config', 'user.email', 'updater-test@example.com']);
  runGit(seedDir, ['config', 'user.name', 'Updater Test']);
  writeFileSync(
    join(seedDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );
  runGit(seedDir, ['add', 'plugin.json']);
  runGit(seedDir, ['commit', '-m', 'v0.7.2']);
  runGit(seedDir, ['remote', 'add', 'origin', originDir]);
  runGit(seedDir, ['push', '-u', 'origin', 'main']);
  runGit(work, ['clone', '-b', 'main', originDir, pluginDir]);

  writeFileSync(
    join(seedDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' })
  );
  runGit(seedDir, ['add', 'plugin.json']);
  runGit(seedDir, ['commit', '-m', 'v0.7.3']);
  runGit(seedDir, ['tag', 'v0.7.3']);
  runGit(seedDir, ['push', 'origin', 'main', '--tags']);

  const res = await applyPluginUpdate({ pluginRoot: pluginDir, targetTag: 'v0.7.3' });
  assert.equal(res.ok, true);
  assert.equal(res.installMethod, 'git');
  assert.equal(res.previousVersion, '0.7.2');
  assert.equal(res.updatedVersion, '0.7.3');
  assert.equal(res.restartRequired, true);
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '0.7.3');
});

test('frontend applies usage cooldown, forced-colors switches, and targeted a11y polish', () => {
  const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const htmlSource = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const cssSource = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

  const toggleStart = appSource.indexOf('function handleUsagePopoverToggle');
  assert.ok(toggleStart >= 0);
  const toggleEnd = appSource.indexOf('\n  async function loadAccountUsage', toggleStart);
  assert.ok(toggleEnd > toggleStart);
  const toggleBody = appSource.slice(toggleStart, toggleEnd);
  assert.doesNotMatch(toggleBody, /!account\.isActive/);
  assert.match(toggleBody, /USAGE_EXPAND_REFRESH_MS/);
  assert.match(toggleBody, /aria-expanded/);
  assert.match(toggleBody, /event\.newState === 'open' \? 'true' : 'false'/);
  assert.match(appSource, /setAttribute\('aria-expanded', 'false'\)/);

  assert.match(
    cssSource,
    /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.guard-switch\s*\{[\s\S]*?forced-color-adjust:\s*none/
  );
  assert.match(cssSource, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.guard-switch\[aria-checked="true"\]/);
  assert.match(cssSource, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?Highlight/);
  assert.match(cssSource, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?ButtonBorder/);

  assert.match(htmlSource, /<pre[^>]*id="logs-view"[^>]*tabindex="0"[^>]*role="region"[^>]*aria-label="[^"]+"/);
  assert.match(appSource, /logs-view'\)\.setAttribute\('aria-label'/);
  assert.match(htmlSource, /id="toggle-lang-btn"[^>]*aria-label="[^"]+"/);
  assert.match(htmlSource, /id="toggle-reveal-btn"[^>]*aria-label="[^"]+"/);
  assert.match(htmlSource, /id="refresh-btn"[^>]*aria-label="[^"]+"/);

  assert.match(appSource, /\bdialogOpenerId\b/);
  assert.match(appSource, /\bfocusControl\(/);
  assert.match(appSource, /control\.focus\(\{\s*preventScroll:\s*true\s*\}\)/);

  assert.doesNotMatch(appSource, /\.innerHTML\b/);
  assert.doesNotMatch(htmlSource, /\sinnerHTML\s*=/);
  assert.doesNotMatch(appSource, /\sstyle\s*=/);
  assert.doesNotMatch(htmlSource, /\sstyle\s*=/);
});

test('checkForPluginUpdate parses GitHub releases/latest redirect header cleanly', async (t) => {
  const pluginDir = makeTempDir(t, 'agy-plugin-check-');
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );

  const avail = await checkForPluginUpdate({
    pluginRoot: pluginDir,
    fetchFn: async () => ({
      status: 302,
      headers: new Headers({
        location: 'https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.7.3',
      }),
    }),
  });
  assert.equal(avail.ok, true);
  assert.equal(avail.currentVersion, '0.7.2');
  assert.equal(avail.latestVersion, '0.7.3');
  assert.equal(avail.latestTag, 'v0.7.3');
  assert.equal(avail.hasUpdate, true);
  assert.equal(avail.installMethod, 'archive');

  const same = await checkForPluginUpdate({
    pluginRoot: pluginDir,
    fetchFn: async () => ({
      status: 302,
      headers: new Headers({
        location: 'https://github.com/moon16u/antigravity-account-switcher/releases/tag/v0.7.2',
      }),
    }),
  });
  assert.equal(same.hasUpdate, false);
});

test('applyPluginUpdate updates archive installs safely, follows allowlisted redirects, and rejects dirty git worktrees', async (t) => {
  const work = makeTempDir(t, 'agy-plugin-apply-');
  const pluginDir = join(work, 'plugin');
  mkdirSync(join(pluginDir, 'scripts'), { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );
  writeFileSync(join(pluginDir, 'scripts', 'quota-hook.mjs'), '// old\n');

  const tarGz = buildTarGz([
    { name: 'antigravity-account-switcher-0.7.3/', typeflag: '5' },
    {
      name: 'antigravity-account-switcher-0.7.3/plugin.json',
      typeflag: '0',
      content: JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' }),
    },
    {
      name: 'antigravity-account-switcher-0.7.3/scripts/quota-hook.mjs',
      typeflag: '0',
      content: '// updated 0.7.3\n',
    },
  ]);

  let calls = 0;
  const res = await applyPluginUpdate({
    pluginRoot: pluginDir,
    targetTag: 'v0.7.3',
    fetchFn: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      calls += 1;
      if (calls === 1) {
        assert.match(url, /^https:\/\/github\.com\//);
        return {
          status: 302,
          headers: new Headers({
            location: 'https://codeload.github.com/moon16u/antigravity-account-switcher/tar.gz/refs/tags/v0.7.3',
          }),
        };
      }
      assert.match(url, /^https:\/\/codeload\.github\.com\//);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(tarGz.length) }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(tarGz.subarray(0, 20));
            controller.enqueue(tarGz.subarray(20));
            controller.close();
          },
        }),
      };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.alreadyLatest, false);
  assert.equal(res.previousVersion, '0.7.2');
  assert.equal(res.updatedVersion, '0.7.3');
  assert.equal(res.restartRequired, true);
  assert.equal(readFileSync(join(pluginDir, 'scripts', 'quota-hook.mjs'), 'utf8'), '// updated 0.7.3\n');

  // Dirty git worktree must abort safely
  const gitPluginDir = join(work, 'git-plugin');
  mkdirSync(join(gitPluginDir, '.git'), { recursive: true });
  writeFileSync(
    join(gitPluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );
  await assert.rejects(
    () =>
      applyPluginUpdate({
        pluginRoot: gitPluginDir,
        targetTag: 'v0.7.3',
        execFn: () => ' M scripts/quota-hook.mjs\n',
      }),
    /UPDATE_DIRTY_WORKTREE/
  );
});

test('applyPluginUpdate rejects disallowed redirect hosts, oversize streams, and downgrade/same-version targetTag', async (t) => {
  const pluginDir = makeTempDir(t, 'agy-plugin-hardening-');
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );

  // 1. Downgrade & same-version targetTag -> no-op alreadyLatest
  let fetchCalled = false;
  const sameRes = await applyPluginUpdate({
    pluginRoot: pluginDir,
    targetTag: 'v0.7.2',
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('should not fetch');
    },
  });
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.alreadyLatest, true);
  assert.equal(sameRes.restartRequired, false);
  assert.equal(fetchCalled, false);

  const downgradeRes = await applyPluginUpdate({
    pluginRoot: pluginDir,
    targetTag: 'v0.7.1',
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('should not fetch');
    },
  });
  assert.equal(downgradeRes.ok, true);
  assert.equal(downgradeRes.alreadyLatest, true);
  assert.equal(downgradeRes.restartRequired, false);
  assert.equal(fetchCalled, false);

  // 2. Disallowed redirect host must be rejected
  await assert.rejects(
    () =>
      applyPluginUpdate({
        pluginRoot: pluginDir,
        targetTag: 'v0.7.3',
        fetchFn: async () => ({
          status: 302,
          headers: new Headers({ location: 'https://evil.example.com/payload.tar.gz' }),
        }),
      }),
    /UPDATE_DOWNLOAD_FAILED/
  );

  // 3. Oversize stream must abort immediately without reading further chunks
  let cancelled = false;
  let pulls = 0;
  await assert.rejects(
    () =>
      applyPluginUpdate({
        pluginRoot: pluginDir,
        targetTag: 'v0.7.3',
        maxArchiveBytes: 64,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: new ReadableStream({
            pull(controller) {
              pulls += 1;
              controller.enqueue(Buffer.alloc(40, 0x41));
            },
            cancel() {
              cancelled = true;
            },
          }),
        }),
      }),
    /UPDATE_ARCHIVE_INVALID/
  );
  assert.equal(cancelled, true);
  assert.ok(pulls <= 3, `expected stream to abort early, got ${pulls} pulls`);
});

test('applyPluginUpdate refuses to overwrite existing symlink destination inside pluginRoot', async (t) => {
  if (process.platform === 'win32') return;
  const work = makeTempDir(t, 'agy-plugin-symlink-dst-');
  const pluginDir = join(work, 'plugin');
  const outsideFile = join(work, 'outside.txt');
  mkdirSync(join(pluginDir, 'scripts'), { recursive: true });
  writeFileSync(outsideFile, 'do-not-touch');
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );
  symlinkSync(outsideFile, join(pluginDir, 'scripts', 'quota-hook.mjs'));

  const tarGz = buildTarGz([
    { name: 'repo-0.7.3/', typeflag: '5' },
    {
      name: 'repo-0.7.3/plugin.json',
      typeflag: '0',
      content: JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' }),
    },
    { name: 'repo-0.7.3/scripts/quota-hook.mjs', typeflag: '0', content: 'overwrite attempt' },
  ]);

  await assert.rejects(
    () =>
      applyPluginUpdate({
        pluginRoot: pluginDir,
        targetTag: 'v0.7.3',
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(tarGz);
              controller.close();
            },
          }),
        }),
      }),
    /UPDATE_ARCHIVE_UNSAFE_SYMLINK/
  );
  // plugin.json must remain untouched (written last) and outside file must not be modified
  assert.equal(readFileSync(outsideFile, 'utf8'), 'do-not-touch');
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '0.7.2');
});

test('main.mjs sanitizes /api/update/* errors, caches running pluginVersion, and sets relaunchPauseMs=0 for restart', async (t) => {
  const { root, env, paths } = makeSandboxPaths(t);
  const pluginDir = join(root, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );

  let spawnedJobPath = '';
  const srv = await createApp({
    sidecarSdk: createFakeSidecarSdk(),
    uiToken: 'test-token',
    env,
    pathOverrides: { dataDir: paths.dataDir, useKeyring: false },
    pluginRoot: pluginDir,
    watchTriggers: false,
    measureMemoryFn: async () => ({ runtime: 'test', totalMb: 500 }),
    getUserStatus: async () => ({ lsConnected: false, email: '', tierName: '' }),
    detectActiveWork: async () => ({ busy: false, count: 0, items: [] }),
    spawnWorker: async (jobPath) => {
      spawnedJobPath = jobPath;
    },
    checkUpdateFn: async () => {
      throw new Error('EACCES: /secret/internal/path permission denied');
    },
    applyUpdateFn: async (tag) => {
      if (tag === 'known') throw new Error('UPDATE_DIRTY_WORKTREE');
      throw new Error('SQLITE_CANTOPEN: internal detail');
    },
  });
  t.after(() => srv.close());

  // 1. /api/update/check must NOT leak raw error message in code or error
  const checkResp = await srv.app.invoke('POST', '/api/update/check', {});
  assert.equal(checkResp.status, 500);
  const checkBody = checkResp.json();
  assert.equal(checkBody.code, undefined);
  assert.doesNotMatch(JSON.stringify(checkBody), /secret\/internal\/path/);

  // 2. /api/update/apply sanitizes unknown errors and preserves known ERROR_MESSAGES keys
  const applyUnknown = await srv.app.invoke('POST', '/api/update/apply', { targetTag: 'unknown' });
  assert.equal(applyUnknown.status, 500);
  assert.equal(applyUnknown.json().code, undefined);
  assert.doesNotMatch(JSON.stringify(applyUnknown.json()), /SQLITE_CANTOPEN/);

  const applyKnown = await srv.app.invoke('POST', '/api/update/apply', { targetTag: 'known' });
  assert.equal(applyKnown.status, 400);
  assert.equal(applyKnown.json().code, 'UPDATE_DIRTY_WORKTREE');

  // 3. Cached running pluginVersion stays 0.7.2 even if plugin.json on disk is updated to 0.7.3
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' })
  );
  const stateResp = await srv.app.invoke('POST', '/api/state', {});
  assert.equal(stateResp.status, 200);
  assert.equal(stateResp.json().pluginVersion, '0.7.2');

  // 4. /api/app/restart sets relaunchPauseMs = 0 in the prepared job
  const restartResp = await srv.app.invoke('POST', '/api/app/restart', {});
  assert.equal(restartResp.status, 200);
  assert.ok(spawnedJobPath);
  const key = getOrCreateKey(paths, env);
  const job = decryptPayload(JSON.parse(readFileSync(spawnedJobPath, 'utf8')), key);
  assert.equal(job.mode, 'restart');
  assert.equal(job.relaunchPauseMs ?? 0, 0);
});
