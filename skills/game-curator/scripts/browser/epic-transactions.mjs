// Codex DOM fallback for the English Epic Purchases table.
const NEXT = 'div.am-dtg2nl > button:nth-child(2)';

export function snapshotPurchases() {
  if (location.origin !== 'https://accounts.epicgames.com' ||
      location.pathname !== '/account/transactions/purchases' ||
      ![...document.querySelectorAll('h2')].some(h => h.innerText.trim() === 'Purchases')) {
    throw new Error('Open the verified English Epic Purchases page');
  }
  const tables = [...document.querySelectorAll('table')].filter(table =>
    [...table.querySelectorAll('thead th')].map(cell => cell.innerText.trim()).join('|') ===
      '|Date|Description|Price|Marketplace');
  const [previous, next, ...extra] = document.querySelectorAll('div.am-dtg2nl > button');
  if (tables.length !== 1 || !previous || !next || extra.length) throw new Error('Epic Purchases layout is unavailable');

  const rows = [];
  for (const row of tables[0].querySelectorAll('tbody > tr:has(> td:nth-child(5))')) {
    const detail = row.nextElementSibling;
    const orderId = detail?.getAttribute('data-orderid') ?? '';
    const cell = row.children[2];
    const label = cell.querySelector('.am-hoct6b');
    const moreNode = label?.querySelector('.am-gmwucl');
    const suffix = moreNode?.innerText.trim();
    const more = suffix && /^and ([1-9]\d{0,3}) more$/i.exec(suffix);
    const labelText = label?.innerText.trim() ?? '';
    const title = more && labelText.endsWith(suffix) ? labelText.slice(0, -suffix.length).trim() : labelText;
    const state = cell.querySelector('.am-1rqw9bo')?.innerText.trim();
    const status = state === 'Purchased' ? 'completed' : state === 'Refunded' ? 'refunded' : 'unknown';
    const gift = /^(?:Gifted|Gift Sent|Gift Received)$/i.test(state ?? '');
    const price = /^[-−]?\s*\$([0-9,]+)\.(\d{2})$/.exec(row.children[3].innerText.trim());
    const amount = price && Number(price[1].replaceAll(',', '') + '.' + price[2]);
    const marketplace = row.children[4].innerText.trim();
    const dateText = row.children[1].innerText.trim();
    const day = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), \d{4}$/.exec(dateText);
    const timestamp = day ? new Date(dateText + ' UTC') : null;
    const date = timestamp?.getUTCDate() === Number(day?.[1]) ? timestamp.toISOString().slice(0, 10) : null;
    const id = /^[A-Za-z0-9._:-]{1,120}$/.test(orderId) ? orderId : null;
    const validTitle = title.length > 0 && title.length <= 300 &&
      !/\d{9,}|\b(?:\d[ -]?){13,19}\b|[^\s@]+@[^\s@]+\.[^\s@]+/.test(title);
    const ambiguousTitle = moreNode ? !more || !labelText.endsWith(suffix) : /\band \d+ more$/i.test(title);
    const additionalItems = more ? Number(more[1]) : 0;
    const usable = id && validTitle && !ambiguousTitle && marketplace === 'Epic Games Store';
    const acquisition = gift ? 'gift-unknown' :
      status === 'completed' && !additionalItems && amount > 0 ? 'purchase' : 'unknown';
    let evidenceText;
    if (gift) evidenceText = 'Rendered gift label; direction is unverified';
    else if (status === 'completed' && amount === 0) evidenceText = 'Displayed zero price; promotion unverified';
    else if (acquisition === 'purchase') evidenceText = 'Purchased with a displayed nonzero price';
    rows.push({id, additionalItems, record: usable ? {
      orderId: id, title, date, kind: 'unknown', status, acquisition,
      ...(evidenceText ? {evidenceText} : {}),
    } : null});
  }
  return {rows, hasPrevious: !previous.disabled, hasNext: !next.disabled};
}

