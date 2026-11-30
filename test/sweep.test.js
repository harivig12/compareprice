import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startSweep, pickSweepItems, sweepSettings, sweepRunOptions, inSweepHours, nextOpening, parseWindow, pauseHoursFor, blockWhat, parsePauses, PAUSE_KEY } from '../src/sweep.js';
import { openStore } from '../src/store.js';
import { PRODUCTS } from '../src/catalog.js';
import { DEFAULT_CONFIG, validateConfig, completeConfig } from '../src/config.js';
import { startServer } from '../src/server.js';

// Deterministic "random": a fixed cycle of values in [0, 1).
const cycle = (...v) => {
  let i = 0;
  return () => v[i++ % v.length];
};

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (t) t.cleared = true;
    },
    // Run the newest live timer.
    fireNext() {
      const t = timers.filter((x) => !x.cleared).at(-1);
      t.cleared = true;
      t.fn();
      return t.ms;
    },
  };
}

function fakeQueue() {
  const jobs = [];
  const onDone = new Set();
  return {
    jobs,
    busy: false,
    current() {
      return this.busy ? { id: 99 } : null;
    },
    pending: () => [],
    enqueue(job) {
      jobs.push(job);
      return jobs.length;
    },
    // JobQueue is an EventEmitter: 'done' (jobId, outcome) after every job.
    on(event, fn) {
      if (event === 'done') onDone.add(fn);
    },
    off(event, fn) {
      onDone.delete(fn);
    },
    finish(jobId, outcome) {
      for (const fn of onDone) fn(jobId, outcome);
    },
    listeners: () => onDone.size,
  };
}

const cfg = (sweep = {}) => ({ ...DEFAULT_CONFIG, sites: ['blinkit', 'zepto'], sweep: { ...DEFAULT_CONFIG.sweep, ...sweep } });

test('missing products come first; products covered everywhere and fresh are skipped', () => {
  const store = openStore(':memory:');
  try {
    const add = (query, site, seenAt) =>
      store.db.prepare(`INSERT INTO prices (query, site, family, unit, unit_price, price, seen_at) VALUES (?, ?, 'mass', 'kg', 100, 50, ?)`).run(query, site, seenAt);
    const now = new Date('2026-11-23T12:00:00Z');
    add('rice', 'blinkit', '2026-11-23T10:00:00Z');
    add('rice', 'zepto', '2026-11-23T10:00:00Z'); // fully covered, fresh
    add('sugar', 'blinkit', '2026-11-23T10:00:00Z'); // half covered
    const products = PRODUCTS.filter((p) => ['rice', 'sugar', 'jaggery'].includes(p.id));
    const picks = pickSweepItems({ store, sites: ['blinkit', 'zepto'], count: 5, now, products, random: () => 0 });
    assert.deepEqual(picks.map((p) => p.product.id), ['jaggery', 'sugar']);
    assert.deepEqual(picks[1].missing, ['zepto']);
    // A day later rice is stale and comes back, after the missing ones.
    const later = pickSweepItems({ store, sites: ['blinkit', 'zepto'], count: 5, now: new Date('2026-11-24T12:00:00Z'), products, random: () => 0 });
    assert.deepEqual(later.map((p) => [p.product.id, p.reason]), [['jaggery', 'missing'], ['sugar', 'missing'], ['rice', 'stale']]);
  } finally {
    store.close();
  }
});

test('the sweep queues 2–4 products at random 5–20 minute gaps, a different set each time', () => {
  const store = openStore(':memory:');
  const queue = fakeQueue();
  const t = fakeTimers();
  try {
    // random() feeds: first gap, then per firing [batch size, shuffles..., gap].
    const sweep = startSweep({ queue, store, getConfig: () => cfg(), random: cycle(0.0, 0.99, 0.5, 0.25, 0.75), setTimer: t.setTimer, clearTimer: t.clearTimer });
    const gaps = [t.timers[0].ms];
    for (let i = 0; i < 4; i++) gaps.push(t.fireNext());
    sweep.stop();

    assert.equal(queue.jobs.length, 4);
    for (const g of gaps) assert.ok(g >= 5 * 60_000 && g <= 20 * 60_000, `gap ${g}`);
    const sets = queue.jobs.map((j) => j.items.split('\n'));
    for (const s of sets) assert.ok(s.length >= 2 && s.length <= 4, `batch of ${s.length}`);
    assert.ok(queue.jobs.every((j) => j.trigger === 'sweep' && j.sites.join() === 'blinkit,zepto'));
    // Never the same product twice in a day.
    const all = sets.flat();
    assert.equal(new Set(all).size, all.length);
  } finally {
    store.close();
  }
});

test('a busy queue postpones the sweep by a minute or two; disabled means nothing is queued', () => {
  const store = openStore(':memory:');
  const queue = fakeQueue();
  const t = fakeTimers();
  try {
    let enabled = true;
    const sweep = startSweep({ queue, store, getConfig: () => cfg({ enabled }), random: () => 0.5, setTimer: t.setTimer, clearTimer: t.clearTimer });
    queue.busy = true;
    t.fireNext();
    const retry = t.timers.at(-1).ms;
    assert.ok(retry >= 60_000 && retry <= 3 * 60_000, `retry ${retry}`);
    assert.equal(queue.jobs.length, 0);
    queue.busy = false;
    enabled = false;
    t.fireNext();
    assert.equal(queue.jobs.length, 0);
    // The reason is in plain words (shown by "Run a sweep now" and status().lastSkip); `code` is for programs.
    const off = sweep.runOnce();
    assert.equal(off.code, 'disabled');
    assert.equal(off.reason, 'turned off');
    // A manual "sweep now" still runs.
    assert.ok(sweep.runOnce({ force: true }).jobId);
    sweep.stop();
  } finally {
    store.close();
  }
});

