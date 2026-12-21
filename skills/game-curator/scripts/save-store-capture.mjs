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
const ACQUISITIONS = ['purchase', 'free-claim', 'code-redemption', 'gift', 'subscription', 'unknown'];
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
      if (!(typeof r.productId === 'string' && /^\d{1,20}$/.test(r.productId))) e.push(`record ${i} has an invalid productId`);
      if (!text(r.title)) e.push(`record ${i} has an invalid title`);
      if (!KINDS.includes(r.kind)) e.push(`record ${i} has an invalid kind`);
      if (!(r.hidden === true || r.hidden === false || r.hidden === null)) e.push(`record ${i} hidden must be true, false or null (unknown)`);
      if (!optText(r.evidenceText, 200)) e.push(`record ${i} has an invalid evidenceText`);
    },
    id: r => r.productId,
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
      if (!(r.productId === undefined || r.productId === null || /^\d{1,20}$/.test(r.productId))) e.push(`record ${i} has an invalid productId`);
      if (!text(r.title)) e.push(`record ${i} has an invalid title`);
      if (!optText(r.pageStatus, 80) || !optText(r.evidenceText, 200)) e.push(`record ${i} has an invalid pageStatus or evidenceText`);
    },
    id: r => r.productId ?? r.title.toLowerCase(),
  },
};

