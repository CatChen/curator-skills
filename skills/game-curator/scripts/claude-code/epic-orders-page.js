// Epic Games Store order-history reader for a signed-in tab at https://accounts.epicgames.com/account/transactions/purchases.
// Hand-written and read-only: same-origin GET requests to the page's own order-history request (an undocumented endpoint the page itself calls;
// it ignores `count` and returns 10 orders per request, paged by nextPageToken). Run it as shipped; only the options literal on the LAST line
// changes. It keeps no data outside the tab, makes no other request, clicks nothing and stores nothing in cookies or storage.
// Options: alias (required: the account label the user agreed to), tabsChecked (true only after the Gifts, Subscriptions and Code redemptions
// tabs were read or seen empty), deliver ('download' creates the file in the browser with no network request; default returns a summary),
// callBudgetMs (35000), fresh (restart), release (drop the data held in the tab).
window.__gcEpicRun = window.__gcEpicRun || (async o => {
  if (o.release) { delete window.__gcEpicState; return {released: true}; }
  if (o.fresh || !window.__gcEpicState) window.__gcEpicState = {orders: [], token: null, pages: 0, tokens: [], done: false, ended: null};
  const st = window.__gcEpicState, t0 = Date.now(), budget = Number.isInteger(o.callBudgetMs) ? o.callBudgetMs : 35000;
  while (!st.done && Date.now() - t0 < budget && st.pages < 400) {
    const q = '/account/v2/payment/ajaxGetOrderHistory?sortDir=DESC&sortBy=DATE&locale=en-US&count=10' + (st.token ? '&nextPageToken=' + encodeURIComponent(st.token) : '');
    const r = await fetch(q, {credentials: 'same-origin', headers: {accept: 'application/json'}});
    if (!r.ok) return {stopped: true, reason: 'http ' + r.status, pages: st.pages, orders: st.orders.length};
    const j = await r.json().catch(() => null);
    if (!j || !Array.isArray(j.orders) || !(j.nextPageToken === null || typeof j.nextPageToken === 'string' || j.nextPageToken === undefined)) return {stopped: true, reason: 'unexpected response shape', pages: st.pages, orders: st.orders.length};
    st.orders.push(...j.orders); st.pages++;
    if (!j.nextPageToken) { st.done = true; st.ended = 'end marker'; break; }
    if (st.tokens.includes(j.nextPageToken)) return {stopped: true, reason: 'repeated page token', pages: st.pages, orders: st.orders.length};
    st.tokens.push(j.nextPageToken); st.token = j.nextPageToken;
    await new Promise(res => setTimeout(res, 150));
  }
  if (!st.done) return {inProgress: true, pages: st.pages, orders: st.orders.length};
  const ids = new Set(st.orders.map(x => x.orderId));
  if (ids.size !== st.orders.length) return {stopped: true, reason: 'duplicate order ids', pages: st.pages, orders: st.orders.length};
  if (typeof o.alias !== 'string' || !o.alias.trim()) return {stopped: true, reason: 'alias option is required', pages: st.pages, orders: st.orders.length};
  const NONGAME = /\b(bundle|pack|collection|soundtrack|dlc|season pass|upgrade|expansion|add-on|artbook|supporter|founder|currency|coins|credits)\b/i;
  const day = ms => new Date(ms).toISOString().slice(0, 10), records = [];
  for (const x of st.orders) {
    const refund = x.orderType === 'REFUND', paid = x.total && x.total.amount > 0, promo = (x.promotions || []).length > 0;
    for (const i of x.items || []) records.push({orderId: x.orderId, productId: i.offerId, title: i.description, date: day(x.createdAtMillis), kind: NONGAME.test(i.description) ? 'unknown' : 'game',
      status: refund ? 'refunded' : 'completed', acquisition: refund ? 'unknown' : paid ? 'purchase' : promo ? 'free-claim' : 'unknown',
      evidenceText: refund ? 'Refund order' : paid ? 'Order total above zero' : promo ? 'Order total 0.00 after promotion' : 'Order total 0.00, no promotion listed'});
  }
  const env = {format: 'game-curator-store-export', version: 1, store: 'epic', source: 'transactions', capturedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), method: 'browser-page-request',
    coverage: o.tabsChecked === true ? 'complete' : 'partial',
    warnings: ['Read from the account page\'s own order-history request; the list ended by its own end marker. The page states no total count.', 'Item kind is judged from the title only; bundle/pack/DLC-like titles are unknown.']
      .concat(o.tabsChecked === true ? [] : ['The Gifts, Subscriptions and Code redemptions tabs were not confirmed, so this is declared partial.']),
    diagnostics: {pagesVisited: st.pages, pagesPending: 0, filters: 'none', listExhausted: true, dateRangeObserved: {from: day(st.orders[st.orders.length - 1].createdAtMillis), to: day(st.orders[0].createdAtMillis)}},
    account: {alias: o.alias.trim()}, records};
  const text = JSON.stringify(env), summary = {done: true, orders: st.orders.length, records: records.length, pages: st.pages, coverage: env.coverage, bytes: new Blob([text]).size, dateRange: env.diagnostics.dateRangeObserved};
  if (o.deliver !== 'download') return summary;
  const name = 'gc-epic-transactions-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + '.json', a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type: 'application/json'})); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  return {...summary, file: name, downloadInitiated: true};
});
await window.__gcEpicRun({alias: ''});
