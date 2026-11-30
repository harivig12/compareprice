/**
 * The Activity view's reads: GET /api/activity (one day, in config.timezone)
 * and GET /api/activity/<jobId> (one job with its raw events).
 *
 * A job recorded since 30 Nov has a job_activity row (src/activity.js). An
 * older job has none: its row is built here, at read time, from the jobs
 * table, its results/<stamp>-job<id>-<trigger>.json (while that file is kept)
 * and the prices it saved (prices.job_id), and is marked "details not
 * recorded before 30 Nov". Nothing is written for it; old rows are never
 * rewritten. Built rows are cached in memory (a finished job never changes).
 *
 * Read-only on every table.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { wallClock, instantOf } from './scheduler.js';
import {
  ensureActivitySchema, buildRecord, startedByOf, startedByText, durationText, kindName,
  BADGES, SEARCH_TRIGGERS, AI_TRIGGERS, LEGACY_NOTE, RECORDED_SINCE, skipText,
} from './activity.js';

export const FILTERS = ['all', 'searches', 'sweeps', 'offers', 'ai', 'problems'];
const FOLLOW_UPS = ['same-product', 'ai-labels', 'offer-rules'];
const CACHE_MAX = 3000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const parse = (s, d = null) => {
  if (s == null) return d;
  try {
    return JSON.parse(s);
  } catch {
    return d;
  }
};

/** [start, end) of a local day "YYYY-MM-DD" in `tz`, as ISO strings. */
export function dayBounds(day, tz) {
  const [y, mo, d] = day.split('-').map(Number);
  const at = (k) => {
    const wc = wallClock(new Date(Date.UTC(y, mo - 1, d + k, 12)), tz);
    return new Date(instantOf(wc, '00:00')).toISOString();
  };
  return [at(0), at(1)];
}

/** "HH:MM" of an instant in `tz`. */
export function clockIn(iso, tz) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t + wallClock(new Date(t), tz).offset).toISOString().slice(11, 16);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "29 Nov, 16:47" in `tz`. */
export function dateTimeIn(iso, tz) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso ?? '');
  const wc = wallClock(new Date(t), tz);
  return `${wc.d} ${MONTHS[wc.mo - 1]}, ${clockIn(iso, tz)}`;
}

/** "18:24" today, "Tue 07:00" on another day. */
function whenText(ms, tz, from) {
  const wc = wallClock(new Date(ms), tz);
  const hhmm = clockIn(new Date(ms).toISOString(), tz);
  if (wc.day === wallClock(new Date(from), tz).day) return hhmm;
  const tomorrow = wallClock(new Date(from + 86_400_000), tz).day === wc.day;
  return tomorrow ? `tomorrow ${hhmm}` : `${WEEKDAYS[new Date(Date.UTC(wc.y, wc.mo - 1, wc.d)).getUTCDay()]} ${hhmm}`;
}

/** The next time of `times` (HH:MM, in tz) after `now`, as ms, or null. */
function nextOf(times, tz, now) {
  let best = null;
  for (let k = 0; k <= 1; k++) {
    const wc = wallClock(new Date(now + k * 86_400_000), tz);
    for (const t of times ?? []) {
      const at = instantOf(wc, t);
      if (at != null && at > now && (best == null || at < best)) best = at;
    }
  }
  return best;
}

/**
 * What runs next: the sweep, the offer check (deals.times), each schedule and
 * the scheduled adds. All read-only. @returns {object}
 */