// Returns {errors, env}: env is the canonical, minimized copy (stable key order, exact duplicates removed with a warning) or null when invalid.
export function validateStoreEnvelope(input, {expectCount} = {}) {
  const errors = [];
  if (!isPlain(input)) return {errors: ['the capture is not a JSON object'], env: null};
  const allowed = ['format', 'version', 'store', 'source', 'capturedAt', 'method', 'coverage', 'warnings', 'diagnostics', 'account', 'records'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unexpected envelope field ${k}`);
  if (input.format !== STORE_FORMAT || input.version !== 1) errors.push(`format must be ${STORE_FORMAT} version 1`);
  const {store, source} = input;
  const contract = SOURCE_CONTRACTS[`${store}/${source}`];
  if (!STORE_SOURCES[store]) errors.push('store must be epic or gog');
  else if (!contract) errors.push(`${store} has no ${source} source (${STORE_SOURCES[store].join(', ')})`);
  if (!isIso(input.capturedAt)) errors.push('capturedAt must be an ISO-8601 UTC timestamp');
  if (!(typeof input.method === 'string' && /^[a-z0-9-]{1,48}$/.test(input.method))) errors.push('method must be a short lowercase label (for example browser-dom-agent or user-export)');
  if (!(input.coverage in COVERAGE_RANK)) errors.push('coverage must be complete, partial or unknown');
  if (!(Array.isArray(input.warnings) && input.warnings.every(w => typeof w === 'string' && w.length <= 400))) errors.push('warnings must be an array of short strings');
  if (!isPlain(input.account) || Object.keys(input.account).join() !== 'alias' || !ALIAS.test(input.account.alias ?? '')) errors.push('account must be {alias} with a local alias of 1-64 letters, digits, - or _ (the user\'s own label, never a store account id)');
  if (!Array.isArray(input.records)) errors.push('records must be an array');
  const d = isPlain(input.diagnostics) ? input.diagnostics : null;
  if (!d) errors.push('diagnostics must be an object');
  if (errors.length) return {errors, env: null};

  // Diagnostics: a small fixed vocabulary. The collector (the agent) states what it observed; 'complete' must be consistent with it.
  const dKeys = ['pagesVisited', 'pagesPending', 'expectedCount', 'filters', 'hiddenIncluded', 'dateRangeObserved', 'notes'];
  for (const k of Object.keys(d)) if (!dKeys.includes(k)) errors.push(`unexpected diagnostics field ${k}`);
  for (const k of ['pagesVisited', 'pagesPending', 'expectedCount']) if (k in d && !count(d[k])) errors.push(`diagnostics.${k} must be a non-negative integer`);
  if ('filters' in d && !['none', 'active', 'unknown'].includes(d.filters)) errors.push('diagnostics.filters must be none, active or unknown');
  if ('hiddenIncluded' in d && !['true', 'false', 'unknown'].includes(String(d.hiddenIncluded))) errors.push('diagnostics.hiddenIncluded must be true, false or unknown');
  if ('dateRangeObserved' in d && !(isPlain(d.dateRangeObserved) && isDate(d.dateRangeObserved.from) && isDate(d.dateRangeObserved.to))) errors.push('diagnostics.dateRangeObserved must be {from, to} as YYYY-MM-DD');
  if ('notes' in d && !(typeof d.notes === 'string' && d.notes.length <= 400)) errors.push('diagnostics.notes must be a short string');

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
    if (d.expectedCount !== undefined && d.expectedCount !== records.length) errors.push(`coverage complete but expectedCount ${d.expectedCount} differs from ${records.length} unique records`);
    if (`${store}/${source}` === 'gog/library' && String(d.hiddenIncluded) !== 'true') errors.push('a GOG library is complete only when hidden entries were included (diagnostics.hiddenIncluded true)');
  }
  if (errors.length) return {errors, env: null};
  return {errors, env: {format: STORE_FORMAT, version: 1, store, source, capturedAt: input.capturedAt, method: input.method, coverage: input.coverage, warnings,
    diagnostics: Object.fromEntries(dKeys.filter(k => k in d).map(k => [k, d[k]])), account: {alias: input.account.alias}, records}};
}

export const storeCacheDir = (home, store) => path.join(path.dirname(home.cache), store);

// Consent for ONE store's cache. The scope is read from settings.json on every call; steamCache (and a missing key) is never consent.
export function checkStoreAuthorized(home, store) {
  let s;
  try { s = parseSettings(JSON.parse(fs.readFileSync(home.settings, 'utf8'))); } catch (e) { throw new Error(`Cache not authorized: cannot read a valid settings.json (${e.code ?? 'invalid record'})`); }
  if (!storeCacheAllowed(s.persistence, store)) throw new Error(`Cache not authorized: settings.json does not record ${store}Cache true`);
  return s;
}

function readExisting(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`existing cache file is not readable (${e.code ?? e.message}); nothing was changed`); }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('existing cache path is not a regular file; nothing was changed');
    const bytes = fs.readFileSync(fd);
    try { return {bytes, value: JSON.parse(bytes.toString('utf8'))}; } catch { throw new Error('the existing cache file is malformed JSON; it was preserved and nothing was changed'); }
  } finally { fs.closeSync(fd); }
}

function privateDir(dir, home) {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('the cache directory is not a plain directory');
  const real = fs.realpathSync(dir), homeReal = fs.realpathSync(path.dirname(home.cache));
  if (!real.startsWith(homeReal + path.sep)) throw new Error('the cache directory resolves outside the Curator Home');
}

// Decide and (when apply) write. Returns a plan/result object and never throws for a policy refusal: {action: 'refused', reason}.
export function saveStoreCapture(input, {home = resolveCuratorHome(), apply = false, expectCount, allowAccountChange = false} = {}) {
  const {errors, env} = validateStoreEnvelope(input, {expectCount});
  if (!env) return {action: 'refused', reason: 'validation failed', errors};
  checkStoreAuthorized(home, env.store); // throws: consent is checked before anything under the cache is touched
  const dir = storeCacheDir(home, env.store), canonical = path.join(dir, `${env.source}.json`), sibling = path.join(dir, `${env.source}.partial.json`);
  const existing = readExisting(canonical);
  const out = {store: env.store, source: env.source, coverage: env.coverage, records: env.records.length, warnings: env.warnings, curatorHome: home.home, target: canonical, evidence: EVIDENCE[`${env.store}/${env.source}`]};
  let action = 'create', target = canonical;
  if (existing) {
    const old = existing.value;
    if (old?.format !== STORE_FORMAT || old?.store !== env.store || old?.source !== env.source || !isIso(old?.capturedAt)) return {...out, action: 'refused', reason: 'the existing cache file is not a recognized capture of this source; it was preserved and nothing was changed'};
    if (old.account?.alias !== env.account.alias && !allowAccountChange) return {...out, action: 'refused', reason: `account alias differs from the cached one (${old.account?.alias} vs ${env.account.alias}); captures of different accounts are never merged or replaced silently. Ask the user; if they confirm the change, repeat with --allow-account-change`};
    if (Date.parse(env.capturedAt) < Date.parse(old.capturedAt)) return {...out, action: 'refused', reason: 'the capture is older than the cached one'};
    if (COVERAGE_RANK[env.coverage] >= COVERAGE_RANK[old.coverage] || old.account?.alias !== env.account.alias) action = 'replace';
    else { action = 'partial-sibling'; target = sibling; } // weaker evidence is kept apart and never displaces the stronger canonical snapshot
  }
  const file = {...env, evidence: out.evidence, savedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), recordCount: env.records.length, recordsSha256: sha256(JSON.stringify(env.records))};
  const body = JSON.stringify(file, null, 1) + '\n';
  const plan = {...out, action, target, replacesCapturedAt: existing?.value.capturedAt ?? null, replacesCoverage: existing?.value.coverage ?? null,
    accountChanged: !!existing && existing.value.account?.alias !== env.account.alias};
  if (!apply) return {...plan, applied: false};
  privateDir(dir, home);
  const tmp = path.join(dir, `.${env.source}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, body, {flag: 'wx', mode: 0o600});
  try {
    // Refuse if the canonical file changed since it was read (a concurrent writer): re-read and compare bytes.
    const again = readExisting(canonical);
    if ((again?.bytes.toString('hex') ?? null) !== (existing?.bytes.toString('hex') ?? null)) throw new Error('the cache file changed while the capture was prepared; nothing was written');
    fs.renameSync(tmp, target);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  if (action === 'replace') fs.rmSync(sibling, {force: true}); // a partial sibling this script wrote is superseded by a capture at least as strong
  const back = readExisting(target);
  if (!back || back.bytes.toString('utf8') !== body) throw new Error(`read-back of ${target} did not match what was written`);
  return {...plan, applied: true, verified: true, sha256: sha256(back.bytes)};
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
