#!/usr/bin/env node
// Read-side summary of the authorized Epic, GOG and (only when verified) Steam caches, for ordinary recommendations.
//
// It answers deterministic questions only: which snapshots exist and how far to trust them (consent, validity, age, coverage, account), what each
// store's evidence says per product (acquired, in the collection listing, refunded, uncertain), and which titles in different stores MAY be the same
// game. Cross-store relationships are TENTATIVE derived candidates from title text, never merged records and never proof of the same product or
// edition; the model still decides what they mean.
//
// Safety rules enforced here, not left to the caller:
//  * Consent is read per store on every call, and `stores` scopes the read: a store the user declined or revoked in THIS session must be left out of
//    `stores` even if settings.json still says true. A store without its recorded scope is not read at all.
//  * The cache directory is validated (no symbolic link at cache or cache/<store>, resolves inside the Curator Home) before anything is read.
//  * Every file is re-validated with the saver's own contract; a malformed, foreign, source-mismatched or edited file is reported invalid and
//    contributes nothing. One bad file never breaks the summary.
//  * Within a store only ONE account alias is read. Capture freshness never chooses it: a store whose active files carry different aliases is
//    WITHHELD from every derivation until the user names the active alias (`accounts` / --account <store>=<alias>); nothing is combined or deleted.
//  * Steam snapshots feed ownership derivation only when they verifiably belong to the CURRENT binding generation; otherwise they are listed as
//    excluded with the reason (the existing Steam identity policy is not weakened).
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseSettings, storeCacheAllowed} from './settings.mjs';
import {resolveCuratorHome} from './curator-home.mjs';
import {knownConflict, generationOf} from './identity.mjs';
import {STORE_SOURCES, readStoreFile, safeCacheDir, validateSavedStoreFile} from './save-store-capture.mjs';
import {validExisting} from './claude-code/save-capture.mjs';

const DAY = 86400000;
const FRESH_DAYS = {wishlist: 1, library: 7, transactions: 7, orders: 7}; // advisory, same defaults as SKILL.md
const EDITION = /\b(remastered|remaster|definitive edition|complete edition|game of the year edition|game of the year|goty|deluxe edition|deluxe|ultimate edition|ultimate|collector'?s edition|anniversary edition|anniversary|enhanced edition|enhanced|director'?s cut|special edition|gold edition|standard edition|digital edition|edition|bundle|collection|trilogy|pack|season pass|soundtrack|expansion|demo)\b/g;
const NON_GAME = new Set(['dlc', 'pack', 'consumable', 'gift', 'subscription', 'redemption', 'other']);
const OWNED = new Set(['acquired', 'in-collection']);

// Unicode-aware: letters and digits of every script are kept, so unrelated non-Latin titles never collapse to the same (empty) key.
export function normalizeTitle(t) {
  return String(t ?? '').normalize('NFKC').toLowerCase().replace(/[™®©]/g, '').replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '').replace(/\s+/g, ' ');
}
export const baseTitle = t => normalizeTitle(t).replace(EDITION, ' ').replace(/\s+/g, ' ').trim();

function metaOf(env, now) {
  const age = Math.floor((now - Date.parse(env.capturedAt)) / DAY);
  return {capturedAt: env.capturedAt, ageDays: age, stale: age > (FRESH_DAYS[env.source] ?? 7), coverage: env.coverage, method: env.method, account: env.account?.alias ?? null,
    evidence: env.evidence ?? null, records: env.records.length, warnings: env.warnings ?? [], diagnostics: env.diagnostics ?? {}};
}

function loadStoreSnapshot(dir, store, source, partial) {
  try { return loadStoreSnapshotUnsafe(dir, store, source, partial); } catch (e) { return {status: 'invalid', reason: 'the file could not be read as a capture'}; } // one bad file never fails the summary
}
function loadStoreSnapshotUnsafe(dir, store, source, partial) {
  const file = path.join(dir, `${source}${partial ? '.partial' : ''}.json`);
  let r;
  try { r = readStoreFile(file); } catch (e) { return {status: 'invalid', reason: String(e.message ?? e).split(';')[0]}; }
  if (!r) return {status: 'missing'};
  const v = validateSavedStoreFile(r.value, {store, source});
  if (!v.env) return {status: 'invalid', reason: v.errors[0]};
  return {status: 'ok', savedAt: v.saved.savedAt, env: {...v.env, evidence: v.saved.evidence}};
}

