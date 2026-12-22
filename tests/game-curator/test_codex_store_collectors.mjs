import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import * as epic from '../../skills/game-curator/scripts/browser/epic.mjs';
import * as gog from '../../skills/game-curator/scripts/browser/gog.mjs';
import {saveStoreCapture, validateStoreEnvelope} from '../../skills/game-curator/scripts/save-store-capture.mjs';
import {summarizeStoreEvidence} from '../../skills/game-curator/scripts/store-evidence.mjs';
import {epicWishlist, gogLibrary, gogWishlist} from './store-fixtures.mjs';

const evaluate = (fn, location, document) => JSON.parse(JSON.stringify(
  vm.runInNewContext(`(${fn})()`, {location, document, getComputedStyle: element => ({visibility: element.visibility ?? 'visible'})})
));

test('Epic reads only the rendered wishlist product list and keeps partial coverage', async () => {
  const origin = 'https://store.epicgames.com';
  const links = [['/p/example', ''], ['/p/example', 'Example'], ['/en-US/p/second', 'Second'],
    ['https://example.com/p/foreign', 'Foreign']];
  const document = {
    querySelectorAll(selector) {
      if (selector === 'main h1') return [{innerText: 'My Wishlist'}];
      assert.equal(selector, 'main [data-testid="section-wrapper-content"] li a[href]');
      return links.map(([href, innerText]) => ({innerText, getAttribute: () => href}));
    },
  };
  const tab = {playwright: {evaluate: fn => evaluate(fn, {origin, pathname: '/en-US/wishlist'}, document)}};
  await assert.rejects(epic.collectWishlist(tab, {alias: '../unsafe'}), /alias/);
  const result = await epic.collectWishlist(tab, {alias: 'epic-test'});
  assert.deepEqual(result.records, [{slug: 'example', title: 'Example'}, {slug: 'second', title: 'Second'}]);
  assert.equal(result.coverage, 'partial');
  assert.deepEqual(validateStoreEnvelope(result).errors, []);
  assert.throws(() => evaluate(epic.snapshotWishlist, {origin, pathname: '/login'}, document), /wishlist/);
});

const library = (pages, advance = true) => {
  let current = 0;
  const document = {
    body: {innerText: 'My Collection (3 Games)'},
    querySelector(selector) {
      if (selector.endsWith('.pagin__total')) return {innerText: String(pages.length)};
      if (selector.endsWith('.pagin__input')) return {value: String(current + 1)};
      return {classList: {contains: () => current === pages.length - 1}};
    },
    querySelectorAll: () => pages[current].map(title => ({querySelector: () => ({getAttribute: () => title})})),
  };
  return {playwright: {
    evaluate: fn => evaluate(fn, {origin: 'https://www.gog.com', pathname: '/account'}, document),
    locator: () => ({click: async () => { if (advance) current++; }}),
  }};
};

test('GOG library applies page identity, deduplication, and conservative coverage', async () => {
  const result = await gog.collectLibrary(library([['One', 'Two'], ['Two', 'Three']]), {alias: 'gog-test'});
  assert.deepEqual(result.records.map(r => r.title), ['One', 'Two', 'Three']);
  assert.equal(result.diagnostics.pagesPending, 0);
  assert.equal(result.diagnostics.hiddenIncluded, 'unknown');
  assert.equal(result.coverage, 'partial');
  assert.match(result.warnings.join(' '), /repeated/);
  assert.deepEqual(validateStoreEnvelope(result).errors, []);
});

test('GOG library retains verified pages after stalled paging', async () => {
  const result = await gog.collectLibrary(library([['One'], ['Two', 'Three']], false),
    {alias: 'gog-test', pageTimeoutMs: 0});
  assert.equal(result.records.length, 1);
  assert.equal(result.diagnostics.pagesPending, 1);
  assert.match(result.warnings.join(' '), /did not settle/);
  assert.deepEqual(validateStoreEnvelope(result).errors, []);
});

