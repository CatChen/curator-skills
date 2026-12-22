#!/usr/bin/env node
// Validate and save an Epic Games Store or GOG capture to the selected, authorized Curator Home.
//
// Unlike the Steam saver this is NOT tied to a shipped page script: for Epic and GOG the agent drives the signed-in browser itself, reads the page,
// and hands this script ONE JSON envelope (file or stdin). The script is the predictable, validated half of that handoff: strict per-source record
// contract, minimization (unknown fields are refused, payment-like text is refused), per-store consent, account-alias conflict handling, a
// replacement policy that never lets a weaker capture overwrite a stronger one, an atomic write and a read-back. It never reads a browser, a
// credential or a network; it collects nothing.
//
// Envelope (format game-curator-store-export, version 1):
//   {format, version: 1, store: 'epic'|'gog', source, capturedAt, method, coverage: 'complete'|'partial'|'unknown', warnings: [], diagnostics: {...},
//    account: {alias}, records: [...]}
// Sources: epic transactions | wishlist; gog library | wishlist | orders. One canonical file per source: <home>/cache/<store>/<source>.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {parseSettings, storeCacheAllowed} from './settings.mjs';
import {resolveCuratorHome} from './curator-home.mjs';

export const STORE_FORMAT = 'game-curator-store-export';
export const STORE_SOURCES = {epic: ['transactions', 'wishlist'], gog: ['library', 'wishlist', 'orders']};
const ALIAS = /^[A-Za-z0-9_-]{1,64}$/;
const COVERAGE_RANK = {complete: 2, partial: 1, unknown: 0};
const KINDS = ['game', 'dlc', 'pack', 'consumable', 'gift', 'redemption', 'subscription', 'other', 'unknown'];
const STATUSES = ['completed', 'refunded', 'cancelled', 'unknown'];
// A gift is one of three different facts: received (the user's own acquisition), sent (someone else's), or direction not recorded. Only a received
// gift can count as the user's ownership; the other two stay uncertain evidence.
const ACQUISITIONS = ['purchase', 'free-claim', 'code-redemption', 'gift-received', 'gift-sent', 'gift-unknown', 'subscription', 'unknown'];
// What a snapshot is evidence OF. Set by the saver from the source, never taken from the caller: a transaction listing is acquisition evidence, not
// authoritative current entitlements, and an absent row is never proof of non-ownership.
const EVIDENCE = {'epic/transactions': 'acquisition-history', 'gog/orders': 'acquisition-history', 'gog/library': 'collection-listing', 'epic/wishlist': 'wishlist-membership', 'gog/wishlist': 'wishlist-membership'};

const isPlain = o => !!o && typeof o === 'object' && !Array.isArray(o);
const isIso = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(s) && Number.isFinite(Date.parse(s));
const isDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s));
const count = n => Number.isSafeInteger(n) && n >= 0;
const sha256 = x => crypto.createHash('sha256').update(x).digest('hex');
// Free text is checked for text that looks like payment or contact details (a long digit run, a card-like group, an e-mail address). Identifier fields
// (productId, orderId, offerId, slug) are exempt: they are source identifiers the user's own storage may keep.
const SENSITIVE = /\d{9,}|\b(?:\d[ -]?){13,19}\b|[^\s@]+@[^\s@]+\.[^\s@]+/;
const text = (v, max = 300) => typeof v === 'string' && v.trim() !== '' && v.length <= max && !SENSITIVE.test(v);
const optText = (v, max) => v === undefined || v === null || text(v, max);
const idText = v => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(v);
const optId = v => v === undefined || v === null || idText(v);