test('sweep settings are validated and bounded', () => {
  assert.equal(validateConfig(completeConfig({}), DEFAULT_CONFIG.sites), null);
  assert.equal(validateConfig(completeConfig({ sweep: { minItems: 5, maxItems: 2 } }), DEFAULT_CONFIG.sites)?.field, 'sweep.maxItems');
  assert.equal(validateConfig(completeConfig({ sweep: { sites: ['nope'] } }), DEFAULT_CONFIG.sites)?.field, 'sweep.sites');
  const s = sweepSettings({ sites: ['a'], sweep: { minItems: 0, maxGapMinutes: 1 } });
  assert.equal(s.minItems, 1);
  assert.ok(s.maxGapMinutes >= s.minGapMinutes);
  assert.deepEqual(s.sites, ['a']);
});

// ---- Keeping it light (2026-11-30): hours, daily cap, busy PC, low disk, headed sites ----

const GB = 1024 ** 3;
// A store with nothing saved (every product is missing) and the given jobs table.
function fakeStore(jobs = []) {
  const fired = new Set();
  const asked = [];
  const meta = new Map();
  return {
    asked,
    meta,
    coverage: () => ({}),
    hasFired: (k) => fired.has(k),
    markFired: (k) => (fired.has(k) ? false : (fired.add(k), true)),
    listJobs: (n) => { asked.push(n); return jobs.slice(0, n); },
    getMeta: (k) => meta.get(k) ?? null,
    setMeta: (k, v) => { meta.set(k, String(v)); },
  };
}
// 12:00 in Asia/Kolkata (UTC+5:30), DEFAULT_CONFIG's time zone.
const NOON_IST = '2026-11-30T06:30:00Z';

function rig({ conf = {}, store = fakeStore(), clock = NOON_IST, ...probes } = {}) {
  const queue = fakeQueue();
  const t = fakeTimers();
  const logs = [];
  const r = { queue, t, logs, store, conf, clock: new Date(clock) };
  r.sweep = startSweep({
    queue, store, getConfig: () => cfg(r.conf), random: () => 0.5, now: () => r.clock,
    setTimer: t.setTimer, clearTimer: t.clearTimer, log: (m) => logs.push(m), ...probes,
  });
  return r;
}

test('sweep hours: "HH:MM-HH:MM" in the config time zone, a range may wrap midnight, none = any time', () => {
  const tz = 'Asia/Kolkata';
  const at = (iso) => new Date(iso);
  assert.equal(inSweepHours(at('2026-11-30T18:00:00Z'), ['23:00-07:00'], tz), true, '23:30');
  assert.equal(inSweepHours(at('2026-11-30T20:00:00Z'), ['23:00-07:00'], tz), true, '01:30, after midnight');
  assert.equal(inSweepHours(at('2026-11-30T01:30:00Z'), ['23:00-07:00'], tz), false, '07:00 is the end, outside');
  assert.equal(inSweepHours(at(NOON_IST), ['23:00-07:00'], tz), false);
  assert.equal(inSweepHours(at(NOON_IST), ['23:00-07:00', '11:00-13:00'], tz), true, 'a second range');
  assert.equal(inSweepHours(at(NOON_IST), [], tz), true, 'no ranges: any time');
  assert.equal(new Date(nextOpening(at(NOON_IST), ['23:00-07:00'], tz)).toISOString(), '2026-11-30T17:30:00.000Z', 'tonight 23:00');
  assert.equal(new Date(nextOpening(at('2026-11-30T18:00:00Z'), ['23:00-07:00'], tz)).toISOString(), '2026-12-01T17:30:00.000Z', 'already open: the next one');
  assert.deepEqual(parseWindow(' 23:00-07:00 '), { start: '23:00', end: '07:00', from: 1380, to: 420, text: '23:00-07:00' });
  for (const bad of ['7-9', '24:00-07:00', '07:00-07:00', '07:00', null]) assert.equal(parseWindow(bad), null, String(bad));
});

test('outside the sweep hours nothing starts; the timer waits for the opening plus up to 10 minutes', () => {
  const r = rig({ conf: { windows: ['23:00-07:00'] } });
  const open = Date.parse('2026-11-30T17:30:00Z') - r.clock.getTime();
  const wait = r.t.timers[0].ms;
  assert.ok(wait >= open && wait <= open + 10 * 60_000, `wait ${wait}`);
  const st = r.sweep.status();
  assert.equal(st.inWindowNow, false);
  assert.deepEqual(st.windows, ['23:00-07:00']);
  assert.equal(st.nextAt, new Date(r.clock.getTime() + wait).toISOString());
  assert.deepEqual([st.lastSkip.reason, st.lastSkip.code], ['outside sweep hours (next 23:00)', 'outside-hours']);
  assert.equal(r.sweep.runOnce().code, 'outside-hours');
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 0);
  // 23:05: inside, it runs.
  r.clock = new Date('2026-11-30T17:35:00Z');
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 1);
  assert.equal(r.sweep.status().inWindowNow, true);
  // "Run a sweep now" ignores the hours.
  r.clock = new Date(NOON_IST);
  assert.ok(r.sweep.runOnce({ force: true }).jobId);
  r.sweep.stop();
});