export function nextRuns({ cfg, sweepStatus = null, adds = null, now = Date.now(), dueBetween = null, offerTimes = (c) => c?.deals?.times ?? ['07:00', '18:00'] }) {
  const tz = cfg?.timezone || 'UTC';
  const at = (ms) => (ms == null ? null : { at: new Date(ms).toISOString(), text: whenText(ms, tz, now) });
  const out = { sweep: null, offers: null, schedules: [], scheduledAdds: null };
  if (sweepStatus?.enabled && sweepStatus.nextAt) out.sweep = at(Date.parse(sweepStatus.nextAt));
  out.offers = at(nextOf(offerTimes(cfg), tz, now));
  for (const s of cfg?.schedules ?? []) {
    if (s.enabled === false) continue;
    const n = nextOf(s.times, tz, now);
    if (n != null) out.schedules.push({ name: s.name, ...at(n) });
  }
  out.schedules.sort((a, b) => a.at.localeCompare(b.at));
  if (adds?.enabled && dueBetween) {
    for (let k = 0; k < 8 && !out.scheduledAdds; k++) {
      const due = dueBetween(adds, now + k * 86_400_000, now + (k + 1) * 86_400_000, tz);
      if (due.length) {
        const first = due.map((d) => instantOf(wallClock(new Date(`${d.day}T12:00:00Z`), tz), d.entry.time)).sort((a, b) => a - b)[0];
        out.scheduledAdds = at(first);
      }
    }
  }
  return out;
}

/** results/<stamp>-job<id>-<trigger>.json by job id, re-read when the folder changes. */
function resultsIndex(dir) {
  let cache = { mtime: -1, map: new Map() };
  return () => {
    if (!dir) return cache.map;
    let mtime;
    try {
      mtime = statSync(dir).mtimeMs;
    } catch {
      return new Map();
    }
    if (mtime !== cache.mtime) {
      const map = new Map();
      try {
        for (const f of readdirSync(dir)) {
          const m = /-job(\d+)-[\w-]+\.json$/.exec(f);
          if (m) map.set(Number(m[1]), f);
        }
      } catch { /* unreadable: no files */ }
      cache = { mtime, map };
    }
    return cache.map;
  };
}

/**
 * @param {object} opts
 * @param {object} opts.store
 * @param {string} [opts.resultsDir]
 * @param {(site: string) => string} [opts.labelOf]
 * @param {(site: string, id: string) => string|null} [opts.accountName]
 */
