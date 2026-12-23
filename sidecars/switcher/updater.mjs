import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { assertInsideDir } from './token-store.mjs';

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(gunzip);

export const REPO_OWNER = 'moon16u';
export const REPO_NAME = 'antigravity-account-switcher';
export const EXPECTED_PLUGIN_NAME = 'antigravity-account-switcher';
export const LATEST_RELEASE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
export const TAG_ARCHIVE_BASE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/`;
export const RELEASE_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
export const ALLOWED_ARCHIVE_HOSTS = Object.freeze(['github.com', 'codeload.github.com']);
export const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_ARCHIVE_REDIRECTS = 3;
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
    if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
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

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readTarString(buf, start, end) {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function parseTarOctal(buf, start, end) {
  const raw = buf.subarray(start, end).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(header) {
  const stored = parseTarOctal(header, 148, 156);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  return unsignedSum === stored;
}

function parsePaxHeader(buf) {
  const fields = Object.create(null);
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx <= offset) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isInteger(recordLen) || recordLen <= 0 || offset + recordLen > buf.length) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    const recordEnd = offset + recordLen;
    const contentEnd = buf[recordEnd - 1] === 0x0a ? recordEnd - 1 : recordEnd;
    const eqIdx = buf.indexOf(0x3d, spaceIdx + 1);
    if (eqIdx > spaceIdx + 1 && eqIdx < contentEnd) {
      const key = buf.subarray(spaceIdx + 1, eqIdx).toString('utf8');
      const val = buf.subarray(eqIdx + 1, contentEnd).toString('utf8');
      if (key === 'path' || key === 'size') {
        fields[key] = val;
      }
    }
    offset = recordEnd;
  }
  return fields;
}

export function parseTarArchive(tarBuffer) {
  if (!Buffer.isBuffer(tarBuffer) || tarBuffer.length < 512 || tarBuffer.length % 512 !== 0) {
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }

  const rawEntries = [];
  let paxNext = null;
  let offset = 0;
  let totalDataBytes = 0;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;
    if (isZeroBlock(header)) {
      break;
    }
    if (!verifyTarChecksum(header)) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }

    const typeflag = String.fromCharCode(header[156]);
    if (typeflag === '1' || typeflag === '2') {
      throw new Error('UPDATE_ARCHIVE_UNSAFE_SYMLINK');
    }
    if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '5' && typeflag !== 'x' && typeflag !== 'g') {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }

    let size = parseTarOctal(header, 124, 136);
    if (paxNext && Object.hasOwn(paxNext, 'size') && typeflag !== 'x' && typeflag !== 'g') {
      if (!/^\d+$/.test(paxNext.size)) {
        throw new Error('UPDATE_ARCHIVE_INVALID');
      }
      size = Number.parseInt(paxNext.size, 10);
    }
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tarBuffer.length) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }

    const dataStart = offset;
    const dataEnd = offset + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tarBuffer.length) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    offset += paddedSize;

    if (typeflag === 'x') {
      paxNext = parsePaxHeader(tarBuffer.subarray(dataStart, dataEnd));
      continue;
    }
    if (typeflag === 'g') {
      // Global PAX headers (e.g., GitHub commit comment) do not create filesystem entries.
      continue;
    }

    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 500);
    const fullPath = paxNext && Object.hasOwn(paxNext, 'path') ? paxNext.path : prefix ? `${prefix}/${name}` : name;
    paxNext = null;

    if (rawEntries.length >= MAX_ARCHIVE_ENTRIES) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    totalDataBytes += size;
    if (totalDataBytes > MAX_EXTRACTED_BYTES) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }

    rawEntries.push({
      path: fullPath,
      type: typeflag === '5' ? 'directory' : 'file',
      content: typeflag === '5' ? null : Buffer.from(tarBuffer.subarray(dataStart, dataEnd)),
    });
  }

  const topDir = validateTarEntries(rawEntries.map((entry) => entry.path));
  const files = new Map();
  for (const entry of rawEntries) {
    const normalized = entry.path.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    const relParts = parts.slice(1);
    if (entry.type === 'directory') continue;
    if (relParts.length === 0) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    const topSegment = relParts[0].toLowerCase();
    if (topSegment === '.git' || topSegment === '.github') continue;
    files.set(relParts.join('/'), entry.content);
  }
  return { topDir, files };
}

function assertAllowedArchiveUrl(urlText) {
  let parsed;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new Error('UPDATE_DOWNLOAD_FAILED');
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_ARCHIVE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new Error('UPDATE_DOWNLOAD_FAILED');
  }
  return parsed.toString();
}

async function readResponseWithSizeLimit(response, maxBytes, abortController) {
  const rawLength = response?.headers?.get?.('content-length');
  if (rawLength && /^\d+$/.test(rawLength.trim()) && Number.parseInt(rawLength.trim(), 10) > maxBytes) {
    try {
      await response.body?.cancel?.();
    } catch {
      // Ignore cancel errors.
    }
    abortController?.abort();
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += chunk.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          abortController?.abort();
          throw new Error('UPDATE_ARCHIVE_INVALID');
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore releaseLock errors.
      }
    }
    if (total === 0) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    return Buffer.concat(chunks, total);
  }

  if (typeof response?.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) {
      throw new Error('UPDATE_ARCHIVE_INVALID');
    }
    return buf;
  }

  throw new Error('UPDATE_DOWNLOAD_FAILED');
}

async function downloadArchiveSafely(initialUrl, fetchFn, timeoutMs, maxBytes = MAX_ARCHIVE_BYTES) {
  let currentUrl = assertAllowedArchiveUrl(initialUrl);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (controller && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
  }

  try {
    for (let hop = 0; hop <= MAX_ARCHIVE_REDIRECTS; hop += 1) {
      let response;
      try {
        response = await fetchFn(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { 'User-Agent': USER_AGENT },
          signal: controller?.signal,
        });
      } catch {
        throw new Error('UPDATE_DOWNLOAD_FAILED');
      }

      const status = Number(response?.status || 0);
      if (status >= 300 && status < 400) {
        const location = response?.headers?.get?.('location') || '';
        if (!location || hop >= MAX_ARCHIVE_REDIRECTS) {
          throw new Error('UPDATE_DOWNLOAD_FAILED');
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new Error('UPDATE_DOWNLOAD_FAILED');
        }
        currentUrl = assertAllowedArchiveUrl(nextUrl);
        continue;
      }

      if (!response?.ok) {
        throw new Error('UPDATE_DOWNLOAD_FAILED');
      }
      return await readResponseWithSizeLimit(response, maxBytes, controller);
    }
    throw new Error('UPDATE_DOWNLOAD_FAILED');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeFileAtomically(pluginRoot, relPath, content) {
  const parts = relPath.split('/').filter(Boolean);
  let cur = pluginRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = assertInsideDir(pluginRoot, join(cur, parts[i]));
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error('UPDATE_ARCHIVE_UNSAFE_SYMLINK');
      }
      if (!st.isDirectory()) {
        throw new Error('UPDATE_ARCHIVE_UNSAFE_PATH');
      }
    } else {
      mkdirSync(cur);
    }
  }

  const dstPath = assertInsideDir(pluginRoot, join(cur, parts[parts.length - 1]));
  if (existsSync(dstPath)) {
    const st = lstatSync(dstPath);
    if (st.isSymbolicLink()) {
      throw new Error('UPDATE_ARCHIVE_UNSAFE_SYMLINK');
    }
    if (!st.isFile()) {
      throw new Error('UPDATE_ARCHIVE_UNSAFE_PATH');
    }
  }

  const tmpPath = assertInsideDir(
    pluginRoot,
    join(dirname(dstPath), `.${basename(dstPath)}.tmp-${process.pid}-${randomUUID()}`)
  );
  try {
    writeFileSync(tmpPath, content);
    renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore best-effort temp cleanup error.
    }
    throw err;
  }
}

async function updateViaGit(pluginRoot, targetTag, execFn, timeoutMs) {
  const opts = { cwd: pluginRoot, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', stdio: 'pipe' };
  const useAsyncExec = execFn === undefined || execFn === execFileSync;
  const runGit = async (args) => {
    if (useAsyncExec) {
      const result = await execFileAsync('git', args, opts);
      return String(result?.stdout ?? '');
    }
    return String((await execFn('git', args, opts)) ?? '');
  };
  let status;
  try {
    status = (await runGit(['status', '--porcelain'])).trim();
  } catch {
    throw new Error('UPDATE_GIT_STATUS_FAILED');
  }
  if (status) {
    throw new Error('UPDATE_DIRTY_WORKTREE');
  }
  try {
    await runGit(['fetch', '--tags', 'origin']);
  } catch {
    throw new Error('UPDATE_GIT_FETCH_FAILED');
  }

  let currentBranch = '';
  try {
    currentBranch = (await runGit(['symbolic-ref', '--short', 'HEAD'])).trim();
  } catch {
    currentBranch = '';
  }

  if (currentBranch) {
    try {
      await runGit(['merge', '--ff-only', `refs/tags/${targetTag}`]);
      return;
    } catch {
      throw new Error('UPDATE_GIT_FF_FAILED');
    }
  }
  try {
    await runGit(['checkout', '--detach', `refs/tags/${targetTag}`]);
  } catch {
    throw new Error('UPDATE_GIT_CHECKOUT_FAILED');
  }
}

async function updateViaArchive(pluginRoot, targetTag, fetchFn, timeoutMs, maxArchiveBytes = MAX_ARCHIVE_BYTES) {
  const archiveUrl = `${TAG_ARCHIVE_BASE_URL}${encodeURIComponent(targetTag)}.tar.gz`;
  const gzipBuf = await downloadArchiveSafely(archiveUrl, fetchFn, timeoutMs, maxArchiveBytes);

  let tarBuf;
  try {
    tarBuf = await gunzipAsync(gzipBuf, { maxOutputLength: MAX_EXTRACTED_BYTES });
  } catch {
    throw new Error('UPDATE_ARCHIVE_INVALID');
  }

  const { files } = parseTarArchive(tarBuf);
  const manifestBuf = files.get('plugin.json');
  if (!manifestBuf) {
    throw new Error('UPDATE_MANIFEST_MISMATCH');
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw new Error('UPDATE_MANIFEST_MISMATCH');
  }

  const expectedVersion = parseSemver(targetTag)?.normalized || '';
  const extractedVersion = parseSemver(manifest?.version)?.normalized || '';
  if (manifest?.name !== EXPECTED_PLUGIN_NAME || !extractedVersion || extractedVersion !== expectedVersion) {
    throw new Error('UPDATE_MANIFEST_MISMATCH');
  }

  // Write all other files first and plugin.json last so a partial write never falsely bumps the version.
  for (const [relPath, content] of files.entries()) {
    if (relPath === 'plugin.json') continue;
    writeFileAtomically(pluginRoot, relPath, content);
  }
  writeFileAtomically(pluginRoot, 'plugin.json', manifestBuf);
}

export async function applyPluginUpdate({
  pluginRoot,
  targetTag = '',
  fetchFn = globalThis.fetch,
  execFn = execFileSync,
  timeoutMs = 30_000,
  maxArchiveBytes = MAX_ARCHIVE_BYTES,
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

  if (compareSemver(resolvedTag, previousVersion) <= 0) {
    return {
      ok: true,
      alreadyLatest: true,
      previousVersion,
      updatedVersion: previousVersion,
      targetTag: resolvedTag,
      installMethod,
      restartRequired: false,
    };
  }

  if (installMethod === 'git') {
    await updateViaGit(root, resolvedTag, execFn, timeoutMs);
  } else {
    if (typeof fetchFn !== 'function') {
      throw new Error('UPDATE_FETCH_UNAVAILABLE');
    }
    await updateViaArchive(root, resolvedTag, fetchFn, timeoutMs, maxArchiveBytes);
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