test('at most maxRunsPerDay sweep jobs a day (counted in the jobs table, day in the config time zone); then the next day', () => {
  const jobs = [
    { trigger: 'sweep', createdAt: '2026-11-30T05:00:00.000Z' }, // 10:30 IST
    { trigger: 'same-product', createdAt: '2026-11-30T04:59:00.000Z' }, // not a sweep job
    { trigger: 'sweep', createdAt: '2026-11-30T04:00:00.000Z' },
    { trigger: 'sweep', createdAt: '2026-11-29T18:40:00.000Z' }, // 00:10 IST today
    { trigger: 'sweep', createdAt: '2026-11-29T18:20:00.000Z' }, // 23:50 IST yesterday
  ];
  const store = fakeStore(jobs);
  const r = rig({ conf: { maxRunsPerDay: 3 }, store });
  const st = r.sweep.status();
  assert.equal(st.runsToday, 3);
  assert.equal(st.maxRunsPerDay, 3);
  assert.equal(st.lastSkip.reason, 'daily limit reached (3)');
  assert.ok(store.asked.every((n) => n === 300), 'reads the newest 300 jobs');
  const midnight = Date.parse('2026-11-30T18:30:00Z') - r.clock.getTime();
  assert.ok(r.t.timers[0].ms >= midnight && r.t.timers[0].ms <= midnight + 10 * 60_000, `wait ${r.t.timers[0].ms}`);
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 0);
  assert.ok(r.sweep.runOnce({ force: true }).jobId, '"Run a sweep now" ignores the cap');
  // A higher cap, saved in Settings, takes effect without a restart.
  r.conf = { maxRunsPerDay: 4 };
  r.sweep.replan();
  assert.ok(r.t.timers.at(-1).ms <= 20 * 60_000, 'looks again within the normal gap');
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 2);
  r.sweep.stop();
});

test('a busy PC postpones the sweep 5–10 minutes (logged once); busyLoad 0 turns the check off', () => {
  let load = 0.9;
  const r = rig({ loadPerCore: () => load });
  r.t.fireNext();
  const retry = r.t.timers.at(-1).ms;
  assert.ok(retry >= 5 * 60_000 && retry <= 10 * 60_000, `retry ${retry}`);
  assert.equal(r.queue.jobs.length, 0);
  assert.deepEqual(r.sweep.status().lastSkip.reason, 'the PC is busy (load 0.9 per core)');
  load = 1.3;
  r.t.fireNext();
  assert.equal(r.sweep.status().lastSkip.reason, 'the PC is busy (load 1.3 per core)');
  assert.equal(r.logs.filter((l) => /PC is busy/.test(l)).length, 1, 'a skip is logged only when the reason changes');
  assert.ok(r.sweep.runOnce({ force: true }).jobId, '"Run a sweep now" ignores the load');
  r.conf = { busyLoad: 0 };
  load = 3;
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 2);
  // A probe that fails is "unknown", never a reason to skip.
  const broken = rig({ loadPerCore: () => { throw new Error('no /proc'); }, freeBytes: () => NaN });
  broken.t.fireNext();
  assert.equal(broken.queue.jobs.length, 1);
  r.sweep.stop();
  broken.sweep.stop();
});

test('low disk: no sweep below minFreeGB (retry in 15 min), and "Run a sweep now" refuses with the reason', () => {
  let free = 2.1 * GB;
  const r = rig({ freeBytes: () => free });
  r.t.fireNext();
  assert.equal(r.t.timers.at(-1).ms, 15 * 60_000);
  assert.equal(r.queue.jobs.length, 0);
  const forced = r.sweep.runOnce({ force: true });
  assert.deepEqual([forced.jobId, forced.code, forced.reason], [null, 'low-disk', 'low disk (2.1 GB free)']);
  assert.equal(r.sweep.status().lastSkip.reason, 'low disk (2.1 GB free)');
  assert.ok(r.logs.some((l) => l === 'sweep: not now, low disk (2.1 GB free); looking again at 12:15'), r.logs.join('\n'));
  free = 40 * GB;
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 1);
  r.conf = { minFreeGB: 0 };
  free = 0;
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 2, 'minFreeGB 0 turns the check off');
  r.sweep.stop();
});

test('headedSites: false leaves out sites whose Chrome runs headed; true (the default) keeps them', () => {
  const headed = new Set(['zepto']);
  const off = rig({ conf: { headedSites: false }, isHeaded: (s) => headed.has(s) });
  off.t.fireNext();
  assert.deepEqual(off.queue.jobs[0].sites, ['blinkit']);
  assert.deepEqual(off.sweep.status().lastRun.skippedSites, ['zepto']);
  assert.deepEqual(off.sweep.status().headedNow, ['zepto']);
  headed.add('blinkit');
  assert.match(off.sweep.runOnce({ force: true }).reason, /^no site to sweep \(blinkit, zepto need a visible browser\)$/);
  const on = rig({ isHeaded: (s) => headed.has(s) });
  on.t.fireNext();
  assert.deepEqual(on.queue.jobs[0].sites, ['blinkit', 'zepto']);
  off.sweep.stop();
  on.sweep.stop();
});

