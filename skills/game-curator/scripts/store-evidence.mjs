#!/usr/bin/env node
// Read-side summary of the authorized Epic, GOG and (when its own scope allows) Steam caches, for ordinary recommendations.
//
// It answers three deterministic questions and nothing semantic: which snapshots exist and how trustworthy they are (consent, age, coverage, account,
// what the snapshot is evidence of), what the transaction/library evidence says per store (acquired, refunded, unclear), and which titles in
// different stores MAY be the same game. Those cross-store relationships are DERIVED CANDIDATES, never merged records: a normalized-title match is
// not proof of the same product, and an edition, remaster, bundle or DLC match is reported as ambiguous. The model still decides what they mean.
// Consent is checked per store on every call: a store whose cache scope is not recorded is not read, and a missing scope is never inherited.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseSettings, storeCacheAllowed} from './settings.mjs';
import {resolveCuratorHome} from './curator-home.mjs';
import {STORE_FORMAT, STORE_SOURCES, storeCacheDir} from './save-store-capture.mjs';

const DAY = 86400000;
const FRESH_DAYS = {wishlist: 1, library: 7, transactions: 7, orders: 7}; // advisory, same defaults as SKILL.md
const EDITION = /\b(remastered|remaster|definitive edition|complete edition|game of the year edition|game of the year|goty|deluxe edition|deluxe|ultimate edition|ultimate|collector'?s edition|anniversary edition|anniversary|enhanced edition|enhanced|director'?s cut|special edition|gold edition|standard edition|digital edition|edition|bundle|collection|trilogy|pack|season pass|soundtrack|expansion|demo)\b/g;
const NON_GAME = new Set(['dlc', 'pack', 'consumable', 'gift', 'subscription', 'redemption', 'other']);

export function normalizeTitle(t) {
  return String(t ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[™®©]/g, '').replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim().replace(/\s+/g, ' ');
}
export const baseTitle = t => normalizeTitle(t).replace(EDITION, ' ').replace(/\s+/g, ' ').trim();

function readJson(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) { return e.code === 'ENOENT' ? {missing: true} : {invalid: `unreadable (${e.code})`}; }
  try { if (!fs.fstatSync(fd).isFile()) return {invalid: 'not a regular file'}; return {value: JSON.parse(fs.readFileSync(fd, 'utf8'))}; }
  catch { return {invalid: 'malformed JSON'}; } finally { fs.closeSync(fd); }
}

function snapshotMeta(env, now) {
  const age = Math.floor((now - Date.parse(env.capturedAt)) / DAY);
  return {capturedAt: env.capturedAt, ageDays: age, stale: age > (FRESH_DAYS[env.source] ?? 7), coverage: env.coverage, method: env.method, account: env.account?.alias ?? null,
    evidence: env.evidence ?? null, records: env.records.length, warnings: env.warnings ?? [], diagnostics: env.diagnostics ?? {}};
}

// Per-title acquisition state from transaction/order/library rows of ONE store. Games only; DLC, packs, consumables, gifts and subscriptions are
// listed separately and are never counted as an underlying game. A refund and a completed row for the same title is unresolved, not owned.
function acquisitionStates(snaps) {
  const by = new Map(), other = [];
  for (const s of snaps) for (const r of s.env.records) {
    const row = {title: r.title, store: s.env.store, source: s.env.source, kind: r.kind, status: r.status ?? 'completed', acquisition: r.acquisition ?? null, date: r.date ?? null, productId: r.productId ?? null, hidden: r.hidden ?? null};
    if (NON_GAME.has(r.kind)) { other.push(row); continue; }
    const key = normalizeTitle(r.title), cur = by.get(key) ?? {title: r.title, store: s.env.store, rows: []};
    cur.rows.push(row); by.set(key, cur);
  }
  const games = [...by.values()].map(g => {
    const st = new Set(g.rows.map(r => r.status));
    const state = st.has('completed') && st.has('refunded') ? 'unresolved-refund-and-acquisition' : st.has('completed') ? 'acquired' : st.has('refunded') ? 'refunded-only' : st.has('cancelled') ? 'cancelled-only' : 'acquisition-unclear';
    return {title: g.title, store: g.store, state, kinds: [...new Set(g.rows.map(r => r.kind))], sources: [...new Set(g.rows.map(r => r.source))], freeClaim: g.rows.some(r => r.acquisition === 'free-claim'), hiddenInCollection: g.rows.some(r => r.hidden === true) || undefined};
  });
  return {games, nonGameRows: other.length, nonGameKinds: [...new Set(other.map(r => r.kind))]};
}

