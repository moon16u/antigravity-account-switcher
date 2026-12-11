import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { detectRuntime, resolveWindowsDirs } from './platform.mjs';
import { DEFAULT_GUARD_SETTINGS, normalizeGuardSettings } from './quota-guard.mjs';

const execFileAsync = promisify(execFile);
const clampInt = (v, fallback = 0) => Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : fallback;

export function parseTasklistMemoryCsv(rawTextOrBuf, { imageNames = ['antigravity.exe'] } = {}) {
  const text = Buffer.isBuffer(rawTextOrBuf) ? rawTextOrBuf.toString('utf8') : String(rawTextOrBuf || '');
  const wanted = new Set(imageNames.map((s) => String(s).toLowerCase()));
  const pids = [], byImageKb = Object.create(null), seen = new Set();
  let totalKb = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = []; let cur = '', quote = false;
    for (let i = 0; i < line.length; i++) { const c = line[i]; if (c === '"') { if (quote && line[i + 1] === '"') { cur += '"'; i++; } else quote = !quote; } else if (c === ',' && !quote) { fields.push(cur); cur = ''; } else cur += c; }
    fields.push(cur);
    const image = (fields[0] || '').trim().toLowerCase();
    const pid = Number(fields[1]);
    if (!wanted.has(image) || !Number.isSafeInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid); pids.push(pid);
    const kb = Number((fields[4] || '').replace(/[^\d]/g, '')) || 0;
    totalKb += kb; byImageKb[image] = (byImageKb[image] || 0) + kb;
  }
  return { totalKb, byImageKb, pids };
}

export function scanLinuxProcMemory({ procRoot = '/proc', uid = typeof process.getuid === 'function' ? process.getuid() : -1, includeDesktop = false } = {}) {
  const processes = new Map(), children = new Map(), serverRoots = [], desktopRoots = [], appExtras = [];
  let names = []; try { names = readdirSync(procRoot); } catch { return { appKb: 0, serverKb: 0, totalKb: 0, processCount: 0 }; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name), dir = join(procRoot, name);
    try {
      if (uid >= 0 && statSync(dir).uid !== uid) continue;
      const stat = readFileSync(join(dir, 'stat'), 'utf8');
      const end = stat.lastIndexOf(')'); if (end < 0) continue;
      const cols = stat.slice(end + 2).trim().split(/\s+/);
      const ppid = Number(cols[1]);
      const argv = readFileSync(join(dir, 'cmdline')).toString('utf8').split('\0');
      const argv0 = argv[0] || '', cmd = argv.join(' ');
      let rss = 0;
      try { const status = readFileSync(join(dir, 'status'), 'utf8'); const m = /^VmRSS:\s*(\d+)\s*kB/mi.exec(status); if (m) rss = Number(m[1]); } catch {}
      if (!rss) { try { rss = Number(readFileSync(join(dir, 'statm'), 'utf8').trim().split(/\s+/)[1]) * 4 || 0; } catch {} }
      processes.set(pid, { pid, ppid, argv0, cmd, rss });
      if (!children.has(ppid)) children.set(ppid, []); children.get(ppid).push(pid);
      if ((argv0.includes('/.antigravity-server/bin/') || argv0.includes('/resources/bin/')) && basename(argv0) === 'language_server') serverRoots.push(pid);
      const base = basename(argv0).toLowerCase(); if (base === 'antigravity' || base === 'antigravity.bin') desktopRoots.push(pid);
      if (cmd.includes('sidecar_sdk/register_loader.js') || cmd.includes('/.gemini/antigravity/sidecar_data/')) appExtras.push(pid);
    } catch {}
  }
  const walk = (roots, excluded = new Set()) => { const out = new Set(), queue = [...roots]; while (queue.length) { const pid = queue.shift(); if (out.has(pid) || excluded.has(pid) || !processes.has(pid)) continue; out.add(pid); queue.push(...(children.get(pid) || [])); } return out; };
  const serverPids = walk([...serverRoots, ...appExtras]);
  const appPids = includeDesktop ? walk(desktopRoots, serverPids) : new Set();
  let appKb = 0, serverKb = 0;
  for (const pid of appPids) appKb += processes.get(pid)?.rss || 0;
  for (const pid of serverPids) serverKb += processes.get(pid)?.rss || 0;
  return { appKb, serverKb, totalKb: appKb + serverKb, processCount: appPids.size + serverPids.size };
}

export function isDarwinLanguageServerCommand(args) {
  const path = /^(\/.*?\/language_server)(?=\s|$)/.exec(args.trimStart())?.[1];
  // ps leaves spaces in paths unquoted. An option or another absolute path starts the arguments.
  if (!path || /\s+(?:[/-]|\S+=\/)/.test(path)) return false;
  return path.endsWith('/Antigravity.app/Contents/Resources/bin/language_server') ||
    path.includes('/.antigravity-server/bin/');
}