function emptyWishlist({hidden = false, signedIn = true, visibleList = false,
  hasList = true, busy = false, query = '', hash = '', contradiction = null} = {}) {
  const element = (visible = true) => ({getClientRects: () => visible ? [{}] : [], closest: () => null});
  const marker = {...element(!hidden), innerText: 'YOUR WISHLIST IS CURRENTLY EMPTY'};
  const section = {...element(), closest: selector => selector.includes('aria-busy') && busy ? {} : null,
    querySelector: selector => selector.startsWith('.empty-message') ? marker : contradiction,
    querySelectorAll: () => hasList ? [element(visibleList)] : [],
  };
  const document = {querySelector: selector => selector.startsWith('a.') ? (signedIn ? element() : null) : section};
  const location = {origin: 'https://www.gog.com', pathname: '/en/account/wishlist', search: query, hash};
  return {playwright: {evaluate: fn => evaluate(fn, location, document)}};
}

function scratchHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curator-collector-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({version: 1,
    persistence: {profileAndFeedback: false, steamCache: false, epicCache: true, gogCache: true}}));
  return {home: dir, settings};
}

test('GOG recognizes the visible signed-in wishlist empty state', async () => {
  const result = await gog.collectEmptyWishlist(emptyWishlist(), {alias: 'gog-test'});
  assert.equal(result.coverage, 'complete');
  assert.deepEqual(result.records, []);
  assert.deepEqual(validateStoreEnvelope(result).errors, []);
});

test('GOG refuses ambiguous empty views and preserves the complete incumbent', async t => {
  const home = scratchHome(t);
  const incumbent = saveStoreCapture(gogWishlist(), {home, apply: true});
  assert.equal(incumbent.applied, true);
  const original = fs.readFileSync(incumbent.target);
  for (const view of [{hidden: true}, {signedIn: false}, {visibleList: true}, {hasList: false},
    {busy: true}, {query: '?search=none'}, {hash: '#filtered'}, {contradiction: {tagName: 'INPUT'}},
    {contradiction: {className: 'product-row'}}, {contradiction: {className: 'is-loading'}}]) {
    await assert.rejects(async () => {
      const capture = await gog.collectEmptyWishlist(emptyWishlist(view), {alias: 'fixture-a'});
      saveStoreCapture(capture, {home, apply: true});
    }, /empty state/);
    assert.deepEqual(fs.readFileSync(incumbent.target), original);
  }
});

test('a title-only GOG refresh preserves richer partial evidence', async t => {
  const home = scratchHome(t);
  const incumbent = saveStoreCapture(gogLibrary({coverage: 'partial'}), {home, apply: true});
  assert.equal(incumbent.applied, true);
  const original = fs.readFileSync(incumbent.target);
  const refresh = await gog.collectLibrary(library([['Cinder Postal']]), {alias: 'fixture-a'});
  for (const apply of [false, true]) {
    const result = saveStoreCapture(refresh, {home, apply});
    assert.equal(result.action, 'refused');
    assert.match(result.reason, /discard richer/);
    assert.deepEqual(fs.readFileSync(incumbent.target), original);
  }
});

test('GOG title-only collection evidence is visible without derived ownership', async t => {
  const home = scratchHome(t);
  const capture = await gog.collectLibrary(library([['Cinder Postal']]), {alias: 'fixture-a'});
  assert.equal(saveStoreCapture(capture, {home, apply: true}).applied, true);
  assert.equal(saveStoreCapture(epicWishlist(), {home, apply: true}).applied, true);
  for (const stores of [['gog'], ['epic', 'gog']]) {
    const summary = summarizeStoreEvidence({home, stores});
    const match = summary.acquisition.gog.games.find(entry => entry.title === 'Cinder Postal');
    assert.equal(match.state, 'uncertain-kind');
    assert.equal(summary.stores.gog.snapshots.library.evidence, 'collection-listing');
    assert.deepEqual(summary.wishlistOwnedElsewhere, []);
  }
});