test('settings saved in Settings take effect without a restart: wider hours re-arm sooner, off stops queuing, on again runs', () => {
  const r = rig({ conf: { windows: ['23:00-07:00'] } });
  assert.ok(r.t.timers[0].ms > 10 * 3600_000);
  r.conf = { windows: [] };
  r.sweep.replan();
  assert.equal(r.t.timers[0].cleared, true, 'the long wait is dropped');
  assert.ok(r.t.timers.at(-1).ms >= 5 * 60_000 && r.t.timers.at(-1).ms <= 20 * 60_000);
  const armed = r.t.timers.length;
  r.sweep.replan();
  assert.equal(r.t.timers.length, armed, 'an unrelated save changes nothing');
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 1);
  r.conf = { enabled: false };
  r.sweep.replan();
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 1);
  assert.equal(r.sweep.status().lastSkip.reason, 'turned off');
  assert.equal(r.sweep.status().enabled, false);
  r.conf = {};
  r.sweep.replan();
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 2);
  r.sweep.stop();
});

test('sweep defaults: any time, 100 runs a day, load 0.6, 3 GB, main accounts only, headed sites included, 2 sites at once', () => {
  const s = sweepSettings(completeConfig({}));
  assert.deepEqual(
    [s.enabled, s.windows, s.maxRunsPerDay, s.busyLoad, s.minFreeGB, s.extraAccounts, s.headedSites, s.parallelSites],
    [true, [], 100, 0.6, 3, false, true, 2],
  );
  assert.deepEqual([s.minItems, s.maxItems, s.minGapMinutes, s.maxGapMinutes, s.staleHours], [2, 4, 5, 20, 24]);
  assert.deepEqual([s.autoPause, s.pauseHours, s.maxPauseHours], [true, 2, 24]);
  // The fallbacks in sweepSettings() are DEFAULT_CONFIG.sweep's values.
  assert.deepEqual(sweepSettings({ sites: ['a'], sweep: {} }), sweepSettings({ sites: ['a'], sweep: DEFAULT_CONFIG.sweep }));
  // A sweep job never retries a site that blocked it (manual and scheduled runs don't get these options).
  assert.deepEqual(sweepRunOptions(completeConfig({})), { extraAccounts: false, concurrency: 2, retryBlocked: false });
  assert.deepEqual(sweepRunOptions(completeConfig({ sweep: { extraAccounts: true, parallelSites: 8 } })), { extraAccounts: true, concurrency: 8, retryBlocked: false });
  // Bounds, and a hand-edited range that can't be read is left out.
  const b = sweepSettings({ sites: ['a'], sweep: { maxRunsPerDay: 5000, busyLoad: 9, minFreeGB: -1, parallelSites: 0, windows: ['night', '01:00-05:00'] } });
  assert.deepEqual([b.maxRunsPerDay, b.busyLoad, b.minFreeGB, b.parallelSites, b.windows], [1000, 4, 0, 1, ['01:00-05:00']]);
});

test('new sweep keys are validated with their field names', () => {
  const v = (sweep) => validateConfig(completeConfig({ sweep }), DEFAULT_CONFIG.sites);
  assert.equal(v({ windows: ['23:00-07:00', '13:00-15:30'] }), null);
  for (const w of [['7-9'], ['24:00-07:00'], ['07:00-07:00'], ['07:00'], '23:00-07:00']) assert.equal(v({ windows: w })?.field, 'sweep.windows', JSON.stringify(w));
  const cases = {
    maxRunsPerDay: [[0, 1001, 2.5, '', true], [1, 100, 1000]],
    busyLoad: [[-0.1, 4.1, '', false], [0, 0.6, 4]],
    minFreeGB: [[-1, 100.5, ''], [0, 2.5, 100]],
    parallelSites: [[0, 9, 1.5], [1, 8]],
    extraAccounts: [['yes', 1], [true, false]],
    headedSites: [['no', 0], [true, false]],
  };
  for (const [k, [bad, good]] of Object.entries(cases)) {
    for (const x of bad) assert.equal(v({ [k]: x })?.field, `sweep.${k}`, `${k}=${JSON.stringify(x)}`);
    for (const x of good) assert.equal(v({ [k]: x }), null, `${k}=${JSON.stringify(x)}`);
  }
});

// ---- Pausing a site that blocks or rate-limits the sweep (2026-11-30) ----

