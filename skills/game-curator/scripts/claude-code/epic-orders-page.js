// Epic Games Store order-history reader for a signed-in tab at https://accounts.epicgames.com/account/transactions/purchases.
// Hand-written and read-only: same-origin GET requests to the page's own order-history request (an undocumented endpoint the page itself calls; it
// ignores `count`, returns 10 orders per request and is paged by nextPageToken until an explicit null). Run it as shipped; only the options literal on
// the LAST line changes. It makes no other request, clicks nothing and uses no cookies or storage. Each response is reduced at once to minimal records
// (title, order and offer id, date, fixed-vocabulary status and acquisition); raw orders, recipients, prices and payment data are never retained.
// Options: alias (required, confirmed with the user, 1-64 ASCII letters, digits, - or _ as the saver accepts; pinned for the run), deliver ('download' creates the file in the browser with no network request;
// default returns a summary), callBudgetMs (35000), fresh (discard the run and start over, only after the user confirms), release (drop everything).
// A terminal failure (request or processing error, HTTP error, redirect, unexpected shape, repeated token, duplicate order id, page cap) drops the
// collected data and is final until `fresh`; only an unfinished time budget is resumable. Data held in the tab expires: ten minutes after the last call of
// an unfinished run, or ten minutes after completion (re-delivery does not extend it). Expiry is terminal too, so nothing is silently re-collected.
// One collection per run at a time. A call whose run was released, replaced or retired while it waited stops there: it fetches, saves and downloads nothing.
// The result is always partial: this request covers the Purchases list only, and kind is never judged from titles.
window.__gcEpicRun = window.__gcEpicRun || (async o => {
  const ORIGIN = 'https://accounts.epicgames.com', RETAIN_MS = 600000, MAX_PAGES = 400;
  const drop = s => { if (s.timer) clearTimeout(s.timer); if (s.url) URL.revokeObjectURL(s.url); };
  const release = () => { const s = window.__gcEpicState; if (s) drop(s); delete window.__gcEpicState; };
  // Failure or expiry: drop everything collected and keep only a marker. A timer or call that belongs to an older run changes nothing.
  const retire = (s, reason) => { if (window.__gcEpicState !== s) return; drop(s); window.__gcEpicState = {alias: s.alias, failed: reason, pages: s.pages}; };
  const expireLater = s => { if (s.timer) clearTimeout(s.timer); s.timer = setTimeout(() => retire(s, 'retained data expired'), RETAIN_MS); };
  if (o.release) { release(); return {released: true}; }
  if (location.origin !== ORIGIN || !location.pathname.startsWith('/account/transactions')) return {stopped: true, reason: 'open the Epic Transaction History page in the signed-in tab first'};
  const alias = typeof o.alias === 'string' ? o.alias : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(alias)) return {stopped: true, reason: 'alias option is required (1-64 ASCII letters, digits, - or _)'};
  if (o.fresh) release();
  let st = window.__gcEpicState;
  if (st && st.alias !== alias) return {stopped: true, reason: 'alias differs from the run in progress; release it, or use fresh after the user confirms the account'};
  if (!st) st = window.__gcEpicState = {alias, records: [], ids: new Set(), orders: 0, skipped: 0, gifts: 0, pages: 0, token: null, tokens: new Set(), done: false, failed: null, url: null, from: null, to: null, timer: null, text: null, summary: null, running: false};
  if (st.failed) return {stopped: true, terminal: true, reason: st.failed, pages: st.pages, hint: 'restart with fresh only after the user agrees'};
  // Checked after every wait: the run this call started on may be gone by then.
  const stale = () => window.__gcEpicState !== st;
  const cancelled = () => ({stopped: true, cancelled: true, reason: 'this run was released, replaced or retired; nothing was delivered'});
  const fail = reason => { retire(st, reason); return {stopped: true, terminal: true, reason, pages: st.pages}; };
  if (!st.text) {
    if (st.running) return {inProgress: true, busy: true, pages: st.pages, orders: st.orders};
    st.running = true;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    const t0 = Date.now(), budget = Number.isInteger(o.callBudgetMs) ? o.callBudgetMs : 35000;
    const ID = /^[A-Za-z0-9._:-]{1,120}$/, day = ms => new Date(ms).toISOString().slice(0, 10), LATEST = Date.UTC(2100, 0, 1);
    try {
      while (!st.done && Date.now() - t0 < budget) {
        if (st.pages >= MAX_PAGES) return fail('page cap reached');
        const q = '/account/v2/payment/ajaxGetOrderHistory?sortDir=DESC&sortBy=DATE&locale=en-US&count=10' + (st.token ? '&nextPageToken=' + encodeURIComponent(st.token) : '');
        const r = await fetch(q, {credentials: 'same-origin', headers: {accept: 'application/json'}});
        if (stale()) return cancelled();
        if (r.redirected || !r.ok) return fail(r.redirected ? 'redirected (signed out or account changed?)' : 'http ' + r.status);
        const j = await r.json().catch(() => null);
        if (stale()) return cancelled();
        // The continuation must be explicit: a non-empty string, or null at the true end. A missing or empty token is not an end marker.
        if (!j || !Array.isArray(j.orders) || !('nextPageToken' in j) || !(j.nextPageToken === null || (typeof j.nextPageToken === 'string' && j.nextPageToken !== ''))) return fail('unexpected response shape');
        if (!j.orders.length && j.nextPageToken !== null) return fail('empty page before the end marker');
        for (const x of j.orders) {
          const items = x && Array.isArray(x.items) ? x.items : [];
          const okItems = items.length > 0 && items.every(i => i && typeof i.description === 'string' && i.description.trim() && typeof i.offerId === 'string' && ID.test(i.offerId));
          if (!x || typeof x.orderId !== 'string' || !ID.test(x.orderId) || !(Number.isFinite(x.createdAtMillis) && x.createdAtMillis > 0 && x.createdAtMillis < LATEST) || !okItems) { st.skipped++; continue; }
          if (st.ids.has(x.orderId)) return fail('duplicate order ids');
          st.ids.add(x.orderId);
          const total = x.total && Number.isFinite(x.total.amount) ? x.total.amount : null, gift = items.some(i => i.giftRecipient);
          const status = x.orderType === 'PURCHASE' ? 'completed' : x.orderType === 'REFUND' ? 'refunded' : 'unknown';
          let acquisition = 'unknown', evidenceText = 'Order type or total not understood';
          if (gift) { acquisition = 'gift-unknown'; evidenceText = 'Item lists a gift recipient; direction unknown'; st.gifts++; }
          else if (status === 'refunded') evidenceText = 'Refund order';
          else if (status === 'completed' && total === 0 && Array.isArray(x.promotions) && x.promotions.length) { acquisition = 'free-claim'; evidenceText = 'Order total 0.00 after promotion'; }
          else if (status === 'completed' && total === 0) evidenceText = 'Order total 0.00, no promotion listed';
          else if (status === 'completed' && total > 0 && items.length === 1) { acquisition = 'purchase'; evidenceText = 'Single-item order with a total above zero'; }
          else if (status === 'completed' && total > 0) evidenceText = 'Multi-item order with a total above zero; item prices unknown';
          const d = day(x.createdAtMillis); if (st.from === null || d < st.from) st.from = d; if (st.to === null || d > st.to) st.to = d;
          for (const i of items) st.records.push({orderId: x.orderId, productId: i.offerId, title: i.description.trim(), date: d, kind: 'unknown', status, acquisition, evidenceText});
        }
        st.orders += j.orders.length; st.pages++;
        if (j.nextPageToken === null) { st.done = true; break; }
        if (st.tokens.has(j.nextPageToken)) return fail('repeated page token');
        st.tokens.add(j.nextPageToken); st.token = j.nextPageToken;
        await new Promise(res => setTimeout(res, 150));
        if (stale()) return cancelled();
      }
    } catch (e) { return stale() ? cancelled() : fail('request or response processing failed'); }
    st.running = false;
    if (!st.done) { expireLater(st); return {inProgress: true, pages: st.pages, orders: st.orders}; }
    if (!st.records.length) return fail('no usable orders (empty history or every order lacked data)');
    const warnings = ['Read from the account page\'s own order-history request; the list ended by its explicit end marker. The page states no total count.',
      'Purchases list only: the Gifts, Subscriptions, In-island and Code redemptions tabs are not read by this request, so coverage is partial.',
      'Item kind is unknown for every record: the list states none and titles are not evidence.'];
    if (st.skipped) warnings.push(`${st.skipped} order(s) were skipped because required data was missing or malformed.`);
    if (st.gifts) warnings.push(`${st.gifts} order(s) list a gift recipient; they are recorded as gift-unknown and the recipient is not kept.`);
    const env = {format: 'game-curator-store-export', version: 1, store: 'epic', source: 'transactions', capturedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), method: 'browser-page-request',
      coverage: 'partial', warnings, diagnostics: {pagesVisited: st.pages, pagesPending: 0, filters: 'none', listExhausted: true, dateRangeObserved: {from: st.from, to: st.to},
        notes: `${st.orders - st.skipped} of ${st.orders} orders read into ${st.records.length} item records.`}, account: {alias: st.alias}, records: st.records};
    const text = JSON.stringify(env), summary = {done: true, ordersObserved: st.orders, ordersRecorded: st.orders - st.skipped, ordersSkipped: st.skipped, records: st.records.length, pages: st.pages, coverage: 'partial', bytes: new Blob([text]).size, dateRange: env.diagnostics.dateRangeObserved};
    // Frozen at completion: a re-delivery is the same capture. Only the serialized minimized envelope is kept.
    st.text = text; st.summary = summary; st.records = st.ids = st.tokens = st.token = null;
    expireLater(st);
  }
  const text = st.text, summary = st.summary;
  if (o.deliver !== 'download') return summary;
  const name = 'gc-epic-transactions-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + '.json', a = document.createElement('a');
  if (st.url) URL.revokeObjectURL(st.url);
  st.url = URL.createObjectURL(new Blob([text], {type: 'application/json'})); a.href = st.url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  return {...summary, file: name, downloadInitiated: true, retainedForMs: RETAIN_MS};
});
await window.__gcEpicRun({alias: ''});
