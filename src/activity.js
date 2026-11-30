/**
 * Activity: what every job checked, kept with the job history (user ask
 * 2026-11-30: "provision to show what all features were checked in the log").
 *
 *   enqueue (meta: what started it) ─┐
 *   'start'  → resource sampler      ├─> job_activity row (one per job, written
 *   'progress' events (capped)       │    at enqueue and again when it ends)
 *   'done'   → outcome + the store  ─┘
 *   sweep skips (reason changed)  ───> activity_skips row
 *
 * Saved data is never deleted (user decision 2026-11-20): both tables are
 * only ever added to (CREATE TABLE IF NOT EXISTS, INSERT, and an UPDATE of the
 * job's own activity row while it runs). Jobs from before this feature have no
 * row; src/activity-view.js builds theirs at read time from the jobs table,
 * the results file and prices.job_id, and says so.
 *
 * Everything here runs inside queue events: it logs and carries on, never
 * throws into the queue.
 */
import { createSampler } from './resources.js';

export const MAX_EVENTS = 200;
const MSG_MAX = 160;
/** The day recording started: older jobs say "details not recorded before 30 Nov". */
export const RECORDED_SINCE = '2026-11-30';
export const LEGACY_NOTE = 'details not recorded before 30 Nov';

export const SEARCH_TRIGGERS = ['manual', 'schedule', 'sweep'];
export const AI_TRIGGERS = ['ai-labels', 'same-product', 'offer-rules'];

/** The row badge ("started by" column) for each trigger. */
export const BADGES = {
  manual: 'Manual', schedule: 'Schedule', sweep: 'Sweep', offers: 'Offers',
  'ai-labels': 'AI', 'same-product': 'AI', 'offer-rules': 'AI',
  'scheduled-add': 'Scheduled add', 'mb-catalogue': 'Catalogue',
};
const KIND_NAMES = {
  manual: 'search', schedule: 'schedule', sweep: 'sweep', offers: 'offer check',
  'ai-labels': 'AI labels', 'same-product': 'same-product check', 'offer-rules': 'AI offer rules',
  'scheduled-add': 'scheduled add', 'mb-catalogue': 'catalogue read',
};
export const kindName = (trigger) => KIND_NAMES[trigger] ?? trigger ?? 'job';

/** The buttons that start a job, by the id callers pass in meta.button. */
export const BUTTONS = {
  fresh: 'Get fresh prices',
  missing: 'Get for missing only',
  'run-list': 'Run the list now',
  'sweep-now': 'Run a sweep now',
  'check-offers': 'Check offers',
  'label-now': 'Label now',
  'check-matches': 'Check matches now',
  'read-offers': 'Read offers now',
  catalogue: 'Read the catalogue',
};

