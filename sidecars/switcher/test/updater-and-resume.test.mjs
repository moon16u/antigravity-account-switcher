import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resumeConversationAfterRelaunch, runWorker } from '../switcher-worker.mjs';
import {
  applyPluginUpdate,
  checkForPluginUpdate,
  compareSemver,
  validateTarEntries,
} from '../updater.mjs';
import { isValidConversationId, prepareSwitchJob, readRecentLogs, resolvePaths } from '../vault.mjs';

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
    SWITCHER_DRY_RUN: '1',
  };
  const paths = resolvePaths(env, { dataDir, useKeyring: false });
  return { root, env, paths };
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

test('resumeConversationAfterRelaunch skips send-message when native startup resume is already running', async (t) => {
  const { env, paths } = makeSandboxPaths(t);
  let execCalled = false;
  const res = await resumeConversationAfterRelaunch(
    paths,
    { conversationId: 'ws:conv.1001', message: '继续任务' },
    env,
    {
      postHubReadyDelayMs: 0,
      cmdInfo: { bin: 'agentapi', prefixArgs: [] },
      discoverFn: async () => ({ lsAddress: 'http://127.0.0.1:41234', csrfToken: 'tok-1', pid: 9001 }),
      rpcFn: async (_env, method) => {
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
      rpcFn: async () => ({ trajectorySummaries: { 'conv-idle-1': { status: 'CASCADE_RUN_STATUS_IDLE' } } }),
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
      rpcFn: async () => {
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

test('applyPluginUpdate updates archive installs safely and rejects dirty git worktrees', async (t) => {
  const work = makeTempDir(t, 'agy-plugin-apply-');
  const pluginDir = join(work, 'plugin');
  const stageDir = join(work, 'stage', 'antigravity-account-switcher-0.7.3');
  mkdirSync(join(pluginDir, 'scripts'), { recursive: true });
  mkdirSync(join(stageDir, 'scripts'), { recursive: true });

  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.2' })
  );
  writeFileSync(join(pluginDir, 'scripts', 'quota-hook.mjs'), '// old\n');

  writeFileSync(
    join(stageDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-account-switcher', version: '0.7.3' })
  );
  writeFileSync(join(stageDir, 'scripts', 'quota-hook.mjs'), '// updated 0.7.3\n');

  const tarball = join(work, 'v0.7.3.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', join(work, 'stage'), 'antigravity-account-switcher-0.7.3']);
  const tarBuf = readFileSync(tarball);

  const res = await applyPluginUpdate({
    pluginRoot: pluginDir,
    targetTag: 'v0.7.3',
    fetchFn: async () => ({
      ok: true,
      arrayBuffer: async () => tarBuf.buffer.slice(tarBuf.byteOffset, tarBuf.byteOffset + tarBuf.byteLength),
    }),
  });
  assert.equal(res.ok, true);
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
