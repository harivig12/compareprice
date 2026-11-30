import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '../src/store.js';

// A saved price, so a normalized key exists with a site and a date.
function add(store, { at, query, site, price, name, size = 1000, unit = 'g' }) {
  store.recordResult({
    generatedAt: at,
    platforms: [{ platform: site, lines: [{ query, status: 'ok', product: { name, price, packSize: size, packUnit: unit, packLabel: `${size}${unit}`, url: 'u' } }] }],
  });
}

// One store seeded once, reused by the read-only assertions below. `vinegar`,
// `quinoa` etc. are deliberately NOT saved, so they stay catalogue-only.
function seeded() {
  const dir = mkdtempSync(join(tmpdir(), 'basket-suggest-'));
  const store = openStore(join(dir, 'basket.db'));
  const rows = [
    // onion on two sites, newest 11-19 (typo onin/oinon → onion)
    { at: '2026-11-18T01:00:00.000Z', query: 'onion', site: 'zepto', price: 70, name: 'Onion 1 kg' },
    { at: '2026-11-19T01:00:00.000Z', query: 'onion', site: 'blinkit', price: 66, name: 'Onion 1 kg' },
    { at: '2026-11-19T01:00:00.000Z', query: 'toor dal 1kg', site: 'zepto', price: 150, name: 'Toor Dal 1 kg' },
    { at: '2026-11-19T01:00:00.000Z', query: 'paneer', site: 'zepto', price: 90, name: 'Paneer 200 g', size: 200 },
    { at: '2026-11-19T01:00:00.000Z', query: 'pav bhaji masala', site: 'zepto', price: 60, name: 'Pav Bhaji Masala 100 g', size: 100 },
    { at: '2026-11-19T01:00:00.000Z', query: 'tomato', site: 'zepto', price: 40, name: 'Tomato 1 kg' },
    { at: '2026-11-19T01:00:00.000Z', query: 'curd', site: 'zepto', price: 35, name: 'Curd 400 g', size: 400 },
    { at: '2026-11-19T01:00:00.000Z', query: 'cumin', site: 'zepto', price: 50, name: 'Cumin 100 g', size: 100 },
    { at: '2026-11-19T01:00:00.000Z', query: 'besan', site: 'zepto', price: 60, name: 'Besan 500 g', size: 500 },
    { at: '2026-11-19T01:00:00.000Z', query: 'salt', site: 'zepto', price: 20, name: 'Salt 1 kg' },
    { at: '2026-11-19T01:00:00.000Z', query: 'oats', site: 'zepto', price: 99, name: 'Oats 1 kg' },
  ];
  for (const r of rows) add(store, r);
  return { dir, store };
}

const names = (rows) => rows.map((r) => r.query);

test('an exact saved item ranks first', () => {
  const { dir, store } = seeded();
  try {
    assert.equal(store.suggest('toor dal 1kg')[0].query, 'toor dal 1kg');
    assert.equal(store.suggest('paneer')[0].query, 'paneer');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a word prefix finds the item ("tom" → tomato, "aash"-style)', () => {
  const { dir, store } = seeded();
  try {
    assert.equal(store.suggest('tom')[0].query, 'tomato');
    assert.ok(names(store.suggest('cum')).includes('cumin'));
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('catalogue synonyms and regional names resolve to the right item, with a hint', () => {
  const { dir, store } = seeded();
  try {
    const arhar = store.suggest('arhar')[0];
    assert.equal(arhar.query, 'toor dal 1kg', 'arhar → toor dal');
    assert.equal(arhar.hint, 'also called arhar');
    const dahi = store.suggest('dahi')[0];
    assert.equal(dahi.query, 'curd', 'dahi → curd');
    assert.equal(dahi.hint, 'also called dahi');
    assert.equal(store.suggest('jeera')[0].query, 'cumin', 'jeera → cumin');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('typos within tolerance find the item (onin/oinon → onion, panner → paneer, tomoto → tomato)', () => {
  const { dir, store } = seeded();
  try {
    assert.equal(store.suggest('onin')[0].query, 'onion');
    assert.equal(store.suggest('oinon')[0].query, 'onion', 'adjacent transposition');
    const panner = store.suggest('panner')[0];
    assert.equal(panner.query, 'paneer');
    assert.equal(panner.hint, 'did you mean paneer?');
    assert.equal(store.suggest('tomoto')[0].query, 'tomato');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('1–2 letters: prefix matches only, no substring and no fuzzy', () => {
  const { dir, store } = seeded();
  try {
    assert.ok(names(store.suggest('oa')).includes('oats'), 'prefix works at 2 letters');
    assert.ok(!names(store.suggest('at')).includes('oats'), 'no substring at 2 letters ("at" is inside "oats")');
    assert.ok(names(store.suggest('sa')).includes('salt'), '"sa" is a prefix of salt');
    assert.ok(!names(store.suggest('sa')).includes('besan'), '"sa" is only a substring of besan, so no match');
    // Fuzzy switches on at 3 letters: "ots" is a typo of oats.
    assert.ok(names(store.suggest('ots')).includes('oats'), 'typo matches at 3 letters');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a word that is a prefix of one item and a typo of another ranks the prefix first', () => {
  const { dir, store } = seeded();
  try {
    // "pan" is a prefix of "paneer" and a typo of "pav" (pav bhaji masala).
    const rows = store.suggest('pan');
    const n = names(rows);
    assert.equal(rows[0].query, 'paneer', 'prefix wins');
    assert.ok(n.indexOf('paneer') < n.indexOf('pav bhaji masala'), 'prefix ranks above the typo');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a catalogue product with no saved price is offered, flagged saved: false', () => {
  const { dir, store } = seeded();
  try {
    const row = store.suggest('vinegar').find((r) => r.query === 'vinegar');
    assert.ok(row, 'vinegar is offered from the catalogue');
    assert.equal(row.saved, false);
    assert.equal(row.sites, 0);
    assert.equal(row.seenAt, null);
    assert.equal(row.best, null, 'no saved price, so no best rate');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('saved items keep the existing fields (query, sites, seenAt, best) and gain saved', () => {
  const { dir, store } = seeded();
  try {
    const row = store.suggest('onion').find((r) => r.query === 'onion');
    assert.equal(typeof row.query, 'string');
    assert.equal(typeof row.sites, 'number');
    assert.equal(row.sites, 2, 'onion on two sites');
    assert.equal(typeof row.seenAt, 'string');
    assert.ok('best' in row, 'best is present');
    assert.equal(row.best.site, 'blinkit', 'cheapest site in best');
    assert.equal(row.saved, true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the limit is honoured and defaults to 8', () => {
  const { dir, store } = seeded();
  try {
    assert.ok(store.suggest('a').length <= 8, 'default limit 8');
    assert.ok(store.suggest('a', 3).length <= 3, 'explicit limit');
    assert.deepEqual(store.suggest('zzqqxx'), [], 'nothing matches gibberish');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
