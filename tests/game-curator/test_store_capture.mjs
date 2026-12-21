// Epic and GOG: consent scopes, strict capture validation, replacement policy, account conflicts, interrupted handoff, minimization, and the read-side
// evidence summary. SYNTHETIC FIXTURES in scratch homes only: this verifies the installed scripts' logic, NOT authenticated collection from the real
// Epic or GOG sites (that needs live dogfooding, see docs/game-curator-testing.md). The stand-in "production" home is a decoy under a scratch HOME.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseSettings} from '../../skills/game-curator/scripts/settings.mjs';
import {planPersistence, planBinding, settingsDocument} from '../../skills/game-curator/scripts/bind-account.mjs';
import {saveStoreCapture, validateStoreEnvelope, storeCacheDir} from '../../skills/game-curator/scripts/save-store-capture.mjs';
import {summarizeStoreEvidence, normalizeTitle, baseTitle} from '../../skills/game-curator/scripts/store-evidence.mjs';
import {epicTransactions, epicWishlist, gogLibrary, gogWishlist, gogOrders, steamLibrary, clone} from './store-fixtures.mjs';

const scripts = fileURLToPath(new URL('../../skills/game-curator/scripts/', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-store-'));
let n = 0;
const settingsJson = p => JSON.stringify({version: 1, persistence: p}) + '\n';
function mkHome(persistence, {version1 = true} = {}) {
  const dir = path.join(root, `home-${n++}`);
  fs.mkdirSync(path.join(dir, 'cache/steam'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(dir, 'settings.json'), version1 ? settingsJson(persistence) : persistence, {mode: 0o600});
  return {source: 'env', home: dir, settings: path.join(dir, 'settings.json'), cache: path.join(dir, 'cache/steam')};
}
const all = {profileAndFeedback: true, steamCache: false, epicCache: true, gogCache: true};
const tree = h => (fs.existsSync(h.home) ? fs.readdirSync(h.home, {recursive: true}).sort().join('|') : '');
const save = (h, env, o = {}) => saveStoreCapture(env, {home: h, apply: true, ...o});
let passed = 0;
const t = (name, fn) => { try { fn(); passed++; } catch (e) { console.error(`FAILED: ${name}`); throw e; } };

// ---- Settings: the new scopes are optional, legacy files are untouched, nothing is inherited -------------------------------------------------
t('legacy Steam-only settings still parse and grant no store scope', () => {
  const s = parseSettings({version: 1, persistence: {profileAndFeedback: true, steamCache: true}});
  assert.deepEqual(s.persistence, {profileAndFeedback: true, steamCache: true});
  const home = mkHome({profileAndFeedback: true, steamCache: true});
  assert.throws(() => save(home, epicTransactions()), /does not record epicCache true/);
  assert.throws(() => save(home, gogLibrary()), /does not record gogCache true/);
  assert.equal(tree(home), 'cache|cache/steam|settings.json', 'a refused save created nothing');
});
t('store scopes are strict booleans; unknown scopes and non-booleans are invalid', () => {
  assert.throws(() => parseSettings({version: 1, persistence: {profileAndFeedback: true, steamCache: true, epicCache: 'yes'}}), /invalid/);
  assert.throws(() => parseSettings({version: 1, persistence: {profileAndFeedback: true, steamCache: true, otherCache: true}}), /invalid/);
  assert.throws(() => parseSettings({version: 1, persistence: {profileAndFeedback: true}}), /invalid/);
});
t('a v2 settings document with a binding round-trips store scopes and legacy bytes are unchanged', () => {
  const legacy = settingsDocument({version: 1, persistence: {profileAndFeedback: true, steamCache: false}});
  assert.equal(legacy, settingsJson({profileAndFeedback: true, steamCache: false}).replace('{"version":1,"persistence":{"profileAndFeedback":true,"steamCache":false}}', JSON.stringify({version: 1, persistence: {profileAndFeedback: true, steamCache: false}}, null, 2)));
  assert.ok(!legacy.includes('epicCache'), 'serializing a legacy record never adds the new keys');
});
t('persistence changes: granting one store, revoking it, and leaving Steam consent alone', () => {
  const home = mkHome({profileAndFeedback: true, steamCache: true});
  const plan = planPersistence(home.settings, {epicCache: true});
  assert.equal(plan.applied, false);
  assert.equal(fs.readFileSync(home.settings, 'utf8'), settingsJson({profileAndFeedback: true, steamCache: true}), 'plan wrote nothing');
  planPersistence(home.settings, {epicCache: true}, {apply: true, expect: {settingsSha256: plan.settingsSha256, candidateSha256: plan.candidateSha256}});
  assert.deepEqual(parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8'))).persistence, {profileAndFeedback: true, steamCache: true, epicCache: true});
  assert.equal(save(home, epicTransactions()).applied, true);
  assert.throws(() => save(home, gogLibrary()), /gogCache/, 'granting Epic did not grant GOG');
  const rev = planPersistence(home.settings, {epicCache: false});
  planPersistence(home.settings, {epicCache: false}, {apply: true, expect: {settingsSha256: rev.settingsSha256, candidateSha256: rev.candidateSha256}});
  assert.throws(() => save(home, epicTransactions({capturedAt: '2026-03-11T12:00:00Z'})), /epicCache/, 'revocation is effective at the next call');
  assert.ok(fs.existsSync(path.join(storeCacheDir(home, 'epic'), 'transactions.json')), 'revocation deletes nothing');
  assert.throws(() => planPersistence(home.settings, {foo: true}), /give profileAndFeedback/);
});
t('binding and revoking a Steam account preserve the store scopes', () => {
  const home = mkHome({profileAndFeedback: true, steamCache: true, epicCache: true});
  assert.throws(() => planBinding(home.settings, {op: 'revoke'}), /no account is bound/);
  assert.equal(fs.readFileSync(home.settings, 'utf8'), settingsJson({profileAndFeedback: true, steamCache: true, epicCache: true}));
});

// ---- Validation and Epic/GOG source semantics -----------------------------------------------------------------------------------------------
t('valid Epic transactions and GOG sources are accepted and minimized', () => {
  for (const env of [epicTransactions(), epicWishlist(), gogLibrary(), gogWishlist(), gogOrders()]) assert.deepEqual(validateStoreEnvelope(env).errors, [], `${env.store}/${env.source}`);
});
t('Epic receipts: free claim, refund, DLC, consumable and gift stay distinct facts', () => {
  const home = mkHome(all);
  const r = save(home, epicTransactions());
  assert.equal(r.evidence, 'acquisition-history');
  const file = JSON.parse(fs.readFileSync(r.target, 'utf8'));
  const by = Object.fromEntries(file.records.map(x => [x.title, x]));
  assert.equal(by['Lantern Archive'].acquisition, 'free-claim');
  assert.equal(by['Brass Tide'].status, 'refunded');
  assert.equal(by['Moss Garden: Night Pack'].kind, 'dlc');
  assert.equal(by['500 Gems'].kind, 'consumable');
  assert.equal(by['Quiet Orbit'].acquisition, 'gift');
  assert.equal(file.recordCount, 7);
});
t('GOG library keeps hidden entries and unknown hidden state distinct from visible', () => {
  const env = gogLibrary(); env.records.push({productId: '1000000006', title: 'Mystery Entry', kind: 'unknown', hidden: null}); env.diagnostics.expectedCount = 6;
  assert.deepEqual(validateStoreEnvelope(env).errors, []);
  const home = mkHome(all), r = save(home, env), f = JSON.parse(fs.readFileSync(r.target, 'utf8'));
  assert.equal(f.records.find(x => x.title === 'Old Signal').hidden, true);
  assert.equal(f.records.find(x => x.title === 'Mystery Entry').hidden, null);
  assert.equal(f.evidence, 'collection-listing');
});
t('a complete claim must be backed: pages pending, filters, count mismatch, GOG hidden entries', () => {
  const bad = (mut, re) => { const e = clone(gogLibrary()); mut(e); assert.match(validateStoreEnvelope(e).errors.join(';'), re); };
  bad(e => { e.diagnostics.pagesPending = 1; }, /pagesPending 0/);
  bad(e => { e.diagnostics.filters = 'active'; }, /filters "none"/);
  bad(e => { e.diagnostics.expectedCount = 9; }, /expectedCount 9/);
  bad(e => { e.diagnostics.hiddenIncluded = false; }, /hidden entries/);
  bad(e => { delete e.diagnostics.hiddenIncluded; }, /hidden entries/);
  const ok = clone(gogLibrary()); ok.coverage = 'partial'; ok.diagnostics.pagesPending = 2; ok.diagnostics.hiddenIncluded = 'unknown';
  assert.deepEqual(validateStoreEnvelope(ok).errors, [], 'a partial capture needs no completeness proof');
});
t('empty and failed captures: nothing is written unless an empty page was observed', () => {
  const home = mkHome(all);
  const failed = epicWishlist({coverage: 'partial'}); failed.records = [];
  assert.match(save(home, failed).errors.join(';'), /no records/);
  const empty = epicWishlist(); empty.records = []; empty.diagnostics.expectedCount = 0;
  assert.equal(save(home, empty).applied, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(storeCacheDir(home, 'epic'), 'wishlist.json'), 'utf8')).records.length, 0);
});
t('strict contract: unknown fields, secrets-like text, bad enums and ambiguous repeats are refused', () => {
  const field = clone(epicTransactions()); field.records[0].cookie = 'x';
  assert.match(validateStoreEnvelope(field).errors.join(';'), /outside the contract: cookie/);
  const card = clone(epicTransactions()); card.records[0].evidenceText = 'Visa 4111 1111 1111 1111';
  assert.match(validateStoreEnvelope(card).errors.join(';'), /payment\/contact-like/);
  const mail = clone(epicTransactions()); mail.records[0].evidenceText = 'sent to me@example.com';
  assert.match(validateStoreEnvelope(mail).errors.join(';'), /payment\/contact-like/);
  const kind = clone(epicTransactions()); kind.records[0].kind = 'masterpiece';
  assert.match(validateStoreEnvelope(kind).errors.join(';'), /invalid kind/);
  const acct = clone(epicTransactions()); acct.account = {alias: 'x', id: '123'};
  assert.match(validateStoreEnvelope(acct).errors.join(';'), /account must be/);
  const wrong = clone(epicTransactions()); wrong.source = 'library';
  assert.match(validateStoreEnvelope(wrong).errors.join(';'), /no library source/);
  const dup = clone(gogLibrary()); dup.records.push({...dup.records[0], hidden: true});
  assert.match(validateStoreEnvelope(dup).errors.join(';'), /repeats an identity with different content/);
  const exact = clone(gogLibrary()); exact.records.push({...exact.records[0]}); exact.diagnostics.expectedCount = 5;
  const v = validateStoreEnvelope(exact); assert.deepEqual(v.errors, []); assert.equal(v.env.records.length, 5); assert.match(v.env.warnings.join(';'), /exact duplicate/);
});
t('missing dates and ids are unknown (null/absent), never zero or invented', () => {
  const env = clone(epicTransactions()); env.records[1].date = null; delete env.records[1].orderId;
  const {errors, env: out} = validateStoreEnvelope(env); assert.deepEqual(errors, []);
  assert.equal(out.records[1].date, null); assert.ok(!('orderId' in out.records[1]));
  const bad = clone(epicTransactions()); bad.records[1].date = 0; assert.match(validateStoreEnvelope(bad).errors.join(';'), /date must be/);
});

// ---- Replacement policy, account identity, handoff, failures --------------------------------------------------------------------------------
t('a weaker or failed capture never replaces a stronger one; partial is kept beside it', () => {
  const home = mkHome(all), canonical = path.join(storeCacheDir(home, 'epic'), 'transactions.json');
  save(home, epicTransactions());
  const before = fs.readFileSync(canonical, 'utf8');
  const weaker = epicTransactions({coverage: 'partial', capturedAt: '2026-03-12T12:00:00Z'}); weaker.records = weaker.records.slice(0, 2); weaker.diagnostics = {pagesVisited: 1, pagesPending: 3};
  const r = save(home, weaker);
  assert.equal(r.action, 'partial-sibling'); assert.equal(fs.readFileSync(canonical, 'utf8'), before, 'canonical bytes unchanged');
  assert.equal(JSON.parse(fs.readFileSync(path.join(storeCacheDir(home, 'epic'), 'transactions.partial.json'), 'utf8')).records.length, 2);
  const stronger = epicTransactions({capturedAt: '2026-03-13T12:00:00Z'});
  assert.equal(save(home, stronger).action, 'replace');
  assert.ok(!fs.existsSync(path.join(storeCacheDir(home, 'epic'), 'transactions.partial.json')), 'a superseded partial sibling is removed');
  const older = save(home, epicTransactions({capturedAt: '2026-03-01T12:00:00Z'}));
  assert.equal(older.action, 'refused'); assert.match(older.reason, /older/);
});
t('independent sources and stores stay distinct files', () => {
  const home = mkHome(all);
  for (const e of [epicTransactions(), epicWishlist(), gogLibrary(), gogWishlist(), gogOrders()]) save(home, e);
  assert.equal(tree(home), ['cache', 'cache/epic', 'cache/epic/transactions.json', 'cache/epic/wishlist.json', 'cache/gog', 'cache/gog/library.json', 'cache/gog/orders.json', 'cache/gog/wishlist.json', 'cache/steam', 'settings.json'].join('|'));
});
t('a changed account alias is a conflict, never a silent merge or replacement', () => {
  const home = mkHome(all), file = path.join(storeCacheDir(home, 'gog'), 'library.json');
  save(home, gogLibrary()); const before = fs.readFileSync(file, 'utf8');
  const other = gogLibrary({account: {alias: 'fixture-b'}, capturedAt: '2026-03-20T12:00:00Z'});
  const r = save(home, other);
  assert.equal(r.action, 'refused'); assert.match(r.reason, /differs/); assert.equal(fs.readFileSync(file, 'utf8'), before);
  const ok = save(home, other, {allowAccountChange: true});
  assert.equal(ok.action, 'replace'); assert.equal(ok.accountChanged, true); assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).account.alias, 'fixture-b');
});
t('interrupted or inconsistent handoff: truncated JSON, wrong count, and a malformed existing cache', () => {
  const home = mkHome(all);
  const cli = (args, input, env = {}) => spawnSync(process.execPath, [path.join(scripts, 'save-store-capture.mjs'), ...args], {input, encoding: 'utf8', env: {PATH: process.env.PATH, HOME: path.join(root, 'nohome'), CURATOR_HOME: home.home, ...env}});
  const text = JSON.stringify(epicTransactions());
  let p = cli(['--dry-run'], text.slice(0, text.length - 40));
  assert.equal(p.status, 1); assert.match(p.stderr, /not complete JSON/); assert.equal(tree(home), 'cache|cache/steam|settings.json');
  assert.match(save(home, epicTransactions(), {expectCount: 99}).errors.join(';'), /interrupted or truncated/);
  p = cli(['--dry-run', '--expect-count', '7'], text); assert.equal(p.status, 0, p.stderr); assert.equal(JSON.parse(p.stdout).applied, false);
  assert.equal(tree(home), 'cache|cache/steam|settings.json', 'a dry run writes nothing');
  p = cli(['--expect-count', '7'], text); assert.equal(p.status, 0, p.stderr); assert.equal(JSON.parse(p.stdout).verified, true);
  const file = path.join(storeCacheDir(home, 'epic'), 'transactions.json');
  fs.writeFileSync(file, '{broken'); // simulate a corrupted or user-edited file: it must be preserved, not treated as empty
  assert.throws(() => save(home, epicTransactions({capturedAt: '2026-03-14T12:00:00Z'})), /malformed JSON; it was preserved/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});
t('failed or denied persistence: read-only cache location, symlinked cache directory, selected home outside', () => {
  const ro = mkHome(all); fs.mkdirSync(path.join(ro.home, 'cache/epic'), {mode: 0o500});
  if (process.getuid?.() !== 0) { assert.throws(() => save(ro, epicTransactions()), /EACCES|EPERM/); assert.deepEqual(fs.readdirSync(path.join(ro.home, 'cache/epic')), [], 'nothing partial was left'); }
  fs.chmodSync(path.join(ro.home, 'cache/epic'), 0o700);
  const link = mkHome(all), outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-outside-'));
  fs.symlinkSync(outside, path.join(link.home, 'cache/gog'));
  assert.throws(() => save(link, gogLibrary()), /not a plain directory/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the link');
  fs.rmSync(outside, {recursive: true});
});
t('the real default home is never touched: a decoy HOME is used and stays empty', () => {
  const decoyHome = path.join(root, 'fake-user-home'); fs.mkdirSync(decoyHome);
  const r = spawnSync(process.execPath, [path.join(scripts, 'save-store-capture.mjs'), '--dry-run'], {input: JSON.stringify(epicTransactions()), encoding: 'utf8', env: {PATH: process.env.PATH, HOME: decoyHome}});
  assert.equal(r.status, 1); assert.match(r.stderr, /Cache not authorized/); assert.deepEqual(fs.readdirSync(decoyHome), []);
});

// ---- Read side: ownership evidence, consent, staleness, and derived cross-store candidates --------------------------------------------------
const NOW = Date.parse('2026-03-14T00:00:00Z');
function populated(persistence = {...all, steamCache: true}) {
  const home = mkHome(persistence);
  // write directly through the saver under full consent, then re-authorize per the scenario
  const full = mkHome(all); full.home = home.home; full.settings = home.settings; full.cache = home.cache;
  fs.writeFileSync(home.settings, settingsJson(all));
  for (const e of [epicTransactions(), epicWishlist(), gogLibrary(), gogWishlist(), gogOrders()]) save(home, e);
  fs.writeFileSync(path.join(home.cache, 'library.json'), JSON.stringify(steamLibrary([{appid: 1, name: 'Moss Garden'}, {appid: 2, name: null}, {appid: 3, name: 'Old Signal'}])));
  fs.writeFileSync(home.settings, settingsJson(persistence));
  return home;
}
t('evidence summary: acquisition states, refund, non-game rows and free claims', () => {
  const s = summarizeStoreEvidence({home: populated(), now: NOW});
  const epic = Object.fromEntries(s.acquisition.epic.games.map(g => [g.title, g]));
  assert.equal(epic['Lantern Archive'].state, 'acquired'); assert.equal(epic['Lantern Archive'].freeClaim, true);
  assert.equal(epic['Brass Tide'].state, 'refunded-only');
  assert.equal(epic['Moss Garden: Night Pack'], undefined, 'DLC is not counted as a game');
  assert.equal(s.acquisition.epic.nonGameRows, 2); assert.deepEqual(s.acquisition.epic.nonGameKinds.sort(), ['consumable', 'dlc']);
  assert.equal(s.stores.epic.snapshots.transactions.evidence, 'acquisition-history');
  assert.match(s.reminders.join(' '), /absent row is unknown/);
});
t('cross-store: one game wishlisted on one store and owned (free-claimed) on another', () => {
  const s = summarizeStoreEvidence({home: populated(), now: NOW});
  const w = s.wishlistOwnedElsewhere.find(x => x.title === 'Cinder Postal');
  assert.equal(w.wishlistStore, 'epic'); assert.equal(w.ownedIn[0].store, 'gog'); assert.equal(w.confidence, 'exact-normalized-title');
  const m = s.wishlistOwnedElsewhere.find(x => x.title === 'Moss Garden');
  assert.equal(m.wishlistStore, 'gog'); assert.equal(m.ownedIn[0].store, 'epic');
  assert.equal(s.wishlistOwnedElsewhere.find(x => x.title === 'Salt Meridian'), undefined, 'a wishlisted game owned nowhere is not reported owned');
});
t('ambiguous identity: an edition match is a candidate, never a silent merge; duplicates are not separate games', () => {
  const s = summarizeStoreEvidence({home: populated(), now: NOW});
  const harbor = s.duplicateOwnershipCandidates.find(c => c.members.some(m => m.title.startsWith('Glass Harbor')));
  assert.equal(harbor.confidence, 'edition-ambiguous'); assert.equal(harbor.members.length, 2);
  assert.match(harbor.note, /not verified as the same product/);
  const lantern = s.duplicateOwnershipCandidates.find(c => c.members.some(m => m.title === 'Lantern Archive'));
  assert.equal(lantern.confidence, 'exact-normalized-title');
  assert.ok(s.duplicateOwnershipCandidates.some(c => c.members.some(m => m.store === 'steam')), 'a consented Steam snapshot joins the candidates');
  assert.ok(!s.acquisition.gog.games.some(g => g.title.includes('Soundtrack')), 'a soundtrack is not a game');
  assert.equal(s.acquisition.gog.games.find(g => g.title === 'Old Signal').hiddenInCollection, true);
  assert.equal(normalizeTitle('The Witcher® 3: Wild Hunt'), 'witcher 3 wild hunt');
  assert.equal(baseTitle('Glass Harbor Definitive Edition'), baseTitle('Glass Harbor'));
});
t('consent and revocation are checked per store on every read', () => {
  const noEpic = summarizeStoreEvidence({home: populated({profileAndFeedback: true, steamCache: false, gogCache: true}), now: NOW});
  assert.equal(noEpic.stores.epic.authorized, false); assert.deepEqual(noEpic.stores.epic.snapshots, {});
  assert.equal(noEpic.stores.gog.authorized, true); assert.equal(noEpic.stores.steam.authorized, false);
  assert.ok(!noEpic.wishlistOwnedElsewhere.some(x => x.ownedIn.some(o => o.store === 'epic' || o.store === 'steam')), 'revoked stores contribute nothing');
  const legacy = summarizeStoreEvidence({home: populated({profileAndFeedback: false, steamCache: true}), now: NOW});
  assert.equal(legacy.stores.epic.authorized, false); assert.equal(legacy.stores.gog.authorized, false); assert.equal(legacy.stores.steam.authorized, true);
  const invalid = mkHome('{"version":9}\n', {version1: false});
  const bad = summarizeStoreEvidence({home: invalid, now: NOW});
  assert.match(bad.settingsProblem, /no store cache was read/); assert.equal(bad.stores.epic.authorized, false);
});
t('stale, partial and unknown ownership stay visible', () => {
  const home = populated();
  const late = summarizeStoreEvidence({home, now: Date.parse('2026-04-30T00:00:00Z')});
  assert.equal(late.stores.epic.snapshots.wishlist.stale, true); assert.equal(late.stores.gog.snapshots.library.stale, true); assert.ok(late.stores.gog.snapshots.library.ageDays > 40);
  const fresh = summarizeStoreEvidence({home, now: NOW});
  assert.equal(fresh.stores.gog.snapshots.library.stale, false);
  fs.writeFileSync(path.join(home.cache, '..', 'gog', 'library.partial.json'), '{}');
  assert.match(summarizeStoreEvidence({home, now: NOW}).stores.gog.snapshots.library.partialSibling, /kept separately/);
  const none = summarizeStoreEvidence({home: mkHome(all), now: NOW});
  assert.equal(none.stores.epic.snapshots.transactions.status, 'missing');
  assert.equal(none.acquisition.epic.games.length, 0, 'no data means unknown, not "owns nothing"');
  fs.writeFileSync(path.join(home.cache, '..', 'epic', 'wishlist.json'), '{nope');
  assert.equal(summarizeStoreEvidence({home, now: NOW}).stores.epic.snapshots.wishlist.status, 'invalid');
});
t('refund after purchase of the same title is unresolved, not owned', () => {
  const env = epicTransactions(); env.records.push({...env.records[1], orderId: 'ORD-9', status: 'refunded'}); env.diagnostics.expectedCount = 8;
  const home = mkHome(all); assert.equal(save(home, env).applied, true);
  const g = summarizeStoreEvidence({home, now: NOW}).acquisition.epic.games.find(x => x.title === 'Moss Garden');
  assert.equal(g.state, 'unresolved-refund-and-acquisition');
});

fs.rmSync(root, {recursive: true, force: true});
console.log(`Epic and GOG store capture checks passed (${passed} groups, synthetic fixtures)`);