// Per-source record contracts: allowed keys (anything else is refused) and the identity key used to find repeated records.
const TRANSACTION = {
  keys: ['orderId', 'productId', 'title', 'date', 'kind', 'status', 'acquisition', 'evidenceText'],
  check(r, i, e) {
    if (!optId(r.orderId)) e.push(`record ${i} has an invalid orderId`);
    if (!optId(r.productId)) e.push(`record ${i} has an invalid productId`);
    if (!text(r.title)) e.push(`record ${i} has an invalid title`);
    if (!(r.date === null || isDate(r.date))) e.push(`record ${i} date must be YYYY-MM-DD or null (unknown)`);
    if (!KINDS.includes(r.kind)) e.push(`record ${i} has an invalid kind`);
    if (!STATUSES.includes(r.status)) e.push(`record ${i} has an invalid status`);
    if (!ACQUISITIONS.includes(r.acquisition)) e.push(`record ${i} has an invalid acquisition`);
    if (!optText(r.evidenceText, 200)) e.push(`record ${i} has an invalid evidenceText (empty, too long, or payment/contact-like)`);
  },
  id: r => JSON.stringify([r.orderId ?? null, r.productId ?? null, r.title.toLowerCase(), r.kind]),
};
const SOURCE_CONTRACTS = {
  'epic/transactions': TRANSACTION,
  'gog/orders': TRANSACTION,
  'gog/library': {
    keys: ['productId', 'title', 'kind', 'hidden', 'evidenceText'],
    check(r, i, e) {
      // productId is optional so a pasted or exported list without ids can still be saved (as partial or counted complete); ids are never invented.
      if (!(r.productId === undefined || r.productId === null || (typeof r.productId === 'string' && /^\d{1,20}$/.test(r.productId)))) e.push(`record ${i} has an invalid productId`);
      if (!text(r.title)) e.push(`record ${i} has an invalid title`);
      if (!KINDS.includes(r.kind)) e.push(`record ${i} has an invalid kind`);
      if (!(r.hidden === true || r.hidden === false || r.hidden === null)) e.push(`record ${i} hidden must be true, false or null (unknown)`);
      if (!optText(r.evidenceText, 200)) e.push(`record ${i} has an invalid evidenceText`);
    },
    id: r => r.productId ?? r.title.toLowerCase(),
  },
  'epic/wishlist': {
    keys: ['title', 'offerId', 'slug', 'pageStatus', 'evidenceText'],
    check(r, i, e) {
      if (!text(r.title)) e.push(`record ${i} has an invalid title`);
      if (!optId(r.offerId) || !optId(r.slug)) e.push(`record ${i} has an invalid offerId or slug`);
      if (!optText(r.pageStatus, 80) || !optText(r.evidenceText, 200)) e.push(`record ${i} has an invalid pageStatus or evidenceText`);
    },
    id: r => r.offerId ?? r.slug ?? r.title.toLowerCase(),
  },
  'gog/wishlist': {
    keys: ['productId', 'title', 'pageStatus', 'evidenceText'],
    check(r, i, e) {
      if (!(r.productId === undefined || r.productId === null || (typeof r.productId === 'string' && /^\d{1,20}$/.test(r.productId)))) e.push(`record ${i} has an invalid productId`);
      if (!text(r.title)) e.push(`record ${i} has an invalid title`);
      if (!optText(r.pageStatus, 80) || !optText(r.evidenceText, 200)) e.push(`record ${i} has an invalid pageStatus or evidenceText`);
    },
    id: r => r.productId ?? r.title.toLowerCase(),
  },
};

