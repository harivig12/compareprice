/**
 * Smart ranking for the saved-price search box (GET /api/suggest).
 *
 * Candidates are every saved item key (prices WHERE hidden IS NULL) PLUS every
 * catalogue product (src/catalog.js). A catalogue product with no saved price
 * is still offered, marked `saved: false`, so the box can lead you to it and
 * the normal lookup flow then says nothing is saved yet.
 *
 * With only a few letters, a typo, or a regional name typed, the right item
 * still surfaces. Match quality, best first:
 *   0 whole-word equal  >  1 word prefix  >  2 catalogue synonym / regional
 *   name  >  3 typo (Damerau–Levenshtein ≤1 for 3–5 letters, ≤2 for 6+)  >
 *   4 substring (the old behaviour, saved keys only).
 * Multi-word input: every typed word must match some word of the candidate;
 * the last word may match as a prefix. 1–2 letters never go fuzzy, so a single
 * letter is not noise.
 *
 * Ties, after match quality: saved before catalogue-only, then a name that
 * starts with the query, then more sites, then most recently seen.
 *
 * Speed: the catalogue is tokenised once at load; the saved keys are read from
 * the db at most every 30 s (cached per db), so prices a run saves show up
 * within a minute. Ranking itself is plain string work over ~500 candidates.
 */
import { PRODUCTS, resolveProduct } from './catalog.js';

// Pack sizes and bare counts never count for matching ("1kg", "500 g", "6").
// Mirrors the pack stripping in normalize.js / the matcher.
const PACK_RE =
  /\b\d+(?:\.\d+)?\s*(?:kgs?|kilos?|kilograms?|gms?|grams?|g|mls?|ltrs?|lt|litres?|liters?|l|pcs?|pieces?|packs?|packets?|units?|dozen)?\b/gi;

/** Lowercase, drop punctuation and pack sizes, split into name words. */
export function words(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(PACK_RE, ' ')
    .split(/\s+/)
    .filter((t) => t && !/^\d+$/.test(t));
}

/**
 * Category tails in a regional alias: the real identifier is the other word
 * ("arhar dal" is arhar, "thuvaram paruppu" is thuvaram, "mirchi powder" is
 * mirchi). An alias contributes a synonym token only when exactly one of its
 * words is NOT a tail (so "onion seeds" contributes nothing for "onion").
 */
const ALIAS_TAIL = new Set([
  'dal', 'dhal', 'daal', 'dhall', 'paruppu', 'parupu', 'pappu', 'bele',
  'powder', 'podi', 'masala', 'maavu',
]);

/** Damerau–Levenshtein (optimal string alignment: handles one transposition). */
function osaDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const d = [];
  for (let i = 0; i <= m; i++) {
    d[i] = new Array(n + 1).fill(0);
    d[i][0] = i;
  }
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

/** How far a typed word may be from a candidate word to count as a typo. */
function typoMax(len) {
  return len <= 2 ? 0 : len <= 5 ? 1 : 2;
}

/** Synonym tokens of a catalogue product: distinctive alias words (not the
 *  canonical's own words, not a category tail), each a one-word head. */
function synTokensFor(product) {
  const canon = new Set(words(product.canonical));
  const tokens = new Set();
  for (const name of [...product.tags, ...product.sub, ...product.brands]) {
    const heads = words(name).filter((x) => !ALIAS_TAIL.has(x));
    // A single distinctive word stands for the product ("arhar", "jeera",
    // "dahi", "mirchi"); a two-headed alias ("onion seeds") stands for nothing.
    // A head already in the canonical ("chilli powder") needs no synonym.
    if (heads.length === 1 && !canon.has(heads[0])) tokens.add(heads[0]);
  }
  return [...tokens];
}

// Catalogue tokenised once.
const CATALOG = PRODUCTS.map((p) => ({
  id: p.id,
  canonical: p.canonical,
  primary: words(p.canonical),
  synTokens: synTokensFor(p),
}));
const CATALOG_SYN = new Map(CATALOG.map((c) => [c.id, c.synTokens]));

/**
 * Best match of one typed word against a candidate: the lowest tier reached,
 * with the position of the matched word and, for synonym/typo, what matched.
 * @returns {{ tier: number, pos: number, syn?: string, typo?: string } | null}
 */