const MIN = 60_000;
const HOUR = 60 * MIN;
const LIMITED = 'instamart: rate limited (statusCode 429 in body)';
// One site's part of a sweep job's outcome, in the shape compareBasket returns.
const part = {
  ok: (platform) => ({ platform, total: 120, fulfilledLines: 2, totalLines: 2 }),
  // Instamart's in-body 429 on the first item; the circuit breaker skipped the rest.
  limited: (platform) => ({
    platform, failed: true, errorKind: 'blocked', error: `rice: ${platform}: rate limited (statusCode 429 in body)`,
    failures: [
      { query: 'rice', kind: 'blocked', message: `${platform}: rate limited (statusCode 429 in body)` },
      { query: 'sugar', kind: 'blocked', message: `skipped after "rice": ${platform}: rate limited (statusCode 429 in body)` },
    ],
  }),
  // A bot wall on the second item; the first one answered.
  walled: (platform) => ({
    platform, total: 60, fulfilledLines: 1, totalLines: 2,
    failures: [{ query: 'sugar', kind: 'blocked', message: `${platform}: bot protection page "Access Denied" — this IP is temporarily blocked; it usually clears within hours` }],
  }),
  // The limiter still resting the site after a block elsewhere (nothing was sent).
  resting: (platform) => ({
    platform, failed: true, errorKind: 'blocked',
    failures: [{ query: 'rice', kind: 'blocked', code: 'resting', message: `${platform}: resting until 12:10 (${platform}: rate limited (statusCode 429 in body); resting 10 min); skipped this run` }],
  }),
  timedOut: (platform) => ({ platform, failed: true, errorKind: 'timeout', failures: [{ query: 'rice', kind: 'timeout', message: `${platform}: timed out after 20000 ms` }] }),
  session: (platform) => ({ platform, failed: true, errorKind: 'session', failures: [{ query: 'rice', kind: 'session', message: `${platform}: 401` }] }),
};
const outcome = (...platforms) => ({ generatedAt: '2026-11-30T06:31:00.000Z', platforms: [...platforms, { platform: 'others', others: true }] });
const TWO = { sites: ['instamart', 'zepto'] };
// Fire the sweep's timer, then end the job it queued with these site parts.
function runJob(r, ...parts) {
  const before = r.queue.jobs.length;
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, before + 1, `a job was queued (last skip: ${r.sweep.status().lastSkip?.reason})`);
  r.queue.finish(before + 1, outcome(...parts));
  return r.queue.jobs[before];
}
const hoursLeft = (r, p) => (Date.parse(p.until) - r.clock.getTime()) / HOUR;
const stored = (store) => JSON.parse(store.meta.get(PAUSE_KEY) ?? 'null');

test('a 429 on a sweep job pauses that site for 2 h: left out of the next sweep jobs, logged and stored', () => {
  const r = rig({ conf: TWO });
  const job = runJob(r, part.limited('instamart'), part.ok('zepto'));
  assert.deepEqual(job.sites, ['instamart', 'zepto']);
  const until = new Date(r.clock.getTime() + 2 * HOUR).toISOString();
  assert.deepEqual(r.sweep.status().paused, [{ site: 'instamart', until, strikes: 1, reason: LIMITED }]);
  assert.ok(r.logs.includes('sweep: instamart paused until 14:00 after a block (429 rate limited); 1st time, 2 h'), r.logs.join('\n'));
  assert.deepEqual(stored(r.store), { instamart: { until, strikes: 1, reason: LIMITED, at: r.clock.toISOString() } });
  // 13:00: the next job leaves it out (zepto is still swept) and says so.
  r.clock = new Date(r.clock.getTime() + HOUR);
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs[1].sites, ['zepto']);
  assert.deepEqual(r.sweep.status().lastRun.pausedSites, [{ site: 'instamart', until }]);
  assert.match(r.logs.at(-1), /^sweep: job 2 — \d product\(s\): .+ \(left out instamart: paused until 14:00\)$/);
  r.sweep.stop();
  assert.equal(r.queue.listeners(), 0, 'stop() lets go of the queue');
});

test('what counts as a block: a 429, a bot wall on one item, the limiter "resting until …"; a timeout or a session error does not', () => {
  const r = rig({ conf: { sites: ['instamart', 'bigbasket', 'zepto', 'blinkit', 'kpn'] } });
  runJob(r, part.limited('instamart'), part.walled('bigbasket'), part.resting('zepto'), part.timedOut('blinkit'), part.session('kpn'));
  const paused = r.sweep.status().paused;
  assert.deepEqual(paused.map((p) => [p.site, p.strikes, hoursLeft(r, p)]), [['instamart', 1, 2], ['bigbasket', 1, 2], ['zepto', 1, 2]]);
  // The site's own words are kept, not the circuit breaker's "skipped after …" copy.
  assert.match(paused.find((p) => p.site === 'bigbasket').reason, /^bigbasket: bot protection page "Access Denied"/);
  assert.match(paused.find((p) => p.site === 'zepto').reason, /^zepto: resting until 12:10/);
  assert.ok(r.logs.includes('sweep: bigbasket paused until 14:00 after a block (bot wall); 1st time, 2 h'), r.logs.join('\n'));
  assert.ok(r.logs.includes('sweep: zepto paused until 14:00 after a block (429 rate limited); 1st time, 2 h'));
  assert.deepEqual(['rate limited', 'bot wall', 'blocked'], [blockWhat(LIMITED), blockWhat('bigbasket: bot protection page "Access Denied"'), blockWhat('kpn: search returned 503')]);
  r.sweep.stop();
});

test('each block in a row doubles the pause (2, 4, 8, 16 h), never past maxPauseHours', () => {
  const r = rig({ conf: TWO });
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const job = runJob(r, part.limited('instamart'), part.ok('zepto'));
    assert.ok(job.sites.includes('instamart'), `job ${i + 1}: searched again once the pause ended`);
    const [p] = r.sweep.status().paused;
    seen.push([p.strikes, hoursLeft(r, p)]);
    r.clock = new Date(Date.parse(p.until) + MIN); // the pause ends
  }
  assert.deepEqual(seen, [[1, 2], [2, 4], [3, 8], [4, 16], [5, 24], [6, 24]]);
  // The 2nd block came at 14:01, when the first pause had ended.
  assert.ok(r.logs.includes('sweep: instamart paused until 18:01 after a block (429 rate limited); 2nd time, 4 h'), r.logs.join('\n'));
  assert.ok(r.logs.some((l) => /^sweep: instamart paused until \w{3} 0\d:\d\d after a block .*; 3rd time, 8 h$/.test(l)), 'an end on another day names the day');
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => pauseHoursFor(n, { pauseHours: 3, maxPauseHours: 10 })), [3, 6, 10, 10, 10, 10]);
  // The settings in force when it happens: a shorter cap set in Settings.
  const short = rig({ conf: { ...TWO, pauseHours: 0.25, maxPauseHours: 0.5 } });
  runJob(short, part.limited('instamart'));
  assert.equal(hoursLeft(short, short.sweep.status().paused[0]), 0.25);
  assert.ok(short.logs.includes('sweep: instamart paused until 12:15 after a block (429 rate limited); 1st time, 15 min'), short.logs.join('\n'));
  r.sweep.stop();
  short.sweep.stop();
});

