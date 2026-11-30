/**
 * Catalogue sweep: fills in prices for catalogue products nobody has asked
 * for yet, a few at a time, at random moments.
 *
 *   00:00  3 products   00:09  2 products   00:23  4 products   00:38  2 ...
 *
 * Each firing queues one small job (trigger "sweep") of 2–4 products on the
 * shared JobQueue, then waits a random 5–20 minutes. Random sizes and gaps
 * keep the traffic from looking like a burst, and a site's own request budget
 * (src/limits.js) still paces every query inside the job.
 *
 * Which products: those with no saved price on some sweep site first (fewest
 * sites covered, then oldest), shuffled within a tier so every run is a
 * different set. A product is swept at most once per day (fire-once keys in
 * the store), so one a site never stocks is not retried every few minutes.
 * When nothing is missing, products whose newest price is older than
 * `staleHours` are refreshed instead. A run never starts while another job is
 * running or queued: it waits a minute or two and looks again.
 *
 * Keeping it light (user choice 2026-11-30: "all day, but lighter"). Measured
 * that day: a job every ~14 min, ~18 h a day (321 in 89 h); one run (job 777)
 * took 4–6 of 8 cores for ~50 s, then 2–3, and 2.6 GB, across up to three
 * Chromes (the shared one, BigBasket's own, headed under Xvfb, and Instamart's
 * second account), and Instamart answered 429 132 times, set off by the second
 * account searching right after the main one. So, all configurable:
 *   - `windows`: "HH:MM-HH:MM" ranges in config.timezone (a range may wrap
 *     midnight); [] = any time (the default). Outside them the timer is set
 *     for the next opening plus 0–10 minutes; nothing polls;
 *   - at most `maxRunsPerDay` sweep jobs a day, counted from the jobs table so
 *     a restart doesn't reset it; at the cap it waits for the next day;
 *   - none while the 1-minute load per core is above `busyLoad` (retry in
 *     5–10 min) or the data disk has less than `minFreeGB` free (retry in
 *     15 min; a full disk crashed the service twice at the end of a sweep);
 *   - a sweep job searches `parallelSites` sites at a time and only the main
 *     account (`extraAccounts`: sweepRunOptions(), used by the service), and
 *     with `headedSites: false` leaves out sites whose Chrome runs headed.
 * "Run a sweep now" (runOnce({ force: true })) ignores the hours, the daily
 * cap, the load and the queue, never the disk or a paused site.
 *
 * Pausing a site that restricts the sweep (user ask 2026-11-30: "uncheck it
 * from the retry list to avoid further issues"). After a block the limiter
 * rests Instamart for 10 minutes (src/limits.js) while a sweep came every ~14,
 * so the next sweep hit the 429 again, and every product it lacked there was
 * picked again as "missing". Now, when one of the sweep's own jobs ends (the
 * queue's 'done' event), a site that failed with kind 'blocked' (a 429, a bot
 * wall, or the limiter's "resting until …") is left out of the sweep for
 * `pauseHours`, doubled each time it happens again, up to `maxPauseHours`
 * (2, 4, 8, 16, 24 h by default). A sweep job that searched it without a block
 * resets the count. While paused, sweep jobs don't search it and
 * pickSweepItems doesn't count it; with every sweep site paused, a run waits
 * for the first pause to end. Manual and scheduled runs, the offer check and
 * the limiter's own rest are unchanged. The state is the store's meta key
 * 'sweep_paused' ({ site: { until, strikes, reason, at } }), so a restart
 * keeps it; an ended pause no longer holds the site back but keeps its count
 * until a clean search (that is what doubles the next one). Sweep jobs also
 * take a block as final inside the job (sweepRunOptions: retryBlocked: false).
 *
 * The host probes (load, free disk, headed sites) are injected; their
 * defaults say "unknown", which never holds a run back, so tests never see
 * the real machine. The service passes hostLoadPerCore() and diskFreeBytes().
 *
 * Config (config.json "sweep", defaults in src/config.js):
 *   { enabled, sites: [] (= config.sites), minItems, maxItems,
 *     minGapMinutes, maxGapMinutes, staleHours, windows, maxRunsPerDay,
 *     busyLoad, minFreeGB, extraAccounts, headedSites, parallelSites,
 *     autoPause, pauseHours, maxPauseHours }
 */
import { statfsSync } from 'node:fs';
import { cpus as osCpus, loadavg as osLoadavg } from 'node:os';