// Returns {errors, env}: env is the canonical, minimized copy (stable key order, exact duplicates removed with a warning) or null when invalid.
// maxWarnings leaves room for the one warning the saver itself may add, so a saved file always satisfies the contract its reader applies (20).
export function validateStoreEnvelope(input, {expectCount, maxWarnings = 19} = {}) {
  const errors = [];
  if (!isPlain(input)) return {errors: ['the capture is not a JSON object'], env: null};
  const allowed = ['format', 'version', 'store', 'source', 'capturedAt', 'method', 'coverage', 'warnings', 'diagnostics', 'account', 'records'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unexpected envelope field ${k}`);
  if (input.format !== STORE_FORMAT || input.version !== 1) errors.push(`format must be ${STORE_FORMAT} version 1`);
  const {store, source} = input;
  // Exact values and own properties only: never consult the prototype chain ("constructor", "__proto__") or coerce a non-string.
  const known = typeof store === 'string' && Object.hasOwn(STORE_SOURCES, store);
  const contract = known && typeof source === 'string' && Object.hasOwn(SOURCE_CONTRACTS, `${store}/${source}`) ? SOURCE_CONTRACTS[`${store}/${source}`] : undefined;
  if (!known) errors.push('store must be epic or gog');
  else if (!contract) errors.push(`${store} has no ${source} source (${STORE_SOURCES[store].join(', ')})`);
  if (!isIso(input.capturedAt)) errors.push('capturedAt must be an ISO-8601 UTC timestamp');
  if (!(typeof input.method === 'string' && /^[a-z0-9-]{1,48}$/.test(input.method))) errors.push('method must be a short lowercase label (for example browser-dom-agent or user-export)');
  if (!(typeof input.coverage === 'string' && Object.hasOwn(COVERAGE_RANK, input.coverage))) errors.push('coverage must be complete, partial or unknown');
  if (!(Array.isArray(input.warnings) && input.warnings.length <= maxWarnings && input.warnings.every(w => text(w, 400)))) errors.push(`warnings must be at most ${maxWarnings} short, non-empty strings without payment- or contact-like text`);
  if (!isPlain(input.account) || Object.keys(input.account).join() !== 'alias' || typeof input.account.alias !== 'string' || !ALIAS.test(input.account.alias)) errors.push('account must be {alias} with a local alias of 1-64 letters, digits, - or _ (the user\'s own label, never a store account id)');
  if (!Array.isArray(input.records)) errors.push('records must be an array');
  const d = isPlain(input.diagnostics) ? input.diagnostics : null;
  if (!d) errors.push('diagnostics must be an object');
  if (errors.length) return {errors, env: null};

  // Diagnostics: a small fixed vocabulary. The collector (the agent) states what it observed; 'complete' must be consistent with it.
  const dKeys = ['pagesVisited', 'pagesPending', 'expectedCount', 'listExhausted', 'filters', 'hiddenIncluded', 'dateRangeObserved', 'notes'];
  for (const k of Object.keys(d)) if (!dKeys.includes(k)) errors.push(`unexpected diagnostics field ${k}`);
  for (const k of ['pagesVisited', 'pagesPending', 'expectedCount']) if (k in d && !count(d[k])) errors.push(`diagnostics.${k} must be a non-negative integer`);
  if ('listExhausted' in d && d.listExhausted !== true) errors.push('diagnostics.listExhausted must be true when present');
  if (d.listExhausted === true && `${store}/${source}` !== 'epic/transactions') errors.push('diagnostics.listExhausted is accepted only for epic/transactions');
  if ('filters' in d && !['none', 'active', 'unknown'].includes(d.filters)) errors.push('diagnostics.filters must be none, active or unknown');
  if ('hiddenIncluded' in d && ![true, false, 'unknown'].includes(d.hiddenIncluded)) errors.push('diagnostics.hiddenIncluded must be true, false or unknown');
  const dr = d.dateRangeObserved;
  if ('dateRangeObserved' in d && !(isPlain(dr) && Object.keys(dr).sort().join() === 'from,to' && isDate(dr.from) && isDate(dr.to))) errors.push('diagnostics.dateRangeObserved must be exactly {from, to} as YYYY-MM-DD');
  if ('notes' in d && !text(d.notes, 400)) errors.push('diagnostics.notes must be a short string without payment- or contact-like text');

  // Records: strict keys, per-source checks, then repeated records. An exact repeat (typical of page overlap) is removed with a warning; two
  // different records with the same identity are ambiguous and refuse the capture instead of choosing one.
  const seen = new Map(), records = [], warnings = [...input.warnings];
  let removed = 0;
  input.records.forEach((r, i) => {
    if (!isPlain(r)) return errors.push(`record ${i} is not an object`);
    const extra = Object.keys(r).filter(k => !contract.keys.includes(k));
    if (extra.length) return errors.push(`record ${i} has fields outside the contract: ${extra.join(', ')}`);
    const before = errors.length;
    contract.check(r, i, errors);
    if (errors.length > before) return;
    const canon = Object.fromEntries(contract.keys.filter(k => r[k] !== undefined).map(k => [k, r[k]])), key = contract.id(canon), body = JSON.stringify(canon);
    if (seen.has(key)) { if (seen.get(key) === body) removed++; else errors.push(`record ${i} repeats an identity with different content (${key})`); return; }
    seen.set(key, body); records.push(canon);
  });
  if (removed) warnings.push(`${removed} exact duplicate record(s) removed (likely page overlap)`);
  if (expectCount !== undefined && expectCount !== input.records.length) errors.push(`handoff check failed: the caller observed ${expectCount} records but the capture holds ${input.records.length} (interrupted or truncated handoff?)`);
  if (!records.length && !(input.coverage === 'complete' && d.expectedCount === 0)) errors.push('no records: an empty capture is saved only as complete with diagnostics.expectedCount 0 observed on the page; otherwise it is a failed collection and nothing is written');

  // Coverage claims must be backed by diagnostics. A claim that cannot be backed is an error (declare partial), never silently kept.
  if (input.coverage === 'complete') {
    if (!(count(d.pagesVisited) && d.pagesVisited >= 1 && d.pagesPending === 0)) errors.push('coverage complete needs diagnostics.pagesVisited >= 1 and pagesPending 0');
    if (d.filters !== 'none') errors.push('coverage complete needs diagnostics.filters "none" (an unfiltered view)');
    // The page's own stated count is the independent criterion. A source that shows no count cannot be proven complete: declare partial instead.
    // listExhausted never grants complete: it records only that one paged list ended by its own marker (a Purchases-list diagnostic).
    if (!count(d.expectedCount)) errors.push('coverage complete needs diagnostics.expectedCount, the count the page itself showed; if the page shows none, declare partial');
    else if (d.expectedCount !== records.length) errors.push(`coverage complete but expectedCount ${d.expectedCount} differs from ${records.length} unique records`);
    if (`${store}/${source}` === 'gog/library' && d.hiddenIncluded !== true) errors.push('a GOG library is complete only when hidden entries were included (diagnostics.hiddenIncluded true)');
  }
  if (errors.length) return {errors, env: null};
  return {errors, env: {format: STORE_FORMAT, version: 1, store, source, capturedAt: input.capturedAt, method: input.method, coverage: input.coverage, warnings,
    // Rebuilt from validated primitives only: nothing nested or unexpected is copied from the caller's object.
    diagnostics: Object.fromEntries(dKeys.filter(k => k in d).map(k => [k, k === 'dateRangeObserved' ? {from: dr.from, to: dr.to} : d[k]])), account: {alias: input.account.alias}, records}};
}

export const storeCacheDir = (home, store) => path.join(home.home, 'cache', store);

// The cache directory for one store (epic, gog, or steam for the read side), validated BEFORE anything is read, created or written. The Curator Home
// may itself be a link (a user may keep it in a synced folder), but `cache` and `cache/<name>` must be plain directories inside it: a symbolic link
// at either level, even one that points to another place, is refused, and an existing directory must resolve exactly to <real home>/cache/<name>.
export function safeCacheDir(home, name) {
  const homeReal = (() => { try { return fs.realpathSync(home.home); } catch { throw new Error('the Curator Home is not accessible; nothing was read or written'); } })();
  const dir = path.join(home.home, 'cache', name);
  for (const p of [path.join(home.home, 'cache'), dir]) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') continue; throw new Error(`cannot inspect ${p} (${e.code ?? e.message}); nothing was read or written`); }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${p} is not a plain directory inside the Curator Home (a symbolic link or file is refused); nothing was read or written`);
  }
  if (fs.existsSync(dir) && fs.realpathSync(dir) !== path.join(homeReal, 'cache', name)) throw new Error('the cache directory resolves outside the Curator Home; nothing was read or written');
  return dir;
}