test('a sweep job that searched the site without a block resets its count; a timeout neither counts nor resets', () => {
  const r = rig({ conf: TWO });
  const pass = () => { r.clock = new Date(Date.parse(r.sweep.status().paused[0].until) + MIN); };
  runJob(r, part.limited('instamart'), part.ok('zepto'));
  pass();
  runJob(r, part.limited('instamart'), part.ok('zepto'));
  assert.equal(r.sweep.status().paused[0].strikes, 2);
  pass();
  // Every item timed out: no answer either way; the pause is over but the count stays.
  runJob(r, part.timedOut('instamart'), part.ok('zepto'));
  assert.deepEqual(r.sweep.status().paused, []);
  assert.equal(stored(r.store).instamart.strikes, 2);
  // It answered: the count is gone, and the next block is a first one again (2 h).
  runJob(r, part.ok('instamart'), part.ok('zepto'));
  assert.deepEqual(stored(r.store), {});
  assert.ok(r.logs.includes('sweep: instamart answered the sweep again; its block count is reset'), r.logs.join('\n'));
  runJob(r, part.limited('instamart'), part.ok('zepto'));
  const [p] = r.sweep.status().paused;
  assert.deepEqual([p.strikes, hoursLeft(r, p)], [1, 2]);
  r.sweep.stop();
});

test('a paused site is not searched, and a product missing only there is never picked', () => {
  // Every product was priced on zepto an hour ago and never on instamart.
  const fresh = new Date(Date.parse(NOON_IST) - HOUR).toISOString();
  const store = { ...fakeStore(), coverage: () => ({ zepto: fresh }) };
  const r = rig({ conf: TWO, store });
  const first = runJob(r, part.limited('instamart'), part.ok('zepto'));
  assert.deepEqual(first.sites, ['instamart', 'zepto']);
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 1, 'nothing is missing on zepto, so nothing is queued');
  assert.deepEqual([r.sweep.status().lastSkip.code, r.sweep.status().lastSkip.reason], ['nothing', 'nothing to sweep']);
  assert.equal(r.sweep.runOnce({ force: true }).code, 'nothing', '"Run a sweep now" leaves it out too');
  // Once the pause has ended, products missing on instamart are picked again.
  r.clock = new Date(r.clock.getTime() + 2 * HOUR + MIN);
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs.at(-1).sites, ['instamart', 'zepto']);
  r.sweep.stop();
});

test('every sweep site paused: no run until the first pause ends (plus 0–10 min), with the reason in words', () => {
  const r = rig({ conf: TWO });
  runJob(r, part.ok('instamart'), part.limited('zepto')); // zepto until 14:00
  r.clock = new Date(r.clock.getTime() + 30 * MIN);
  const second = runJob(r, part.limited('instamart')); // 12:30, instamart alone; until 14:30
  assert.deepEqual(second.sites, ['instamart']);
  r.clock = new Date(r.clock.getTime() + 15 * MIN); // 12:45
  r.t.fireNext();
  assert.equal(r.queue.jobs.length, 2);
  const st = r.sweep.status();
  assert.deepEqual([st.lastSkip.code, st.lastSkip.reason], ['paused', 'all sweep sites are paused until 14:00']);
  assert.deepEqual(st.paused.map((p) => p.site), ['zepto', 'instamart'], 'soonest end first');
  const wait = r.t.timers.at(-1).ms;
  const toEnd = Date.parse(st.paused[0].until) - r.clock.getTime();
  assert.ok(wait >= toEnd && wait <= toEnd + 10 * MIN, `wait ${wait}`);
  assert.ok(r.logs.includes('sweep: not now, all sweep sites are paused until 14:00; looking again at 14:05'), r.logs.join('\n'));
  // "Run a sweep now" refuses with the same words.
  assert.deepEqual(r.sweep.runOnce({ force: true }), { jobId: null, items: [], code: 'paused', reason: 'all sweep sites are paused until 14:00' });
  // 14:05: zepto is back.
  r.clock = new Date(r.clock.getTime() + wait);
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs.at(-1).sites, ['zepto']);
  r.sweep.stop();
  // Headed sites left out and the rest paused: both reasons.
  const h = rig({ conf: { ...TWO, headedSites: false }, isHeaded: (x) => x === 'zepto' });
  runJob(h, part.limited('instamart'));
  assert.equal(h.sweep.runOnce().reason, 'no site to sweep (zepto needs a visible browser; instamart is paused until 14:00)');
  h.sweep.stop();
});