export function parseDarwinPsMemory(psOutput) {
  const procs = new Map(), children = new Map(), sr = [], ar = [];
  for (const line of String(psOutput || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (!m) continue;
    const pid = Number(m[1]), ppid = Number(m[2]), rss = Number(m[3]), args = m[4];
    procs.set(pid, { ppid, rss }); if (!children.has(ppid)) children.set(ppid, []); children.get(ppid).push(pid);
    if (isDarwinLanguageServerCommand(args)) sr.push(pid);
    if (/^\S*\/Antigravity\.app\/Contents\//.test(args)) ar.push(pid);
  }
  const walk = (roots, excluded = new Set()) => { const set = new Set(), q = [...roots]; while (q.length) { const p = q.shift(); if (set.has(p) || excluded.has(p) || !procs.has(p)) continue; set.add(p); q.push(...(children.get(p) || [])); } return set; };
  const serverPids = walk(sr), appPids = walk(ar, serverPids);
  const sum = (set) => [...set].reduce((n, p) => n + (procs.get(p)?.rss || 0), 0);
  const appKb = sum(appPids), serverKb = sum(serverPids);
  return { appKb, serverKb, totalKb: appKb + serverKb, processCount: appPids.size + serverPids.size };
}

export async function measureAntigravityMemory(env = process.env, { runtime = detectRuntime(env), execFileAsyncFn = null, procRoot = '/proc', uid } = {}) {
  const run = execFileAsyncFn || execFileAsync; let appKb = 0, serverKb = 0, processCount = 0;
  const call = async (exe, args) => run(exe, args, { timeout: 2500, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  if (runtime === 'linux') ({ appKb, serverKb, processCount } = scanLinuxProcMemory({ procRoot, uid, includeDesktop: true }));
  else if (runtime === 'darwin') { try { const r = await call('/bin/ps', ['-ww', '-axo', 'pid=,ppid=,rss=,args=']); const o = parseDarwinPsMemory(r.stdout ?? r); ({ appKb, serverKb, processCount } = o); } catch {} }
  else if (runtime === 'win32' || runtime === 'wsl') {
    const dirs = resolveWindowsDirs(env, runtime, { allowCmdFallback: false }); const sys32 = dirs.system32 || dirs.system32Wsl;
    const exe = runtime === 'win32' ? join(sys32 || 'C:\\Windows\\System32', 'tasklist.exe') : `${sys32}/tasklist.exe`;
    try {
      if (runtime === 'win32' || execFileAsyncFn || existsSync(exe)) {
        const r = await call(exe, ['/FO', 'CSV', '/NH']);
        const windows = parseTasklistMemoryCsv(r.stdout ?? r, { imageNames: ['antigravity.exe', 'language_server.exe'] });
        appKb = windows.byImageKb['antigravity.exe'] || 0;
        serverKb = windows.byImageKb['language_server.exe'] || 0;
        processCount = windows.pids.length;
      }
    } catch {}
    if (runtime === 'wsl') {
      const linux = scanLinuxProcMemory({ procRoot, uid });
      serverKb += linux.serverKb;
      processCount += linux.processCount;
    }
  }
  return { runtime, totalMb: Math.round((appKb + serverKb) / 1024), appMb: Math.round(appKb / 1024), serverMb: Math.round(serverKb / 1024), processCount };
}

export function shouldForceFullRestartForMemory(sample, settings = DEFAULT_GUARD_SETTINGS) {
  const cfg = normalizeGuardSettings(settings, DEFAULT_GUARD_SETTINGS);
  const totalMb = Number.isFinite(Number(sample?.totalMb)) ? Math.max(0, Math.round(Number(sample.totalMb))) : 0;
  return Boolean(cfg.inPlaceSwitchEnabled && totalMb > 0 && totalMb >= cfg.memoryMaxMb);
}

export function createMemoryMonitor({ env = process.env, ttlMs = 30_000, measureFn, nowFn = Date.now } = {}) {
  const measure = typeof measureFn === 'function' ? measureFn : (runtimeEnv) => measureAntigravityMemory(runtimeEnv);
  let cached = null;
  let inFlight = null;
  let epoch = 0;
  return {
    async sample({ forceRefresh = false, maxAgeMs = ttlMs } = {}) {
      if (!forceRefresh && cached && nowFn() - cached.fetchedAtMs < maxAgeMs) return cached;
      const startedEpoch = epoch;
      if (!inFlight) {
        const flightEpoch = epoch;
        const promise = Promise.resolve().then(() => measure(env)).then((sample) => {
          const result = {
            runtime: typeof sample?.runtime === 'string' ? sample.runtime : '',
            totalMb: clampInt(sample?.totalMb),
            appMb: clampInt(sample?.appMb),
            serverMb: clampInt(sample?.serverMb),
            processCount: clampInt(sample?.processCount),
            fetchedAtMs: nowFn(),
          };
          if (epoch === flightEpoch) cached = result;
          return result;
        }).finally(() => {
          if (inFlight === promise) inFlight = null;
        });
        inFlight = promise;
      }
      const result = await inFlight;
      if (epoch !== startedEpoch && cached) return cached;
      return result;
    },
    invalidate() {
      epoch += 1;
      cached = null;
      inFlight = null;
    },
  };
}