// Steam snapshots are the existing saver's format. Only a snapshot shown to belong to the current binding contributes to derivation.
function loadSteamSnapshot(dir, source, binding) {
  let r;
  try { r = readStoreFile(path.join(dir, `${source}.json`)); } catch (e) { return {status: 'invalid', reason: 'malformed or unreadable'}; }
  if (!r) return {status: 'missing'};
  const env = r.value;
  // The existing Steam saver's own stored-snapshot check (supported version, format, source, AppIDs, record shape), legacy-tolerant. A matching
  // identity is necessary but not sufficient: the snapshot must also be a structurally valid capture.
  let okShape = false;
  try { okShape = validExisting(env, source); } catch { okShape = false; }
  if (!okShape) return {status: 'invalid', reason: 'not a valid Steam capture of this source (unsupported version or malformed records)'};
  const base = {capturedAt: env.capturedAt, ageDays: Math.floor((Date.now() - Date.parse(env.capturedAt)) / DAY), coverage: env.coverage, records: env.records.length, account: typeof env.account === 'string' ? env.account : null};
  const why = knownConflict(env) ? `known conflict: ${knownConflict(env)}`
    : !binding ? 'no Steam account is bound, so ownership cannot be verified here'
    : generationOf(env) === null ? 'the capture carries no binding generation (unverified)'
    : generationOf(env) !== binding.generation ? 'the capture belongs to a different binding generation'
    : env.diagnostics?.attestations?.identity?.result !== 'match' ? 'the capture was not a verified identity match'
    : env.account !== binding.alias ? 'the capture account differs from the bound alias' : null;
  if (why) return {status: 'excluded', reason: why, ...base};
  return {status: 'ok', ...base, env: {...env, store: 'steam', evidence: source === 'library' ? 'collection-listing' : 'wishlist-membership',
    records: env.records.map(x => ({title: typeof x.name === 'string' && x.name.trim() ? x.name : null, productId: x.appid != null ? String(x.appid) : null, kind: 'game'})).filter(x => x.title)}};
}

// One product's state in one store, from one row. Ownership needs positive evidence: a base game, the user's OWN acquisition (or a collection
// listing), and a completed status. A missing classification is uncertainty, never ownership.
function rowState(r, evidence) {
  if (!r.kind || r.kind === 'unknown') return 'uncertain-kind';
  const status = r.status ?? 'completed';
  if (status === 'refunded') return 'refunded';
  if (status === 'cancelled') return 'cancelled';
  if (status !== 'completed') return 'unclear';
  if (evidence === 'collection-listing') return 'in-collection';
  if (['purchase', 'free-claim', 'code-redemption', 'gift-received'].includes(r.acquisition)) return 'acquired';
  if (r.acquisition === 'gift-sent') return 'outgoing-gift';
  return 'unclear';
}
function combine(states) {
  const s = new Set(states), owned = [...OWNED].some(x => s.has(x));
  if (owned && s.has('refunded')) return 'unresolved-refund-and-acquisition';
  if (s.has('acquired')) return 'acquired';
  if (s.has('in-collection')) return 'in-collection';
  if (s.has('refunded')) return 'refunded-only';
  if (s.has('outgoing-gift')) return 'outgoing-gift-only';
  if (s.has('cancelled')) return 'cancelled-only';
  if (s.has('uncertain-kind')) return 'uncertain-kind';
  return 'acquisition-unclear';
}

// Rows of ONE store (current alias only) grouped into products. A product id keeps distinct products apart even when titles repeat; an id-less row
// joins an id'd product only when exactly one product of that store has that normalized title, otherwise it stays its own product.
function productsOf(store, snaps) {
  const rows = [], nonGame = [];
  for (const s of snaps) for (const r of s.env.records) {
    const row = {...r, source: s.env.source, evidence: s.env.evidence, capturedAt: s.env.capturedAt, coverage: s.env.coverage};
    if (NON_GAME.has(r.kind)) nonGame.push(row); else rows.push(row);
  }
  const prod = new Map(), byTitle = new Map();
  const add = (key, row) => { const p = prod.get(key) ?? prod.set(key, {title: row.title, rows: []}).get(key); p.rows.push(row); };
  for (const row of rows.filter(r => r.productId)) { const k = `id:${row.productId}`; add(k, row); const nt = normalizeTitle(row.title); if (nt) byTitle.set(nt, [...new Set([...(byTitle.get(nt) ?? []), k])]); }
  for (const row of rows.filter(r => !r.productId)) {
    const nt = normalizeTitle(row.title), hits = nt ? byTitle.get(nt) ?? [] : [];
    add(hits.length === 1 ? hits[0] : `t:${nt || row.title}`, row);
  }
  const games = [...prod.values()].map(p => ({
    title: p.title, store, state: combine(p.rows.map(r => rowState(r, r.evidence))),
    productIds: [...new Set(p.rows.map(r => r.productId).filter(Boolean))], sources: [...new Set(p.rows.map(r => r.source))], evidence: [...new Set(p.rows.map(r => r.evidence))],
    newestCapture: p.rows.map(r => r.capturedAt).sort().at(-1), snapshotCoverage: [...new Set(p.rows.map(r => r.coverage))],
    freeClaim: p.rows.some(r => r.acquisition === 'free-claim'), hiddenInCollection: p.rows.some(r => r.hidden === true) || undefined}));
  return {games, nonGameRows: nonGame.length, nonGameKinds: [...new Set(nonGame.map(r => r.kind))]};
}

