/**
 * Launch (or attach to) a headless Chrome for the engine.
 *
 * The UA must match the real browser version with "Headless" removed, and
 * AutomationControlled must be off: BigBasket 403s otherwise (see
 * docs/diagnosis/2026-11-16-api-platforms-failing.md).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { headedEnv } from './display.js';
import { holdUserAgent } from './ua-guard.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Chrome's RESULT_CODE_PROFILE_IN_USE. */
const PROFILE_IN_USE = 21;

/**
 * Is `pid` a live Chrome? Pids are small and get reused inside a restarted
 * container, so on Linux also check the process name.
 */
function chromeAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return false;
  }
  try {
    return /chrom/i.test(readFileSync(`/proc/${pid}/comm`, 'utf8'));
  } catch {
    return true; // no /proc (macOS): trust the pid check
  }
}

/**
 * Remove a stale profile lock so Chrome can start.
 *
 * Chrome writes `SingletonLock -> <hostname>-<pid>`. It only breaks the lock
 * itself when the hostname matches and the pid is dead. A Docker container
 * gets a new hostname each time it is recreated, so the lock left by the old
 * container makes every launch exit with code 21 (profile in use).
 *
 * The lock is kept when it belongs to a live process on this host (a real
 * Chrome is using the profile). It is removed when that pid is dead, or when
 * it names another host: the data dir belongs to this one service, so a
 * foreign-host lock can only be left over from an earlier container.
 *
 * @param {string} profileDir
 * @param {{ hostname?: string, isAlive?: (pid: number) => boolean }} [deps]
 * @returns {{ cleared: boolean, owner: string | null }}
 */
export function clearStaleProfileLock(profileDir, { hostname = osHostname(), isAlive = chromeAlive } = {}) {
  let owner;
  try {
    owner = readlinkSync(join(profileDir, 'SingletonLock'));
  } catch {
    return { cleared: false, owner: null };
  }
  const cut = owner.lastIndexOf('-');
  const host = cut > 0 ? owner.slice(0, cut) : owner;
  const pid = Number(cut > 0 ? owner.slice(cut + 1) : NaN);
  if (host === hostname && Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
    return { cleared: false, owner };
  }
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    rmSync(join(profileDir, f), { force: true });
  }
  return { cleared: true, owner };
}

/** Below this, /dev/shm is too small for Chrome (Docker's default is 64 MB). */
export const MIN_SHM_BYTES = 512 * 1024 * 1024;

/** Size of /dev/shm in bytes, or null when there is none (macOS, Windows) or it can't be read. */
export function devShmBytes(path = '/dev/shm') {
  try {
    const st = statfsSync(path);
    return st.blocks * st.bsize;
  } catch {
    return null;
  }
}

/**
 * @param {{ port: number, profileDir: string, headless?: boolean, userAgent?: string, shmBytes?: number|null }} opts
 *   shmBytes: size of /dev/shm (default: measured; null = none)
 * @returns {string[]}
 */
export function chromeArgs({ port, profileDir, headless = true, userAgent, shmBytes = devShmBytes() } = {}) {
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    // Only for a missing or small /dev/shm: the flag moves Chrome's shared
    // memory to /tmp, which is disk inside the container, so it fills the disk
    // instead of RAM. The image runs with --shm-size=1g, so there it is left out.
    ...(shmBytes == null || !(shmBytes >= MIN_SHM_BYTES) ? ['--disable-dev-shm-usage'] : []),
    '--disable-features=Translate,MediaRouter',
    // One warm tab per site runs in parallel; background tabs must not be throttled.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-size=1366,900',
    // The profile cache grew to ~300 MB; API calls don't need a big cache.
    '--disk-cache-size=52428800',
    '--lang=en-IN',
  ];
  if (headless) args.unshift('--headless=new');
  if (userAgent) args.push(`--user-agent=${userAgent}`);
  // Chrome's sandbox needs user namespaces, which Docker blocks by default, and
  // it refuses to run as root. The image sets BASKET_CHROME_NO_SANDBOX=1 so the
  // container (non-root user, no extra capabilities) is the isolation boundary.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot || process.env.BASKET_CHROME_NO_SANDBOX === '1') args.push('--no-sandbox');
  return args;
}

/**
 * The real UA from /json/version with HeadlessChrome replaced by Chrome.
 * @param {{ 'User-Agent': string, Browser?: string }} versionJson
 */
