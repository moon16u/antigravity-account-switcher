import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertInsideDir } from './token-store.mjs';

export const REPO_OWNER = 'moon16u';
export const REPO_NAME = 'antigravity-account-switcher';
export const EXPECTED_PLUGIN_NAME = 'antigravity-account-switcher';
export const LATEST_RELEASE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
export const TAG_ARCHIVE_BASE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/`;
export const RELEASE_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const USER_AGENT = 'antigravity-account-switcher';

export function parseSemver(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const match = RELEASE_TAG_RE.exec(text);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
    normalized: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export function getCurrentPluginVersion(pluginRoot) {
  const manifestPath = join(resolve(pluginRoot), 'plugin.json');
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const parsed = parseSemver(raw?.version);
  if (!parsed) {
    throw new Error('INVALID_LOCAL_VERSION');
  }
  return parsed.normalized;
}

export function detectInstallMethod(pluginRoot) {
  return existsSync(join(resolve(pluginRoot), '.git')) ? 'git' : 'archive';
}

function extractTagFromReleaseUrl(urlText) {
  const text = typeof urlText === 'string' ? urlText.trim() : '';
  if (!text) return '';
  const match = /\/releases\/tag\/([^/?#]+)/i.exec(text);
  if (!match) return '';
  let decoded = '';
  try {
    decoded = decodeURIComponent(match[1]).trim();
  } catch {
    return '';
  }
  return RELEASE_TAG_RE.test(decoded) ? decoded : '';
}

export async function checkForPluginUpdate({
  pluginRoot,
  fetchFn = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('UPDATE_FETCH_UNAVAILABLE');
  }
  const root = resolve(pluginRoot);
  const currentVersion = getCurrentPluginVersion(root);
  const installMethod = detectInstallMethod(root);

  let response;
  try {
    response = await fetchFn(LATEST_RELEASE_URL, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch {
    throw new Error('UPDATE_CHECK_NETWORK_ERROR');
  }

  let latestTag = extractTagFromReleaseUrl(response?.headers?.get?.('location') || '');
  if (!latestTag && response?.url) {
    latestTag = extractTagFromReleaseUrl(response.url);
  }
  if (!latestTag && response?.status === 405) {
    try {
      const getResp = await fetchFn(LATEST_RELEASE_URL, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': USER_AGENT },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      latestTag =
        extractTagFromReleaseUrl(getResp?.headers?.get?.('location') || '') ||
        extractTagFromReleaseUrl(getResp?.url || '');
    } catch {
      throw new Error('UPDATE_CHECK_NETWORK_ERROR');
    }
  }

  if (!latestTag) {
    if (response?.status === 404) {
      throw new Error('UPDATE_NO_RELEASE_FOUND');
    }
    throw new Error('UPDATE_RELEASE_PARSE_ERROR');
  }

  const parsedLatest = parseSemver(latestTag);
  if (!parsedLatest) {
    throw new Error('UPDATE_RELEASE_PARSE_ERROR');
  }

  const hasUpdate = compareSemver(parsedLatest.normalized, currentVersion) > 0;
  return {
    ok: true,
    currentVersion,
    latestVersion: parsedLatest.normalized,
    latestTag,
    hasUpdate,
    releaseUrl: `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/tag/${encodeURIComponent(latestTag)}`,
    installMethod,
  };
}

export function validateTarEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }
  let topDir = '';
  for (const rawEntry of entries) {
    const entry = String(rawEntry || '').replace(/\r$/, '');
    if (!entry) continue;
    if (entry.includes('\0') || entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) {
      throw new Error('UPDATE_ARCHIVE_UNSAFE_PATH');
    }
    const normalized = entry.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0 || parts.some((p) => p === '..')) {
      throw new Error('UPDATE_ARCHIVE_UNSAFE_PATH');
    }
    if (!topDir) {
      topDir = parts[0];
    } else if (parts[0] !== topDir) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
  }
  if (!topDir || topDir === '.' || topDir === '..') {
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }
  return topDir;
}

function copyTreeSafely(srcRoot, dstRoot, relDir = '') {
  const srcDir = relDir ? join(srcRoot, relDir) : srcRoot;
  const entries = readdirSync(srcDir);
  for (const name of entries) {
    if (name === '.git' || name === '.github') continue;
    const relPath = relDir ? join(relDir, name) : name;
    const srcPath = assertInsideDir(srcRoot, join(srcRoot, relPath));
    const dstPath = assertInsideDir(dstRoot, join(dstRoot, relPath));
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error('UPDATE_ARCHIVE_UNSAFE_SYMLINK');
    }
    if (st.isDirectory()) {
      mkdirSync(dstPath, { recursive: true });
      copyTreeSafely(srcRoot, dstRoot, relPath);
    } else if (st.isFile()) {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    }
  }
}

function updateViaGit(pluginRoot, targetTag, execFn, timeoutMs) {
  const opts = { cwd: pluginRoot, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', stdio: 'pipe' };
  const status = String(execFn('git', ['status', '--porcelain'], opts) || '').trim();
  if (status) {
    throw new Error('UPDATE_DIRTY_WORKTREE');
  }
  execFn('git', ['fetch', '--tags', 'origin'], opts);

  let currentBranch = '';
  try {
    currentBranch = String(execFn('git', ['symbolic-ref', '--short', 'HEAD'], opts) || '').trim();
  } catch {
    currentBranch = '';
  }

  if (currentBranch) {
    try {
      execFn('git', ['merge', '--ff-only', `refs/tags/${targetTag}`], opts);
      return;
    } catch {
      throw new Error('UPDATE_GIT_FF_FAILED');
    }
  }
  execFn('git', ['checkout', '--detach', `refs/tags/${targetTag}`], opts);
}

async function updateViaArchive(pluginRoot, targetTag, fetchFn, execFn, timeoutMs) {
  const archiveUrl = `${TAG_ARCHIVE_BASE_URL}${encodeURIComponent(targetTag)}.tar.gz`;
  let response;
  try {
    response = await fetchFn(archiveUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch {
    throw new Error('UPDATE_DOWNLOAD_FAILED');
  }
  if (!response?.ok) {
    throw new Error('UPDATE_DOWNLOAD_FAILED');
  }
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length === 0 || buf.length > MAX_ARCHIVE_BYTES) {
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }

  const workDir = mkdtempSync(join(tmpdir(), 'agy-switcher-update-'));
  try {
    const tarballPath = join(workDir, 'release.tar.gz');
    const extractDir = join(workDir, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(tarballPath, buf);

    const listOutput = String(
      execFn('tar', ['-tzf', tarballPath], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }) || ''
    );
    const entries = listOutput.split(/\r?\n/).filter(Boolean);
    const topDir = validateTarEntries(entries);

    execFn('tar', ['-xzf', tarballPath, '-C', extractDir], {
      timeout: timeoutMs,
      windowsHide: true,
      stdio: 'pipe',
    });

    const extractedRoot = assertInsideDir(extractDir, join(extractDir, topDir));
    const manifestPath = assertInsideDir(extractedRoot, join(extractedRoot, 'plugin.json'));
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const expectedVersion = parseSemver(targetTag)?.normalized || '';
    const extractedVersion = parseSemver(manifest?.version)?.normalized || '';
    if (manifest?.name !== EXPECTED_PLUGIN_NAME || !extractedVersion || extractedVersion !== expectedVersion) {
      throw new Error('UPDATE_MANIFEST_MISMATCH');
    }

    copyTreeSafely(extractedRoot, pluginRoot);
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort temp cleanup errors.
    }
  }
}

export async function applyPluginUpdate({
  pluginRoot,
  targetTag = '',
  fetchFn = globalThis.fetch,
  execFn = execFileSync,
  timeoutMs = 30_000,
} = {}) {
  const root = resolve(pluginRoot);
  const previousVersion = getCurrentPluginVersion(root);
  const installMethod = detectInstallMethod(root);

  try {
    accessSync(root, fsConstants.W_OK);
  } catch {
    throw new Error('UPDATE_DIR_NOT_WRITABLE');
  }

  let resolvedTag = typeof targetTag === 'string' ? targetTag.trim() : '';
  if (!resolvedTag) {
    const check = await checkForPluginUpdate({ pluginRoot: root, fetchFn, timeoutMs: Math.min(timeoutMs, 10_000) });
    if (!check.hasUpdate) {
      return {
        ok: true,
        alreadyLatest: true,
        previousVersion,
        updatedVersion: previousVersion,
        targetTag: check.latestTag,
        installMethod,
        restartRequired: false,
      };
    }
    resolvedTag = check.latestTag;
  }

  if (!RELEASE_TAG_RE.test(resolvedTag)) {
    throw new Error('UPDATE_INVALID_TAG');
  }

  if (installMethod === 'git') {
    updateViaGit(root, resolvedTag, execFn, timeoutMs);
  } else {
    await updateViaArchive(root, resolvedTag, fetchFn, execFn, timeoutMs);
  }

  const updatedVersion = getCurrentPluginVersion(root);
  return {
    ok: true,
    alreadyLatest: false,
    previousVersion,
    updatedVersion,
    targetTag: resolvedTag,
    installMethod,
    restartRequired: true,
  };
}
