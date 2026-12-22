import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import * as epic from '../../skills/game-curator/scripts/browser/epic.mjs';
import * as gog from '../../skills/game-curator/scripts/browser/gog.mjs';
import {validateStoreEnvelope} from '../../skills/game-curator/scripts/save-store-capture.mjs';

const evaluate = (fn, location, document) => JSON.parse(JSON.stringify(
  vm.runInNewContext(`(${fn})()`, {location, document})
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

test('GOG recognizes explicit wishlist emptiness and rejects other views', async () => {
  const document = {querySelector: selector => {
    assert.equal(selector, '.account__product-lists .empty-message__big');
    return {innerText: 'YOUR WISHLIST IS CURRENTLY EMPTY'};
  }};
  const location = {origin: 'https://www.gog.com', pathname: '/en/account/wishlist'};
  const result = await gog.collectEmptyWishlist({playwright: {
    evaluate: fn => evaluate(fn, location, document),
  }}, {alias: 'gog-test'});
  assert.equal(result.coverage, 'complete');
  assert.deepEqual(result.records, []);
  assert.deepEqual(validateStoreEnvelope(result).errors, []);
  assert.throws(() => evaluate(gog.snapshotWishlistEmpty, {...location, pathname: '/en/login'}, document), /wishlist/);
  await assert.rejects(gog.collectEmptyWishlist({playwright: {evaluate: async () => false}}, {alias: 'gog-test'}), /empty state/);
});