function matchWord(w, cand, { allowPrefix, fuzzy }) {
  const P = cand.primary;
  for (let p = 0; p < P.length; p++) if (P[p] === w) return { tier: 0, pos: p };
  if (allowPrefix) {
    for (let p = 0; p < P.length; p++) if (P[p].length > w.length && P[p].startsWith(w)) return { tier: 1, pos: p };
  }
  const S = cand.synTokens;
  if (S && S.length) {
    for (const t of S) if (t === w) return { tier: 2, pos: 90, syn: t };
    if (allowPrefix) for (const t of S) if (t.length > w.length && t.startsWith(w)) return { tier: 2, pos: 90, syn: t };
  }
  if (!fuzzy) return null; // 1–2 letters: prefixes only, nothing fuzzy
  const max = typoMax(w.length);
  if (max > 0) {
    for (let p = 0; p < P.length; p++) {
      const word = P[p];
      if (word !== w && Math.abs(word.length - w.length) <= max && osaDistance(w, word) <= max) return { tier: 3, pos: p, typo: word };
    }
  }
  if (cand.saved) for (let p = 0; p < P.length; p++) if (P[p].includes(w)) return { tier: 4, pos: p };
  return null;
}

/** Score a candidate against every typed word, or null if one word misses. */
function scoreCandidate(typed, cand, fuzzy) {
  let tier = -1;
  let pos = Infinity;
  const syns = [];
  const typos = [];
  for (let i = 0; i < typed.length; i++) {
    const m = matchWord(typed[i], cand, { allowPrefix: i === typed.length - 1, fuzzy });
    if (!m) return null;
    tier = Math.max(tier, m.tier);
    pos = Math.min(pos, m.pos);
    if (m.syn) syns.push(m.syn);
    if (m.typo) typos.push(m.typo);
  }
  return { tier, pos, syns, typos };
}

/** A short note on why a non-obvious suggestion is here. */
function hintFor(score) {
  if (score.syns.length) return `also called ${score.syns[0]}`;
  if (score.typos.length) return `did you mean ${[...new Set(score.typos)].join(' ')}?`;
  return null;
}

/** Saved keys + catalogue products as candidates; dedup a catalogue product
 *  that a saved key already stands for. */
function buildCandidates(savedRows) {
  const covered = new Set();
  const out = [];
  for (const r of savedRows) {
    const prod = resolveProduct(r.query)?.product;
    if (prod) covered.add(prod.id);
    out.push({
      query: r.query,
      primary: words(r.query),
      sites: Number(r.sites),
      seenAt: r.seenAt,
      saved: true,
      synTokens: prod ? CATALOG_SYN.get(prod.id) : null,
    });
  }
  for (const c of CATALOG) {
    if (covered.has(c.id)) continue;
    out.push({ query: c.canonical, primary: c.primary, sites: 0, seenAt: null, saved: false, synTokens: c.synTokens });
  }
  return out;
}

// Saved keys + their candidate list, cached per db for 30 s so a run's new
// prices surface within a minute without re-reading the db on every keystroke.
const cache = new WeakMap();
const TTL_MS = 30_000;
function candidatesFor(db, now) {
  const hit = cache.get(db);
  if (hit && now - hit.at < TTL_MS) return hit;
  const savedRows = db
    .prepare('SELECT query, COUNT(DISTINCT site) AS sites, MAX(seen_at) AS seenAt FROM prices WHERE hidden IS NULL GROUP BY query')
    .all();
  const entry = { at: now, savedRows, candidates: buildCandidates(savedRows) };
  cache.set(db, entry);
  return entry;
}

/**
 * Ranked suggestions for `q`. Each row is { query, sites, seenAt, saved, hint }.
 * `best` (the cheapest saved rate) is added by the store, which has the rates.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} q
 * @param {number} limit
 * @param {{ now?: number }} [opts]
 */
export function suggest(db, q = '', limit = 8, { now = Date.now() } = {}) {
  const lim = Math.min(Number(limit) || 8, 25);
  const { savedRows, candidates } = candidatesFor(db, now);
  const typed = words(q);
  if (!typed.length) {
    // No text: the saved items, most recently seen first (as before).
    return savedRows
      .map((r) => ({ query: r.query, sites: Number(r.sites), seenAt: r.seenAt, saved: true, hint: null }))
      .sort((a, b) => String(b.seenAt).localeCompare(String(a.seenAt)) || a.query.localeCompare(b.query))
      .slice(0, lim);
  }
  const fuzzy = typed.join('').length > 2;
  const scored = [];
  for (const cand of candidates) {
    const s = scoreCandidate(typed, cand, fuzzy);
    if (s) scored.push({ cand, s });
  }
  scored.sort(
    (a, b) =>
      a.s.tier - b.s.tier ||
      (a.cand.saved ? 0 : 1) - (b.cand.saved ? 0 : 1) ||
      a.s.pos - b.s.pos ||
      b.cand.sites - a.cand.sites ||
      String(b.cand.seenAt ?? '').localeCompare(String(a.cand.seenAt ?? '')) ||
      a.cand.query.localeCompare(b.cand.query),
  );
  return scored.slice(0, lim).map(({ cand, s }) => ({
    query: cand.query,
    sites: cand.sites,
    seenAt: cand.seenAt,
    saved: cand.saved,
    hint: hintFor(s),
  }));
}