/** The two tables (and the indexes the day view reads by). Additive only. */
export function ensureActivitySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_activity (
      job_id INTEGER PRIMARY KEY,
      started_by TEXT,
      details TEXT,
      outcome TEXT,
      result TEXT,
      resources TEXT,
      events TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_skips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'sweep',
      code TEXT,
      reason TEXT,
      value REAL,
      next_at TEXT,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS activity_skips_at ON activity_skips (at);
    CREATE INDEX IF NOT EXISTS jobs_created_at ON jobs (created_at);
    CREATE INDEX IF NOT EXISTS prices_job_id ON prices (job_id);
  `);
}

// ───────────────────────── small text helpers ─────────────────────────

const clip = (s, n = MSG_MAX) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth'];

/** "4 min 28 s", "46 s", "under 1 s". */
export function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '–';
  if (ms < 1000) return 'under 1 s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** A site's message without its "site: " prefix, the "(account …)" tail or the "skipped after" copy. */
export function shortMessage(message, site) {
  let m = String(message ?? '');
  m = m.replace(/\s*\(account "[^"]*"\)\s*$/, '');
  m = m.replace(/^skipped after "[^"]*":\s*/, '');
  if (site) m = m.replace(new RegExp(`^${site}:\\s*`, 'i'), '');
  m = m.replace(/timed out after (\d+)000 ms/, 'timed out after $1 s');
  return clip(m, 120);
}

/** "second account (da)", "Main". */
export function accountText(id, name) {
  if (!id || id === 'main') return 'Main';
  const n = Number(/^a(\d+)$/.exec(id)?.[1]);
  const word = ORDINALS[n] ? `${ORDINALS[n]} account` : 'another account';
  return name && name !== id ? `${word} (${name})` : word;
}

/** What a failure was, in a few words, and the key the day's "most common problems" count by. */
export function problemOf({ site, label, kind, message, code, account, queries = [], total = 0, accountName }) {
  const who = account && account !== 'main' ? ` (${accountText(account, accountName).replace(/ \(.*\)$/, '')})` : '';
  const on = queries.length && queries.length < total ? (queries.length === 1 ? ` on ${queries[0]}` : ` on ${queries.length} of ${total}`) : '';
  const msg = String(message ?? '');
  if (kind === 'timeout') return { key: 'timeout', text: `${label} timed out${on}${who}`, day: 'a site timing out' };
  if (kind === 'blocked' && (code === 'resting' || /resting until/i.test(msg))) {
    const until = /resting until (\d\d:\d\d)/.exec(msg)?.[1];
    return { key: `resting:${site}`, text: `${label} skipped: resting${until ? ` until ${until}` : ''}${who}`, day: `${label} resting after a block` };
  }
  if (kind === 'blocked' && /\b429\b|rate.?limit|too many/i.test(msg)) return { key: `429:${site}`, text: `${label} rate-limited${who}`, day: `${label}'s 429 rate limit` };
  if (kind === 'blocked') return { key: `blocked:${site}`, text: `${label} blocked${who}`, day: `${label} blocked` };
  if (kind === 'session') return { key: `session:${site}`, text: `${label} signed out${who}`, day: `${label} signed out` };
  if (kind === 'unserviceable') return { key: `unserviceable:${site}`, text: `${label} skipped (${shortMessage(msg, site) || 'does not deliver here'})`, day: `${label} not delivering here` };
  if (kind === 'parse') return { key: `parse:${site}`, text: `${label} page not read${on}`, day: `${label}'s page not read` };
  if (kind === 'browser') return { key: `browser:${site}`, text: `${label} browser failed${who}`, day: `${label}'s browser failing` };
  return { key: `failed:${site}`, text: `${label} failed${on}${who}`, day: `${label} failing` };
}

// ───────────────────────── what started it ─────────────────────────

/** The stored "started by": the caller's meta (cleaned), the job ahead, or the trigger alone. */
export function startedByOf(trigger, meta, ahead = null) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const out = { by: typeof m.by === 'string' ? m.by : 'unknown', trigger };
  if (m.button) { out.button = String(m.button); out.label = BUTTONS[m.button] ?? clip(m.button, 60); }
  if (Number.isFinite(m.pairs)) out.pairs = m.pairs;
  if (m.schedule) out.schedule = { name: clip(m.schedule.name, 60), time: m.schedule.time ?? null };
  if (m.time) out.time = String(m.time);
  if (m.parent && Number.isFinite(Number(m.parent.id))) out.parent = { id: Number(m.parent.id), trigger: m.parent.trigger ?? null };
  if (m.forced) out.forced = true;
  if (m.sweep) out.sweep = m.sweep;
  if (Array.isArray(m.why)) out.why = m.why.slice(0, 20);
  if (Array.isArray(m.pausedSites) && m.pausedSites.length) out.pausedSites = m.pausedSites;
  if (Array.isArray(m.skippedSites) && m.skippedSites.length) out.skippedSites = m.skippedSites;
  if (m.account) out.account = String(m.account);
  if (Array.isArray(m.names)) out.names = m.names.slice(0, 10).map((n) => clip(n, 80));
  if (ahead) out.ahead = { id: ahead.id, trigger: ahead.trigger };
  return out;
}

/** "started by the catalogue sweep (2–4 products every 5–20 min)". */
export function startedByText(sb, trigger = sb?.trigger) {
  const s = sb ?? {};
  if (s.by === 'button') return `started by you: “${s.label ?? s.button}”${s.pairs ? ` (${plural(s.pairs, 'pair')})` : ''}`;
  if (s.by === 'schedule') return `started by the schedule “${s.schedule?.name ?? '?'}”${s.schedule?.time ? ` at ${s.schedule.time}` : ''}`;
  if (s.by === 'sweep') {
    if (s.forced) return 'started by you: “Run a sweep now”';
    const w = s.sweep;
    return `started by the catalogue sweep${w ? ` (${w.minItems}–${w.maxItems} products every ${w.minGapMinutes}–${w.maxGapMinutes} min)` : ''}`;
  }
  if (s.by === 'offer-time') return `started by the offer check time ${s.time ?? ''}`.trim();
  if (s.by === 'after') return `after ${kindName(s.parent?.trigger)} #${s.parent?.id}`;
  if (s.by === 'scheduled-add') return `started by the scheduled add${s.time ? ` at ${s.time}` : ''}`;
  if (s.by === 'api') return 'started through the API (CLI, MCP or a script)';
  return {
    manual: 'started by hand (which button was not recorded)',
    schedule: 'started by a schedule',
    sweep: 'started by the catalogue sweep',
    offers: 'started by the offer check',
    'ai-labels': 'AI labels',
    'same-product': 'same-product check',
    'offer-rules': 'AI offer rules',
    'scheduled-add': 'started by a scheduled add',
    'mb-catalogue': 'catalogue read',
  }[trigger] ?? 'started (not recorded how)';
}