test('pauses survive a restart (same store); a bad stored value means none; an ended pause is dropped but its count stays', () => {
  const store = openStore(':memory:');
  try {
    const r = rig({ conf: TWO, store });
    runJob(r, part.limited('instamart'), part.ok('zepto'));
    const before = r.sweep.status().paused;
    r.sweep.stop();
    // The service restarts at 13:00 on the same data: still paused, logged, still left out.
    const again = rig({ conf: TWO, store, clock: '2026-11-30T07:30:00Z' });
    assert.deepEqual(again.sweep.status().paused, before);
    assert.ok(again.logs.includes('sweep: instamart is still paused until 14:00 (429 rate limited; 1st time)'), again.logs.join('\n'));
    again.t.fireNext();
    assert.deepEqual(again.queue.jobs[0].sites, ['zepto']);
    again.sweep.stop();
    // Restarted after it ended (15:00): no longer listed or held back, but the next block is the 2nd (4 h).
    const later = rig({ conf: TWO, store, clock: '2026-11-30T09:30:00Z' });
    assert.deepEqual(later.sweep.status().paused, []);
    const job = runJob(later, part.limited('instamart'), part.ok('zepto'));
    assert.deepEqual(job.sites, ['instamart', 'zepto']);
    assert.deepEqual(later.sweep.status().paused.map((p) => [p.strikes, hoursLeft(later, p)]), [[2, 4]]);
    later.sweep.stop();
  } finally {
    store.close();
  }
  // Unreadable or odd values: no pauses, and the sweep carries on with every site.
  const odd = ['not json', '[1,2]', 'null', '{"instamart":{"until":"soon","strikes":1}}', '{"instamart":{"until":"2026-12-30T00:00:00Z","strikes":0}}', '{"instamart":7}'];
  for (const raw of odd) {
    const s = fakeStore();
    s.setMeta(PAUSE_KEY, raw);
    const x = rig({ conf: TWO, store: s });
    assert.deepEqual(x.sweep.status().paused, [], raw);
    x.t.fireNext();
    assert.deepEqual(x.queue.jobs[0].sites, ['instamart', 'zepto'], raw);
    x.sweep.stop();
  }
  assert.deepEqual(Object.keys(parsePauses('{"instamart":{"until":"2026-12-30T00:00:00Z","strikes":2},"zepto":{"strikes":1}}')), ['instamart']);
  // A store that can't be read (or written) is no pauses, never a crash.
  const broken = rig({ conf: TWO, store: { ...fakeStore(), getMeta: () => { throw new Error('SQLITE_IOERR'); }, setMeta: () => { throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }); } } });
  assert.deepEqual(broken.sweep.status().paused, []);
  runJob(broken, part.limited('instamart'), part.ok('zepto'));
  assert.equal(broken.sweep.status().paused.length, 1, 'held in memory');
  assert.ok(broken.logs.includes('sweep: could not save the paused sites: SQLITE_FULL'), broken.logs.join('\n'));
  broken.sweep.stop();
});

test('only the sweep\'s own jobs pause a site: manual, scheduled and cancelled jobs change nothing; one block is counted once', () => {
  const r = rig({ conf: TWO });
  r.queue.finish(42, outcome(part.limited('instamart'), part.limited('zepto'))); // a manual or scheduled run
  r.t.fireNext();
  r.queue.finish(1, new Error('cancelled')); // the sweep's own job, cancelled
  r.queue.finish(1, outcome(part.limited('instamart'))); // a job ends once; a second report is not its
  assert.deepEqual(r.sweep.status().paused, []);
  assert.equal(r.store.meta.get(PAUSE_KEY), undefined);
  // "Run a sweep now" pressed twice during a sweep job: both queued before the pause began.
  r.t.fireNext(); // job 2
  const f1 = r.sweep.runOnce({ force: true }); // job 3
  const f2 = r.sweep.runOnce({ force: true }); // job 4
  assert.deepEqual(r.queue.jobs.slice(1).map((j) => j.sites.length), [2, 2, 2]);
  r.queue.finish(2, outcome(part.limited('instamart'), part.ok('zepto')));
  const [p] = r.sweep.status().paused;
  r.clock = new Date(r.clock.getTime() + 5 * MIN);
  r.queue.finish(f1.jobId, outcome(part.resting('instamart'), part.ok('zepto')));
  assert.deepEqual(r.sweep.status().paused, [p], 'the same block is not counted twice, and the pause is never shortened');
  r.queue.finish(f2.jobId, outcome(part.ok('instamart'), part.ok('zepto')));
  assert.deepEqual(r.sweep.status().paused, [p], 'nor ended by an answer from before it');
  r.sweep.stop();
});

test('autoPause: false never pauses, and a stored pause is not applied while it is off', () => {
  const r = rig({ conf: { ...TWO, autoPause: false } });
  runJob(r, part.limited('instamart'), part.ok('zepto'));
  assert.deepEqual(r.sweep.status().paused, []);
  assert.equal(r.store.meta.get(PAUSE_KEY), undefined);
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs[1].sites, ['instamart', 'zepto'], "today's behaviour: searched again");
  // A pause made while it was on is not applied while it is off; on again, it holds.
  r.conf = TWO;
  r.queue.finish(2, outcome(part.limited('instamart'), part.ok('zepto')));
  assert.equal(r.sweep.status().paused.length, 1);
  r.conf = { ...TWO, autoPause: false };
  assert.deepEqual(r.sweep.status().paused, []);
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs[2].sites, ['instamart', 'zepto']);
  r.conf = TWO;
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs[3].sites, ['zepto']);
  r.sweep.stop();
});

