import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {collectTransactions, snapshotPurchases} from '../../skills/game-curator/scripts/browser/epic-transactions.mjs';
import {saveStoreCapture, validateStoreEnvelope} from '../../skills/game-curator/scripts/save-store-capture.mjs';
import {epicTransactions} from './store-fixtures.mjs';

const route = {origin: 'https://accounts.epicgames.com', pathname: '/account/transactions/purchases'};
const text = innerText => ({innerText});
const line = (id, title, {state = 'Purchased', amount = '- $0.00', marketplace = 'Epic Games Store',
  date = 'Dec 21, 2026', more = ''} = {}) => ({
  nextElementSibling: {getAttribute: key => key === 'data-orderid' ? id : null},
  children: [text(''), text(date), {querySelector: selector => selector === '.am-hoct6b'
    ? {...text(title + more), querySelector: () => more ? text(more) : null} : text(state)},
  text(amount), text(marketplace)],
});
function evaluate(rows, flags = {}, location = route) {
  const table = {querySelectorAll: selector => selector === 'thead th'
    ? ['', 'Date', 'Description', 'Price', 'Marketplace'].map(text) : rows};
  const document = {querySelectorAll: selector => {
    if (selector === 'table') return [table];
    if (selector === 'h2') return [text('Purchases')];
    assert.equal(selector, 'div.am-dtg2nl > button');
    return [{disabled: !flags.previous}, {disabled: !flags.next}];
  }};
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(${snapshotPurchases})()`, {document, location})));
}

function browser(pages, {initial = 0, interrupted = false, stalled = false} = {}) {
  let page = initial;
  return {playwright: {
    evaluate: async fn => {
      assert.equal(fn, snapshotPurchases);
      return evaluate(pages[page], {previous: page > 0, next: page < pages.length - 1});
    },
    locator: selector => {
      assert.equal(selector, 'div.am-dtg2nl > button:nth-child(2)');
      return {click: async () => {
        if (interrupted) throw new Error('Navigation failed');
        if (!stalled) page++;
      }};
    },
  }};
}

const options = {alias: 'fixture-a', pageTimeoutMs: 1};

test('rendered orders retain only minimized evidence and omit unnamed items', () => {
  const page = evaluate([
    line('one', 'Zero'), line('two', 'Multi', {more: 'and 2 more', amount: '- $9.99'}),
    line('three', 'Paid', {amount: '- $9.99'}), line('four', 'Refund', {state: 'Refunded', amount: '$9.99'}),
    line('five', 'Gift', {state: 'Gifted'}), line('six', 'Anonymously labeled', {state: 'Other', date: 'unreadable'}),
    line('seven', 'Other marketplace', {marketplace: 'Other'}),
    line(null, 'Missing identifier'), line('eight', 'Ambiguous and 2 more'), line('nine', 'private@example.com'),
  ]);
  const records = page.rows.map(row => row.record);
  assert.deepEqual(records.slice(0, 6).map(({title, status, acquisition}) => [title, status, acquisition]), [
    ['Zero', 'completed', 'unknown'], ['Multi', 'completed', 'unknown'], ['Paid', 'completed', 'purchase'],
    ['Refund', 'refunded', 'unknown'], ['Gift', 'unknown', 'gift-unknown'], ['Anonymously labeled', 'unknown', 'unknown'],
  ]);
  assert.equal(page.rows[1].additionalItems, 2);
  assert.equal(records[5].date, null);
  assert.match(records[0].evidenceText, /promotion unverified/);
  assert(records.slice(6).every(record => record === null));
  assert.equal(JSON.stringify(page).includes('$9.99'), false);
  assert.throws(() => evaluate([], {}, {...route, pathname: '/account/transactions/code-redemptions'}), /Purchases/);
});

test('pagination deduplicates identical orders, reports omissions, and keeps coverage partial', async () => {
  const repeated = line('one', 'First', {more: ' and 2 more'});
  const cap = await collectTransactions(browser([[repeated], [repeated, line('two', 'Second')]]), options);
  assert.deepEqual(cap.records.map(r => r.title), ['First', 'Second']);
  assert.equal(cap.coverage, 'partial');
  assert.equal(cap.diagnostics.pagesVisited, 2);
  assert.equal(cap.diagnostics.listExhausted, true);
  assert.match(cap.warnings.join(' '), /1 repeated.*2 additional/);
  assert.deepEqual(validateStoreEnvelope(cap, {expectCount: 2}).errors, []);
});

test('interruption, stalls, page caps, and conflicting IDs do not contaminate earlier pages', async () => {
  const first = [line('one', 'First')], second = [line('two', 'Second')];
  for (const [tab, opts, reason] of [
    [browser([first, second], {interrupted: true}), options, /interrupted/],
    [browser([first, second], {stalled: true}), options, /did not settle/],
    [browser([first, second]), {...options, maxPages: 1}, /page limit/],
    [browser([first, [line('three', 'New'), line('one', 'Conflicting')]]), options, /conflicting order/],
    [browser([first, second, first]), options, /repeated page/],
  ]) {
    const cap = await collectTransactions(tab, opts);
    assert.deepEqual(cap.records.map(r => r.title), reason.source === 'repeated page' ? ['First', 'Second'] : ['First']);
    assert.equal('listExhausted' in cap.diagnostics, false);
    assert.deepEqual(validateStoreEnvelope(cap).errors, []);
    assert.equal('pagesPending' in cap.diagnostics, false);
    assert.match(cap.warnings.join(' '), reason);
  }
  await assert.rejects(collectTransactions(browser([first, second], {initial: 1}), options), /first populated/);
  await assert.rejects(collectTransactions(browser([first]), {alias: '../wrong'}), /alias/);
});

test('rendered fallback preserves a different incumbent and protects wider rendered coverage', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curator-epic-receipts-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const home = {home: dir, settings: path.join(dir, 'settings.json')};
  fs.writeFileSync(home.settings, JSON.stringify({version: 1,
    persistence: {profileAndFeedback: false, steamCache: false, epicCache: true}}));
  const pages = [[line('one', 'First')], [line('two', 'Second')]];
  const completePaging = await collectTransactions(browser(pages), options);
  const interrupted = await collectTransactions(browser(pages), {...options, maxPages: 1});
  const incumbent = saveStoreCapture(epicTransactions({coverage: 'partial', method: 'browser-page-request'}), {home, apply: true});
  assert.equal(incumbent.applied, true);
  const before = fs.readFileSync(incumbent.target);
  assert.match(saveStoreCapture(completePaging, {home, apply: true}).reason, /displace a different/);
  assert.deepEqual(fs.readFileSync(incumbent.target), before);

  fs.unlinkSync(incumbent.target);
  assert.equal(saveStoreCapture(completePaging, {home, apply: true}).applied, true);
  const rendered = fs.readFileSync(incumbent.target);
  assert.match(saveStoreCapture(interrupted, {home, apply: true}).reason, /less paging coverage/);
  assert.deepEqual(fs.readFileSync(incumbent.target), rendered);
});

test('a rendered refresh preserves named orders and known receipt fields even after reaching Next disabled', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curator-epic-refresh-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const home = {home: dir, settings: path.join(dir, 'settings.json')};
  fs.writeFileSync(home.settings, JSON.stringify({version: 1,
    persistence: {profileAndFeedback: false, steamCache: false, epicCache: true}}));
  const paid = line('one', 'First', {amount: '- $9.99'});
  const refunded = line('two', 'Second', {state: 'Refunded'});
  const initial = await collectTransactions(browser([[paid, refunded]]), options);
  const incumbent = saveStoreCapture(initial, {home, apply: true});
  assert.equal(incumbent.applied, true);
  const original = fs.readFileSync(incumbent.target);
  const cases = [
    [paid, line(null, 'Second', {state: 'Refunded'})],
    [paid, line('two', 'Second', {state: 'Other'})],
    [line('one', 'First', {amount: 'unreadable'}), refunded],
    [line('one', 'First', {amount: '- $9.99', date: 'unreadable'}), refunded],
  ];
  for (const rows of cases) {
    const incoming = await collectTransactions(browser([rows]), options);
    assert.equal(incoming.diagnostics.listExhausted, true);
    assert.equal(incoming.diagnostics.pagesVisited, initial.diagnostics.pagesVisited);
    for (const apply of [false, true]) {
      const result = saveStoreCapture(incoming, {home, apply});
      assert.equal(result.action, 'refused');
      assert.match(result.reason, /omitted a cached order or lost known receipt fields/);
      assert.deepEqual(fs.readFileSync(incumbent.target), original);
    }
  }

  const update = await collectTransactions(browser([[
    line('one', 'First', {state: 'Refunded'}), refunded, line('three', 'Third'),
  ]]), options);
  assert.equal(saveStoreCapture(update, {home}).action, 'replace');
  assert.deepEqual(fs.readFileSync(incumbent.target), original);
  assert.equal(saveStoreCapture(update, {home, apply: true}).verified, true);
  const saved = JSON.parse(fs.readFileSync(incumbent.target, 'utf8'));
  assert.deepEqual(saved.records, update.records);
  assert.equal(saved.records.find(record => record.orderId === 'one').status, 'refunded');
});