export function summarizeStoreEvidence({home = resolveCuratorHome(), now = Date.now()} = {}) {
  let settings = null, settingsProblem = null;
  try { settings = parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8'))); } catch (e) { settingsProblem = `settings.json is missing or invalid (${e.code ?? 'invalid record'}); no store cache was read`; }
  const stores = {}, owned = [], wished = [];
  const authorize = s => !!settings && (s === 'steam' ? settings.persistence.steamCache === true : storeCacheAllowed(settings.persistence, s));
  for (const store of ['epic', 'gog', 'steam']) {
    const entry = stores[store] = {authorized: authorize(store), snapshots: {}};
    if (!entry.authorized) continue; // revoked or never granted: the cache is not read at all
    const dir = store === 'steam' ? home.cache : storeCacheDir(home, store);
    for (const source of store === 'steam' ? ['library', 'wishlist'] : STORE_SOURCES[store]) {
      const r = readJson(path.join(dir, `${source}.json`));
      if (r.missing) { entry.snapshots[source] = {status: 'missing'}; continue; }
      const env = r.value;
      const okShape = !r.invalid && Array.isArray(env?.records) && typeof env.capturedAt === 'string' && Number.isFinite(Date.parse(env.capturedAt)) && (store === 'steam' || (env.format === STORE_FORMAT && env.store === store && env.source === source));
      if (!okShape) { entry.snapshots[source] = {status: 'invalid', reason: r.invalid ?? 'unrecognized structure'}; continue; }
      const normalized = store === 'steam' ? {...env, source, store, records: env.records.map(x => ({title: x.name ?? null, productId: x.appid != null ? String(x.appid) : null, kind: 'game'})).filter(x => x.title), account: {alias: typeof env.account === 'string' ? env.account : env.account?.alias}} : env;
      const meta = snapshotMeta(normalized, now);
      if (store === 'steam') meta.note = 'Steam snapshot: apply the identity and scope checks in acquisition.md section 3 before relying on it.';
      const partial = path.join(dir, `${source}.partial.json`);
      if (store !== 'steam' && !readJson(partial).missing) meta.partialSibling = 'a weaker, newer capture is kept separately as ' + `${source}.partial.json`;
      entry.snapshots[source] = {status: 'ok', ...meta};
      if (source === 'wishlist') for (const x of normalized.records) wished.push({title: x.title, store, pageStatus: x.pageStatus ?? null});
      else owned.push({store, env: normalized});
    }
  }
  const byStore = {};
  for (const store of ['epic', 'gog', 'steam']) byStore[store] = acquisitionStates(owned.filter(o => o.store === store));
  const ownedGames = Object.values(byStore).flatMap(s => s.games);
  // Derived cross-store candidates. Never merged: members stay separate source records.
  const groups = new Map();
  for (const g of ownedGames.filter(g => g.state === 'acquired' || g.state === 'unresolved-refund-and-acquisition')) {
    const k = baseTitle(g.title); if (!k) continue;
    (groups.get(k) ?? groups.set(k, []).get(k)).push(g);
  }
  const duplicateOwnership = [...groups.values()].filter(m => new Set(m.map(x => x.store)).size > 1).map(m => ({
    confidence: new Set(m.map(x => normalizeTitle(x.title))).size === 1 ? 'exact-normalized-title' : 'edition-ambiguous',
    note: 'derived candidate from title text only; not verified as the same product or edition, and not counted as separate games',
    members: m.map(x => ({store: x.store, title: x.title, state: x.state}))}));
  const wishlistOwnedElsewhere = wished.map(w => {
    const k = baseTitle(w.title), hits = ownedGames.filter(g => g.store !== w.store && baseTitle(g.title) === k && g.state === 'acquired');
    return hits.length ? {title: w.title, wishlistStore: w.store, confidence: hits.every(h => normalizeTitle(h.title) === normalizeTitle(w.title)) ? 'exact-normalized-title' : 'edition-ambiguous',
      ownedIn: hits.map(h => ({store: h.store, title: h.title, freeClaim: h.freeClaim}))} : null;
  }).filter(Boolean);
  return {curatorHome: home.home, generatedAt: new Date(now).toISOString(), settingsProblem, stores, acquisition: Object.fromEntries(Object.entries(byStore).map(([s, v]) => [s, v])),
    duplicateOwnershipCandidates: duplicateOwnership, wishlistOwnedElsewhere,
    reminders: ['An absent row is unknown, not proof of non-ownership.', 'Epic transactions are acquisition history, not the current Library; GOG orders are supplemental to the library listing.', 'Derived matches are revisable candidates; confirm edition and platform with the user when it matters.']};
}

function isMain() { try { return !!process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; } }
if (isMain()) {
  try { console.log(JSON.stringify(summarizeStoreEvidence(), null, 2)); } catch (e) { console.error(String(e.message ?? e)); process.exit(1); }
}