export function matchedUserAgent(versionJson) {
  return String(versionJson['User-Agent'] || '').replace(/HeadlessChrome\//g, 'Chrome/');
}

function resolveChromePath(chromePath) {
  const candidates = [chromePath, process.env.CHROME_PATH, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean);
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const c of candidates) {
    if (isAbsolute(c) || c.includes('/')) {
      if (existsSync(c)) return c;
      continue;
    }
    for (const d of dirs) {
      const p = join(d, c);
      if (existsSync(p)) return p;
    }
  }
  throw new Error(`Chrome not found (tried ${candidates.join(', ')}); set CHROME_PATH`);
}

async function readVersion(endpoint, timeoutMs, proc) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode != null) throw new Error(`Chrome exited early (code ${proc.exitCode})`);
    try {
      const res = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return await res.json();
    } catch (e) {
      lastErr = e;
    }
    await sleep(250);
  }
  throw new Error(`Chrome DevTools not reachable at ${endpoint} after ${timeoutMs} ms${lastErr ? `: ${lastErr.message}` : ''}`);
}

/**
 * Turn off Chrome's password manager in the profile, so a password typed into
 * a site's sign-in page (Amazon) is never kept in `Login Data`. Written to the
 * profile's Preferences before launch (Chrome reads it at start; it isn't
 * running yet, so there's no race). Other preferences are kept.
 */
export function disablePasswordSaving(profileDir) {
  const file = join(profileDir, 'Default', 'Preferences');
  let prefs = {};
  try {
    prefs = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    /* first launch, or unreadable: start from empty */
  }
  if (prefs.credentials_enable_service === false && prefs.profile?.password_manager_enabled === false) return;
  prefs.credentials_enable_service = false;
  prefs.profile = { ...(prefs.profile ?? {}), password_manager_enabled: false };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(prefs));
}

/**
 * Keep every tab of this browser on the real-Chrome user-agent for the browser's whole life (ua-guard.js:
 * a per-tab override dies with the connection that set it, and a "HeadlessChrome" tab is walled by BigBasket).
 * Never fatal: without it the per-tab override in the pool still protects the app's own tabs.
 */
async function startGuard(endpoint, userAgent) {
  try {
    return await holdUserAgent({ endpoint, userAgent, log: (m) => console.warn(m) });
  } catch (e) {
    console.warn(`ua-guard: not started (${e.message}); only the app's own tabs are covered`);
    return null;
  }
}

/**
 * @param {{ port?: number, profileDir: string, headless?: boolean, chromePath?: string }} opts
 * @returns {Promise<{ endpoint: string, userAgent: string, close(): Promise<void>, process: import('node:child_process').ChildProcess | null }>}
 */
export async function launchChrome({ port = 9333, profileDir, headless = true, chromePath } = {}) {
  if (process.env.CDP_ENDPOINT) {
    const endpoint = process.env.CDP_ENDPOINT.replace(/\/+$/, '');
    const version = await readVersion(endpoint, 15000, null);
    const userAgent = matchedUserAgent(version);
    const guard = await startGuard(endpoint, userAgent);
    return { endpoint, userAgent, process: null, close: async () => guard?.stop() };
  }
  if (!profileDir) throw new Error('launchChrome: profileDir is required');
  mkdirSync(profileDir, { recursive: true });
  const lock = clearStaleProfileLock(profileDir);
  disablePasswordSaving(profileDir);
  const bin = resolveChromePath(chromePath);
  // A headed Chrome (BigBasket after repeated bot walls) needs a screen: on a
  // Linux server that is a virtual one (src/engine/display.js).
  const env = headless ? process.env : await headedEnv();
  const proc = spawn(bin, [...chromeArgs({ port, profileDir, headless }), 'about:blank'], {
    stdio: 'ignore',
    detached: false,
    env,
  });
  const spawnErr = new Promise((_, reject) => proc.once('error', reject));
  const endpoint = `http://127.0.0.1:${port}`;
  let version;
  try {
    version = await Promise.race([readVersion(endpoint, 15000, proc), spawnErr]);
  } catch (e) {
    proc.kill('SIGKILL');
    if (proc.exitCode === PROFILE_IN_USE) {
      const who = lock.owner && !lock.cleared ? ` by ${lock.owner}` : '';
      throw new Error(`Chrome exited early (code 21): profile ${profileDir} is in use${who}; stop the other Chrome or remove its SingletonLock`);
    }
    throw e;
  }
  const exited = new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
  const userAgent = matchedUserAgent(version);
  const guard = await startGuard(endpoint, userAgent);
  async function close() {
    guard?.stop();
    if (proc.exitCode != null || proc.signalCode) return;
    proc.kill('SIGTERM');
    const done = await Promise.race([exited.then(() => true), sleep(5000).then(() => false)]);
    if (!done) {
      proc.kill('SIGKILL');
      await Promise.race([exited, sleep(2000)]);
    }
  }
  return { endpoint, userAgent, process: proc, close };
}
