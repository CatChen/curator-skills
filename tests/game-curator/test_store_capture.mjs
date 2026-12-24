// Epic and GOG: consent scopes, strict capture validation, replacement policy, account conflicts, interrupted handoff, minimization, and the read-side
// evidence summary. SYNTHETIC FIXTURES in scratch homes only: this verifies the installed scripts' logic, NOT authenticated collection from the real
// Epic or GOG sites (that needs live dogfooding, see docs/game-curator-testing.md). The stand-in "production" home is a decoy under a scratch HOME.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import vm from 'node:vm';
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
  for (const key of ['profileAndFeedback', 'steamCache']) {
    assert.throws(() => parseSettings({version: 1, persistence: {[key]: null}}), /invalid/);
  }
});
t('store-only settings save and read only the chosen store and keep other choices undecided', () => {
  for (const version of [1, 2]) {
    assert.deepEqual(parseSettings({version, persistence: {}}).persistence, {});
    for (const [key, capture, unavailable] of [
      ['epicCache', epicTransactions(), gogLibrary()],
      ['gogCache', gogLibrary(), epicTransactions()],
    ]) {
      const home = mkHome({[key]: true});
      fs.writeFileSync(home.settings, JSON.stringify({version, persistence: {[key]: true}}));
      const original = fs.readFileSync(home.settings);
      assert.equal(save(home, capture).applied, true);
      assert.throws(() => save(home, unavailable), /Cache not authorized/);
      const {stores} = summarizeStoreEvidence({home});
      assert.equal(stores[capture.store].authorized, true);
      assert.equal(stores[unavailable.store].authorized, false);
      assert.equal(stores.steam.authorized, false);
      assert.deepEqual(fs.readFileSync(home.settings), original);
      const plan = planPersistence(home.settings, {profileAndFeedback: true});
      planPersistence(home.settings, {profileAndFeedback: true}, {apply: true,
        expect: {settingsSha256: plan.settingsSha256, candidateSha256: plan.candidateSha256}});
      const settings = parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8')));
      assert.equal(settings.version, version);
      assert.deepEqual(settings.persistence, {profileAndFeedback: true, [key]: true});
    }
  }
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
  assert.equal(by['Quiet Orbit'].acquisition, 'gift-received');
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
const b64u = b => Buffer.from(b).toString('base64url');
const GEN = b64u(Buffer.alloc(16, 7)), OLD_GEN = b64u(Buffer.alloc(16, 9));
const bindingRecord = {alias: 'fixture-steam', fingerprint: {alg: 'sha256-salted-v1', salt: b64u(Buffer.alloc(16, 3)), value: 'a'.repeat(64)}, approvedAt: '2026-01-01T00:00:00Z', generation: GEN};
const settingsV2 = (p, binding = bindingRecord) => JSON.stringify(binding ? {version: 2, persistence: p, steamAccount: binding} : {version: 2, persistence: p}) + '\n';
const steamCapture = (records, {generation = GEN, result = 'match', alias = 'fixture-steam'} = {}) => ({...steamLibrary(records), account: alias, diagnostics: {attestations: {identity: {result, generation, ownership: 'verified', by: 'binding'}}}});
function populated(persistence = {...all, steamCache: true}, {steam = steamCapture([{appid: 1, name: 'Moss Garden'}, {appid: 2, name: null}, {appid: 3, name: 'Old Signal'}]), binding = bindingRecord} = {}) {
  const home = mkHome(persistence);
  fs.writeFileSync(home.settings, settingsV2(all, binding)); // full consent while the fixtures are saved through the saver
  for (const e of [epicTransactions(), epicWishlist(), gogLibrary(), gogWishlist(), gogOrders()]) assert.equal(save(home, e).applied, true);
  fs.writeFileSync(path.join(home.cache, 'library.json'), JSON.stringify(steam));
  fs.writeFileSync(home.settings, settingsV2(persistence, binding));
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
  assert.equal(summarizeStoreEvidence({home, now: NOW}).stores.gog.snapshots.library.partial.status, 'invalid', 'an invalid sibling is reported invalid, never trusted');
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

// ================= Review round 1 regressions (PR #34): each case below reproduces a reported defect =========================================
t('[1] ancestor and leaf symlinks cannot move the cache outside the selected home (save, dry-run and summary)', () => {
  for (const level of ['cache', 'leaf']) {
    const home = mkHome({...all, steamCache: true}), outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-escape-'));
    fs.rmSync(path.join(home.home, 'cache'), {recursive: true});
    if (level === 'cache') fs.symlinkSync(outside, path.join(home.home, 'cache'));
    else { fs.mkdirSync(path.join(home.home, 'cache')); fs.symlinkSync(outside, path.join(home.home, 'cache/epic')); }
    assert.throws(() => save(home, epicTransactions()), /not a plain directory/, level);
    assert.throws(() => saveStoreCapture(epicTransactions(), {home, apply: false}), /not a plain directory/, `${level} dry-run`);
    assert.deepEqual(fs.readdirSync(outside), [], `${level}: nothing was written or created outside`);
    // a pre-seeded foreign file in the outside directory must not be read by the summary either
    fs.mkdirSync(path.join(outside, 'epic'), {recursive: true}); fs.writeFileSync(path.join(outside, 'epic/transactions.json'), JSON.stringify(epicTransactions()));
    if (level === 'cache') fs.mkdirSync(path.join(outside, 'steam'));
    const s = summarizeStoreEvidence({home, now: NOW});
    assert.match(s.stores.epic.problem, /not a plain directory/); assert.equal(s.acquisition.epic.games.length, 0, `${level}: summary did not read outside the home`);
    assert.match(s.stores.steam.problem ?? '', level === 'cache' ? /not a plain directory/ : /^$/);
    fs.rmSync(outside, {recursive: true});
  }
});
t('[1] the destination is validated before anything is read or created', () => {
  const home = mkHome(all); fs.mkdirSync(path.join(home.home, 'cache/gog'));
  fs.writeFileSync(path.join(home.home, 'cache/gog/library.json'), '{broken');
  fs.rmSync(path.join(home.home, 'cache/gog'), {recursive: true}); fs.symlinkSync(path.join(root, 'nowhere'), path.join(home.home, 'cache/gog')); // dangling link
  assert.throws(() => save(home, gogLibrary()), /not a plain directory/);
  assert.equal(fs.existsSync(path.join(root, 'nowhere')), false, 'a dangling link target was not created');
});
t('[2] Steam data from another binding generation, a conflict, no binding or a mismatched source is not ownership', () => {
  const bad = {
    'different generation': {steam: steamCapture([{appid: 1, name: 'Cinder Postal'}], {generation: OLD_GEN})},
    'missing generation': {steam: (() => { const c = steamCapture([{appid: 1, name: 'Cinder Postal'}]); delete c.diagnostics.attestations.identity.generation; return c; })()},
    'mismatch verdict': {steam: steamCapture([{appid: 1, name: 'Cinder Postal'}], {result: 'mismatch'})},
    'different alias': {steam: steamCapture([{appid: 1, name: 'Cinder Postal'}], {alias: 'someone-else'})},
    'wrong source': {steam: {...steamCapture([{appid: 1, name: 'Cinder Postal'}]), source: 'wishlist'}},
    'null rows': {steam: {...steamCapture([{appid: 1, name: 'Cinder Postal'}]), records: [null]}},
  };
  for (const [label, o] of Object.entries(bad)) {
    const s = summarizeStoreEvidence({home: populated({...all, steamCache: true}, o), now: NOW});
    assert.notEqual(s.stores.steam.snapshots.library.status, 'ok', label);
    assert.equal(s.acquisition.steam.games.length, 0, `${label}: nothing derived from it`);
    assert.ok(!s.duplicateOwnershipCandidates.some(c => c.members.some(m => m.store === 'steam')), label);
  }
  const unbound = summarizeStoreEvidence({home: populated({...all, steamCache: true}, {binding: null}), now: NOW}); // v2 record with steamAccount: undefined => no binding key
  assert.equal(unbound.stores.steam.snapshots.library.status, 'excluded'); assert.match(unbound.stores.steam.snapshots.library.reason, /no Steam account is bound/);
  const ok = summarizeStoreEvidence({home: populated(), now: NOW});
  assert.equal(ok.stores.steam.snapshots.library.status, 'ok');
  const foreignWish = summarizeStoreEvidence({home: populated({...all, steamCache: true}, {steam: steamCapture([{appid: 1, name: 'Salt Meridian'}], {generation: OLD_GEN})}), now: NOW});
  assert.ok(!foreignWish.wishlistOwnedElsewhere.some(w => w.title === 'Salt Meridian'), 'a foreign Steam library does not make an Epic wishlist item "owned elsewhere"');
});
t('[2] malformed, foreign, source-mismatched or hand-edited store files cannot crash or feed the summary', () => {
  const home = populated();
  const dir = path.join(home.home, 'cache/gog'), good = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
  const cases = {
    'null row': {...good, records: [null]},
    'edited records (checksum)': {...good, records: [...good.records, {productId: '9', title: 'Injected', kind: 'game', hidden: false}]},
    'wrong source': {...good, source: 'wishlist'},
    'foreign format': {...good, format: 'something-else'},
    'extra field': {...good, records: good.records.map(r => ({...r, cookie: 'x'}))},
  };
  for (const [label, v] of Object.entries(cases)) {
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(v));
    const s = summarizeStoreEvidence({home, now: NOW});
    assert.equal(s.stores.gog.snapshots.library.status, 'invalid', label);
    assert.ok(!s.acquisition.gog.games.some(g => g.title === 'Injected'), label);
  }
});
t('[3] a different alias in ANOTHER source of the same store is a conflict; nothing is combined; a confirmed switch keeps every older file apart', () => {
  const home = mkHome(all);
  save(home, gogLibrary());
  const orders = gogOrders({account: {alias: 'fixture-b'}, capturedAt: '2026-03-11T12:00:00Z'});
  const r = save(home, orders);
  assert.equal(r.action, 'refused'); assert.match(r.reason, /differs/);
  assert.ok(!fs.existsSync(path.join(storeCacheDir(home, 'gog'), 'orders.json')));
  assert.equal(save(home, epicTransactions({account: {alias: 'other-store-alias'}})).applied, true, 'aliases on different stores need not match');
  const ok = save(home, orders, {allowAccountChange: true});
  assert.equal(ok.applied, true); assert.equal(ok.accountChanged, true); assert.deepEqual(ok.keepsApart, ['library.account-fixture-a.json']);
  assert.ok(!fs.existsSync(path.join(storeCacheDir(home, 'gog'), 'library.json')), 'the older account is no longer active data');
  assert.equal(JSON.parse(fs.readFileSync(path.join(storeCacheDir(home, 'gog'), 'library.account-fixture-a.json'), 'utf8')).account.alias, 'fixture-a', 'and nothing was deleted');
  const s = summarizeStoreEvidence({home, now: NOW});
  assert.equal(s.stores.gog.accountConflict, undefined); assert.equal(s.acquisition.gog.games.length, 1, 'only the new alias contributes');
  // a confirmed change of the SAME source
  const home2 = mkHome(all); save(home2, gogLibrary());
  const sw = save(home2, gogLibrary({account: {alias: 'fixture-b'}, capturedAt: '2026-03-20T12:00:00Z'}), {allowAccountChange: true});
  assert.deepEqual(sw.keepsApart, ['library.account-fixture-a.json']);
});
t('[3 round 2] a confirmed switch with an OLDER export selects the new alias; mixed active aliases fail closed; a scoped read needs the user\'s choice', () => {
  const home = mkHome(all);
  save(home, gogLibrary({capturedAt: '2026-03-20T12:00:00Z'})); // alias A, newer
  save(home, epicWishlist({capturedAt: '2026-03-20T12:00:00Z'}));
  const older = gogOrders({account: {alias: 'fixture-b'}, capturedAt: '2026-03-10T12:00:00Z'});
  assert.equal(save(home, older).action, 'refused');
  assert.equal(save(home, older, {allowAccountChange: true}).accountChanged, true);
  const s = summarizeStoreEvidence({home, now: NOW});
  assert.equal(s.stores.gog.snapshots.orders.status, 'ok'); assert.ok(!s.wishlistOwnedElsewhere.some(w => w.title === 'Cinder Postal' && w.ownedIn.some(o => o.evidence.includes('collection-listing'))), 'no match from the old account\'s library');
  // hand-placed mixed state (for example restored from a backup): nothing is derived until the user chooses
  const mixed = mkHome(all); save(mixed, gogLibrary()); save(mixed, epicWishlist());
  const dir = storeCacheDir(mixed, 'gog'), other = JSON.parse(JSON.stringify({...JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'))}));
  const ordersB = gogOrders({account: {alias: 'fixture-b'}, capturedAt: '2026-03-12T12:00:00Z'}); const tmpHome = mkHome(all); save(tmpHome, ordersB);
  fs.copyFileSync(path.join(storeCacheDir(tmpHome, 'gog'), 'orders.json'), path.join(dir, 'orders.json'));
  const withheld = summarizeStoreEvidence({home: mixed, now: NOW});
  assert.equal(withheld.stores.gog.accountConflict.resolution, 'withheld'); assert.equal(withheld.acquisition.gog.games.length, 0, 'fail closed: no ownership from either alias');
  assert.equal(withheld.wishlistOwnedElsewhere.length, 0);
  assert.equal(withheld.stores.gog.snapshots.library.status, 'excluded-account-conflict');
  const scoped = summarizeStoreEvidence({home: mixed, now: NOW, accounts: {gog: 'fixture-b'}});
  assert.match(scoped.stores.gog.accountConflict.resolution, /user chose \(fixture-b\)/); assert.deepEqual(scoped.acquisition.gog.games.map(g => g.title), ['Cinder Postal']);
  const scopedA = summarizeStoreEvidence({home: mixed, now: NOW, accounts: {gog: 'fixture-a'}});
  assert.ok(scopedA.acquisition.gog.games.length >= 4);
  assert.equal(summarizeStoreEvidence({home: mixed, now: NOW, accounts: {gog: 'nobody'}}).acquisition.gog.games.length, 0, 'an unknown alias selects nothing');
  assert.ok(other);
});
t('[4] metadata and nested objects obey the same minimization as record text', () => {
  const bad = (mut, re) => { const e = clone(epicTransactions()); mut(e); assert.match(validateStoreEnvelope(e).errors.join(';'), re); };
  bad(e => { e.warnings = ['contact me at me@example.com']; }, /warnings must be/);
  bad(e => { e.warnings = ['card 4111 1111 1111 1111']; }, /warnings must be/);
  bad(e => { e.diagnostics.notes = 'token 123456789012345'; }, /notes must be/);
  bad(e => { e.diagnostics.dateRangeObserved = {from: '2026-01-01', to: '2026-02-01', cookie: 'x'}; }, /exactly \{from, to\}/);
  bad(e => { e.diagnostics.dateRangeObserved = {from: '2026-01-01', to: 'x'}; }, /exactly \{from, to\}/);
  bad(e => { e.diagnostics.extra = 1; }, /unexpected diagnostics field/);
  bad(e => { e.warnings = new Array(20).fill('ok'); }, /at most 19/);
  const good = clone(epicTransactions()); good.diagnostics.dateRangeObserved = {from: '2026-01-01', to: '2026-02-10'}; good.warnings = ['history begins in January'];
  const v = validateStoreEnvelope(good); assert.deepEqual(v.errors, []);
  assert.deepEqual(v.env.diagnostics.dateRangeObserved, {from: '2026-01-01', to: '2026-02-10'});
  const home = mkHome(all); const r = save(home, good); assert.ok(!/cookie|@/.test(fs.readFileSync(r.target, 'utf8')));
});
t('[5] a stronger, newer partial sibling is never overwritten or deleted by a weaker or older capture', () => {
  const home = mkHome(all), dir = storeCacheDir(home, 'epic'), sib = path.join(dir, 'transactions.partial.json');
  save(home, epicTransactions()); // complete, Mar 10
  const part = epicTransactions({coverage: 'partial', capturedAt: '2026-03-20T12:00:00Z'}); part.records = part.records.slice(0, 4); part.diagnostics = {pagesVisited: 1, pagesPending: 2};
  assert.equal(save(home, part).action, 'partial-sibling');
  const sibBefore = fs.readFileSync(sib, 'utf8');
  const weakerOlder = epicTransactions({coverage: 'unknown', capturedAt: '2026-03-15T12:00:00Z'}); weakerOlder.records = weakerOlder.records.slice(0, 1); weakerOlder.diagnostics = {};
  const r = save(home, weakerOlder);
  assert.equal(r.action, 'refused'); assert.match(r.reason, /weaker and older/); assert.equal(fs.readFileSync(sib, 'utf8'), sibBefore);
  // a canonical replacement older than the sibling must not delete the newer sibling
  const mid = save(home, epicTransactions({capturedAt: '2026-03-15T12:00:00Z'}));
  assert.equal(mid.action, 'replace'); assert.equal(mid.removesPartialSibling, false); assert.equal(fs.readFileSync(sib, 'utf8'), sibBefore, 'the newer partial survived');
  // an invalid or foreign sibling blocks the write and is preserved
  fs.writeFileSync(sib, '{"hello":1}');
  const blocked = save(home, epicTransactions({capturedAt: '2026-03-25T12:00:00Z'}));
  assert.equal(blocked.action, 'refused'); assert.match(blocked.reason, /not a valid capture/); assert.equal(fs.readFileSync(sib, 'utf8'), '{"hello":1}');
});
t('[5] usable partial evidence is exposed separately and qualified, and concurrency covers both files', () => {
  const home = mkHome(all), dir = storeCacheDir(home, 'epic');
  save(home, epicTransactions());
  const part = epicTransactions({coverage: 'partial', capturedAt: '2026-03-12T12:00:00Z'}); part.records = [{...part.records[1], orderId: 'ORD-NEW', title: 'Pale Ember'}]; part.diagnostics = {pagesVisited: 1, pagesPending: 1};
  save(home, part);
  const s = summarizeStoreEvidence({home, now: NOW});
  assert.equal(s.stores.epic.snapshots.transactions.partial.status, 'ok'); assert.equal(s.stores.epic.snapshots.transactions.partial.newerThanCanonical, true);
  assert.ok(s.acquisitionPartial.epic.games.some(g => g.title === 'Pale Ember'), 'visible as qualified partial evidence');
  assert.ok(!s.acquisition.epic.games.some(g => g.title === 'Pale Ember'), 'but not merged into the canonical derivation');
  // either file changing between the read and the write is detected, and the capture is not written
  const next = () => epicTransactions({capturedAt: '2026-03-30T12:00:00Z'});
  const sibBytes = fs.readFileSync(path.join(dir, 'transactions.partial.json'), 'utf8'), canBytes = fs.readFileSync(path.join(dir, 'transactions.json'), 'utf8');
  assert.throws(() => saveStoreCapture(next(), {home, apply: true, hooks: {beforeCommit: () => fs.appendFileSync(path.join(dir, 'transactions.partial.json'), ' ')}}), /changed while/);
  assert.equal(fs.readFileSync(path.join(dir, 'transactions.json'), 'utf8'), canBytes, 'canonical untouched after the race');
  fs.writeFileSync(path.join(dir, 'transactions.partial.json'), sibBytes);
  assert.throws(() => saveStoreCapture(next(), {home, apply: true, hooks: {beforeCommit: () => fs.appendFileSync(path.join(dir, 'transactions.json'), ' ')}}), /changed while/);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), [], 'no temporary file left behind');
});
t('[6] sequential scope opt-ins in either order succeed and keep every scope (settings and binding)', () => {
  for (const order of [['gogCache', 'epicCache'], ['epicCache', 'gogCache']]) {
    const home = mkHome({profileAndFeedback: true, steamCache: true});
    for (const k of order) { const p = planPersistence(home.settings, {[k]: true}); const r = planPersistence(home.settings, {[k]: true}, {apply: true, expect: {settingsSha256: p.settingsSha256, candidateSha256: p.candidateSha256}}); assert.equal(r.applied, true, order.join()); }
    assert.deepEqual(parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8'))).persistence, {profileAndFeedback: true, steamCache: true, epicCache: true, gogCache: true});
  }
  // a file that already holds the keys in the opposite insertion order, then an unrelated change
  const home = mkHome('{"version":1,"persistence":{"gogCache":true,"profileAndFeedback":true,"steamCache":false,"epicCache":false}}\n', {version1: false});
  const p = planPersistence(home.settings, {epicCache: true}); assert.equal(planPersistence(home.settings, {epicCache: true}, {apply: true, expect: {settingsSha256: p.settingsSha256, candidateSha256: p.candidateSha256}}).applied, true);
  // binding operations preserve and verify the scopes of a file written in any key order
  const bound = mkHome(settingsV2({gogCache: true, profileAndFeedback: true, steamCache: true, epicCache: true}), {version1: false});
  const rv = planBinding(bound.settings, {op: 'revoke'}); const done = planBinding(bound.settings, {op: 'revoke', apply: true, expect: {settingsSha256: rv.settingsSha256, candidateSha256: rv.candidateSha256}});
  assert.equal(done.applied, true); assert.equal(parseSettings(JSON.parse(fs.readFileSync(bound.settings, 'utf8'))).persistence.gogCache, true);
});
t('[7] ambiguous or non-owned transactions are never ownership', () => {
  const env = epicTransactions(); const R = (o) => ({orderId: `X-${n++}`, title: 'Title', date: '2026-02-01', kind: 'game', status: 'completed', acquisition: 'purchase', ...o});
  env.records = [R({title: 'Kind Unknown', kind: 'unknown'}), R({title: 'Gift Sent', acquisition: 'gift-sent'}), R({title: 'Gift Unknown', acquisition: 'gift-unknown'}), R({title: 'Gift Received', acquisition: 'gift-received'}),
    R({title: 'Sub Game', acquisition: 'subscription'}), R({title: 'Unknown Acq', acquisition: 'unknown'}), R({title: 'Status Unknown', status: 'unknown'}), R({title: 'Bought', acquisition: 'purchase'}), R({title: 'Redeemed', acquisition: 'code-redemption'})];
  env.diagnostics.expectedCount = env.records.length;
  const home = mkHome(all); assert.equal(save(home, env).applied, true);
  const g = Object.fromEntries(summarizeStoreEvidence({home, now: NOW}).acquisition.epic.games.map(x => [x.title, x.state]));
  assert.deepEqual(g, {'Kind Unknown': 'uncertain-kind', 'Gift Sent': 'outgoing-gift-only', 'Gift Unknown': 'acquisition-unclear', 'Gift Received': 'acquired', 'Sub Game': 'acquisition-unclear', 'Unknown Acq': 'acquisition-unclear', 'Status Unknown': 'acquisition-unclear', Bought: 'acquired', Redeemed: 'acquired'});
  const wish = gogWishlist(); wish.records = [{productId: '1', title: 'Gift Sent'}, {productId: '2', title: 'Kind Unknown'}, {productId: '3', title: 'Bought'}]; wish.diagnostics.expectedCount = 3;
  assert.equal(save(home, wish).applied, true);
  assert.deepEqual(summarizeStoreEvidence({home, now: NOW}).wishlistOwnedElsewhere.map(w => w.title), ['Bought'], 'only real ownership leaks into suggestions');
  const owned = summarizeStoreEvidence({home: populated(), now: NOW}).wishlistOwnedElsewhere.find(w => w.title === 'Cinder Postal').ownedIn[0];
  assert.deepEqual([...owned.evidence].sort(), ['acquisition-history', 'collection-listing']); assert.equal(owned.state, 'acquired', 'a completed receipt plus a listing; both kinds are reported');
});
t('[8] non-Latin titles are not collapsed; same title with different product ids stays distinct; matches are tentative', () => {
  assert.equal(normalizeTitle('星之海'), '星之海'); assert.notEqual(normalizeTitle('星之海'), normalizeTitle('月之谷'));
  assert.equal(normalizeTitle('!!!'), ''); assert.equal(baseTitle('Édition Spéciale'), baseTitle('édition spéciale'));
  const epic = epicTransactions(); epic.records = [{orderId: 'Z-1', title: '星之海', date: '2026-02-01', kind: 'game', status: 'completed', acquisition: 'purchase'}, {orderId: 'Z-2', title: '!!!', date: '2026-02-01', kind: 'game', status: 'completed', acquisition: 'purchase'}]; epic.diagnostics.expectedCount = 2;
  const gog = gogWishlist(); gog.records = [{productId: '5', title: '月之谷'}, {productId: '6', title: '???'}, {productId: '7', title: '星之海'}]; gog.diagnostics.expectedCount = 3;
  const home = mkHome(all); assert.equal(save(home, epic).applied, true); assert.equal(save(home, gog).applied, true);
  const s = summarizeStoreEvidence({home, now: NOW});
  assert.deepEqual(s.wishlistOwnedElsewhere.map(w => w.title), ['星之海'], 'only the genuinely equal title matches; empty keys never match');
  assert.equal(s.wishlistOwnedElsewhere[0].tentative, true);
  const lib = gogLibrary(); lib.records = [{productId: '11', title: 'Twin Title', kind: 'game', hidden: false}, {productId: '12', title: 'Twin Title', kind: 'game', hidden: false}, {title: 'Pasted Entry', kind: 'game', hidden: null}]; lib.diagnostics = {pagesVisited: 1, pagesPending: 0, filters: 'none', hiddenIncluded: true, expectedCount: 3};
  const h2 = mkHome(all); assert.equal(save(h2, lib).applied, true, 'ids are optional for a pasted list');
  const games = summarizeStoreEvidence({home: h2, now: NOW}).acquisition.gog.games;
  assert.equal(games.filter(g => g.title === 'Twin Title').length, 2, 'two products with one title stay separate'); assert.deepEqual(games.find(g => g.title === 'Pasted Entry').productIds, []);
  const orders = gogOrders(); orders.records = [{orderId: 'O-1', productId: '11', title: 'Twin Title', date: '2026-02-20', kind: 'game', status: 'completed', acquisition: 'purchase'}, {orderId: 'O-2', title: 'Pasted Entry', date: '2026-02-20', kind: 'game', status: 'completed', acquisition: 'free-claim'}]; orders.diagnostics.expectedCount = 2;
  save(h2, orders);
  const merged = summarizeStoreEvidence({home: h2, now: NOW}).acquisition.gog.games;
  assert.equal(merged.filter(g => g.title === 'Twin Title').length, 2); assert.equal(merged.filter(g => g.title === 'Pasted Entry').length, 1, 'an id-less row joins the one matching product');
});
t('[9] a complete claim needs the page\'s own count; without one the capture is partial and still useful', () => {
  const e = clone(epicWishlist()); delete e.diagnostics.expectedCount;
  assert.match(validateStoreEnvelope(e).errors.join(';'), /needs diagnostics.expectedCount/);
  const p = clone(e); p.coverage = 'partial'; assert.deepEqual(validateStoreEnvelope(p).errors, []);
  const g = clone(gogLibrary()); g.records = g.records.map(r => ({title: r.title, kind: r.kind, hidden: r.hidden})); assert.deepEqual(validateStoreEnvelope(g).errors, [], 'a library without ids is valid (complete only with a matching observed count)');
});
t('[docs] the aggregate read can be scoped so a store declined this session is never read', () => {
  const s = summarizeStoreEvidence({home: populated(), now: NOW, stores: ['gog']});
  assert.equal(s.stores.epic.requested, false); assert.deepEqual(s.stores.epic.snapshots, {}); assert.equal(s.stores.steam.authorized, false);
  assert.equal(s.acquisition.epic.games.length, 0); assert.ok(s.acquisition.gog.games.length > 0);
});

t('[B round 2] a Steam snapshot with a valid binding but an unsupported version or malformed records is not evidence', () => {
  const mk = f => { const c = steamCapture([{appid: 1, name: 'Cinder Postal'}]); f(c); return c; };
  const cases = {
    'version 999': mk(c => { c.version = 999; }), 'string appid': mk(c => { c.records[0].appid = '1'; }), 'zero appid': mk(c => { c.records[0].appid = 0; }),
    'duplicate appid': mk(c => { c.records.push({...c.records[0]}); }), 'record is a string': mk(c => { c.records = ['x']; }), 'bad coverage': mk(c => { c.coverage = 'sure'; }), 'bad timestamp': mk(c => { c.capturedAt = 'yesterday'; }),
  };
  for (const [label, steam] of Object.entries(cases)) {
    const s = summarizeStoreEvidence({home: populated({...all, steamCache: true}, {steam}), now: NOW});
    assert.equal(s.stores.steam.snapshots.library.status, 'invalid', label); assert.equal(s.acquisition.steam.games.length, 0, label);
    assert.ok(!s.wishlistOwnedElsewhere.some(w => w.title === 'Cinder Postal' && w.ownedIn.some(o => o.store === 'steam')), label);
  }
  assert.equal(summarizeStoreEvidence({home: populated(), now: NOW}).stores.steam.snapshots.library.status, 'ok', 'a valid legacy-shaped capture still counts');
});
t('[C round 2] prototype keys and coerced values are refused; a bad file never fails the summary; save-then-read round-trips at the warning limit', () => {
  for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const e = clone(epicTransactions()); e.store = bad; assert.match(validateStoreEnvelope(e).errors.join(';'), /store must be epic or gog/, bad);
    const c = clone(epicTransactions()); c.coverage = bad; assert.match(validateStoreEnvelope(c).errors.join(';'), /coverage must be/, bad);
    const src = clone(epicTransactions()); src.source = bad; assert.ok(validateStoreEnvelope(src).errors.length, bad);
  }
  const alias = clone(epicTransactions()); alias.account.alias = 12; assert.match(validateStoreEnvelope(alias).errors.join(';'), /account must be/);
  const hid = clone(gogLibrary()); hid.diagnostics.hiddenIncluded = 'true'; assert.match(validateStoreEnvelope(hid).errors.join(';'), /hiddenIncluded/);
  const wl = clone(gogWishlist()); wl.records[0].productId = 1000000010; assert.match(validateStoreEnvelope(wl).errors.join(';'), /invalid productId/);
  const home = populated();
  const file = path.join(home.home, 'cache/epic/transactions.json'), good = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const v of [{...good, store: 'constructor'}, {...good, coverage: 'constructor'}, {...good, source: '__proto__'}, {...good, account: {alias: 7}}, 5, null, []]) {
    fs.writeFileSync(file, JSON.stringify(v));
    const s = summarizeStoreEvidence({home, now: NOW});
    assert.equal(s.stores.epic.snapshots.transactions.status, 'invalid'); assert.equal(s.stores.epic.snapshots.wishlist.status, 'ok', 'other sources are unaffected');
    assert.ok(s.acquisition.gog.games.length > 0);
  }
  // exactly the maximum number of input warnings plus one duplicate record: the saver adds a warning and its own file must still read back
  const rt = clone(gogLibrary()); rt.warnings = new Array(19).fill('minor note'); rt.records.push({...rt.records[0]});
  const h2 = mkHome(all), r = save(h2, rt); assert.equal(r.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(r.target, 'utf8')).warnings.length, 20);
  assert.equal(summarizeStoreEvidence({home: h2, now: NOW}).stores.gog.snapshots.library.status, 'ok', 'the saver\'s own output satisfies the reader\'s contract');
  assert.match(validateStoreEnvelope({...rt, warnings: new Array(20).fill('x')}).errors.join(';'), /at most 19/);
});

t('[round 3] account-change archiving is per file: a same-alias stronger incumbent is preserved next to a foreign sibling or canonical', () => {
  const read = (home, n) => fs.readFileSync(path.join(storeCacheDir(home, 'gog'), n), 'utf8');
  const exists = (home, n) => fs.existsSync(path.join(storeCacheDir(home, 'gog'), n));
  // foreign partial sibling, same-alias complete canonical
  const home = mkHome(all); save(home, gogLibrary({capturedAt: '2026-03-20T12:00:00Z'}));
  const other = mkHome(all); const b = gogLibrary({account: {alias: 'fixture-b'}, coverage: 'partial', capturedAt: '2026-03-15T12:00:00Z'}); b.diagnostics = {...b.diagnostics, expectedCount: undefined}; delete b.diagnostics.expectedCount; save(other, b);
  fs.copyFileSync(path.join(storeCacheDir(other, 'gog'), 'library.json'), path.join(storeCacheDir(home, 'gog'), 'library.partial.json'));
  const canon = read(home, 'library.json');
  const weak = gogLibrary({coverage: 'partial', capturedAt: '2026-03-10T12:00:00Z'}); delete weak.diagnostics.expectedCount; weak.records = weak.records.slice(0, 1);
  const r = save(home, weak, {allowAccountChange: true});
  assert.equal(read(home, 'library.json'), canon, 'the complete same-alias canonical stays byte-identical');
  assert.ok(r.action === 'refused' || r.action === 'partial-sibling', r.action);
  if (r.action !== 'refused') { assert.ok(exists(home, 'library.partial.json')); assert.deepEqual(r.keepsApart, ['library.account-fixture-b.partial.json']); assert.ok(exists(home, 'library.account-fixture-b.partial.json')); }
  assert.equal(summarizeStoreEvidence({home, now: NOW}).stores.gog.accountConflict, undefined, 'no conflict remains active after a successful change');
  // inverse: foreign canonical, same-alias partial sibling that the new capture does not supersede
  const home2 = mkHome(all);
  const pa = gogLibrary({coverage: 'partial', capturedAt: '2026-03-25T12:00:00Z'}); delete pa.diagnostics.expectedCount; save(home2, pa);
  fs.renameSync(path.join(storeCacheDir(home2, 'gog'), 'library.json'), path.join(storeCacheDir(home2, 'gog'), 'library.partial.json'));
  const fb = mkHome(all); save(fb, gogLibrary({account: {alias: 'fixture-b'}, capturedAt: '2026-03-20T12:00:00Z'}));
  fs.copyFileSync(path.join(storeCacheDir(fb, 'gog'), 'library.json'), path.join(storeCacheDir(home2, 'gog'), 'library.json'));
  const sib = read(home2, 'library.partial.json');
  const weak2 = gogLibrary({coverage: 'partial', capturedAt: '2026-03-10T12:00:00Z'}); delete weak2.diagnostics.expectedCount;
  const r2 = save(home2, weak2, {allowAccountChange: true});
  assert.equal(r2.applied, true, JSON.stringify(r2).slice(0, 500));
  if (r2.applied) assert.equal(read(home2, 'library.partial.json'), sib, 'the newer same-alias partial is kept, not deleted');
  assert.ok(exists(home2, 'library.account-fixture-b.json'), 'the foreign canonical was archived, not deleted');
});


// ---- [endpoint] the Epic order-history page script (run in a vm with stubbed fetch; synthetic responses, never the live site) ----------------------
const epicScript = fs.readFileSync(path.join(scripts, 'claude-code/epic-orders-page.js'), 'utf8');
function epicCtx(pages, {origin = 'https://accounts.epicgames.com', pathname = '/account/transactions/purchases', failAt, redirectAt, rejectAt, gate} = {}) {
  const requests = [], downloads = [], revoked = [], timers = [];
  let rejected = false;
  const fetchStub = async url => {
    requests.push(url);
    if (gate) await gate(requests.length);
    const tok = new URL(url, 'https://accounts.example').searchParams.get('nextPageToken');
    const i = tok ? Number(tok.split('-')[1]) : 0;
    if (rejectAt === i && !rejected) { rejected = true; throw new TypeError('network down'); }
    if (failAt === i) return {ok: false, status: 500, redirected: false, json: async () => ({})};
    if (redirectAt === i) return {ok: true, status: 200, redirected: true, json: async () => ({})};
    const page = typeof pages === 'function' ? pages(i) : pages[i];
    return {ok: true, status: 200, redirected: false, json: async () => page};
  };
  // Delays collapse to 0. Retention timers are recorded and fired by hand, so the test neither waits nor keeps the process alive.
  const timer = (f, ms) => { if (ms < 60000) return setTimeout(f, 0); timers.push({f, ms, cleared: false}); return {retention: timers.length - 1}; };
  const clear = id => { if (id && id.retention !== undefined) timers[id.retention].cleared = true; };
  const ctx = vm.createContext({fetch: fetchStub, setTimeout: timer, clearTimeout: clear, Date, Blob, JSON, Promise, encodeURIComponent, Number, Set, Array, Object,
    URL: {createObjectURL: b => (downloads.push(b), `blob:${downloads.length}`), revokeObjectURL: u => revoked.push(u)}, location: {origin, pathname},
    document: {createElement: () => ({click() {}, remove() {}}), body: {appendChild() {}}}});
  ctx.window = ctx;
  vm.runInContext(epicScript.replace(/await window\.__gcEpicRun\(\{alias: ''\}\);\s*$/, ''), ctx);
  return {requests, downloads, revoked, timers, live: () => timers.filter(t => !t.cleared), ctx, run: lit => vm.runInContext(`window.__gcEpicRun(${lit})`, ctx)};
}
const mkOrder = (n, o = {}) => ({orderType: 'PURCHASE', orderId: `F${String(n).padStart(17, '0')}`, createdAtMillis: Date.UTC(2026, 0, 1) + n * 86400000,
  items: [{description: `Fixture Game ${n}`, quantity: 1, amount: 1999, currency: 'USD', offerId: `offer${n}`, namespace: 'ns', giftRecipient: ''}],
  promotions: [{type: 'PROMOTION_RULE', amount: 1999}], transactions: [], total: {amount: 0}, ...o});
const itemOf = (n, extra = {}) => ({...mkOrder(n).items[0], ...extra});
const twoPages = orders => [{orders: orders.slice(0, 2), nextPageToken: 'tok-1'}, {orders: orders.slice(2), nextPageToken: null}];
const A = "({alias: 'fixture-epic'})";

await (async () => {
  const orders = [
    mkOrder(0), mkOrder(1, {orderType: 'REFUND', promotions: []}),
    mkOrder(2, {total: {amount: 500}, promotions: []}),
    mkOrder(3, {total: {amount: 500}, promotions: [], items: [itemOf(3), itemOf(30, {description: 'Fixture 500 Gems', offerId: 'offer30'})]}),
    mkOrder(4, {orderType: 'PENDING'}),
    mkOrder(5, {total: {amount: 1999}, promotions: [], items: [itemOf(5, {giftRecipient: 'recipient-secret-value'})]}),
  ];
  const a = epicCtx(twoPages(orders)); const out = await a.run("({alias: 'fixture-epic', deliver: 'download'})");
  assert.equal(out.done, true); assert.equal(out.ordersObserved, 6); assert.equal(out.records, 7); assert.equal(out.coverage, 'partial');
  assert.ok(a.requests.every(u => u.startsWith('/account/v2/payment/ajaxGetOrderHistory?')), 'only the page\'s own same-origin request');
  assert.equal(a.downloads.length, 1, 'one in-page download, no extra request');
  const env = JSON.parse(await a.downloads[0].text());
  const by = n => env.records.filter(r => r.title.endsWith(` ${n}`) || r.title === n);
  assert.ok(env.records.every(r => r.kind === 'unknown'), 'kind is never judged from titles ("Gems", games and bundles all stay unknown)');
  assert.deepEqual(by('1').map(r => [r.status, r.acquisition]), [['refunded', 'unknown']]);
  assert.equal(by('0')[0].acquisition, 'free-claim');
  assert.equal(by('2')[0].acquisition, 'purchase', 'single-item positive total');
  assert.deepEqual(env.records.filter(r => r.orderId === orders[3].orderId).map(r => r.acquisition), ['unknown', 'unknown'], 'order-level price is not allocated to items');
  assert.deepEqual(by('4').map(r => [r.status, r.acquisition]), [['unknown', 'unknown']], 'an invented order type is never completed or purchased');
  assert.deepEqual(by('5').map(r => r.acquisition), ['gift-unknown'], 'a paid item with a recipient is not the user\'s own purchase');
  assert.ok(!JSON.stringify(env).includes('recipient-secret-value'), 'the recipient never reaches the envelope');
  assert.equal(env.coverage, 'partial'); assert.equal(env.diagnostics.listExhausted, true);
  const held = a.ctx.__gcEpicState;
  assert.deepEqual([held.records, held.ids, held.tokens], [null, null, null], 'after completion only the frozen minimized envelope is held');
  assert.ok(!held.text.includes('recipient-secret-value') && !held.text.includes('"amount"'), 'no raw order data is retained');
  assert.deepEqual(validateStoreEnvelope(env).errors, [], 'the saver accepts the output');
  const home = mkHome(all); assert.equal(save(home, env, {expectCount: 7}).applied, true);
  const ev = summarizeStoreEvidence({home, now: NOW}); const games = ev.acquisition.epic.games;
  assert.ok(games.every(g => g.state !== 'acquired'), 'title-only history never reaches the owned-game set');
  assert.deepEqual(ev.wishlistOwnedElsewhere ?? [], [], 'no false wishlist-owned-elsewhere candidates');
  assert.equal((await a.run("({release: true})")).released, true); assert.equal(a.revoked.length, 1, 'release revokes the object URL'); assert.equal(a.ctx.__gcEpicState, undefined);
  // a partial Purchases-only capture does not displace stronger evidence
  const h2 = mkHome(all); save(h2, epicTransactions({coverage: 'complete', capturedAt: '2026-03-01T00:00:00Z'}));
  save(h2, {...env, capturedAt: '2026-04-01T00:00:00Z'});
  const canon = JSON.parse(fs.readFileSync(path.join(storeCacheDir(h2, 'epic'), 'transactions.json'), 'utf8'));
  assert.equal(canon.coverage, 'complete', 'the complete incumbent stays canonical');

  // The end marker must be an explicit null; missing, empty and wrong-typed values are failures; failures are terminal until fresh
  for (const [label, last] of [['missing', {orders: [mkOrder(0)]}], ['empty string', {orders: [mkOrder(0)], nextPageToken: ''}], ['number', {orders: [mkOrder(0)], nextPageToken: 5}], ['undefined', {orders: [mkOrder(0)], nextPageToken: undefined}]]) {
    const c = epicCtx([last]); const r = await c.run(A);
    assert.equal(r.reason, 'unexpected response shape', label); assert.equal(r.terminal, true);
    const before = c.requests.length; const again = await c.run(A);
    assert.equal(again.terminal, true, `${label}: a failed run is not resumed into a result`); assert.equal(c.requests.length, before, `${label}: no request after a terminal failure`);
  }
  let broken = true;
  const rs = epicCtx(i => (i === 1 && broken ? {nope: 1} : i === 0 ? {orders: [mkOrder(0)], nextPageToken: 'tok-1'} : {orders: [mkOrder(1)], nextPageToken: null}));
  assert.equal((await rs.run(A)).terminal, true); broken = false;
  assert.equal((await rs.run(A)).terminal, true, 'even once the source recovers, a failed run needs a deliberate restart');
  assert.equal((await rs.run("({alias: 'fixture-epic', fresh: true})")).done, true, 'fresh restarts deliberately');
  // missing or empty items are not evidence of zero items: the order is skipped, counted, warned about, and never complete
  const ms = epicCtx([{orders: [mkOrder(0), {...mkOrder(1), items: undefined}, {...mkOrder(2), items: []}, mkOrder(3)], nextPageToken: null}]);
  const mo = await ms.run("({alias: 'fixture-epic', deliver: 'download'})");
  assert.equal(mo.ordersObserved, 4); assert.equal(mo.ordersRecorded, 2); assert.equal(mo.ordersSkipped, 2); assert.equal(mo.records, 2);
  const menv = JSON.parse(await ms.downloads[0].text()); assert.ok(menv.warnings.some(w => /2 order\(s\) were skipped/.test(w))); assert.equal(menv.coverage, 'partial');
  assert.match((await epicCtx([{orders: [], nextPageToken: null}]).run(A)).reason, /no usable orders/);
  assert.match((await epicCtx([{orders: [{...mkOrder(0), items: []}], nextPageToken: null}]).run(A)).reason, /no usable orders/);
  assert.match((await epicCtx([{orders: [], nextPageToken: 'tok-1'}, {orders: [], nextPageToken: null}]).run(A)).reason, /empty page before the end marker/);
  assert.equal((await epicCtx(twoPages([mkOrder(0), mkOrder(0), mkOrder(1)])).run(A)).reason, 'duplicate order ids');
  let calls = 0; assert.equal((await epicCtx(() => ({orders: [mkOrder(100 + calls++)], nextPageToken: 'tok-7'})).run(A)).reason, 'repeated page token');
  assert.equal((await epicCtx(twoPages([mkOrder(0), mkOrder(1), mkOrder(2)]), {failAt: 1}).run(A)).reason, 'http 500');
  assert.match((await epicCtx(twoPages([mkOrder(0), mkOrder(1), mkOrder(2)]), {redirectAt: 1}).run(A)).reason, /redirected/);
  // a long history is bounded, and the cap is terminal rather than an endless "in progress"
  const cap = epicCtx(i => ({orders: [mkOrder(i)], nextPageToken: `tok-${i + 1}`})); const capped = await cap.run("({alias: 'fixture-epic', callBudgetMs: 60000})");
  assert.equal(capped.reason, 'page cap reached'); assert.equal(capped.terminal, true);
  // a time budget is the one resumable yield
  const bud = epicCtx(twoPages([mkOrder(0), mkOrder(1), mkOrder(2)])); assert.equal((await bud.run("({alias: 'fixture-epic', callBudgetMs: 0})")).inProgress, true);
  assert.equal((await bud.run(A)).done, true);

  // alias and origin are checked before any request, pinned for the run, and a retained run is never relabeled
  const bad = epicCtx(twoPages([mkOrder(0), mkOrder(1), mkOrder(2)]), {origin: 'https://example.com', pathname: '/account/transactions/purchases'});
  assert.match((await bad.run(A)).reason, /Transaction History page/); assert.equal(bad.requests.length, 0);
  const badPath = epicCtx(twoPages([mkOrder(0)]), {pathname: '/somewhere/else'}); assert.match((await badPath.run(A)).reason, /Transaction History page/); assert.equal(badPath.requests.length, 0);
  for (const lit of ['({})', "({alias: ''})", "({alias: '   '})", "({alias: 5})", "({alias: 'x/../y'})", "({alias: 'fixture a'})", "({alias: 'a.b'})", "({alias: ' padded '})", `({alias: '${'x'.repeat(65)}'})`]) {
    const c = epicCtx(twoPages([mkOrder(0), mkOrder(1), mkOrder(2)])); assert.match((await c.run(lit)).reason, /alias option is required/, lit); assert.equal(c.requests.length, 0, `${lit}: no request`);
  }
  const pin = epicCtx(twoPages([mkOrder(0), mkOrder(1), mkOrder(2)])); assert.equal((await pin.run("({alias: 'account-a', callBudgetMs: 0})")).inProgress, true);
  const n1 = pin.requests.length; assert.match((await pin.run("({alias: 'account-b'})")).reason, /alias differs/); assert.equal(pin.requests.length, n1, 'a changed alias makes no request on resume');
  assert.equal((await pin.run("({alias: 'account-a'})")).done, true); const n2 = pin.requests.length;
  const redeliver = await pin.run("({alias: 'account-b', deliver: 'download'})"); assert.match(redeliver.reason, /alias differs/); assert.equal(pin.downloads.length, 0, 'collected data is not downloaded under another alias'); assert.equal(pin.requests.length, n2);
  assert.equal((await pin.run("({alias: 'account-a', deliver: 'download'})")).downloadInitiated, true);
  assert.equal((await pin.run("({alias: 'account-a', deliver: 'download'})")).downloadInitiated, true); assert.equal(pin.revoked.length, 1, 'a re-delivery revokes the previous object URL');
  passed++;
})();
await (async () => {
  const page = [{orders: [mkOrder(0), mkOrder(1)], nextPageToken: null}];
  // every alias the page accepts is one the saver accepts
  for (const alias of ['A_b-9', 'x'.repeat(64)]) {
    const c = epicCtx(page); assert.equal((await c.run(`({alias: '${alias}', deliver: 'download'})`)).done, true);
    assert.deepEqual(validateStoreEnvelope(JSON.parse(await c.downloads[0].text())).errors, [], alias);
  }
  // an older run's expiry cannot delete or revoke a newer one
  const two = epicCtx(page); await two.run("({alias: 'fixture-epic', deliver: 'download'})");
  const first = two.timers[0];
  await two.run("({alias: 'fixture-epic', fresh: true, deliver: 'download'})"); const revokedBefore = two.revoked.length;
  assert.equal(first.cleared, true); first.f();
  assert.ok(two.ctx.__gcEpicState.text, 'the newer run keeps its data'); assert.equal(two.revoked.length, revokedBefore); assert.equal(two.live().length, 1);
  // a failed run holds no records and no pending timer
  const failed = epicCtx([{orders: [mkOrder(0)], nextPageToken: 'tok-1'}], {failAt: 1}); assert.equal((await failed.run(A)).terminal, true);
  assert.deepEqual(Object.keys(failed.ctx.__gcEpicState).sort(), ['alias', 'failed', 'pages'], 'failure drops the collected data and keeps only the marker');
  assert.equal(failed.live().length, 0);
  // a rejected fetch is terminal, not an exception that a later call silently resumes
  const net = epicCtx([{orders: [mkOrder(0)], nextPageToken: 'tok-1'}, {orders: [mkOrder(1)], nextPageToken: null}], {rejectAt: 1});
  const nr = await net.run(A); assert.equal(nr.terminal, true); assert.match(nr.reason, /request or response processing failed/);
  const count = net.requests.length; assert.equal((await net.run(A)).terminal, true); assert.equal(net.requests.length, count);
  // an out-of-range timestamp is a skipped row, not a crash
  const big = epicCtx([{orders: [mkOrder(0), mkOrder(1, {createdAtMillis: 1e30}), mkOrder(2, {createdAtMillis: -1})], nextPageToken: null}]);
  const br = await big.run(A); assert.equal(br.done, true); assert.equal(br.ordersSkipped, 2); assert.equal(br.records, 1);
  // an abandoned run expires, one timer at a time, and is not silently collected again
  const idle = epicCtx([{orders: [mkOrder(0)], nextPageToken: 'tok-1'}, {orders: [mkOrder(1)], nextPageToken: null}]);
  await idle.run("({alias: 'fixture-epic', callBudgetMs: 0})"); await idle.run("({alias: 'fixture-epic', callBudgetMs: 0})");
  assert.equal(idle.live().length, 1, 'the expiry restarts on each call of an unfinished run'); assert.equal(idle.live()[0].ms, 600000);
  idle.live()[0].f(); const ex = await idle.run(A); assert.equal(ex.terminal, true); assert.match(ex.reason, /expired/); assert.equal(idle.requests.length, 0);
  assert.equal((await idle.run("({alias: 'fixture-epic', fresh: true})")).done, true);
  // re-delivery is the same capture, does not extend retention, and stops at expiry
  const again = epicCtx(page); await again.run("({alias: 'fixture-epic', deliver: 'download'})");
  await new Promise(res => setTimeout(res, 1100)); await again.run("({alias: 'fixture-epic', deliver: 'download'})");
  assert.equal(await again.downloads[0].text(), await again.downloads[1].text(), 'capturedAt and content are frozen at collection completion');
  assert.equal(again.timers.length, 1, 're-delivery does not extend retention');
  const reqs = again.requests.length; again.timers[0].f();
  assert.equal(again.revoked.length, 2, 'expiry revokes the current object URL (the first was revoked on re-delivery)');
  assert.equal((await again.run("({alias: 'fixture-epic', deliver: 'download'})")).terminal, true); assert.equal(again.requests.length, reqs); assert.equal(again.downloads.length, 2);
  passed++;
})();
await (async () => {
  // A call still waiting on the network must not act once its run is gone. The gate holds the chosen request until the test lets it go.
  const hold = (n = 1) => { let open, reached; const waiting = new Promise(r => { reached = r; }), released = new Promise(r => { open = r; });
    return {gate: async i => { if (i === n) { reached(); await released; } }, waiting, open: () => open()}; };
  const onePage = [{orders: [mkOrder(0)], nextPageToken: null}];
  const two = [{orders: [mkOrder(0)], nextPageToken: 'tok-1'}, {orders: [mkOrder(1)], nextPageToken: null}];
  const dl = "({alias: 'fixture-epic', deliver: 'download'})";
  const check = (c, out, label) => { assert.equal(out.cancelled, true, label); assert.equal(c.downloads.length, 0, `${label}: no download or orphan URL`); };

  for (const pages of [onePage, two]) {
    const h = hold(); const c = epicCtx(pages, {gate: h.gate}); const old = c.run(dl); await h.waiting;
    await c.run('({release: true})'); h.open(); check(c, await old, 'release');
    assert.equal(c.ctx.__gcEpicState, undefined); assert.equal(c.requests.length, 1, 'the old call makes no further request'); assert.equal(c.live().length, 0);
  }
  // released between pages, during the pacing delay or the next request
  const h2 = hold(2); const mid = epicCtx(two, {gate: h2.gate}); const oldMid = mid.run(dl); await h2.waiting;
  await mid.run('({release: true})'); h2.open(); check(mid, await oldMid, 'release on page 2'); assert.equal(mid.requests.length, 2);
  // fresh replaces the run: the old call leaves the new one untouched
  const hf = hold(); const f = epicCtx(two, {gate: hf.gate}); const oldF = f.run(dl); await hf.waiting;
  const next = await f.run("({alias: 'fixture-epic', fresh: true})"); assert.equal(next.done, true); const kept = f.ctx.__gcEpicState, n = f.requests.length, timers = f.live().length;
  hf.open(); check(f, await oldF, 'fresh'); assert.equal(f.ctx.__gcEpicState, kept); assert.ok(kept.text, 'the new run keeps its data'); assert.equal(f.requests.length, n); assert.equal(f.live().length, timers);
  // a rejected request on a released run is cancelled, not a new failure marker
  let fire; const rejecting = epicCtx(onePage, {gate: () => new Promise((_, rej) => { fire = rej; })}); const oldR = rejecting.run(dl);
  await rejecting.run('({release: true})'); fire(new TypeError('aborted')); check(rejecting, await oldR, 'rejected after release'); assert.equal(rejecting.ctx.__gcEpicState, undefined);
  // one collection per run: a concurrent resume neither fetches nor delivers
  const hc = hold(); const c = epicCtx(two, {gate: hc.gate}); const running = c.run(A); await hc.waiting;
  const second = await c.run(dl); assert.equal(second.busy, true); assert.equal(second.inProgress, true); assert.equal(c.requests.length, 1); assert.equal(c.downloads.length, 0);
  hc.open(); assert.equal((await running).done, true);
  assert.equal(c.ctx.__gcEpicState.token, null, 'the last continuation token is cleared'); assert.equal((await c.run(dl)).downloadInitiated, true);
  // an unfinished run can still be resumed after its budget yield
  const y = epicCtx(two); await y.run("({alias: 'fixture-epic', callBudgetMs: 0})"); assert.equal((await y.run(A)).done, true);
  passed++;
})();
t('[endpoint] listExhausted is a Purchases-list diagnostic only: epic/transactions, true, and it never grants or overrides complete', () => {
  const ok = epicTransactions({coverage: 'partial'}); delete ok.diagnostics.expectedCount; ok.diagnostics.listExhausted = true;
  assert.deepEqual(validateStoreEnvelope(ok).errors, []);
  const claim = clone(ok); claim.coverage = 'complete';
  assert.ok(validateStoreEnvelope(claim).errors.some(e => /expectedCount/.test(e)), 'listExhausted does not replace the page-stated count');
  const conflict = clone(claim); conflict.diagnostics.expectedCount = 999;
  assert.ok(validateStoreEnvelope(conflict).errors.some(e => /differs from/.test(e)), 'a conflicting count is a contradiction');
  const falsy = clone(ok); falsy.diagnostics.listExhausted = false;
  assert.ok(validateStoreEnvelope(falsy).errors.some(e => /must be true/.test(e)));
  const gog = gogLibrary({coverage: 'partial'}); gog.diagnostics.listExhausted = true;
  assert.ok(validateStoreEnvelope(gog).errors.some(e => /only for epic\/transactions/.test(e)));
  const wish = epicWishlist({coverage: 'partial'}); wish.diagnostics.listExhausted = true;
  assert.ok(validateStoreEnvelope(wish).errors.some(e => /only for epic\/transactions/.test(e)));
});

fs.rmSync(root, {recursive: true, force: true});
console.log(`Epic and GOG store capture checks passed (${passed} groups, synthetic fixtures)`);