// Consent for ONE store's cache. The scope is read from settings.json on every call; steamCache (and a missing key) is never consent.
export function checkStoreAuthorized(home, store) {
  let s;
  try { s = parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8'))); } catch (e) { throw new Error(`Cache not authorized: cannot read a valid settings.json (${e.code ?? 'invalid record'})`); }
  if (!storeCacheAllowed(s.persistence, store)) throw new Error(`Cache not authorized: settings.json does not record ${store}Cache true`);
  return s;
}

// Open without following a link and parse. Returns null when absent; throws when present but unusable so it is preserved untouched.
function readFileSafe(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`existing cache file ${path.basename(file)} is not readable (${e.code ?? e.message}); nothing was changed`); }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`existing cache path ${path.basename(file)} is not a regular file; nothing was changed`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
export function readStoreFile(file) {
  const bytes = readFileSafe(file);
  if (!bytes) return null;
  try { return {bytes, value: JSON.parse(bytes.toString('utf8'))}; } catch { throw new Error(`the cache file ${path.basename(file)} is malformed JSON; it was preserved and nothing was changed`); }
}

// A SAVED file is an envelope plus fields the saver adds. Re-validate it with the same contract (and check those fields) so nothing downstream
// ever derives anything from a malformed, foreign, source-mismatched or hand-edited file. Returns {errors, env}.
export function validateSavedStoreFile(v, {store, source} = {}) {
  if (!isPlain(v)) return {errors: ['not an object'], env: null};
  const {evidence, savedAt, recordCount, recordsSha256, ...envelope} = v;
  let r;
  try { r = validateStoreEnvelope(envelope, {maxWarnings: 20}); } catch (e) { return {errors: ['the file could not be validated'], env: null}; } // never an exception for one bad file
  if (!r.env) return r;
  const errors = [];
  if (store && (r.env.store !== store || r.env.source !== source)) errors.push(`this file is a ${r.env.store}/${r.env.source} capture, not ${store}/${source}`);
  if (evidence !== EVIDENCE[`${r.env.store}/${r.env.source}`]) /* store and source were validated as own, known values above */ errors.push('evidence kind does not match the source');
  if (recordCount !== r.env.records.length || recordsSha256 !== sha256(JSON.stringify(r.env.records))) errors.push('record count or checksum does not match the records (edited or damaged file)');
  if (!isIso(savedAt)) errors.push('savedAt is missing or invalid');
  return {errors, env: errors.length ? null : r.env, saved: {evidence, savedAt}};
}