export function summarizeStoreEvidence({home = resolveCuratorHome(), now = Date.now(), stores = ['epic', 'gog', 'steam'], accounts = {}} = {}) {
  let settings = null, settingsProblem = null;
  try { settings = parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8'))); } catch (e) { settingsProblem = `settings.json is missing or invalid (${e.code ?? 'invalid record'}); no store cache was read`; }
  const out = {}, snapsByStore = {}, wished = [], partial = {};
  for (const store of ['epic', 'gog', 'steam']) {
    const entry = out[store] = {requested: stores.includes(store), authorized: false, snapshots: {}};
    if (!entry.requested) continue; // declined or revoked for this session: not read, whatever settings.json says
    entry.authorized = !!settings && (store === 'steam' ? settings.persistence.steamCache === true : storeCacheAllowed(settings.persistence, store));
    if (!entry.authorized) continue;
    let dir;
    try { dir = safeCacheDir(home, store === 'steam' ? 'steam' : store); } catch (e) { entry.problem = String(e.message ?? e); continue; }
    const loaded = [];
    for (const source of store === 'steam' ? ['library', 'wishlist'] : STORE_SOURCES[store]) {
      const l = store === 'steam' ? loadSteamSnapshot(dir, source, settings.steamAccount) : loadStoreSnapshot(dir, store, source, false);
      const slot = entry.snapshots[source] = {status: l.status};
      if (l.reason) slot.reason = l.reason;
      if (l.status === 'ok') { Object.assign(slot, store === 'steam' ? {capturedAt: l.capturedAt, ageDays: l.ageDays, coverage: l.coverage, records: l.records, account: l.account} : metaOf(l.env, now)); loaded.push(l); }
      else if (l.status === 'excluded') Object.assign(slot, {capturedAt: l.capturedAt, ageDays: l.ageDays, coverage: l.coverage, records: l.records});
      if (store !== 'steam') { // a weaker or newer-but-weaker capture kept apart: separate, qualified evidence, never merged into the canonical one
        const p = loadStoreSnapshot(dir, store, source, true);
        if (p.status !== 'missing') {
          slot.partial = p.status === 'ok' ? {status: 'ok', ...metaOf(p.env, now), newerThanCanonical: l.status === 'ok' ? Date.parse(p.env.capturedAt) > Date.parse(l.env.capturedAt) : null, note: 'qualified partial evidence; not part of the canonical derivation'} : {status: 'invalid', reason: p.reason};
          if (p.status === 'ok') (partial[store] ??= []).push(p);
        }
      }
    }
    // One account per store. Capture freshness is NOT evidence of which account the user chose, so a store whose snapshots carry different aliases is
    // WITHHELD from every derivation (ownership, wishlist matches, partial evidence) until the user's choice is passed explicitly (`accounts`, CLI
    // --account <store>=<alias>), which then reads only that alias. Nothing is deleted or merged either way.
    if (store !== 'steam') {
      const aliasOf = x => x.env.account.alias, all = [...loaded, ...(partial[store] ?? [])];
      const aliases = [...new Set(all.map(aliasOf))], chosen = accounts[store];
      let use = aliases.length > 1 ? null : aliases[0] ?? null;
      if (aliases.length > 1) {
        entry.accountConflict = {aliases, resolution: 'withheld', note: 'snapshots of this store belong to different local aliases (not verified identities), so nothing from this store is derived. Ask the user which alias is active, then read again with --account <store>=<alias>; files of other aliases are never merged or deleted.'};
        if (chosen && aliases.includes(chosen)) { use = chosen; entry.accountConflict.resolution = `reading only the alias the user chose (${chosen})`; }
      } else if (chosen && aliases.length && chosen !== aliases[0]) { use = null; entry.accountConflict = {aliases, resolution: 'withheld', note: `the requested alias (${chosen}) is not the cached one`}; }
      for (const x of loaded) if (use === null || aliasOf(x) !== use) { if (aliases.length > 1 || use === null) entry.snapshots[x.env.source].status = 'excluded-account-conflict'; }
      snapsByStore[store] = loaded.filter(x => use !== null && aliasOf(x) === use);
      if (partial[store]) partial[store] = partial[store].filter(x => use !== null && aliasOf(x) === use);
    } else snapsByStore[store] = loaded;
    for (const l of snapsByStore[store].filter(x => x.env.source === 'wishlist')) for (const r of l.env.records) if (r.title) wished.push({title: r.title, store, pageStatus: r.pageStatus ?? null, ageDays: entry.snapshots.wishlist.ageDays});
  }
  const acquisition = {}, ownedGames = [];
  for (const store of ['epic', 'gog', 'steam']) {
    acquisition[store] = productsOf(store, (snapsByStore[store] ?? []).filter(x => x.env.source !== 'wishlist'));
    ownedGames.push(...acquisition[store].games);
  }
  const acquisitionPartial = Object.fromEntries(Object.entries(partial).map(([store, list]) => [store, {note: 'from partial captures only; qualified, not merged with the canonical derivation', ...productsOf(store, list.filter(x => x.env.source !== 'wishlist'))}]));
  const ownedNow = ownedGames.filter(g => OWNED.has(g.state));
  // Tentative cross-store candidates. Title text only: never merged, never proof of the same product, edition or ownership of a specific edition.
  const groups = new Map();
  for (const g of ownedGames.filter(g => OWNED.has(g.state) || g.state === 'unresolved-refund-and-acquisition')) {
    const k = baseTitle(g.title); if (!k) continue;
    (groups.get(k) ?? groups.set(k, []).get(k)).push(g);
  }
  const duplicateOwnershipCandidates = [...groups.values()].filter(m => new Set(m.map(x => x.store)).size > 1).map(m => ({
    tentative: true, confidence: new Set(m.map(x => normalizeTitle(x.title))).size === 1 ? 'exact-normalized-title' : 'edition-ambiguous',
    note: 'derived from title text only; not verified as the same product or edition, and not counted as separate games',
    members: m.map(x => ({store: x.store, title: x.title, state: x.state, productIds: x.productIds}))}));
  const wishlistOwnedElsewhere = wished.map(w => {
    const k = baseTitle(w.title); if (!k) return null;
    const hits = ownedNow.filter(g => g.store !== w.store && baseTitle(g.title) === k);
    return hits.length ? {title: w.title, wishlistStore: w.store, tentative: true, confidence: hits.every(h => normalizeTitle(h.title) === normalizeTitle(w.title)) ? 'exact-normalized-title' : 'edition-ambiguous',
      ownedIn: hits.map(h => ({store: h.store, title: h.title, state: h.state, evidence: h.evidence, freeClaim: h.freeClaim, newestCapture: h.newestCapture, snapshotCoverage: h.snapshotCoverage}))} : null;
  }).filter(Boolean);
  return {curatorHome: home.home, generatedAt: new Date(now).toISOString(), settingsProblem, stores: out, acquisition, acquisitionPartial, duplicateOwnershipCandidates, wishlistOwnedElsewhere,
    reminders: ['An absent row is unknown, not proof of non-ownership.', 'Epic transactions are acquisition history, not the current Library; "in-collection" is a listing, "acquired" is a completed receipt of the user\'s own acquisition. Gifts count only when received, and unknown kinds or directions stay uncertain.',
      'Derived cross-store matches are tentative title-based candidates; confirm edition and platform with the user when it matters.', 'Leave a store out of `stores` (CLI: --stores) when the user declined or revoked it in this session.']};
}

function isMain() { try { return !!process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; } }
if (isMain()) {
  try {
    const i = process.argv.indexOf('--stores');
    const stores = i > 0 ? (process.argv[i + 1] ?? '').split(',').filter(Boolean) : undefined;
    if (stores && !stores.every(s => ['epic', 'gog', 'steam'].includes(s))) throw new Error('--stores takes a comma-separated list of epic, gog, steam');
    const accounts = {};
    process.argv.forEach((a, k) => { if (a === '--account') { const m = /^(epic|gog)=([A-Za-z0-9_-]{1,64})$/.exec(process.argv[k + 1] ?? ''); if (!m) throw new Error('--account takes <epic|gog>=<alias>'); accounts[m[1]] = m[2]; } });
    console.log(JSON.stringify(summarizeStoreEvidence({stores, accounts}), null, 2));
  } catch (e) { console.error(String(e.message ?? e)); process.exit(1); }
}