export async function collectTransactions(tab, {alias, maxPages = 100, pageTimeoutMs = 5000} = {}) {
  if (typeof alias !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(alias)) {
    throw new Error('A confirmed Epic account alias is required');
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 400 ||
      !Number.isInteger(pageTimeoutMs) || pageTimeoutMs < 1 || pageTimeoutMs > 10000) {
    throw new Error('Invalid Epic Purchases paging limits');
  }

  const read = () => tab.playwright.evaluate(snapshotPurchases);
  const signature = page => JSON.stringify(page.rows.map(row => row.id));
  let page = await read();
  if (page.hasPrevious || !page.rows.some(row => row.id)) {
    throw new Error('Start on the first populated page of Epic Purchases');
  }

  const orders = new Map();
  const pageKeys = new Set();
  let pagesVisited = 0, skipped = 0, duplicates = 0, listExhausted = false;
  const warnings = [
    'Rendered Epic Purchases only. Other transaction tabs and current entitlements were not checked.',
    'Product kind and offer IDs were not observed. A displayed zero price does not establish a promotional claim.',
  ];
  while (true) {
    const key = signature(page);
    const additions = new Map();
    let skippedOnPage = 0, duplicatesOnPage = 0, conflict = false;
    for (const row of page.rows) {
      if (!row.id) { skippedOnPage++; continue; }
      const old = additions.get(row.id) ?? orders.get(row.id);
      if (old) {
        if (JSON.stringify(old) !== JSON.stringify(row)) { conflict = true; break; }
        duplicatesOnPage++;
      } else additions.set(row.id, row);
    }
    if (pageKeys.has(key) || conflict) {
      warnings.push('Paging stopped after a repeated page or conflicting order. That page was omitted.');
      break;
    }
    for (const [id, row] of additions) orders.set(id, row);
    skipped += skippedOnPage;
    duplicates += duplicatesOnPage;
    pageKeys.add(key);
    pagesVisited++;

    if (!page.hasNext) { listExhausted = true; break; }
    if (pagesVisited === maxPages) { warnings.push('Collection stopped at the page limit.'); break; }

    try {
      await tab.playwright.locator(NEXT).click({timeout: pageTimeoutMs});
      const deadline = Date.now() + pageTimeoutMs;
      let advanced = null;
      do {
        const candidate = await read();
        if (candidate.hasPrevious && candidate.rows.some(row => row.id) && signature(candidate) !== key) {
          advanced = candidate;
          break;
        }
        if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      if (!advanced) { warnings.push('The next Purchases page did not settle.'); break; }
      page = advanced;
    } catch {
      warnings.push('Purchases paging was interrupted.');
      break;
    }
  }

  const records = [...orders.values()].flatMap(row => row.record ? [row.record] : []);
  if (!records.length) throw new Error('No usable orders were found in the rendered Epic Purchases pages');
  const omittedItems = [...orders.values()].reduce((n, row) => n + row.additionalItems, 0);
  const observed = orders.size + skipped;
  skipped += orders.size - records.length;
  if (skipped) warnings.push(`${skipped} orders lacked usable Epic Games Store evidence and were omitted.`);
  if (duplicates) warnings.push(`${duplicates} repeated order rows were deduplicated.`);
  if (omittedItems) warnings.push(`${omittedItems} additional line items were not named in the rendered table and were omitted.`);
  const dates = records.flatMap(row => row.date ? [row.date] : []).sort();
  const diagnostics = {pagesVisited, filters: 'unknown',
    notes: `${observed} distinct or unidentified orders observed; ${records.length} named records.`,
    ...(listExhausted ? {listExhausted: true, pagesPending: 0} : {}),
    ...(dates.length ? {dateRangeObserved: {from: dates[0], to: dates.at(-1)}} : {}),
  };
  return {format: 'game-curator-store-export', version: 1, store: 'epic', source: 'transactions',
    capturedAt: new Date().toISOString(), method: 'browser-dom-epic-purchases', coverage: 'partial',
    warnings, diagnostics, account: {alias}, records};
}