const t = x => Date.parse(x.capturedAt);
// a is at least as strong as b and not older: the only case in which a may take b's place.
const atLeast = (a, b) => COVERAGE_RANK[a.coverage] >= COVERAGE_RANK[b.coverage] && t(a) >= t(b);

function privateDir(dir, home) {
  fs.mkdirSync(path.dirname(dir), {recursive: true, mode: 0o700});
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  safeCacheDir(home, path.basename(dir)); // validated again after creation, before the first write
}

// Decide and (when apply) write. Returns a plan/result object and never throws for a policy refusal: {action: 'refused', reason}.
// Files per source: <source>.json (canonical) and <source>.partial.json (a weaker or newer-but-weaker capture kept apart). Both are compared with
// the incoming capture; neither is ever overwritten or removed by something that is not at least as strong and as new.
export function saveStoreCapture(input, {home = resolveCuratorHome(), apply = false, expectCount, allowAccountChange = false, hooks = {}} = {}) {
  const {errors, env} = validateStoreEnvelope(input, {expectCount});
  if (!env) return {action: 'refused', reason: 'validation failed', errors};
  checkStoreAuthorized(home, env.store); // throws: consent is checked before anything under the cache is touched
  const dir = safeCacheDir(home, env.store); // throws: the destination is validated before anything is read, created or written
  const file = n => path.join(dir, n), canonical = file(`${env.source}.json`), sibling = file(`${env.source}.partial.json`);
  const out = {store: env.store, source: env.source, coverage: env.coverage, records: env.records.length, warnings: env.warnings, curatorHome: home.home, target: canonical, evidence: EVIDENCE[`${env.store}/${env.source}`]};
  const refuse = reason => ({...out, action: 'refused', reason});
  const load = (f, source) => {
    const r = readStoreFile(f);
    if (!r) return null;
    const v = validateSavedStoreFile(r.value, {store: env.store, source});
    if (!v.env) return {bad: `the existing ${path.basename(f)} is not a valid capture of this source (${v.errors[0]}); it was preserved and nothing was changed`};
    return {...r, env: v.env};
  };
  const C = load(canonical, env.source), S = load(sibling, env.source);
  for (const x of [C, S]) if (x?.bad) return refuse(x.bad);

  // Account continuity across the whole store: every source of one store belongs to one confirmed alias. A different alias anywhere is a conflict,
  // never combined. After an explicit confirmation EVERY file of the older account in this store (all sources, canonical and partial) is kept apart by
  // renaming it to <source>.account-<alias>[.partial].json, so the store never holds two aliases as active data afterwards; nothing is deleted.
  const old = [];
  for (const src of STORE_SOURCES[env.store]) for (const part of [false, true]) {
    const n = `${src}${part ? '.partial' : ''}.json`;
    let r = null; try { r = readStoreFile(file(n)); } catch { /* an unusable file is not ours to judge; same-source ones were refused above */ }
    const alias = r?.value?.account?.alias;
    if (typeof alias === 'string' && ALIAS.test(alias) && alias !== env.account.alias) old.push({n, alias, src, part, bytes: r.bytes});
  }
  const changed = old.length > 0;
  if (changed && !allowAccountChange) return refuse(`this ${env.store} capture's account alias (${env.account.alias}) differs from the one already cached (${[...new Set(old.map(x => x.alias))].join(', ')}); different accounts are never merged or replaced silently. Ask the user; if they confirm the change, repeat with --allow-account-change (every file of the older account in this store is then kept apart, not deleted)`);

  let action = 'create', target = canonical, removeSibling = false;
  const archive = [];
  if (changed) {
    for (const x of old) {
      const name = `${x.src}.account-${x.alias}${x.part ? '.partial' : ''}.json`;
      if (fs.existsSync(file(name))) return refuse(`${name} already exists; nothing was changed`);
      archive.push([file(x.n), file(name), x.bytes]);
    }
  }
  // The normal strength/freshness policy applies per FILE against the incumbents that remain after the older account's files are set aside:
  // a same-alias canonical or sibling is never replaced by a weaker or older capture just because the OTHER file belonged to another account.
  const Cr = C && C.env.account.alias === env.account.alias ? C : null, Sr = S && S.env.account.alias === env.account.alias ? S : null;
  if (Cr) {
    if (atLeast(env, Cr.env)) { action = 'replace'; removeSibling = !!Sr && atLeast(env, Sr.env); }
    else if (COVERAGE_RANK[env.coverage] >= COVERAGE_RANK[Cr.env.coverage]) return refuse('the capture is older than the cached one');
    else if (!Sr || atLeast(env, Sr.env)) { action = 'partial-sibling'; target = sibling; }
    else return refuse('the capture is weaker and older than the cached evidence (canonical and partial), so nothing was changed');
  } else {
    if (C) action = 'replace'; // the foreign canonical was queued for archiving above; the new capture takes its slot
    if (Sr) removeSibling = atLeast(env, Sr.env);
  }
  // The rendered GOG library collector cannot recover IDs or product classifications.
  // Protect only the same-account files this plan would overwrite or remove.
  if (env.store === 'gog' && env.source === 'library' && env.method === 'browser-dom-gog-title-only') {
    const affected = target === sibling ? [Sr] : [Cr, removeSibling ? Sr : null];
    if (affected.some(x => x?.env.records.some(r => r.productId || r.kind !== 'unknown' || r.hidden !== null))) {
      return refuse('the title-only GOG library refresh would discard richer cached fields; keep the cached capture and use the new observations in this conversation');
    }
  }
  if (env.store === 'epic' && env.source === 'transactions' && env.method === 'browser-dom-epic-purchases') {
    const affected = target === sibling ? [Sr] : [Cr, removeSibling ? Sr : null];
    if (affected.some(x => x && x.env.method !== env.method)) {
      return refuse('the rendered Epic Purchases capture would displace a different transaction snapshot; keep the cached capture and use the new observations in this conversation');
    }
    if (!env.diagnostics.listExhausted && affected.some(x => x &&
        (x.env.diagnostics.listExhausted || x.env.diagnostics.pagesVisited > env.diagnostics.pagesVisited))) {
      return refuse('the interrupted rendered Epic refresh has less paging coverage than the cached capture');
    }
    const incomingByOrder = new Map(env.records.map(record => [record.orderId, record]));
    if (affected.some(x => x?.env.records.some(previous => {
      const incoming = incomingByOrder.get(previous.orderId);
      const observedRefund = previous.status !== 'refunded' && incoming?.status === 'refunded';
      return !incoming ||
        (previous.date !== null && incoming.date === null) ||
        (previous.status !== 'unknown' && incoming.status === 'unknown') ||
        (previous.acquisition !== 'unknown' && incoming.acquisition === 'unknown' && !observedRefund);
    }))) {
      return refuse('the rendered Epic refresh omitted a cached order or lost known receipt fields; keep the cached capture and use the new observations in this conversation');
    }
  }
  const saved = {...env, evidence: out.evidence, savedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), recordCount: env.records.length, recordsSha256: sha256(JSON.stringify(env.records))};
  const body = JSON.stringify(saved, null, 1) + '\n';
  const plan = {...out, action, target, replacesCapturedAt: C?.env.capturedAt ?? null, replacesCoverage: C?.env.coverage ?? null, accountChanged: changed,
    keepsApart: archive.map(([, to]) => path.basename(to)), removesPartialSibling: removeSibling && !!S};
  if (!apply) return {...plan, applied: false};
  privateDir(dir, home);
  const tmp = file(`.${env.source}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, body, {flag: 'wx', mode: 0o600});
  try {
    hooks.beforeCommit?.(); // test seam for the read-to-rename window
    // Concurrency: BOTH files this decision rested on must be byte-identical to what was read.
    const same = (f, x) => (readFileSafe(f)?.toString('hex') ?? null) === (x?.bytes.toString('hex') ?? null);
    if (!same(canonical, C) || !same(sibling, S)) throw new Error('the cache changed while the capture was prepared; nothing was written');
    for (const [from, , bytes] of archive) if ((readFileSafe(from)?.toString('hex') ?? null) !== bytes.toString('hex')) throw new Error('the cache changed while the capture was prepared; nothing was written');
    for (const [from, to] of archive) fs.renameSync(from, to);
    fs.renameSync(tmp, target);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  if (removeSibling && S && !archive.some(([from]) => from === sibling)) fs.rmSync(sibling, {force: true}); // only a sibling this capture fully supersedes
  const back = readFileSafe(target);
  if (!back || back.toString('utf8') !== body) throw new Error(`read-back of ${target} did not match what was written`);
  return {...plan, applied: true, verified: true, sha256: sha256(back)};
}

function isMain() { try { return !!process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; } }
if (isMain()) {
  const args = process.argv.slice(2);
  const opt = n => { const i = args.indexOf(n); if (i < 0) return undefined; if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${n} needs a value`); return args[i + 1]; };
  try {
    const input = opt('--input') ?? '-';
    let raw; try { raw = fs.readFileSync(input === '-' ? 0 : input, 'utf8'); } catch (e) { throw new Error(`cannot read the capture (${e.code ?? e.message})`); }
    let parsed; try { parsed = JSON.parse(raw); } catch { throw new Error('the capture is not complete JSON (interrupted or truncated handoff); nothing was written'); }
    const expect = opt('--expect-count');
    const result = saveStoreCapture(parsed, {apply: !args.includes('--dry-run'), expectCount: expect === undefined ? undefined : Number(expect), allowAccountChange: args.includes('--allow-account-change')});
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'refused') process.exit(1);
  } catch (e) {
    console.error(String(e.message ?? e)); console.error('usage: save-store-capture.mjs [--input <file>|-] [--dry-run] [--expect-count <n>] [--allow-account-change]'); process.exit(1);
  }
}
