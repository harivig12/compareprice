// Activity: what every job checked (src/activity.js, src/activity-view.js, src/resources.js).
// Offline: temp stores, fake runs and injected readers; nothing touches a site or the real machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '../src/store.js';
import { JobQueue } from '../src/jobs.js';
import { createRecorder, buildRecord, startedByText, startedByOf, durationText, LEGACY_NOTE } from '../src/activity.js';
import { createActivityView, dayBounds, nextRuns } from '../src/activity-view.js';
import { createSampler, browserFromArgv, cgroupCpuUsec, cgroupMemoryBytes } from '../src/resources.js';
import { startSweep } from '../src/sweep.js';
import { startServer } from '../src/server.js';

const LABELS = { instamart: 'Instamart', jiomart: 'JioMart', amazon: 'Amazon Now', kpn: 'KPN Fresh', milkbasket: 'Milkbasket', zepto: 'Zepto', bigbasket: 'BigBasket' };
const labelOf = (s) => LABELS[s] ?? s;
const accountName = (site, id) => (id === 'main' ? 'Main' : id === 'a2' ? 'da' : null);

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jhola-activity-'));
  mkdirSync(join(dir, 'results'));
  const store = openStore(join(dir, 'basket.db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

const line = (query, price, extra = {}) => ({
  query, qty: 1, status: 'ok', lineTotal: price,
  product: { name: `${query} brand 1kg`, price, mrp: price + 10, packSize: 1000, packUnit: 'g', packLabel: '1000g', confidence: 0.9 },
  ...extra,
});
const missLine = (query, status = 'no-results') => ({ query, qty: 1, status, lineTotal: null, product: null });

/** A two-product search like job 777: Instamart's second account rate-limited, JioMart timed out on besan. */
function searchResult() {
  return {
    generatedAt: '2026-11-30T11:44:41.992Z',
    elapsedMs: 161550,
    basket: [{ query: 'detergent powder', qty: 1, product: { brand: null } }, { query: 'besan', qty: 1, product: { brand: null } }],
    platforms: [
      { platform: 'amazon', label: 'Amazon Now', total: 180, fulfilledLines: 2, totalLines: 2, lines: [line('detergent powder', 90, { history: { tag: 'new-low' } }), line('besan', 90)] },
      { platform: 'kpn', label: 'KPN Fresh', total: 59, fulfilledLines: 1, totalLines: 2, lines: [line('detergent powder', 59), missLine('besan', 'no-match')] },
      {
        platform: 'jiomart', label: 'JioMart', total: 645, fulfilledLines: 1, totalLines: 2, lines: [line('detergent powder', 645), missLine('besan')],
        failures: [{ query: 'besan', kind: 'timeout', message: 'jiomart: timed out after 20000 ms' }],
      },
      {
        platform: 'instamart', label: 'Instamart', total: 700, fulfilledLines: 2, totalLines: 2, perAccount: true, lines: [line('detergent powder', 350), line('besan', 350)],
        failures: [
          { query: 'detergent powder', kind: 'blocked', message: 'instamart: rate limited (statusCode 429 in body) (account "da")', account: 'a2' },
          { query: 'besan', kind: 'blocked', message: 'skipped after "detergent powder": instamart: rate limited (statusCode 429 in body) (account "da")', account: 'a2' },
        ],
      },
    ],
    winner: { platform: 'amazon', total: 180, label: 'Amazon Now' },
    runnerUp: { platform: 'instamart', total: 700, label: 'Instamart' },
    deals: [],
    alternatives: [],
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

function rig(t, run) {
  const { dir, store } = temp(t);
  const queue = new JobQueue({ run, store });
  const logs = [];
  const rec = createRecorder({ store, queue, labelOf, accountName, sampler: false, log: (m) => logs.push(m) });
  t.after(() => rec.stop());
  const view = createActivityView({ store, resultsDir: join(dir, 'results'), labelOf, accountName });
  return { dir, store, queue, rec, view, logs };
}

const activityRow = (store, id) => store.db.prepare('SELECT * FROM job_activity WHERE job_id = ?').get(id);

test('a search job records what started it, each site and account, and a one-line outcome', async (t) => {
  const r = rig(t, async ({ onProgress }) => {
    onProgress({ type: 'site-start', site: 'jiomart', total: 2 });
    onProgress({ type: 'query', site: 'jiomart', query: 'besan', index: 2, total: 2 });
    onProgress({ type: 'retry', site: 'instamart', query: 'detergent powder', kind: 'blocked', message: 'instamart: rate limited (statusCode 429 in body)', account: 'da' });
    onProgress({ type: 'wait', site: 'kpn', waitMs: 4000, reason: 'paced' });
    onProgress({ type: 'site-done', site: 'jiomart', ok: true });
    return searchResult();
  });
  const id = r.queue.enqueue({ items: 'detergent powder\nbesan', sites: ['amazon', 'kpn', 'jiomart', 'instamart'], meta: { by: 'button', button: 'fresh' } });
  await settle();
  const row = activityRow(r.store, id);
  assert.ok(row, 'a row is written');
  assert.deepEqual(JSON.parse(row.started_by), { by: 'button', trigger: 'manual', button: 'fresh', label: 'Get fresh prices' });
  assert.equal(row.result, 'partly');
  assert.match(row.outcome, /^2 products × 4 sites · 6\/8 found · Amazon Now cheapest ₹180/);
  assert.match(row.outcome, /JioMart timed out on besan/);
  assert.match(row.outcome, /Instamart rate-limited \(second account\)/);
  assert.match(row.outcome, /prices? saved/);
  const ev = JSON.parse(row.events);
  assert.equal(ev.length, 5);
  assert.deepEqual(Object.keys(ev[2]).sort(), ['account', 'at', 'kind', 'message', 'query', 'site', 'type']);

  const d = r.view.job(id, { tz: 'Asia/Kolkata' });
  const who = d.details.checks.map((c) => `${c.who}|${c.status}`);
  assert.deepEqual(who, ['Amazon Now|done', 'KPN Fresh|done', 'JioMart|failed', 'Instamart · Main|done', 'Instamart · second account (da)|failed']);
  const second = d.details.checks.at(-1);
  assert.match(second.text, /“rate limited \(statusCode 429 in body\)”/);
  assert.match(second.text, /retried once/);
  assert.match(second.text, /besan skipped/);
  assert.match(d.details.checks[1].text, /besan: no match \(the site answered\)/);
  assert.match(d.details.checks[1].text, /waited 4 s/);
  assert.equal(d.details.after.find((a) => a.what === 'Totals').text, 'Amazon Now ₹180 · runner-up Instamart ₹700');
  assert.equal(d.details.after.find((a) => a.what === 'Cheaper other brands').text, 'no line names a brand');
  assert.match(d.details.after.find((a) => a.what === 'New lows').text, /detergent powder at Amazon Now/);
  assert.equal(d.legacy, false);
  assert.equal(d.resources, null, 'no sampler here: not measured');
  assert.equal(d.hasResult, true);
});

test('prices saved come from prices.job_id; a clean run is "Done"', async (t) => {
  const clean = searchResult();
  clean.platforms = clean.platforms.filter((p) => p.platform === 'amazon');
  const r = rig(t, async () => clean);
  const id = r.queue.enqueue({ items: 'detergent powder\nbesan', sites: ['amazon'], trigger: 'schedule', meta: { by: 'schedule', schedule: { name: 'daily-check', time: '10:00' } } });
  await settle();
  const row = activityRow(r.store, id);
  const saved = r.store.db.prepare('SELECT COUNT(*) AS n FROM prices WHERE job_id = ?').get(id).n;
  assert.equal(saved, 2);
  assert.equal(row.result, 'done');
  // (The queue's store.annotate() tags both first-seen prices as new lows.)
  assert.equal(row.outcome, '2 products × 1 site · 2/2 found · Amazon Now cheapest ₹180 · 2 prices saved · 2 new lows');
  assert.equal(startedByText(JSON.parse(row.started_by)), 'started by the schedule “daily-check” at 10:00');
});

test('a sweep passes why it picked each product; the record keeps it', async (t) => {
  const { store } = temp(t);
  const enqueued = [];
  const queue = { store, current: () => null, pending: () => [], enqueue(job) { enqueued.push(job); return enqueued.length; } };
  const sweep = startSweep({
    queue, store, getConfig: () => ({ timezone: 'Asia/Kolkata', sites: ['zepto', 'kpn'], sweep: { minItems: 2, maxItems: 2 } }),
    random: () => 0, setTimer: () => null, clearTimer: () => {},
  });
  t.after(() => sweep.stop());
  const out = sweep.runOnce();
  assert.equal(out.items.length, 2);
  const m = enqueued[0].meta;
  assert.equal(m.by, 'sweep');
  assert.deepEqual(m.sweep, { minItems: 2, maxItems: 2, minGapMinutes: 5, maxGapMinutes: 20, staleHours: 24 });
  assert.equal(m.why.length, 2);
  assert.deepEqual([m.why[0].reason, m.why[0].missing], ['missing', ['zepto', 'kpn']], 'nothing is saved: missing on both sites');
  const sb = startedByOf('sweep', m);
  assert.equal(startedByText(sb), 'started by the catalogue sweep (2–2 products every 5–20 min)');
  const forced = sweep.runOnce({ force: true });
  assert.ok(forced.jobId);
  assert.equal(startedByText(startedByOf('sweep', enqueued[1].meta)), 'started by you: “Run a sweep now”');

  // In the detail view, the reasons read as words.
  const r = rig(t, async () => searchResult());
  const id = r.queue.enqueue({ items: 'besan', sites: ['kpn'], trigger: 'sweep', meta: { by: 'sweep', why: [{ item: 'besan', reason: 'missing', missing: ['kpn'], newest: '2026-11-29T11:17:00Z' }, { item: 'detergent powder', reason: 'stale', missing: [], newest: '2026-11-29T11:17:00Z', staleHours: 24 }] } });
  await settle();
  const d = r.view.job(id, { tz: 'Asia/Kolkata' });
  assert.deepEqual(d.details.why, [
    { item: 'besan', text: 'missing on 1 site: KPN Fresh' },
    { item: 'detergent powder', text: 'stale: newest price 29 Nov, 16:47 (older than 24 h)' },
  ]);
  assert.doesNotMatch(d.outcome, /Amazon Now cheapest/, 'a sweep row leaves the cheapest to its panel');
});

test('an offer check records each site and account; a follow-up nests under its parent', async (t) => {
  const r = rig(t, async ({ trigger }) => (trigger === 'offers'
    ? {
      kind: 'offers', generatedAt: new Date().toISOString(), platforms: [], offers: [
        { site: 'instamart', account: 'main', name: 'Main', deals: 0, scanned: 0, note: 'the home feed had no products', offers: 36, cart: 'probe' },
        { site: 'milkbasket', account: 'main', name: 'Main', deals: 58, scanned: 43 },
        { site: 'zepto', account: 'main', name: 'Main', deals: 0, scanned: 0, warning: 'zepto: the page holds no cart id (is the account still signed in?)' },
        { site: 'bigbasket', account: 'main', name: 'Main', deals: 259, scanned: 340 },
      ],
    }
    : { kind: 'ai-labels', generatedAt: new Date().toISOString(), labelled: 29, calls: 1 }));
  const id = r.queue.enqueue({ items: '', sites: null, trigger: 'offers', meta: { by: 'offer-time', time: '18:00' } });
  await settle();
  const kid = r.queue.enqueue({ items: '', sites: null, trigger: 'ai-labels', meta: { by: 'after', parent: { id, trigger: 'offers' } } });
  await settle();
  const row = activityRow(r.store, id);
  assert.equal(row.outcome, '4 accounts on 4 sites · Instamart 36 coupons · Milkbasket 58 deals · Zepto not read · BigBasket 259 storefront offers');
  assert.equal(row.result, 'partly');
  assert.equal(activityRow(r.store, kid).outcome, '29 product titles labelled in 1 call');

  const tz = 'Asia/Kolkata';
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const day = r.view.day({ day: today, tz });
  assert.equal(day.rows.length, 1, 'the follow-up is not a row of its own');
  assert.deepEqual(day.rows[0].children.map((c) => [c.id, c.title, c.startedByText]), [[kid, `AI labels #${kid}`, `after offer check #${id}`]]);
  assert.equal(day.counts.all, 1);
  assert.equal(day.counts.ai, 1);
  assert.equal(day.counts.offers, 1);
  assert.equal(day.counts.problems, 1);
  // A filter lists matching jobs flat, the follow-up too.
  assert.deepEqual(r.view.day({ day: today, tz, filter: 'ai' }).rows.map((x) => x.id), [kid]);
  const detail = r.view.job(id, { tz });
  assert.deepEqual(detail.details.checks.map((c) => `${c.who}|${c.status}`), ['Instamart · Main|done', 'Milkbasket · Main|done', 'Zepto · Main|failed', 'BigBasket · Main|done']);
  assert.match(detail.details.checks[2].text, /coupons and payment offers not read: “the page holds no cart id/);
  assert.deepEqual(detail.children.map((c) => c.id), [kid]);
});

test('the result word and outcome line for each kind', () => {
  const job = (trigger, status = 'done', error = null) => ({ id: 1, trigger, status, error });
  assert.deepEqual(buildRecord({ job: job('sweep', 'failed', 'boom'), outcome: new Error('boom') }).result, 'failed');
  assert.equal(buildRecord({ job: job('sweep', 'cancelled', 'cancelled') }).outcome, 'Stopped before it finished; nothing more was saved');
  assert.equal(buildRecord({ job: job('sweep', 'cancelled', 'cancelled') }).result, 'skipped');
  assert.equal(buildRecord({ job: job('manual', 'interrupted') }).result, 'failed');
  const sp = buildRecord({ job: job('same-product'), outcome: { asked: 0, flagged: 0, calls: 0, skipped: 'Nothing borderline to check' } });
  assert.deepEqual([sp.outcome, sp.result], ['nothing borderline, no AI call', 'done']);
  const sp2 = buildRecord({ job: job('same-product'), outcome: { asked: 1, flagged: 1, calls: 1 } });
  assert.equal(sp2.outcome, '1 borderline match, in 1 AI call (only the two titles are sent) · 1 flagged, demoted on Compare');
  assert.equal(sp2.details.checks[1].status, 'flagged');
  assert.equal(buildRecord({ job: job('offer-rules'), outcome: { read: 0, calls: 0 } }).outcome, 'nothing new to read, no AI call');
  const off = buildRecord({ job: job('same-product'), outcome: { skipped: 'Match checks are off (ai.md: check matches: no)' } });
  assert.equal(off.result, 'skipped');
  const add = buildRecord({ job: job('scheduled-add'), labelOf, accountName, outcome: { kind: 'scheduled-add', lines: [{ key: 'milkbasket:a2', name: 'Aavin Milk 500 ml', qty: 2, status: 'failed', reason: 'milkbasket: this account is not signed in', kind: 'session' }] } });
  assert.deepEqual([add.outcome, add.result], ['Aavin Milk 500 ml × 2 · not added, nothing changed', 'failed']);
  assert.equal(add.details.account, 'Milkbasket · second account (da)');
  assert.equal(add.details.checks.at(-1).text, 'never: a scheduled add stops at the basket');
  const ok = buildRecord({ job: job('scheduled-add'), outcome: { lines: [{ key: 'milkbasket:main', name: 'Milk', qty: 2, status: 'added', had: 0, now: 2 }] } });
  assert.deepEqual([ok.outcome, ok.result], ['Milk × 2 · in the basket', 'done']);
  // Every site failing and nothing found is "Failed"; a resting site alone is "Skipped".
  const dead = searchResult();
  dead.platforms = [{ platform: 'zepto', label: 'Zepto', total: null, fulfilledLines: 0, totalLines: 2, lines: [missLine('a'), missLine('b')], error: 'a: zepto: timed out after 20000 ms', errorKind: 'timeout', failures: [{ query: 'a', kind: 'timeout', message: 'zepto: timed out after 20000 ms' }, { query: 'b', kind: 'timeout', message: 'zepto: timed out after 20000 ms' }] }];
  dead.winner = null;
  assert.equal(buildRecord({ job: job('sweep'), outcome: dead, pricesSaved: 0 }).result, 'failed');
  const rest = structuredClone(dead);
  rest.platforms[0].failures = [{ query: 'a', kind: 'blocked', code: 'resting', message: 'zepto: resting until 17:39 after a block' }];
  const rr = buildRecord({ job: job('sweep'), outcome: rest, pricesSaved: 0 });
  assert.equal(rr.result, 'skipped');
  assert.match(rr.outcome, /Zepto skipped: resting until 17:39/);
  assert.equal(durationText(162_000), '2 min 42 s');
  assert.equal(durationText(400), 'under 1 s');
});

test('the sampler keeps peaks from injected readers, and null when a figure cannot be read', () => {
  let t = 0;
  let usec = 0;
  let mem = 1000 * 1024 ** 2;
  let browsers = [{ pid: 1, profile: 'chrome-profile', headed: false }];
  const s = createSampler({
    readers: { cpuUsec: () => usec, memoryBytes: () => mem, browsers: () => browsers, cores: () => 8 },
    clock: () => t, setTimer: null,
  });
  s.start();
  t = 3000; usec += 18_000_000; mem = 2600 * 1024 ** 2; browsers = [...browsers, { pid: 2, profile: 'bigbasket', headed: true }]; s.tick(); // 6 cores
  t = 6000; usec += 6_000_000; mem = 1500 * 1024 ** 2; browsers = []; s.tick(); // 2 cores
  t = 9000;
  const out = s.stop();
  assert.equal(out.peakCores, 6);
  assert.equal(out.avgCores, 2.7, '24 s of CPU over 9 s');
  assert.equal(out.peakMB, 2600);
  assert.equal(out.cores, 8);
  assert.equal(out.browsersOpened, 2);
  assert.equal(out.browserSeconds, 3, 'only the 3 s between two samples that both had a browser… counted at the sample');
  assert.deepEqual(out.browsers, [{ profile: 'chrome-profile', headed: false }, { profile: 'bigbasket', headed: true }]);
  assert.equal(out.seconds, 9);

  const none = createSampler({ readers: { cpuUsec: () => null, memoryBytes: () => { throw new Error('EACCES'); }, browsers: () => null, cores: () => null }, setTimer: null });
  none.start();
  none.tick();
  const n = none.stop();
  assert.deepEqual([n.peakCores, n.avgCores, n.peakMB, n.browsersOpened, n.browserSeconds, n.browsers, n.cores], [null, null, null, null, null, null, null]);

  assert.equal(cgroupCpuUsec('usage_usec 12345\nuser_usec 1\n'), 12345);
  assert.equal(cgroupCpuUsec(null), null);
  assert.equal(cgroupMemoryBytes('2048\n'), 2048);
  assert.equal(cgroupMemoryBytes('max'), null);
  assert.deepEqual(browserFromArgv(7, ['/opt/google/chrome/chrome', '--headless=new', '--user-data-dir=/data/profiles/instamart-a2']), { pid: 7, profile: 'instamart-a2', headed: false });
  assert.deepEqual(browserFromArgv(8, ['/usr/bin/chromium', '--user-data-dir=/data/profiles/bigbasket']), { pid: 8, profile: 'bigbasket', headed: true });
  assert.equal(browserFromArgv(9, ['/opt/google/chrome/chrome', '--type=renderer']), null);
  assert.equal(browserFromArgv(10, ['/opt/google/chrome/chrome_crashpad_handler', '--database=x']), null);
  assert.equal(browserFromArgv(11, ['node', 'src/cli.js', 'serve']), null);
});

test('a running job with a sampler records its resources', async (t) => {
  const { store } = temp(t);
  let usec = 0;
  const queue = new JobQueue({ store, run: async () => { usec += 3_000_000; return { kind: 'ai-labels', labelled: 1, calls: 1 }; } });
  const rec = createRecorder({ store, queue, sampler: { readers: { cpuUsec: () => usec, memoryBytes: () => 5 * 1024 ** 2, browsers: () => [], cores: () => 4 }, setTimer: null } });
  t.after(() => rec.stop());
  const id = queue.enqueue({ items: '', sites: null, trigger: 'ai-labels', meta: { by: 'button', button: 'label-now' } });
  await settle();
  const res = JSON.parse(activityRow(store, id).resources);
  assert.equal(res.peakMB, 5);
  assert.equal(res.browsersOpened, 0);
  assert.equal(res.cores, 4);
  assert.equal(typeof res.peakCores, 'number');
});

test('sweep skips are recorded once per reason change, with the value and when it looks again', (t) => {
  const { store } = temp(t);
  const skips = [];
  let load = 0.88;
  let free = 40 * 1024 ** 3;
  let busy = false;
  const clock = new Date('2026-11-30T12:46:00Z'); // 18:16 IST
  const timers = [];
  const sweep = startSweep({
    queue: { store, current: () => (busy ? { id: 1 } : null), pending: () => [], enqueue: () => 1 },
    store, getConfig: () => ({ timezone: 'Asia/Kolkata', sites: ['zepto'], sweep: {} }),
    random: () => 0.5, now: () => clock, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {},
    loadPerCore: () => load, freeBytes: () => free, onSkip: (s) => skips.push(s),
  });
  t.after(() => sweep.stop());
  const fire = () => timers.at(-1).fn();
  fire();
  fire();
  load = 1.2;
  fire();
  assert.equal(skips.length, 1, 'the same reason (another load) is one row');
  assert.equal(skips[0].code, 'pc-busy');
  assert.equal(skips[0].value, 0.88);
  assert.equal(skips[0].limit, 0.6);
  assert.ok(Date.parse(skips[0].nextAt) > clock.getTime());
  assert.deepEqual(skips[0].checks.map((c) => `${c.what}|${c.status}`), ['Switched on|done', 'Sweep hours|done', 'Runs today|done', 'Queue|done', 'Disk|done', 'PC load|failed']);
  free = 2 * 1024 ** 3;
  fire();
  assert.equal(skips.length, 2);
  assert.equal(skips[1].code, 'low-disk');
  busy = true;
  fire();
  assert.equal(skips.length, 2, 'waiting behind another job is not a row');

  // Stored and shown as a row of its own.
  const queue = new JobQueue({ store, run: async () => ({}) });
  const rec = createRecorder({ store, queue, sampler: false });
  t.after(() => rec.stop());
  rec.recordSkip(skips[0]);
  const view = createActivityView({ store });
  const day = view.day({ day: '2026-11-30', tz: 'Asia/Kolkata', filter: 'sweeps' });
  assert.equal(day.rows.length, 1);
  assert.equal(day.rows[0].kind, 'skip');
  assert.equal(day.rows[0].result, 'skipped');
  assert.match(day.rows[0].outcome, /^Not started: the PC is busy \(load 0\.88 per core, limit 0\.6\) · looks again at 18:\d\d$/);
  assert.equal(day.counts.problems, 0, 'a skip is not a problem');
});

test('days are grouped in config.timezone (Asia/Kolkata), newest first', async (t) => {
  const r = rig(t, async () => ({ kind: 'ai-labels', labelled: 0, calls: 0, skipped: 'nothing new' }));
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(r.queue.enqueue({ items: '', sites: null, trigger: 'ai-labels' }));
  await settle();
  await settle();
  const at = r.store.db.prepare('UPDATE jobs SET created_at = ? WHERE id = ?');
  at.run('2026-11-29T18:20:00.000Z', ids[0]); // 29 Nov 23:50 IST
  at.run('2026-11-29T18:40:00.000Z', ids[1]); // 30 Nov 00:10 IST
  at.run('2026-11-30T18:20:00.000Z', ids[2]); // 30 Nov 23:50 IST
  assert.deepEqual(dayBounds('2026-11-30', 'Asia/Kolkata'), ['2026-11-29T18:30:00.000Z', '2026-11-30T18:30:00.000Z']);
  assert.deepEqual(r.view.day({ day: '2026-11-30', tz: 'Asia/Kolkata' }).rows.map((x) => x.id), [ids[2], ids[1]]);
  assert.deepEqual(r.view.day({ day: '2026-11-29', tz: 'Asia/Kolkata' }).rows.map((x) => x.id), [ids[0]]);
  assert.deepEqual(r.view.day({ day: '2026-11-30', tz: 'UTC' }).rows.map((x) => x.id), [ids[2]]);
});

test('old jobs are built at read time from the jobs table and their results file, and marked', async (t) => {
  const { dir, store } = temp(t);
  const id = store.createJob({ sites: ['amazon', 'kpn', 'jiomart', 'instamart'], items: 'detergent powder\nbesan', trigger: 'sweep' });
  store.updateJob(id, { status: 'running', startedAt: '2026-11-30T11:42:00.000Z' });
  const result = searchResult();
  store.recordResult(result, { jobId: id, trigger: 'sweep' });
  store.updateJob(id, { status: 'done', finishedAt: '2026-11-30T11:44:42.000Z', summary: { winner: result.winner, unavailable: [] } });
  writeFileSync(join(dir, 'results', `2026-11-30T11-44-41-992Z-job${id}-sweep.json`), JSON.stringify({ job: { id, trigger: 'sweep' }, result }));
  const kid = store.createJob({ items: '', trigger: 'same-product' });
  store.updateJob(kid, { status: 'done', startedAt: '2026-11-30T11:44:42.100Z', finishedAt: '2026-11-30T11:44:42.200Z' });
  writeFileSync(join(dir, 'results', `2026-11-30T11-44-42-089Z-job${kid}-same-product.json`), JSON.stringify({ job: { id: kid }, result: { kind: 'ai-labels', sub: 'same-product', asked: 0, flagged: 0, calls: 0, skipped: 'Nothing borderline to check' } }));
  const gone = store.createJob({ items: 'x', trigger: 'manual' });
  store.updateJob(gone, { status: 'done', finishedAt: '2026-11-30T12:00:00.000Z', summary: { winner: { platform: 'kpn', total: 50 }, unavailable: [] } });
  const at = store.db.prepare('UPDATE jobs SET created_at = ? WHERE id = ?');
  at.run('2026-11-30T11:42:00.000Z', id);
  at.run('2026-11-30T11:44:42.150Z', kid);
  at.run('2026-11-30T11:59:00.000Z', gone);
  const before = ['jobs', 'prices'].map((tb) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n);

  const view = createActivityView({ store, resultsDir: join(dir, 'results'), labelOf, accountName });
  const day = view.day({ day: '2026-11-30', tz: 'Asia/Kolkata' });
  const row = day.rows.find((x) => x.id === id);
  assert.equal(row.legacy, true);
  assert.equal(row.legacyNote, LEGACY_NOTE);
  assert.equal(row.startedByText, 'started by the catalogue sweep');
  assert.equal(row.took, '2 min 42 s');
  assert.equal(row.pricesSaved, 6);
  assert.match(row.outcome, /^2 products × 4 sites · 6\/8 found · .*6 prices saved/);
  assert.equal(row.result, 'partly');
  assert.deepEqual(row.children.map((c) => [c.id, c.outcome]), [[kid, 'nothing borderline, no AI call']], 'the follow-up right after it nests under it');
  const g = day.rows.find((x) => x.id === gone);
  assert.match(g.outcome, /KPN Fresh cheapest ₹50 · \(the results file is no longer kept\)/);
  assert.equal(view.job(id, { tz: 'Asia/Kolkata' }).details.checks.length, 5);
  assert.equal(view.savedResult(id).winner.platform, 'amazon');

  // Reading never writes: no activity row is made for an old job, nothing is removed.
  const after = ['jobs', 'prices'].map((tb) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n);
  assert.deepEqual(after, before);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM job_activity').get().n, 0);
});

test('recording only ever adds rows: no DELETE, DROP or file removal in the activity code', async (t) => {
  for (const f of ['src/activity.js', 'src/activity-view.js', 'src/resources.js']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bDELETE\b|\bDROP\b|\bTRUNCATE\b|unlink|rmSync/, f);
  }
  const r = rig(t, async () => searchResult());
  for (let i = 0; i < 3; i++) r.queue.enqueue({ items: 'besan', sites: ['amazon'], trigger: 'sweep', meta: { by: 'sweep' } });
  await settle();
  await settle();
  const n = (tb) => r.store.db.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n;
  assert.deepEqual([n('jobs'), n('job_activity')], [3, 3]);
  // A recorded row is kept when the job's record is written again (no re-insert, no delete).
  r.rec.record({ job: r.store.getJob(1), outcome: searchResult() });
  assert.deepEqual([n('jobs'), n('job_activity')], [3, 3]);
  const prices = n('prices');
  r.view.day({ day: '2026-11-30', tz: 'Asia/Kolkata' });
  assert.equal(n('prices'), prices);
});

test('a caller without meta still works; events are capped', async (t) => {
  const r = rig(t, async ({ onProgress }) => {
    for (let i = 0; i < 260; i++) onProgress({ type: 'query', site: 'kpn', query: `q${i}`, index: i, total: 260 });
    return searchResult();
  });
  const id = r.queue.enqueue({ items: 'besan', sites: ['kpn'] });
  await settle();
  const row = activityRow(r.store, id);
  assert.equal(JSON.parse(row.started_by).by, 'unknown');
  assert.equal(JSON.parse(row.events).length, 200);
  assert.equal(JSON.parse(row.details).eventsDropped, 60);
  assert.equal(startedByText(JSON.parse(row.started_by)), 'started by hand (which button was not recorded)');
});

test('what runs next: the sweep, the offer times, schedules and scheduled adds', () => {
  const now = Date.parse('2026-11-30T12:46:00Z'); // 18:16 IST
  const cfg = { timezone: 'Asia/Kolkata', deals: { times: ['07:00', '18:00'] }, schedules: [{ name: 'daily-check', times: ['10:00'], enabled: true }, { name: 'off', times: ['19:00'], enabled: false }] };
  const n = nextRuns({ cfg, sweepStatus: { enabled: true, nextAt: '2026-11-30T12:54:00Z' }, now, offerTimes: (c) => c.deals.times });
  assert.equal(n.sweep.text, '18:24');
  assert.equal(n.offers.text, 'tomorrow 07:00');
  assert.deepEqual(n.schedules.map((s) => [s.name, s.text]), [['daily-check', 'tomorrow 10:00']]);
  assert.equal(n.scheduledAdds, null);
  assert.equal(nextRuns({ cfg, sweepStatus: { enabled: false, nextAt: 'x' }, now }).sweep, null);
});

test('GET /api/activity and /api/activity/<id>: day, filters, counts, now and next', async (t) => {
  const { dir, store } = temp(t);
  const queue = new JobQueue({ store, run: async ({ trigger }) => (trigger === 'same-product' ? { kind: 'ai-labels', sub: 'same-product', asked: 0, flagged: 0, calls: 0, skipped: 'Nothing borderline to check' } : searchResult()) });
  const rec = createRecorder({ store, queue, labelOf, accountName, sampler: false });
  const server = await startServer({
    port: 0, store, queue, dataDir: dir, activity: rec,
    getConfig: () => ({ timezone: 'Asia/Kolkata', schedules: [], deals: { times: [] }, sites: [], location: {}, basket: '' }),
    loadLatest: () => null,
  });
  t.after(async () => { rec.stop(); await server.close(); });
  const post = await fetch(`${server.url}/api/compare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: 'besan', platforms: ['amazon'], from: 'fresh' }) });
  const { jobId } = await post.json();
  await settle();
  queue.enqueue({ items: '', sites: null, trigger: 'same-product', meta: { by: 'after', parent: { id: jobId, trigger: 'manual' } } });
  await settle();
  const a = await (await fetch(`${server.url}/api/activity`)).json();
  assert.equal(a.timezone, 'Asia/Kolkata');
  assert.equal(a.day, a.today);
  assert.equal(a.rows.length, 1);
  assert.equal(a.rows[0].startedByText, 'started by you: “Get fresh prices”');
  assert.equal(a.rows[0].children.length, 1);
  assert.deepEqual(a.counts, { all: 1, searches: 1, sweeps: 0, offers: 0, ai: 1, problems: 1 });
  assert.deepEqual(a.results, { done: 0, partly: 1, failed: 0, skipped: 0 });
  assert.equal(a.now.running, null);
  assert.equal(a.now.lastFinished.trigger, 'same-product');
  assert.equal(a.now.lastFinished.title, 'Same-product check after the search');
  assert.deepEqual(a.next, { sweep: null, offers: null, schedules: [], scheduledAdds: null });
  assert.ok(a.commonProblems.some((p) => /timing out/.test(p.text)));
  const p = await (await fetch(`${server.url}/api/activity?filter=problems`)).json();
  assert.deepEqual(p.rows.map((x) => x.id), [jobId]);
  assert.equal((await fetch(`${server.url}/api/activity?filter=nope`)).status, 400);
  assert.equal((await fetch(`${server.url}/api/activity?day=30-11-2026`)).status, 400);
  const d = await (await fetch(`${server.url}/api/activity/${jobId}`)).json();
  assert.equal(d.id, jobId);
  assert.ok(d.events.length >= 0);
  assert.equal(d.details.checks.length, 5);
  assert.equal((await fetch(`${server.url}/api/activity/999`)).status, 404);
  // "Show on Compare": the job's result, from memory or its results file.
  const res = await fetch(`${server.url}/api/result?jobId=${jobId}`);
  assert.equal(res.status, 200);
  const page = await fetch(`${server.url}/activity`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Activity/);
});