// ───────────────────────── events ─────────────────────────

/** One progress event, kept short: what the raw log shows. */
export function compactEvent(e, at = new Date().toISOString()) {
  const x = e && typeof e === 'object' ? e : {};
  const out = { at, type: String(x.type ?? (x.platform ? 'query' : 'event')).slice(0, 20) };
  const site = x.site ?? x.platform;
  if (site) out.site = String(site).slice(0, 30);
  if (x.account) out.account = clip(x.account, 40);
  if (x.query != null) out.query = clip(x.query, 60);
  if (Number.isFinite(x.index)) out.index = x.index;
  if (Number.isFinite(x.total)) out.total = x.total;
  if (x.kind) out.kind = String(x.kind).slice(0, 20);
  if (x.message) out.message = clip(x.message);
  if (Number.isFinite(x.waitMs)) out.waitMs = Math.round(x.waitMs);
  if (x.reason) out.reason = clip(x.reason, 120);
  if (typeof x.ok === 'boolean') out.ok = x.ok;
  if (x.error) out.error = clip(x.error);
  return out;
}

// ───────────────────────── the outcome, per kind ─────────────────────────

const money = (n) => (Number.isFinite(Number(n)) ? `₹${Math.round(Number(n) * 100) / 100}` : '');

/**
 * Per site (and per extra account) what a search did: status (done /
 * retried / failed / skipped), found n/m, and the reason, from the result
 * and the job's events.
 */