import { PRODUCTS } from './catalog.js';
import { wallClock, instantOf } from './scheduler.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;
const BUSY_RETRY = [1, 3]; // minutes to wait when the queue is busy
const LOAD_RETRY = [5, 10]; // minutes to wait when the PC is busy
const DISK_RETRY = 15; // minutes to wait when the disk is low
const OPEN_JITTER = 10; // a run starts up to this many minutes after a window opens (or a pause ends)
const JOBS_LOOKED_AT = 300; // newest jobs read to count today's sweep runs
const TRACKED_JOBS = 50; // the sweep's own jobs remembered until they finish
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Store meta key of the paused sites: JSON { site: { until, strikes, reason, at } }. */
export const PAUSE_KEY = 'sweep_paused';

const randInt = (random, lo, hi) => lo + Math.floor(random() * (hi - lo + 1));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] ?? 'th'}`;
const hoursText = (h) => (h < 1 ? `${Math.round(h * 60)} min` : `${Number(h.toFixed(2))} h`);

function shuffle(arr, random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** "23:00-07:00" -> { start, end, from, to (minutes of the day), text }, or null. Start = end is not a range. */
export function parseWindow(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  if (from === to) return null;
  const start = `${m[1]}:${m[2]}`;
  const end = `${m[3]}:${m[4]}`;
  return { start, end, from, to, text: `${start}-${end}` };
}

const parsed = (windows) => (windows ?? []).map((w) => (typeof w === 'string' ? parseWindow(w) : w)).filter(Boolean);
// A range that wraps midnight (23:00-07:00) is "from start to midnight, and midnight to end".
const covers = (w, minute) => (w.from < w.to ? minute >= w.from && minute < w.to : minute >= w.from || minute < w.to);

/** Wall-clock minutes since midnight of `date` in `tz`. */
function minuteOfDay(date, tz) {
  const local = new Date(date.getTime() + wallClock(date, tz).offset);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
}

/** "HH:MM" of the instant `ms` in `tz`. */
function clockText(ms, tz) {
  return new Date(ms + wallClock(new Date(ms), tz).offset).toISOString().slice(11, 16);
}

/** "21:40" on the day of `from`, "Tue 09:40" on another day (a pause can last days), in `tz`. */
function whenText(ms, tz, from) {
  const wc = wallClock(new Date(ms), tz);
  if (wc.day === wallClock(new Date(from), tz).day) return clockText(ms, tz);
  return `${WEEKDAYS[new Date(Date.UTC(wc.y, wc.mo - 1, wc.d)).getUTCDay()]} ${clockText(ms, tz)}`;
}

/** The wall clock of local noon `k` days after the day of `date` (noon: safe across a DST change). */
function dayClock(date, tz, k) {
  const wc = wallClock(date, tz);
  return k === 0 ? wc : wallClock(new Date(Date.UTC(wc.y, wc.mo - 1, wc.d + k, 12) - wc.offset), tz);
}

/** Is `date` inside one of the sweep windows (in `tz`)? No windows = any time. */
export function inSweepHours(date, windows, tz = 'UTC') {
  const list = parsed(windows);
  if (!list.length) return true;
  const minute = minuteOfDay(date, tz);
  return list.some((w) => covers(w, minute));
}

/** The next instant (ms) after `date` at which a window opens, or null when there are none. */
export function nextOpening(date, windows, tz = 'UTC') {
  const t = date.getTime();
  let best = null;
  for (let k = 0; k <= 2; k++) {
    const wc = dayClock(date, tz, k);
    for (const w of parsed(windows)) {
      const at = instantOf(wc, w.start);
      if (at > t && (best == null || at < best)) best = at;
    }
  }
  return best;
}

/**
 * The first instant (ms) of the next local day that is inside a window: its
 * midnight when a range wraps midnight (or there are none), else the earliest
 * opening that day.
 */
export function nextDayOpening(date, windows, tz = 'UTC') {
  const list = parsed(windows);
  const wc = dayClock(date, tz, 1);
  if (!list.length || list.some((w) => covers(w, 0))) return instantOf(wc, '00:00');
  return Math.min(...list.map((w) => instantOf(wc, w.start)));
}

/** The host's 1-minute load average per core. Inside Docker both are the host's (the container shares its kernel). */
export function hostLoadPerCore() {
  return osLoadavg()[0] / Math.max(1, osCpus().length);
}

/** Free bytes (for a non-root user) on the disk that holds `dir`, or null without a dir. */
export function diskFreeBytes(dir) {
  if (!dir) return null;
  const st = statfsSync(dir);
  return st.bavail * st.bsize;
}

/** One decimal, or two when one would round onto the limit ("0.64" against 0.6, not "0.6"). */
function shown(v, limit) {
  const one = v.toFixed(1);
  return Number(one) === limit || (v > limit) !== (Number(one) > limit) ? v.toFixed(2) : one;
}

/** Sweep settings with defaults (as in DEFAULT_CONFIG.sweep) and sane bounds. */
export function sweepSettings(cfg) {
  const s = cfg?.sweep ?? {};
  const num = (v, d) => (v != null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) ? Number(v) : d);
  const minItems = Math.max(1, Math.round(num(s.minItems, 2)));
  const maxItems = Math.max(minItems, Math.round(num(s.maxItems, 4)));
  const minGap = Math.max(1, num(s.minGapMinutes, 5));
  const maxGap = Math.max(minGap, num(s.maxGapMinutes, 20));
  const pauseHours = clamp(num(s.pauseHours, 2), 0.25, 48);
  return {
    enabled: s.enabled !== false,
    sites: Array.isArray(s.sites) && s.sites.length ? s.sites : cfg?.sites ?? [],
    minItems,
    maxItems,
    minGapMinutes: minGap,
    maxGapMinutes: maxGap,
    staleHours: Math.max(1, num(s.staleHours, 24)),
    // Unreadable ranges (only possible in a hand-edited config.json) are left out.
    windows: Array.isArray(s.windows) ? parsed(s.windows).map((w) => w.text) : [],
    maxRunsPerDay: clamp(Math.round(num(s.maxRunsPerDay, 100)), 1, 1000),
    busyLoad: clamp(num(s.busyLoad, 0.6), 0, 4),
    minFreeGB: clamp(num(s.minFreeGB, 3), 0, 100),
    extraAccounts: s.extraAccounts === true,
    headedSites: s.headedSites !== false,
    parallelSites: clamp(Math.round(num(s.parallelSites, 2)), 1, 8),
    autoPause: s.autoPause !== false,
    pauseHours,
    maxPauseHours: clamp(num(s.maxPauseHours, 24), pauseHours, 168),
  };
}

/**
 * What a sweep job passes to compareBasket on top of the job itself: whether
 * to search extra signed-in accounts, how many sites at a time, and no retry
 * of a site that blocks it (the sweep pauses that site instead). Manual and
 * scheduled runs don't use this (every account, every site at once, one retry).
 */
export function sweepRunOptions(cfg) {
  const s = sweepSettings(cfg);
  return { extraAccounts: s.extraAccounts, concurrency: s.parallelSites, retryBlocked: false };
}

/** Hours the `strikes`-th block in a row pauses a site: pauseHours, doubled each time, at most maxPauseHours. */
export function pauseHoursFor(strikes, { pauseHours = 2, maxPauseHours = 24 } = {}) {
  return Math.min(maxPauseHours, pauseHours * 2 ** Math.max(0, strikes - 1));
}

/** A block's message in two words: "rate limited", "bot wall" or "blocked". */
export function blockWhat(reason) {
  const r = String(reason ?? '');
  if (/\b429\b|rate.?limit|too many requests/i.test(r)) return 'rate limited';
  if (/access denied|bot.?protection|bot.?wall|captcha|forbidden|\b403\b/i.test(r)) return 'bot wall';
  return 'blocked';
}

/** For the log: "429 rate limited", "bot wall", … (the HTTP status when the message has one). */
function blockLogText(reason) {
  const status = /\b(4\d\d)\b/.exec(String(reason ?? ''))?.[1];
  return `${status ? `${status} ` : ''}${blockWhat(reason)}`;
}

/**
 * The stored pause state (store meta PAUSE_KEY). A bad or missing value means
 * no pauses; an entry without a readable `until` or a whole `strikes` >= 1 is
 * left out. An entry whose `until` has passed is kept for its count only.
 * @returns {Record<string, { until: string, strikes: number, reason: string, at: string|null }>}
 */
export function parsePauses(raw) {
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return {};
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [site, e] of Object.entries(obj)) {
    const until = Date.parse(e?.until);
    const strikes = Number(e?.strikes);
    if (!Number.isFinite(until) || !Number.isInteger(strikes) || strikes < 1) continue;
    const at = Date.parse(e?.at);
    out[site] = {
      until: new Date(until).toISOString(),
      strikes,
      reason: typeof e.reason === 'string' ? e.reason : '',
      at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    };
  }
  return out;
}

/**
 * The next products to sweep, missing ones first.
 * @returns {Array<{ product: object, missing: string[], newest: string|null, reason: 'missing'|'stale' }>}
 */
export function pickSweepItems({ store, sites, count, random = Math.random, now = new Date(), staleHours = 24, sweptToday = () => false, products = PRODUCTS }) {
  const staleBefore = new Date(now.getTime() - staleHours * 60 * MINUTE).toISOString();
  const tiers = new Map(); // covered-site count -> candidates
  const stale = [];
  for (const product of products) {
    if (sweptToday(product.id)) continue;
    const seen = store.coverage(product.canonical);
    const covered = sites.filter((s) => seen[s]);
    const newest = Object.values(seen).sort().at(-1) ?? null;
    const missing = sites.filter((s) => !seen[s]);
    if (missing.length) {
      if (!tiers.has(covered.length)) tiers.set(covered.length, []);
      tiers.get(covered.length).push({ product, missing, newest, reason: 'missing' });
    } else if (newest && newest < staleBefore) {
      stale.push({ product, missing, newest, reason: 'stale' });
    }
  }
  const ordered = [...tiers.keys()].sort((a, b) => a - b).flatMap((k) => shuffle(tiers.get(k), random));
  stale.sort((a, b) => a.newest.localeCompare(b.newest));
  return [...ordered, ...stale].slice(0, count);
}

/**
 * @param {object} opts
 * @param {{ enqueue: Function, current: Function, pending: Function, on?: Function, off?: Function }} opts.queue
 *   on('done', (jobId, outcome)) tells the sweep how its own jobs went (the pauses)
 * @param {() => object} opts.getConfig
 * @param {object} opts.store              needs coverage(), markFired(), hasFired(), listJobs();
 *                                         getMeta()/setMeta() keep the pauses across a restart
 * @param {() => number} [opts.random]
 * @param {() => Date} [opts.now]
 * @param {Function} [opts.setTimer]       setTimeout-compatible (tests)
 * @param {Function} [opts.clearTimer]
 * @param {(msg: string) => void} [opts.log]
 * @param {(site: string) => boolean} [opts.isHeaded]  does this site's Chrome run headed now? (default: no)
 * @param {() => number|null} [opts.loadPerCore]  1-minute load per core (default: unknown, never busy)
 * @param {() => number|null} [opts.freeBytes]    free bytes on the data disk (default: unknown, never low)
 * @param {(skip: object) => void} [opts.onSkip]  told of each skip whose reason changed (the Activity view):
 *   { at, code, reason, value, limit, nextAt, checks, force }; not for "another job is running"
 */
export function startSweep({
  queue,
  getConfig,
  store = queue.store,
  random = Math.random,
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
  isHeaded = () => false,
  loadPerCore = () => null,
  freeBytes = () => null,
  onSkip = () => {},
}) {
  let timer = null;
  let stopped = false;
  let nextAt = null;
  let planKey = null; // the timing settings the timer was last planned with
  let loggedCode = null; // the skip last written to the log (a skip is logged when this changes)
  const state = { runs: 0, lastRun: null, lastSkip: null };
  const mine = new Map(); // jobId -> sites, for the sweep's own jobs until they finish
  const pauses = readPauses(); // site -> { until, strikes, reason, at }

  const settings = () => {
    try {
      const cfg = getConfig();
      return { cfg, ...sweepSettings(cfg) };
    } catch (err) {
      log(`sweep: config unavailable: ${err.message}`);
      return null;
    }
  };
  const zone = (s) => s.cfg?.timezone || 'UTC';
  const gapMs = (s) => Math.round((s.minGapMinutes + random() * (s.maxGapMinutes - s.minGapMinutes)) * MINUTE);
  const jitterMs = () => randInt(random, 0, OPEN_JITTER * MINUTE);
  // A probe that throws or answers nonsense means "unknown": never a reason to skip.
  const probe = (fn) => {
    try {
      const v = fn();
      return v == null || !Number.isFinite(Number(v)) ? null : Number(v);
    } catch {
      return null;
    }
  };
  const headedNow = (site) => {
    try {
      return Boolean(isHeaded(site));
    } catch {
      return false;
    }
  };
  // autoPause too: switching it off ends a wait for paused sites.
  const keyOf = (s) => JSON.stringify([s.enabled, s.windows, s.maxRunsPerDay, s.minGapMinutes, s.maxGapMinutes, zone(s), s.autoPause]);

  /** The stored pauses; unreadable means none (never a reason to stop the sweep). */
  function readPauses() {
    try {
      return parsePauses(store?.getMeta?.(PAUSE_KEY) ?? null);
    } catch (err) {
      log(`sweep: could not read the paused sites (${err.code ?? err.message}); none are paused`);
      return {};
    }
  }

  /** Written after every change; a failed write (full disk) is one log line, the pauses still hold in memory. */
  function savePauses() {
    try {
      store?.setMeta?.(PAUSE_KEY, JSON.stringify(pauses));
    } catch (err) {
      log(`sweep: could not save the paused sites: ${err.code ?? err.message}`);
    }
  }

  /** Pauses in force at `t` (none while autoPause is off): Map site -> entry, soonest end first. */
  function pausedAt(s, t = now()) {
    if (!s?.autoPause) return new Map();
    return new Map(Object.entries(pauses)
      .filter(([, e]) => Date.parse(e.until) > t.getTime())
      .sort(([, a], [, b]) => a.until.localeCompare(b.until)));
  }

  /**
   * After one of the sweep's own jobs: pause each site that blocked it (a
   * failure of kind 'blocked': a 429, a bot wall, the limiter's "resting
   * until …"), and reset the count of a site that answered without one.
   */
  function learn(outcome) {
    if (!outcome || outcome instanceof Error || !Array.isArray(outcome.platforms)) return;
    const s = settings();
    if (!s?.autoPause) return;
    const t = now();
    let changed = false;
    for (const p of outcome.platforms) {
      const site = p?.platform;
      if (typeof site !== 'string' || p.others) continue;
      const cur = pauses[site];
      // Only a job queued before this pause began can still have searched the
      // site ("Run a sweep now" during a sweep): the pause stands as it is,
      // never shortened, and the same block is not counted twice.
      if (cur && Date.parse(cur.until) > t.getTime()) continue;
      const blocks = (Array.isArray(p.failures) ? p.failures : []).filter((f) => f?.kind === 'blocked');
      if (p.errorKind === 'blocked' || blocks.length) {
        const strikes = (cur?.strikes ?? 0) + 1;
        const hours = pauseHoursFor(strikes, s);
        const until = t.getTime() + hours * HOUR;
        // The site's own words, not the circuit breaker's "skipped after …" copies.
        const first = blocks.find((f) => f.code !== 'resting' && !/^skipped after /.test(String(f.message))) ?? blocks[0];
        const reason = String(first?.message ?? p.error ?? `${site}: blocked`).slice(0, 300);
        pauses[site] = { until: new Date(until).toISOString(), strikes, reason, at: t.toISOString() };
        changed = true;
        log(`sweep: ${site} paused until ${whenText(until, zone(s), t.getTime())} after a block (${blockLogText(reason)}); ${ordinal(strikes)} time, ${hoursText(hours)}`);
      } else if (cur && !p.failed) {
        // It answered (some or all of its items) without a block: start counting again.
        delete pauses[site];
        changed = true;
        log(`sweep: ${site} answered the sweep again; its block count is reset`);
      }
    }
    if (changed) savePauses();
  }

  const onDone = (jobId, outcome) => {
    const sites = mine.get(jobId);
    if (!sites) return; // not a sweep job: manual runs, schedules and the offer check never pause a site
    mine.delete(jobId);
    try {
      learn(outcome);
    } catch (err) {
      // Runs inside the queue's 'done' event: must never throw.
      log(`sweep: could not read how job ${jobId} went: ${err.message}`);
    }
  };
  queue.on?.('done', onDone);

  /** Sweep jobs queued today (in config.timezone), from the jobs table so a restart keeps the count. */
  function runsToday(s, at = now()) {
    const tz = zone(s);
    const day = wallClock(at, tz).day;
    let jobs = [];
    try {
      jobs = store?.listJobs?.(JOBS_LOOKED_AT) ?? [];
    } catch {
      return 0; // an unreadable jobs table must not stop the sweep for good
    }
    return jobs.filter((j) => {
      if (j?.trigger !== 'sweep') return false;
      const t = new Date(j.createdAt);
      return !Number.isNaN(t.getTime()) && wallClock(t, tz).day === day;
    }).length;
  }

  function arm(ms) {
    if (stopped) return;
    if (timer) clearTimer(timer);
    const wait = Math.max(1000, Math.round(ms));
    nextAt = new Date(now().getTime() + wait).toISOString();
    timer = setTimer(fire, wait);
    timer?.unref?.();
  }

  /** Outside the hours, or at the daily cap: { code, reason, waitMs } or null. */
  function offHours(s) {
    const t = now();
    const tz = zone(s);
    if (!inSweepHours(t, s.windows, tz)) {
      const at = nextOpening(t, s.windows, tz);
      return { code: 'outside-hours', reason: `outside sweep hours (next ${clockText(at, tz)})`, waitMs: at - t.getTime() + jitterMs() };
    }
    if (runsToday(s, t) >= s.maxRunsPerDay) {
      return { code: 'daily-limit', reason: `daily limit reached (${s.maxRunsPerDay})`, waitMs: nextDayOpening(t, s.windows, tz) - t.getTime() + jitterMs() };
    }
    return null;
  }

  /** Why a run can't start now: { code, reason, waitMs } or null. A forced run only checks the disk. */
  function hold(s, force) {
    // What was looked at before deciding, for the Activity view ("what it checked before starting").
    const checks = [];
    const ok = (what, text) => checks.push({ what, status: 'done', text });
    const no = (why, what, text) => { checks.push({ what, status: 'failed', text }); return { ...why, checks }; };
    if (!force) {
      if (!s.enabled) return no({ code: 'disabled', reason: 'turned off', waitMs: gapMs(s) }, 'Switched on', 'turned off in Settings → Sweep');
      ok('Switched on', 'Settings → Sweep');
      const off = offHours(s);
      if (off?.code === 'outside-hours') return no(off, 'Sweep hours', off.reason);
      ok('Sweep hours', s.windows.length ? s.windows.join(', ') : 'any time (no hours set)');
      if (off) return no(off, 'Runs today', off.reason);
      ok('Runs today', `${runsToday(s)} of at most ${s.maxRunsPerDay}`);
      if (queue.current?.() || queue.pending?.().length) {
        return no({ code: 'busy', reason: 'another job is running', waitMs: randInt(random, BUSY_RETRY[0] * MINUTE, BUSY_RETRY[1] * MINUTE) }, 'Queue', 'another job is running');
      }
      ok('Queue', 'nothing running or waiting');
    }
    const bytes = s.minFreeGB > 0 ? probe(freeBytes) : null;
    if (bytes != null && bytes / GB < s.minFreeGB) {
      const gb = shown(bytes / GB, s.minFreeGB);
      return no({ code: 'low-disk', reason: `low disk (${gb} GB free)`, value: Number(gb), limit: s.minFreeGB, waitMs: DISK_RETRY * MINUTE }, 'Disk', `${gb} GB free (needs ${s.minFreeGB} GB): not started, nothing searched`);
    }
    ok('Disk', bytes == null ? 'not measured' : `${Math.round(bytes / GB)} GB free (needs ${s.minFreeGB} GB)`);
    if (!force && s.busyLoad > 0) {
      const load = probe(loadPerCore);
      if (load != null && load > s.busyLoad) {
        const v = shown(load, s.busyLoad);
        return no({ code: 'pc-busy', reason: `the PC is busy (load ${v} per core)`, value: Math.round(load * 100) / 100, limit: s.busyLoad, waitMs: randInt(random, LOAD_RETRY[0] * MINUTE, LOAD_RETRY[1] * MINUTE) }, 'PC load', `${v} per core, above the ${s.busyLoad} limit: not started, nothing searched`);
      }
      ok('PC load', load == null ? 'not measured' : `${shown(load, s.busyLoad)} per core (limit ${s.busyLoad})`);
    }
    return null;
  }

  /** Record a skip; write it to the log only when the reason differs from the last one logged. */
  function skip(s, why, { force = false, quiet = false } = {}) {
    state.lastSkip = { at: now().toISOString(), code: why.code, reason: why.reason };
    if (why.code !== loggedCode) {
      loggedCode = why.code;
      // The Activity view keeps a row per reason change. Waiting a minute or two
      // behind another job is not a reason that holds the sweep back: no row.
      if (why.code !== 'busy') {
        try {
          onSkip({
            at: now().toISOString(), code: why.code, reason: why.reason, value: why.value ?? null, limit: why.limit ?? null,
            nextAt: force ? null : new Date(now().getTime() + why.waitMs).toISOString(), checks: why.checks ?? null, force,
          });
        } catch (err) {
          log(`sweep: could not record the skip: ${err.message}`);
        }
      }
      if (!quiet) {
        log(force
          ? `sweep: "run a sweep now" refused: ${why.reason}`
          : `sweep: not now, ${why.reason}; looking again at ${clockText(now().getTime() + why.waitMs, zone(s))}`);
      }
    }
    return { out: { jobId: null, items: [], code: why.code, reason: why.reason }, waitMs: why.waitMs };
  }

  /** Queue one sweep job, or say why not. @returns {{ out: object, waitMs: number }} */
  function attempt({ force = false } = {}) {
    const s = settings();
    if (!s) return { out: { jobId: null, items: [], code: 'no-config', reason: 'the settings could not be read' }, waitMs: 5 * MINUTE };
    if (!force) planKey = keyOf(s); // the next wait follows these settings
    const why = hold(s, force);
    if (why) return skip(s, why, { force });
    // BigBasket after its bot walls runs a headed Chrome, software-rendered
    // under Xvfb on a server: the heaviest part of a run. headedSites: false
    // leaves such sites to the schedules and manual runs.
    const headed = s.headedSites ? [] : s.sites.filter(headedNow);
    // A site that blocked the sweep sits it out until its pause ends (forced runs too).
    const t = now();
    const held = pausedAt(s, t);
    const paused = s.sites.filter((x) => !headed.includes(x) && held.has(x));
    const sites = s.sites.filter((x) => !headed.includes(x) && !held.has(x));
    const until = (x) => whenText(Date.parse(held.get(x).until), zone(s), t.getTime());
    if (!sites.length && paused.length) {
      const end = Math.min(...paused.map((x) => Date.parse(held.get(x).until)));
      const when = whenText(end, zone(s), t.getTime());
      const reason = headed.length
        ? `no site to sweep (${headed.join(', ')} ${headed.length > 1 ? 'need' : 'needs'} a visible browser; ${paused.join(', ')} ${paused.length > 1 ? 'are' : 'is'} paused until ${when})`
        : `all sweep sites are paused until ${when}`;
      return skip(s, { code: 'paused', reason, waitMs: end - t.getTime() + jitterMs() }, { force });
    }
    if (!sites.length) {
      return skip(s, { code: 'no-sites', reason: `no site to sweep (${headed.join(', ')} ${headed.length > 1 ? 'need' : 'needs'} a visible browser)`, waitMs: gapMs(s) }, { force });
    }
    const day = wallClock(now(), zone(s)).day;
    const picks = pickSweepItems({
      store,
      sites,
      count: randInt(random, s.minItems, s.maxItems),
      random,
      now: now(),
      staleHours: s.staleHours,
      sweptToday: (id) => store.hasFired?.(`sweep|${day}|${id}`) ?? false,
    });
    if (!picks.length) return skip(s, { code: 'nothing', reason: 'nothing to sweep', waitMs: gapMs(s) }, { force });
    const items = picks.map((p) => p.product.canonical);
    const jobId = queue.enqueue({
      items: items.join('\n'), sites, trigger: 'sweep',
      // Why each product was picked, for the Activity view (the queue never passes it to the run).
      meta: {
        by: 'sweep',
        ...(force ? { forced: true, button: 'sweep-now' } : {}),
        sweep: { minItems: s.minItems, maxItems: s.maxItems, minGapMinutes: s.minGapMinutes, maxGapMinutes: s.maxGapMinutes, staleHours: s.staleHours },
        why: picks.map((p) => ({ item: p.product.canonical, reason: p.reason, missing: p.missing, newest: p.newest, ...(p.reason === 'stale' ? { staleHours: s.staleHours } : {}) })),
        ...(headed.length ? { skippedSites: headed } : {}),
        ...(paused.length ? { pausedSites: paused.map((x) => ({ site: x, until: held.get(x).until })) } : {}),
      },
    });
    // Remembered so its outcome can pause a site that blocks it (a few at most: they run one by one).
    mine.set(jobId, sites);
    while (mine.size > TRACKED_JOBS) mine.delete(mine.keys().next().value);
    for (const p of picks) store.markFired?.(`sweep|${day}|${p.product.id}`);
    const pausedSites = paused.map((x) => ({ site: x, until: held.get(x).until }));
    state.runs += 1;
    state.lastRun = {
      at: now().toISOString(), jobId, items, reasons: picks.map((p) => p.reason), sites,
      ...(headed.length ? { skippedSites: headed } : {}),
      ...(paused.length ? { pausedSites } : {}),
      ...(force ? { forced: true } : {}),
    };
    loggedCode = null;
    const leftOut = [
      ...(headed.length ? [`${headed.join(', ')}: needs a visible browser`] : []),
      ...paused.map((x) => `${x}: paused until ${until(x)}`),
    ];
    log(`sweep: job ${jobId} — ${items.length} product(s): ${items.join(', ')}${leftOut.length ? ` (left out ${leftOut.join('; ')})` : ''}`);
    return { out: { jobId, items, ...(paused.length ? { pausedSites } : {}) }, waitMs: gapMs(s) };
  }

  /**
   * Queue one sweep job now (if anything needs sweeping).
   * @returns {{ jobId: number|null, items: string[], code?: string, reason?: string,
   *             pausedSites?: Array<{ site: string, until: string }> }}  reason: plain words;
   *   pausedSites: sweep sites left out of the job because the sweep paused them
   */
  function runOnce({ force = false } = {}) {
    return attempt({ force }).out;
  }

  function fire() {
    timer = null;
    let wait = 5 * MINUTE;
    try {
      wait = attempt().waitMs;
    } catch (err) {
      // A timer callback that throws would take the service down (e.g. the
      // store failing to queue the job on a full disk).
      log(`sweep: could not queue a run: ${err.message}`);
    }
    arm(wait);
  }

  /** How long until the next look: a random gap, or until the hours open / the next day when the cap is reached. */
  function plan(s) {
    if (!s) return 5 * MINUTE;
    planKey = keyOf(s);
    if (s.enabled) {
      const off = offHours(s);
      if (off) return skip(s, off, { quiet: true }).waitMs;
    }
    return gapMs(s);
  }

  /** Look again after the usual gap when that is sooner than the timer now set (or none is). */
  function sooner(s) {
    const ms = plan(s);
    if (nextAt == null || now().getTime() + ms < Date.parse(nextAt)) arm(ms);
  }

  function status() {
    const s = settings();
    const t = now();
    return {
      enabled: s?.enabled ?? false,
      settings: s && { ...s, cfg: undefined },
      nextAt,
      ...state,
      runsToday: s ? runsToday(s, t) : 0,
      maxRunsPerDay: s?.maxRunsPerDay ?? null,
      windows: s?.windows ?? [],
      inWindowNow: s ? inSweepHours(t, s.windows, zone(s)) : false,
      timezone: s ? zone(s) : null,
      // Sweep sites whose Chrome runs headed right now (left out when headedSites is false).
      headedNow: s ? s.sites.filter(headedNow) : [],
      // Sites the sweep paused after a block, soonest end first ([] while autoPause is off).
      paused: [...pausedAt(s, t)].map(([site, e]) => ({ site, until: e.until, strikes: e.strikes, reason: e.reason })),
    };
  }

  // Pauses kept from before a restart.
  {
    const s = settings();
    for (const [site, e] of pausedAt(s)) {
      log(`sweep: ${site} is still paused until ${whenText(Date.parse(e.until), zone(s), now().getTime())} (${blockLogText(e.reason)}; ${ordinal(e.strikes)} time)`);
    }
  }

  // First firing after a random gap (never in the same breath as boot), or
  // when the sweep hours open.
  arm(plan(settings()));

  return {
    runOnce,
    /**
     * After a config change. The next firing reads the new settings anyway;
     * when the hours, the cap, the gaps, the switch or autoPause changed, look
     * again sooner if they now allow it (wider hours, a higher cap, switched on).
     */
    replan() {
      if (stopped) return;
      const s = settings();
      if (!s || keyOf(s) === planKey) return;
      sooner(s);
    },
    /**
     * End the sweep's pause of one site ({ site }) or of all ({ all: true })
     * now. The count of blocks in a row is kept until the site answers a sweep
     * job without one, so a block right after a resume pauses it for longer.
     * A site that isn't paused is left as it is.
     * @returns {object} status()
     */
    resume({ site, all = false } = {}) {
      const t = now();
      const s = settings();
      const tz = s ? zone(s) : 'UTC';
      const ended = Object.keys(pauses).filter((x) => (all || x === site) && Date.parse(pauses[x].until) > t.getTime());
      for (const x of ended) {
        const was = Date.parse(pauses[x].until);
        pauses[x] = { ...pauses[x], until: t.toISOString() };
        log(`sweep: ${x} resumed by hand (was paused until ${whenText(was, tz, t.getTime())})`);
      }
      if (ended.length) {
        savePauses();
        // A run that was waiting for a pause to end can look again soon.
        if (!stopped && s) sooner(s);
      }
      return status();
    },
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      nextAt = null;
      queue.off?.('done', onDone);
    },
    status,
  };
}