export function createActivityView({ store, resultsDir = null, labelOf = (s) => s, accountName = () => null }) {
  const db = store.db;
  ensureActivitySchema(db);
  const q = {
    jobsIn: db.prepare(`SELECT j.*, a.started_by AS a_started_by, a.details AS a_details, a.outcome AS a_outcome, a.result AS a_result,
      a.resources AS a_resources, a.job_id AS a_job FROM jobs j LEFT JOIN job_activity a ON a.job_id = j.id
      WHERE j.created_at >= ? AND j.created_at < ? ORDER BY j.id DESC`),
    job: db.prepare(`SELECT j.*, a.started_by AS a_started_by, a.details AS a_details, a.outcome AS a_outcome, a.result AS a_result,
      a.resources AS a_resources, a.events AS a_events, a.job_id AS a_job FROM jobs j LEFT JOIN job_activity a ON a.job_id = j.id WHERE j.id = ?`),
    children: db.prepare(`SELECT j.*, a.started_by AS a_started_by, a.details AS a_details, a.outcome AS a_outcome, a.result AS a_result,
      a.resources AS a_resources, a.job_id AS a_job FROM jobs j LEFT JOIN job_activity a ON a.job_id = j.id WHERE j.id > ? AND j.id <= ? ORDER BY j.id`),
    prev: db.prepare('SELECT id, trigger, status, finished_at FROM jobs WHERE id < ? ORDER BY id DESC LIMIT 1'),
    prices: db.prepare('SELECT job_id, COUNT(*) AS n FROM prices WHERE job_id BETWEEN ? AND ? GROUP BY job_id'),
    pricesOne: db.prepare('SELECT COUNT(*) AS n FROM prices WHERE job_id = ?'),
    skips: db.prepare('SELECT * FROM activity_skips WHERE at >= ? AND at < ? ORDER BY at DESC'),
    lastFinished: db.prepare("SELECT id, trigger, finished_at, status FROM jobs WHERE finished_at IS NOT NULL AND status != 'interrupted' ORDER BY finished_at DESC LIMIT 1"),
  };
  const files = resultsIndex(resultsDir);
  const legacyCache = new Map(); // `${id}|${status}|${finished}` -> built record

  /** The saved result of a job (results file), or null when it is no longer kept. */
  function savedResult(id) {
    const f = files().get(Number(id));
    if (!f) return null;
    try {
      return parse(readFileSync(join(resultsDir, f), 'utf8'))?.result ?? null;
    } catch {
      return null;
    }
  }

  /** A follow-up from before 30 Nov: the parent is the job just before it, when that one ended right before. */
  function legacyParent(row) {
    if (!FOLLOW_UPS.includes(row.trigger)) return null;
    const p = q.prev.get(row.id);
    if (!p?.finished_at) return null;
    const gap = Date.parse(row.created_at) - Date.parse(p.finished_at);
    const fits = row.trigger === 'same-product' ? SEARCH_TRIGGERS.includes(p.trigger) : p.trigger === 'offers' || AI_TRIGGERS.includes(p.trigger);
    return fits && gap >= -1000 && gap < 5000 ? { id: p.id, trigger: p.trigger, inferred: true } : null;
  }

  /** One job's record: recorded, or built from what was saved. */
  function recordOf(row, pricesSaved) {
    if (row.a_job != null && row.a_result) {
      return { startedBy: parse(row.a_started_by, {}), details: parse(row.a_details, {}), outcome: row.a_outcome, result: row.a_result, resources: parse(row.a_resources), legacy: false };
    }
    const sb = row.a_job != null ? parse(row.a_started_by, {}) : null;
    if (row.status === 'queued' || row.status === 'running') {
      return { startedBy: sb ?? startedByOf(row.trigger, null), details: {}, outcome: row.status === 'running' ? 'running now' : 'waiting in the queue', result: row.status, resources: null, legacy: row.a_job == null };
    }
    const key = `${row.id}|${row.status}|${row.finished_at}`;
    if (!legacyCache.has(key)) {
      const outcome = row.status === 'done' ? savedResult(row.id) : null;
      const job = { id: row.id, trigger: row.trigger, status: row.status, error: row.error };
      const rec = row.status === 'done' && !outcome
        ? legacyFromSummary(row)
        : buildRecord({ job, startedBy: sb, outcome, pricesSaved, labelOf, accountName });
      const parent = sb?.parent ?? legacyParent(row);
      legacyCache.set(key, {
        startedBy: { ...(sb ?? startedByOf(row.trigger, null)), ...(parent ? { by: 'after', parent } : {}) },
        details: rec.details, outcome: rec.outcome, result: rec.result, resources: null,
        legacy: row.a_job == null, hasFile: Boolean(outcome),
      });
      while (legacyCache.size > CACHE_MAX) legacyCache.delete(legacyCache.keys().next().value);
    }
    return legacyCache.get(key);
  }

  /** A done job whose results file is gone: what the jobs row's summary still says. */
  function legacyFromSummary(row) {
    const s = parse(row.summary, {});
    const w = s?.winner;
    const un = (s?.unavailable ?? []).map((u) => labelOf(u.platform ?? u)).filter(Boolean);
    const parts = [w ? `${w.label ?? labelOf(w.platform)} cheapest ₹${w.total}` : 'Done', ...(un.length ? [`${un.join(', ')} not available`] : []), '(the results file is no longer kept)'];
    return { outcome: parts.join(' · '), result: un.length ? 'partly' : 'done', details: {} };
  }

  function rowOf(row, pricesSaved) {
    const rec = recordOf(row, pricesSaved);
    const sb = rec.startedBy ?? {};
    const took = row.started_at && row.finished_at ? Date.parse(row.finished_at) - Date.parse(row.started_at) : null;
    const waited = row.started_at ? Date.parse(row.started_at) - Date.parse(row.created_at) : null;
    return {
      id: row.id,
      kind: 'job',
      trigger: row.trigger,
      badge: BADGES[row.trigger] ?? row.trigger,
      title: `${kindTitle(row.trigger, sb)} #${row.id}`,
      at: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      status: row.status,
      tookMs: took,
      took: took == null ? '–' : durationText(took),
      waitedMs: waited,
      ahead: sb.ahead ?? null,
      result: rec.result,
      outcome: rec.outcome,
      startedBy: sb,
      startedByText: startedByText(sb, row.trigger),
      parentId: sb.by === 'after' ? sb.parent?.id ?? null : null,
      legacy: rec.legacy,
      ...(rec.legacy ? { legacyNote: LEGACY_NOTE } : {}),
      pricesSaved: pricesSaved ?? 0,
      problems: (rec.details?.problems ?? []).map((p) => p.day ?? p.text),
      // "Show on Compare": a basket result to open (search kinds only).
      hasResult: SEARCH_TRIGGERS.includes(row.trigger) && row.status === 'done',
      _rec: rec,
    };
  }

  const kindTitle = (trigger, sb) => {
    if (trigger === 'manual') return sb?.label ?? 'Search';
    if (trigger === 'schedule') return sb?.schedule?.name ?? 'Schedule';
    return { sweep: 'Sweep', offers: 'Offer check', 'ai-labels': 'AI labels', 'same-product': 'Same-product check', 'offer-rules': 'AI offer rules', 'scheduled-add': 'Scheduled add', 'mb-catalogue': 'Catalogue read' }[trigger] ?? kindName(trigger);
  };

  function skipRow(s, tz) {
    const details = parse(s.details, {});
    const reason = s.reason ?? s.code;
    return {
      id: `skip-${s.id}`,
      kind: 'skip',
      trigger: s.source ?? 'sweep',
      badge: BADGES[s.source] ?? 'Sweep',
      title: details.force ? '“Run a sweep now” refused' : 'Not started',
      at: s.at,
      took: '–',
      result: 'skipped',
      outcome: `${skipText(s.code, reason, details.limit ?? null, s.value)}${s.next_at ? ` · looks again at ${clockIn(s.next_at, tz)}` : ''}`,
      code: s.code,
      value: s.value,
      nextAt: s.next_at,
      checks: details.checks ?? null,
      legacy: false,
      children: [],
    };
  }

  const matches = (filter, r) => {
    if (filter === 'all') return true;
    if (filter === 'searches') return r.kind === 'job' && (r.trigger === 'manual' || r.trigger === 'schedule');
    if (filter === 'sweeps') return r.trigger === 'sweep';
    if (filter === 'offers') return r.trigger === 'offers';
    if (filter === 'ai') return AI_TRIGGERS.includes(r.trigger);
    if (filter === 'problems') return r.result === 'partly' || r.result === 'failed';
    return false;
  };

  const strip = ({ _rec, ...r }) => r;

  /**
   * One day: rows newest first, follow-ups nested under their parent, skips as rows.
   * @param {object} o
   * @param {string} o.day             YYYY-MM-DD in tz
   * @param {string} [o.filter]
   * @param {string} o.tz
   */
  function day({ day: d, filter = 'all', tz }) {
    const [from, to] = dayBounds(d, tz);
    const jobs = q.jobsIn.all(from, to);
    const counts = new Map();
    if (jobs.length) {
      const ids = jobs.map((j) => j.id);
      for (const r of q.prices.all(Math.min(...ids), Math.max(...ids))) counts.set(r.job_id, r.n);
    }
    const all = jobs.map((j) => rowOf(j, counts.get(j.id) ?? 0));
    const byId = new Map(all.map((r) => [r.id, { ...r, children: [] }]));
    const top = [];
    for (const r of byId.values()) {
      const parent = r.parentId != null ? byId.get(r.parentId) : null;
      if (parent) parent.children.push(r);
      else top.push(r);
    }
    for (const r of top) r.children.sort((a, b) => a.id - b.id);
    const skips = q.skips.all(from, to).map((s) => skipRow(s, tz));
    const everything = [...byId.values(), ...skips];
    const topRows = [...top, ...skips].sort((a, b) => b.at.localeCompare(a.at));

    const filterCounts = Object.fromEntries(FILTERS.map((f) => [f, f === 'all' ? topRows.length : everything.filter((r) => matches(f, r)).length]));
    const results = { done: 0, partly: 0, failed: 0, skipped: 0 };
    for (const r of topRows) if (r.result in results) results[r.result] += 1;
    const problemRuns = new Map();
    for (const r of byId.values()) for (const p of new Set(r.problems)) problemRuns.set(p, (problemRuns.get(p) ?? 0) + 1);
    const common = [...problemRuns].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([text, runs]) => ({ text, runs }));

    const f = FILTERS.includes(filter) ? filter : 'all';
    const rows = f === 'all'
      ? topRows.map((r) => ({ ...strip(r), children: (r.children ?? []).map((c) => strip({ ...c, children: [] })) }))
      : everything.filter((r) => matches(f, r)).sort((a, b) => b.at.localeCompare(a.at)).map((r) => ({ ...strip(r), children: [] }));
    return {
      day: d,
      timezone: tz,
      filter: f,
      counts: filterCounts,
      results,
      runs: topRows.length,
      pricesSaved: all.reduce((a, r) => a + (r.pricesSaved ?? 0), 0),
      commonProblems: common,
      recordedSince: RECORDED_SINCE,
      rows,
    };
  }

  /** One job with its details and raw events. */
  function job(id, { liveEvents = null, tz = 'UTC' } = {}) {
    const row = q.job.get(Number(id));
    if (!row) return null;
    const r = rowOf(row, Number(q.pricesOne.get(Number(id))?.n ?? 0));
    const rec = r._rec;
    const kids = q.children.all(row.id, row.id + 20)
      .map((c) => rowOf(c, Number(q.pricesOne.get(c.id)?.n ?? 0)))
      .filter((c) => c.parentId === row.id)
      .map((c) => ({ ...strip(c), children: [] }));
    const events = row.a_events != null ? parse(row.a_events, []) : liveEvents ?? [];
    const parent = r.parentId != null ? q.job.get(r.parentId) : null;
    const sb = r.startedBy ?? {};
    return {
      ...strip(r),
      children: kids,
      parent: parent ? { id: parent.id, trigger: parent.trigger, title: `${kindTitle(parent.trigger, parse(parent.a_started_by, {}))} #${parent.id}` } : null,
      details: {
        why: whyOf(sb, tz),
        checks: rec.details?.checks ?? [],
        after: rec.details?.after ?? [],
        cheapest: rec.details?.cheapest ?? null,
        account: rec.details?.account ?? null,
        error: rec.details?.error ?? null,
        found: rec.details?.found ?? null,
        total: rec.details?.total ?? null,
        sites: rec.details?.sites ?? null,
        items: rec.details?.items ?? null,
        eventsDropped: rec.details?.eventsDropped ?? 0,
      },
      resources: rec.resources ?? null,
      events,
      hasFile: rec.hasFile ?? null,
    };
  }

  /** "Why these products": the sweep's reasons at pick time, in words. */
  function whyOf(sb, tz) {
    if (!Array.isArray(sb?.why)) return null;
    return sb.why.map((w) => {
      if (w.reason === 'stale') return { item: w.item, text: `stale: newest price ${w.newest ? dateTimeIn(w.newest, tz) : 'unknown'}${w.staleHours ? ` (older than ${w.staleHours} h)` : ''}` };
      const sites = (w.missing ?? []).map(labelOf);
      return { item: w.item, text: `missing on ${sites.length === 1 ? '1 site' : `${sites.length} sites`}: ${sites.join(', ')}${w.newest ? '' : ' (no saved price yet)'}` };
    });
  }

  /** The newest finished job: { id, trigger, finishedAt, title }. */
  function lastFinished() {
    const r = q.lastFinished.get();
    if (!r) return null;
    const full = q.job.get(r.id);
    const sb = parse(full?.a_started_by, null);
    const parent = sb?.parent ?? (full ? legacyParent(full) : null);
    return { id: r.id, trigger: r.trigger, status: r.status, finishedAt: r.finished_at, title: `${kindTitle(r.trigger, sb)}${parent ? ` after the ${kindName(parent.trigger)}` : ''}` };
  }

  return { day, job, lastFinished, savedResult };
}
