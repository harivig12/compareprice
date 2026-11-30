import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startService, summarize } from '../src/service.js';

const RESULT = (generatedAt) => ({
  generatedAt,
  elapsedMs: 1200,
  pincode: '600045',
  basket: [{ query: 'toor dal 1kg', qty: 1 }],
  winner: { platform: 'zepto', total: 154, label: 'Zepto' },
  platforms: [
    { platform: 'zepto', total: 154, fulfilledLines: 1, totalLines: 1, lines: [{ query: 'toor dal 1kg', status: 'ok', product: { price: 154, packSize: 1000, packUnit: 'g', name: 'BestValue Toor Dal 1 kg', packLabel: '1000g' } }] },
    { platform: 'bigbasket', total: 0, fulfilledLines: 0, totalLines: 1, failed: true, error: 'toor dal 1kg: bigbasket: bot protection page', errorKind: 'blocked', lines: [] },
  ],
});

test('a scheduled time enqueues the configured basket and the run is written to results/ and runs.jsonl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'basket-svc-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    basket: 'toor dal 1kg\n',
    timezone: 'Asia/Kolkata',
    schedules: [{ name: 'morning', sites: ['zepto', 'bigbasket'], times: ['07:00'] }],
  }));
  // 06:59:50 IST, then 07:00:20 IST
  let clock = new Date('2026-11-19T01:29:50Z');
  const calls = [];
  const logs = [];
  const svc = await startService({
    dataDir: dir,
    port: 0,
    tickMs: 60_000,
    now: () => clock,
    log: (m) => logs.push(m),
    run: async (opts) => { calls.push(opts); return RESULT('2026-11-19T01:30:25.000Z'); },
  });
  try {
    assert.equal(calls.length, 0, 'nothing fires before 07:00');
    clock = new Date('2026-11-19T01:30:20Z');
    svc.scheduler.tick();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls.length, 1, '07:00 fired once');
    assert.deepEqual(calls[0].platforms, ['zepto', 'bigbasket']);
    assert.equal(calls[0].items, 'toor dal 1kg\n');

    const files = readdirSync(join(dir, 'results'));
    const resultFile = files.find((f) => /job\d+-schedule\.json$/.test(f));
    assert.ok(resultFile, `result file written: ${files}`);
    const saved = JSON.parse(readFileSync(join(dir, 'results', resultFile), 'utf8'));
    assert.equal(saved.job.trigger, 'schedule');
    assert.equal(saved.result.winner.platform, 'zepto');
    assert.equal(saved.result.platforms[0].lines[0].history.tag, 'new-low', 'annotated with history');

    const lines = readFileSync(join(dir, 'results', 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].trigger, 'schedule');
    assert.deepEqual(lines[0].sites.map((s) => [s.platform, s.errorKind]), [['zepto', null], ['bigbasket', 'blocked']]);
    assert.deepEqual(lines[0].sites[0].newLows, ['toor dal 1kg']);

    // History is queryable over the API.
    const h = await (await fetch(`${svc.server.url}/api/history?q=toor%20dal%201kg`)).json();
    assert.equal(h.sites.zepto.lowUnitPrice, 154);
    assert.equal(h.sites.zepto.seenAt, '2026-11-19T01:30:25.000Z');

    // Same window again: no double fire.
    svc.scheduler.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 1);
    assert.ok(logs.some((l) => /schedules: morning 07:00/.test(l)));
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a write that fails (full disk) is one log line, never a crash: runs.jsonl, results/*.json, last-result.json', async () => {
  // 2026-11-28/29: ENOSPC thrown from a job's 'done' handler ended the process.
  const dir = mkdtempSync(join(tmpdir(), 'basket-svc-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ basket: 'toor dal 1kg\n', schedules: [], sweep: { enabled: false } }));
  const logs = [];
  let n = 0;
  const svc = await startService({ dataDir: dir, port: 0, log: (m) => logs.push(m), run: async () => { n++; return RESULT('2026-11-19T01:30:25.000Z'); } });
  try {
    // Every save fails: results/ is now a file, last-result.json a folder.
    rmSync(join(dir, 'results'), { recursive: true, force: true });
    writeFileSync(join(dir, 'results'), '');
    mkdirSync(join(dir, 'last-result.json'));
    const post = () => fetch(`${svc.server.url}/api/compare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: 'toor dal 1kg', platforms: ['zepto'] }) });
    assert.equal((await post()).status, 202);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(n, 1);
    const line = (re) => assert.ok(logs.some((l) => re.test(l)), `${re} in:\n${logs.join('\n')}`);
    line(/^could not save results\/runs\.jsonl: ENOTDIR$/);
    line(/^could not save results\/.+-job\d+-manual\.json: ENOTDIR$/);
    line(/^could not save last-result\.json: E[A-Z]+$/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no half-written temp file is left');
    // Still serving, and the next job runs too.
    assert.equal((await fetch(`${svc.server.url}/health`)).status, 200);
    assert.equal((await post()).status, 202);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(n, 2);
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a sweep job that Instamart rate-limits pauses it in the sweep only: GET /api/sweep shows it, the next batch leaves it out, resume brings it back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'basket-svc-'));
  // minFreeGB 0: the forced runs below must not depend on this machine's free disk.
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ basket: 'toor dal 1kg\n', schedules: [], deals: { times: [] }, sweep: { sites: ['instamart', 'zepto'], minFreeGB: 0 } }));
  const logs = [];
  const calls = [];
  const limited = {
    platform: 'instamart', total: 0, fulfilledLines: 0, totalLines: 1, failed: true, errorKind: 'blocked', lines: [],
    error: 'toor dal 1kg: instamart: rate limited (statusCode 429 in body)',
    failures: [{ query: 'toor dal 1kg', kind: 'blocked', message: 'instamart: rate limited (statusCode 429 in body)' }],
  };
  const svc = await startService({
    dataDir: dir, port: 0, log: (m) => logs.push(m),
    run: async (opts) => {
      calls.push(opts);
      const r = RESULT('2026-11-19T01:30:25.000Z');
      return { ...r, platforms: [r.platforms[0], ...(opts.platforms.includes('instamart') ? [limited] : [])] };
    },
  });
  const api = (path, body) => fetch(`${svc.server.url}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const settle = () => new Promise((r) => setTimeout(r, 150));
  try {
    assert.equal((await api('/api/sweep/run', {})).status, 202);
    await settle();
    assert.deepEqual(calls[0].platforms, ['instamart', 'zepto']);
    const st = await (await api('/api/sweep')).json();
    assert.deepEqual(st.paused.map((p) => [p.site, p.label, p.strikes, p.reason]), [['instamart', 'Instamart', 1, 'instamart: rate limited (statusCode 429 in body)']]);
    // (The real clock: after 22:00 the end is tomorrow, named by its day.)
    assert.ok(logs.some((l) => /^sweep: instamart paused until (\w{3} )?\d\d:\d\d after a block \(429 rate limited\); 1st time, 2 h$/.test(l)), logs.join('\n'));
    assert.equal(JSON.parse(svc.store.getMeta('sweep_paused')).instamart.strikes, 1, 'kept in basket.db');
    // The next batch leaves it out and says so.
    const res = await api('/api/sweep/run', {});
    const out = await res.json();
    assert.equal(res.status, 202);
    assert.deepEqual(out.pausedSites.map((p) => p.site), ['instamart']);
    await settle();
    assert.deepEqual(calls[1].platforms, ['zepto']);
    // A manual run still searches it, and a block there doesn't change the sweep's pause.
    assert.equal((await api('/api/compare', { items: 'toor dal 1kg', platforms: ['instamart', 'zepto'] })).status, 202);
    await settle();
    assert.deepEqual(calls[2].platforms, ['instamart', 'zepto']);
    assert.equal((await (await api('/api/sweep')).json()).paused[0].strikes, 1);
    // Resume over the API.
    assert.equal((await api('/api/sweep/resume', { site: 'nope' })).status, 400);
    const back = await (await api('/api/sweep/resume', { site: 'instamart' })).json();
    assert.deepEqual(back.paused, []);
    assert.ok(logs.some((l) => /^sweep: instamart resumed by hand \(was paused until (\w{3} )?\d\d:\d\d\)$/.test(l)), logs.join('\n'));
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarize records failures as ok:false with the message', () => {
  assert.deepEqual(summarize({ id: 3, trigger: 'manual' }, new Error('Basket is empty')).error, 'Basket is empty');
});