test('resume ends one pause or all of them now, logs it, looks again soon, and keeps the count', () => {
  const r = rig({ conf: TWO });
  runJob(r, part.limited('instamart'), part.limited('zepto'));
  r.t.fireNext(); // every site paused: it waits ~2 h
  assert.ok(r.t.timers.at(-1).ms > HOUR);
  const st = r.sweep.resume({ site: 'zepto' });
  assert.deepEqual(st.paused.map((p) => p.site), ['instamart']);
  assert.ok(r.logs.includes('sweep: zepto resumed by hand (was paused until 14:00)'), r.logs.join('\n'));
  assert.ok(r.t.timers.at(-1).ms <= 20 * MIN, 'looks again within the usual gap');
  r.t.fireNext();
  assert.deepEqual(r.queue.jobs.at(-1).sites, ['zepto']);
  // A site that isn't paused, or isn't a site: nothing changes, nothing is logged.
  const n = r.logs.length;
  r.sweep.resume({ site: 'zepto' });
  r.sweep.resume({ site: 'nope' });
  assert.equal(r.logs.length, n);
  assert.deepEqual(r.sweep.resume({ all: true }).paused, []);
  assert.ok(r.logs.includes('sweep: instamart resumed by hand (was paused until 14:00)'));
  // The count stays until a clean search: a block right after a resume is the 2nd (4 h).
  r.queue.finish(r.queue.jobs.length, outcome(part.limited('zepto')));
  const [p] = r.sweep.status().paused;
  assert.deepEqual([p.site, p.strikes, hoursLeft(r, p)], ['zepto', 2, 4]);
  r.sweep.stop();
  // Turning autoPause off in Settings also ends a wait for paused sites.
  const q = rig({ conf: TWO });
  runJob(q, part.limited('instamart'), part.limited('zepto'));
  q.t.fireNext();
  assert.equal(q.sweep.status().lastSkip.code, 'paused');
  q.conf = { ...TWO, autoPause: false };
  q.sweep.replan();
  assert.ok(q.t.timers.at(-1).ms <= 20 * MIN, 'looks again within the usual gap');
  q.t.fireNext();
  assert.deepEqual(q.queue.jobs.at(-1).sites, ['instamart', 'zepto']);
  q.sweep.stop();
});

test('GET /api/sweep lists paused sites with their labels; POST /api/sweep/resume ends one or all (400 for an unknown site)', async () => {
  const r = rig({ conf: TWO });
  runJob(r, part.limited('instamart'), part.walled('zepto'));
  const server = await startServer({ port: 0, compare: async () => ({}), sweep: r.sweep });
  const post = (body) => fetch(`${server.url}/api/sweep/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const st = await (await fetch(`${server.url}/api/sweep`)).json();
    const until = new Date(r.clock.getTime() + 2 * HOUR).toISOString();
    assert.deepEqual(st.paused[0], { site: 'instamart', label: 'Instamart', until, strikes: 1, reason: LIMITED });
    assert.deepEqual(st.paused.map((p) => p.label), ['Instamart', 'Zepto']);
    for (const body of [{ site: 'nope' }, {}, { site: 7 }, { all: 'yes' }]) {
      const res = await post(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).field, 'site');
    }
    assert.equal(r.sweep.status().paused.length, 2, 'a refused request changes nothing');
    let res = await post({ site: 'instamart' });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.deepEqual(body.paused.map((p) => [p.site, p.label]), [['zepto', 'Zepto']]);
    assert.equal(typeof body.nextAt, 'string', 'the new status');
    res = await post({ site: 'blinkit' });
    assert.equal(res.status, 200, 'a known site that is not paused: nothing to do');
    body = await (await post({ all: true })).json();
    assert.deepEqual(body.paused, []);
  } finally {
    await server.close();
    r.sweep.stop();
  }
});

test('pause settings are validated with their field names, and bounded', () => {
  const v = (sweep) => validateConfig(completeConfig({ sweep }), DEFAULT_CONFIG.sites);
  const cases = {
    autoPause: [['yes', 1], [true, false]],
    pauseHours: [[0, 0.2, 48.5, '', true, 'x'], [0.25, 2, 24]],
    maxPauseHours: [[1.5, 168.5, '', false], [2, 24, 168]],
  };
  for (const [k, [bad, good]] of Object.entries(cases)) {
    for (const x of bad) assert.equal(v({ [k]: x })?.field, `sweep.${k}`, `${k}=${JSON.stringify(x)}`);
    for (const x of good) assert.equal(v({ [k]: x }), null, `${k}=${JSON.stringify(x)}`);
  }
  assert.equal(v({ pauseHours: 6, maxPauseHours: 4 })?.error, 'the longest pause must be 6 (the first pause) to 168 hours');
  assert.equal(v({ pauseHours: 48 })?.field, 'sweep.maxPauseHours', 'a first pause longer than the longest one names the longest');
  assert.equal(v({ pauseHours: 48, maxPauseHours: 48 }), null);
  assert.equal(v({ pauseHours: 0.25, maxPauseHours: 0.5 }), null);
  const b = sweepSettings({ sites: ['a'], sweep: { pauseHours: 100, maxPauseHours: 1 } });
  assert.deepEqual([b.pauseHours, b.maxPauseHours], [48, 48]);
  assert.equal(sweepSettings({ sites: ['a'], sweep: { pauseHours: 0.1 } }).pauseHours, 0.25);
  assert.equal(sweepSettings({ sites: ['a'], sweep: { maxPauseHours: 500 } }).maxPauseHours, 168);
  assert.equal(sweepSettings({ sites: ['a'], sweep: { autoPause: false } }).autoPause, false);
});