function searchChecks(outcome, events, { labelOf, accountName }) {
  const checks = [];
  const problems = [];
  const platforms = (outcome.platforms ?? []).filter((p) => p && !p.others);
  const winner = outcome.winner?.platform;
  for (const p of platforms) {
    const site = p.platform;
    const label = p.label ?? labelOf(site);
    const lines = Array.isArray(p.lines) ? p.lines : [];
    const total = Number.isFinite(p.totalLines) ? p.totalLines : lines.length;
    const found = Number.isFinite(p.fulfilledLines) ? p.fulfilledLines : lines.filter((l) => l.lineTotal != null).length;
    let fails = Array.isArray(p.failures) ? p.failures : [];
    if (!fails.length && p.error) fails = [{ query: String(p.error).split(':')[0], kind: p.errorKind ?? 'failed', message: p.error }];
    const siteEvents = events.filter((e) => e.site === site);
    const byAccount = new Map([['main', []]]);
    for (const f of fails) {
      const id = f.account ?? 'main';
      if (!byAccount.has(id)) byAccount.set(id, []);
      byAccount.get(id).push(f);
    }
    // Extra accounts that searched without a failure show up only in the events (by name).
    const names = new Map(); // id -> name
    // The engine's messages end in (account "<name>"): the name when the accounts file doesn't say.
    const named = (id) => fails.map((f) => (f.account === id ? /\(account "([^"]+)"\)\s*$/.exec(String(f.message))?.[1] : null)).find(Boolean) ?? null;
    for (const id of byAccount.keys()) names.set(id, accountName(site, id) ?? (id === 'main' ? null : named(id)));
    for (const e of siteEvents) {
      if (!e.account) continue;
      const id = [...names].find(([, n]) => n === e.account)?.[0] ?? `name:${e.account}`;
      if (!byAccount.has(id)) { byAccount.set(id, []); names.set(id, e.account); }
    }
    const multi = byAccount.size > 1 || p.perAccount;
    for (const [id, fs] of byAccount) {
      const name = names.get(id);
      const mine = siteEvents.filter((e) => (id === 'main' ? !e.account : e.account === name || `name:${e.account}` === id));
      const retries = mine.filter((e) => e.type === 'retry');
      const waits = mine.filter((e) => e.type === 'wait');
      const fallbacks = mine.filter((e) => e.type === 'fallback');
      const resting = fs.length && fs.every((f) => f.kind === 'blocked' && (f.code === 'resting' || /resting until/i.test(f.message)));
      const unserviceable = fs.length && fs.every((f) => f.kind === 'unserviceable');
      const status = fs.length ? (resting || unserviceable ? 'skipped' : 'failed') : retries.length ? 'retried' : 'done';
      const parts = [];
      if (id === 'main' && !(fs.length && fs.length >= total && found === 0)) {
        parts.push(`${found}/${total} found${retries.length && !fs.length ? ` after ${plural(retries.length, 'retry', 'retries')}` : ''}`);
        if (p.total != null && found > 0) parts.push(money(p.total) + (winner === site ? ', cheapest basket' : ''));
        const lows = lines.filter((l) => l.history?.tag === 'new-low').length;
        if (lows) parts.push(plural(lows, 'new low'));
        const failedQ = new Set(fs.map((f) => f.query));
        for (const l of lines) if (l.lineTotal == null && !failedQ.has(l.query) && ['no-match', 'no-results', 'out-of-stock'].includes(l.status)) parts.push(`${l.query}: ${l.status === 'out-of-stock' ? 'out of stock' : 'no match'} (the site answered)`);
      }
      if (fs.length) {
        const own = fs.filter((f) => !/^skipped after /.test(String(f.message)));
        const first = own[0] ?? fs[0];
        const qs = fs.map((f) => f.query);
        const msg = shortMessage(first.message, site);
        if (id === 'main') {
          parts.push(own.length > 1 ? `${own.length} searches failed: ${msg}` : `${first.query} ${/^timed out/.test(msg) ? msg : `failed: ${msg}`}`);
        } else parts.push(`“${msg}”`);
        if (retries.length) parts.push(`retried ${retries.length === 1 ? 'once' : `${retries.length} times`}`);
        const skipped = fs.filter((f) => /^skipped after /.test(String(f.message))).map((f) => f.query);
        if (skipped.length) parts.push(`${skipped.join(', ')} skipped`);
        const pr = problemOf({ site, label, kind: first.kind, message: first.message, code: first.code, account: id, accountName: name, queries: [...new Set(qs)], total });
        problems.push(pr);
      } else if (id !== 'main') {
        parts.push(`${plural(mine.filter((e) => e.type === 'query').length, 'search', 'searches')} answered`);
      }
      if (waits.length) parts.push(`waited ${durationText(waits.reduce((a, w) => a + (w.waitMs ?? 0), 0))} for its turn`);
      if (fallbacks.length) parts.push(`page view used ${fallbacks.length === 1 ? 'once' : `${fallbacks.length} times`}`);
      checks.push({
        site, label, account: id.startsWith('name:') ? null : id,
        who: multi ? `${label} · ${id.startsWith('name:') ? name : accountText(id, name)}` : label,
        status, found: id === 'main' ? found : null, total: id === 'main' ? total : null,
        text: parts.filter(Boolean).join(' · '),
        ...(retries.length ? { retries: retries.map((r) => ({ kind: r.kind, message: clip(r.message, 120) })) } : {}),
      });
    }
  }
  return { checks, problems, platforms };
}

/** "Instamart rate-limited (second account)", or "6 sites timed out" when one kind repeats. */
function problemsText(problems, max = 3) {
  const byKind = new Map();
  for (const p of problems) {
    const k = p.key.split(':')[0];
    byKind.set(k, [...(byKind.get(k) ?? []), p]);
  }
  const out = [];
  for (const [k, list] of byKind) {
    if (list.length > max && k === 'timeout') out.push(`${list.length} sites timed out`);
    else out.push(...list.map((p) => p.text));
  }
  return out.length > max + 1 ? [...out.slice(0, max), `${out.length - max} more problems`] : out;
}

function searchRecord({ trigger, outcome, events, pricesSaved, labelOf, accountName, startedBy }) {
  const { checks, problems, platforms } = searchChecks(outcome, events, { labelOf, accountName });
  const items = Array.isArray(outcome.basket) ? outcome.basket.length : 0;
  const mains = checks.filter((c) => c.found != null);
  const found = mains.reduce((a, c) => a + c.found, 0);
  const total = mains.reduce((a, c) => a + c.total, 0);
  const lows = [];
  for (const p of platforms) for (const l of p.lines ?? []) if (l.history?.tag === 'new-low') lows.push({ query: l.query, site: p.label ?? labelOf(p.platform) });
  const deals = Array.isArray(outcome.deals) ? outcome.deals.length : 0;
  const alts = Array.isArray(outcome.alternatives) ? outcome.alternatives : [];
  const branded = (outcome.basket ?? []).some((b) => b?.product?.brand);
  const w = outcome.winner;
  const r = outcome.runnerUp;
  const after = [
    { what: 'Prices saved', status: pricesSaved > 0 ? 'done' : 'skipped', text: pricesSaved == null ? 'not counted' : `${pricesSaved}${pricesSaved ? `, on ${plural(new Set(platforms.filter((p) => p.fulfilledLines > 0).map((p) => p.platform)).size, 'site')}` : ''}` },
    { what: 'New lows', status: 'done', text: lows.length ? `${lows.length}: ${[...new Set(lows.map((l) => l.query))].map((q) => `${q} at ${lows.filter((l) => l.query === q).map((l) => l.site).join(' and ')}`).join('; ')}` : 'none' },
    { what: 'Deals, 80%+ off', status: 'done', text: deals ? `${deals} seen while searching (never in a total)` : 'none in this run' },
    alts.length
      ? { what: 'Cheaper other brands', status: 'done', text: `${alts.slice(0, 4).map((a) => `${a.query}: ${clip(a.product, 50)} ${money(a.price)} at ${labelOf(a.site)}`).join('; ')}; totals stay on your brand` }
      : { what: 'Cheaper other brands', status: 'skipped', text: branded ? 'none cheaper' : 'no line names a brand' },
    { what: 'Totals', status: w ? 'done' : 'skipped', text: w ? `${w.label ?? labelOf(w.platform)} ${money(w.total)}${r ? ` · runner-up ${r.label ?? labelOf(r.platform)} ${money(r.total)}` : ''}` : 'no site had every item' },
  ];
  const failedChecks = checks.filter((c) => c.status === 'failed').length;
  const result = !problems.length ? 'done' : found > 0 ? 'partly' : failedChecks ? 'failed' : 'skipped';
  const parts = [`${plural(items, 'product')} × ${plural(mains.length, 'site')}`, `${found}/${total} found`];
  if (trigger !== 'sweep' && w) parts.push(`${w.label ?? labelOf(w.platform)} cheapest ${money(w.total)}${outcome.saving > 0 && r ? `, ${money(outcome.saving)} less than ${r.label ?? labelOf(r.platform)}` : ''}`);
  parts.push(...problemsText(problems));
  if (startedBy?.pausedSites?.length) parts.push(`${startedBy.pausedSites.map((x) => labelOf(x.site)).join(', ')} paused for the sweep`);
  parts.push(`${plural(pricesSaved ?? 0, 'price')} saved`);
  if (lows.length) parts.push(plural(lows.length, 'new low'));
  if (alts.length) parts.push(plural(alts.length, 'cheaper other-brand hint'));
  return {
    outcome: parts.join(' · '),
    result,
    details: {
      checks,
      after,
      problems: problems.map((p) => ({ key: p.key, text: p.text, day: p.day })),
      found, total, items, sites: mains.length, pricesSaved,
      cheapest: w ? { label: w.label ?? labelOf(w.platform), total: w.total } : null,
    },
  };
}

function offersRecord({ outcome, labelOf }) {
  const list = Array.isArray(outcome.offers) ? outcome.offers : [];
  const checks = list.map((o) => {
    const label = labelOf(o.site);
    const bad = o.error || o.warning;
    const parts = [];
    if (o.deals) parts.push(`${o.deals} ${o.site === 'bigbasket' ? 'storefront offers' : 'deals at 80%+ off'}${o.scanned ? ` from ${o.scanned} products` : ''}`);
    else if (o.scanned) parts.push(`feed: ${o.scanned} products checked, none at 80%+ off`);
    if (o.offers) parts.push(`${o.offers} ${o.cart ? 'cart ' : ''}coupons${o.cart === 'probe' ? ' (1 item in an empty cart, cleared)' : ''}`);
    if (o.note) parts.push(clip(o.note, 140));
    if (bad) parts.push(`${o.error ? 'not read' : 'coupons and payment offers not read'}: “${shortMessage(o.error ?? o.warning, o.site)}”`);
    return { site: o.site, label, account: o.account ?? 'main', who: `${label} · ${o.account === 'main' || !o.account ? 'Main' : accountText(o.account, o.name)}`, status: bad ? 'failed' : 'done', text: parts.join(' · ') || 'nothing listed' };
  });
  const sites = [...new Set(list.map((o) => o.site))];
  const perSite = sites.map((s) => {
    const mine = list.filter((o) => o.site === s);
    const label = labelOf(s);
    if (mine.every((o) => o.error || o.warning) && !mine.some((o) => o.deals || o.offers)) return `${label} not read`;
    const deals = mine.reduce((a, o) => a + (o.deals || 0), 0);
    const coupons = mine.reduce((a, o) => a + (o.offers || 0), 0);
    if (deals) return `${label} ${deals} ${s === 'bigbasket' ? 'storefront offers' : 'deals'}`;
    if (coupons) return `${label} ${coupons} coupons`;
    return `${label} nothing at 80%+ off`;
  });
  const failed = checks.filter((c) => c.status === 'failed');
  const problems = failed.map((c) => ({ key: `offers:${c.site}`, text: `${c.who} not read`, day: `${c.label}'s offers not read` }));
  return {
    outcome: [`${plural(list.length, 'account')} on ${plural(sites.length, 'site')}`, ...perSite].join(' · ') || 'no account checked',
    result: !list.length ? 'skipped' : !failed.length ? 'done' : failed.length < checks.length ? 'partly' : 'failed',
    details: { checks, problems },
  };
}

function aiRecord(trigger, outcome) {
  const o = outcome ?? {};
  const nothing = /nothing|no new|none/i.test(String(o.skipped ?? ''));
  if (trigger === 'same-product') {
    const text = o.asked ? `${plural(o.asked, 'borderline match', 'borderline matches')}, in ${plural(o.calls ?? 0, 'AI call')} (only the two titles are sent) · ${o.flagged ? `${o.flagged} flagged, demoted on Compare` : 'none flagged'}` : o.skipped ? `${nothing ? 'nothing borderline, no AI call' : clip(o.skipped, 120)}` : 'nothing borderline, no AI call';
    return { outcome: text, result: o.asked || nothing || !o.skipped ? 'done' : 'skipped', details: { checks: [{ who: 'Asked', status: o.asked || nothing || !o.skipped ? 'done' : 'skipped', text }, ...(o.flagged ? [{ who: 'Flagged', status: 'flagged', text: `${plural(o.flagged, 'match', 'matches')} the AI judged not the same product: demoted and marked ? on Compare; ✓ keep overrides it` }] : [])] } };
  }
  if (trigger === 'offer-rules') {
    const text = o.read ? `${plural(o.read, 'payment offer')} read in ${plural(o.calls ?? 0, 'call')}` : o.skipped && !nothing ? clip(o.skipped, 120) : 'nothing new to read, no AI call';
    return { outcome: text, result: o.read || nothing || !o.skipped ? 'done' : 'skipped', details: { checks: [{ who: 'Offer rules', status: o.read || nothing || !o.skipped ? 'done' : 'skipped', text }] } };
  }
  const text = o.labelled ? `${plural(o.labelled, 'product title')} labelled in ${plural(o.calls ?? 0, 'call')}` : o.skipped && !nothing ? clip(o.skipped, 120) : 'nothing new to label, no AI call';
  return { outcome: text, result: o.labelled || nothing || !o.skipped ? 'done' : 'skipped', details: { checks: [{ who: 'AI labels', status: o.labelled || nothing || !o.skipped ? 'done' : 'skipped', text }] } };
}

function scheduledAddRecord(outcome, labelOf, accountName) {
  const lines = Array.isArray(outcome.lines) ? outcome.lines : [];
  const checks = lines.map((l) => {
    const status = l.status === 'added' || l.status === 'already' ? 'done' : l.status === 'failed' ? 'failed' : 'skipped';
    const text = l.status === 'added' ? `in the basket: ${l.qty} × ${l.name} (was ${l.had ?? 0}) · stopped at the basket`
      : l.status === 'already' ? `already ${l.had} in the basket, nothing changed`
        : `${clip(l.reason, 140)}; nothing added`;
    return { who: clip(l.name ?? 'item', 60), status, text };
  });
  const [site, account] = String(lines[0]?.key ?? '').split(':');
  const head = lines[0] ? `${clip(lines[0].name, 60)} × ${lines[0].qty}${lines.length > 1 ? ` and ${plural(lines.length - 1, 'more item')}` : ''}` : 'nothing due';
  const added = lines.filter((l) => l.status === 'added' || l.status === 'already').length;
  const failed = lines.filter((l) => l.status === 'failed').length;
  return {
    outcome: `${head} · ${added === lines.length && lines.length ? 'in the basket' : added ? `${added} of ${lines.length} in the basket` : 'not added, nothing changed'}`,
    result: !lines.length ? 'skipped' : failed && !added ? 'failed' : failed || (added && added < lines.length) ? 'partly' : added ? 'done' : 'skipped',
    details: {
      checks: [...checks, { who: 'Order, payment, coupon', status: 'skipped', text: 'never: a scheduled add stops at the basket' }],
      account: site ? `${labelOf(site)} · ${accountText(account, accountName(site, account))}` : null,
      problems: failed ? [{ key: `add:${site}`, text: 'scheduled add not done', day: 'a scheduled add not done' }] : [],
    },
  };
}

/**
 * The record of one finished job: { outcome (one line), result (done |
 * partly | failed | skipped), details }. Also used at read time for jobs from
 * before this feature (events = [], legacy = true).
 */
export function buildRecord({ job, startedBy = null, events = [], outcome, pricesSaved = null, labelOf = (s) => s, accountName = () => null }) {
  const trigger = job?.trigger ?? 'manual';
  const status = job?.status;
  if (outcome instanceof Error || status === 'failed' || status === 'cancelled' || status === 'interrupted' || (outcome == null && status !== 'done')) {
    const msg = outcome instanceof Error ? outcome.message : job?.error ?? '';
    const cancelled = status === 'cancelled' || msg === 'cancelled';
    if (status === 'queued' || status === 'running') return { outcome: status === 'running' ? 'running now' : 'waiting in the queue', result: status, details: {} };
    return {
      outcome: cancelled ? 'Stopped before it finished; nothing more was saved' : status === 'interrupted' ? 'Cut off by a restart of the service' : `Failed: ${clip(msg, 140) || 'no reason recorded'}`,
      result: cancelled ? 'skipped' : 'failed',
      details: { error: clip(msg, 300), problems: cancelled ? [] : [{ key: `job:${trigger}`, text: `${kindName(trigger)} failed`, day: `a ${kindName(trigger)} failing` }] },
    };
  }
  const o = outcome ?? {};
  if (SEARCH_TRIGGERS.includes(trigger) && Array.isArray(o.platforms)) return searchRecord({ trigger, outcome: o, events, pricesSaved, labelOf, accountName, startedBy });
  if (trigger === 'offers' || o.kind === 'offers') return offersRecord({ outcome: o, labelOf });
  if (AI_TRIGGERS.includes(trigger)) return aiRecord(trigger, o);
  if (trigger === 'scheduled-add') return scheduledAddRecord(o, labelOf, accountName);
  if (trigger === 'mb-catalogue') return { outcome: `${plural(o.products ?? 0, 'product')} read from the catalogue`, result: 'done', details: {} };
  return { outcome: status === 'done' ? 'Done (no result kept)' : status ?? '', result: status === 'done' ? 'done' : 'skipped', details: {} };
}

/** "the PC is busy (load 0.88 per core, limit 0.6)" etc.: the skip in the mock's wording. */
export function skipText(code, reason, limit = null, value = null) {
  let r = String(reason ?? code ?? '');
  // The log rounds the load to one place; the row shows what was measured.
  if (code === 'pc-busy' && Number.isFinite(value)) r = `the PC is busy (load ${value} per core)`;
  if (Number.isFinite(limit) && r.endsWith(')')) {
    if (code === 'pc-busy') r = `${r.slice(0, -1)}, limit ${limit})`;
    if (code === 'low-disk') r = `${r.slice(0, -1)}, needs ${limit} GB)`;
  }
  return `Not started: ${r}`;
}

// ───────────────────────── the recorder ─────────────────────────

/**
 * Listen to a queue and keep one activity row per job.
 * @param {object} opts
 * @param {object} opts.store              src/store.js (its db gets the two tables)
 * @param {import('node:events').EventEmitter} opts.queue   JobQueue: 'queued', 'start', 'progress', 'done'
 * @param {(site: string) => string} [opts.labelOf]
 * @param {(site: string, id: string) => string|null} [opts.accountName]
 * @param {object} [opts.sampler]          createSampler() options (readers, intervalMs, …); false = none
 * @param {() => Date} [opts.now]
 * @param {(m: string) => void} [opts.log]
 */
export function createRecorder({ store, queue, labelOf = (s) => s, accountName = () => null, sampler = {}, now = () => new Date(), log = () => {} }) {
  const db = store.db;
  ensureActivitySchema(db);
  const q = {
    insert: db.prepare('INSERT OR IGNORE INTO job_activity (job_id, started_by, recorded_at) VALUES (?, ?, ?)'),
    finish: db.prepare('UPDATE job_activity SET details = ?, outcome = ?, result = ?, resources = ?, events = ?, recorded_at = ? WHERE job_id = ?'),
    upsert: db.prepare(`INSERT INTO job_activity (job_id, started_by, details, outcome, result, resources, events, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET details = excluded.details, outcome = excluded.outcome, result = excluded.result,
      resources = excluded.resources, events = excluded.events, recorded_at = excluded.recorded_at`),
    startedBy: db.prepare('SELECT started_by FROM job_activity WHERE job_id = ?'),
    pricesSaved: db.prepare('SELECT COUNT(*) AS n FROM prices WHERE job_id = ?'),
    skip: db.prepare('INSERT INTO activity_skips (at, source, code, reason, value, next_at, details) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  };
  const live = new Map(); // jobId -> { trigger, startedBy, events, dropped, sampler }
  const guard = (what, fn) => (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      log(`activity: could not record ${what}: ${err.code ?? err.message}`);
      return undefined;
    }
  };

  const onQueued = guard('a queued job', (id, job) => {
    const sb = startedByOf(job.trigger ?? 'manual', job.meta, job.ahead);
    live.set(id, { trigger: job.trigger ?? 'manual', startedBy: sb, events: [], dropped: 0, sampler: null });
    q.insert.run(Number(id), JSON.stringify(sb), now().toISOString());
  });
  const onStart = guard('a job start', (id) => {
    const j = live.get(id);
    if (!j || sampler === false) return;
    j.sampler = createSampler(sampler);
    j.sampler.start();
  });
  const onProgress = (id, e) => {
    const j = live.get(id);
    if (!j) return;
    if (j.events.length >= MAX_EVENTS) { j.dropped += 1; return; }
    try { j.events.push(compactEvent(e, now().toISOString())); } catch { /* an odd event is not worth a log line */ }
  };
  const onDone = guard('a finished job', (id, outcome) => {
    const j = live.get(id);
    live.delete(id);
    let resources = null;
    try { resources = j?.sampler?.stop() ?? null; } catch { resources = null; }
    const job = store.getJob?.(id) ?? { id, trigger: j?.trigger, status: outcome instanceof Error ? 'failed' : 'done' };
    const sb = j?.startedBy ?? JSON.parse(q.startedBy.get(Number(id))?.started_by ?? 'null');
    record({ job, startedBy: sb, events: j?.events ?? [], dropped: j?.dropped ?? 0, outcome, resources });
  });

  /** Write one job's record (also used to rebuild records from saved results, e.g. for evidence). */
  function record({ job, startedBy = null, events = [], dropped = 0, outcome, resources = null }) {
    const id = Number(job.id);
    const sb = startedBy ?? startedByOf(job.trigger ?? 'manual', null);
    const pricesSaved = Number(q.pricesSaved.get(id)?.n ?? 0);
    const rec = buildRecord({ job, startedBy: sb, events, outcome, pricesSaved, labelOf, accountName });
    const details = { ...rec.details, ...(dropped ? { eventsDropped: dropped } : {}) };
    q.upsert.run(id, JSON.stringify(sb), JSON.stringify(details), rec.outcome, rec.result, resources ? JSON.stringify(resources) : null, JSON.stringify(events.slice(0, MAX_EVENTS)), now().toISOString());
    return rec;
  }

  /**
   * A sweep skip (called only when its reason changed): { at, code, reason,
   * value, nextAt, checks, force }.
   */
  const recordSkip = guard('a sweep skip', (s) => {
    q.skip.run(
      s.at ?? now().toISOString(), s.source ?? 'sweep', s.code ?? null, clip(s.reason, 200),
      Number.isFinite(s.value) ? s.value : null, s.nextAt ?? null,
      JSON.stringify({ ...(s.checks ? { checks: s.checks } : {}), ...(s.force ? { force: true } : {}), ...(Number.isFinite(s.limit) ? { limit: s.limit } : {}) }),
    );
  });

  queue.on('queued', onQueued);
  queue.on('start', onStart);
  queue.on('progress', onProgress);
  queue.on('done', onDone);
  return {
    record,
    recordSkip,
    /** Events gathered so far for a running job (the detail view of the current job). */
    liveEvents: (id) => live.get(Number(id))?.events.slice() ?? null,
    stop() {
      queue.off('queued', onQueued);
      queue.off('start', onStart);
      queue.off('progress', onProgress);
      queue.off('done', onDone);
      for (const j of live.values()) try { j.sampler?.stop(); } catch { /* stopping anyway */ }
    },
  };
}
