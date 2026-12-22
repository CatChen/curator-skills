// Codex browser collectors for the rendered GOG account pages.
const NEXT = '.account__pagination .pagin__next';

function requireAlias(alias) {
  if (typeof alias !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(alias)) throw new Error('A confirmed GOG account alias is required');
}

export function snapshotLibrary() {
  if (location.origin !== 'https://www.gog.com' || !/^\/(?:en\/)?account\/?$/.test(location.pathname)) {
    throw new Error('Open the verified GOG library in English');
  }
  const count = /\bMy Collection\s*\(\s*([\d,]+)\b/i.exec(document.body.innerText);
  const totalPages = document.querySelector('.account__pagination .pagin__total')?.innerText.trim();
  const page = document.querySelector('.account__pagination .pagin__input')?.value;
  const next = document.querySelector('.account__pagination .pagin__next');
  return {
    expectedCount: count ? Number(count[1].replaceAll(',', '')) : null,
    totalPages: totalPages ? Number(totalPages) : null,
    page: page ? Number(page) : null,
    hasNext: Boolean(next && !next.classList.contains('pagin__part--inactive')),
    titles: [...document.querySelectorAll('.account__products--games .product-row')]
      .map(row => row.querySelector('img[alt]')?.getAttribute('alt')?.trim() ?? ''),
  };
}

export async function collectLibrary(tab, {alias, maxPages = 100, pageTimeoutMs = 5000} = {}) {
  requireAlias(alias);
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error('Invalid GOG library page limit');
  if (!Number.isSafeInteger(pageTimeoutMs) || pageTimeoutMs < 0 || pageTimeoutMs > 10000) throw new Error('Invalid GOG page timeout');
  const read = () => tab.playwright.evaluate(snapshotLibrary);
  const first = await read();
  if (first.expectedCount === null || first.page > 1 || !first.titles.some(Boolean)) {
    throw new Error('Start on the first populated page of the verified GOG library');
  }

  const records = new Map();
  const warnings = ['Hidden-item inclusion, filters, and product kind were unverified.'];
  let current = first;
  let pagesVisited = 0;
  let omitted = 0;

  while (true) {
    for (const title of current.titles) {
      const key = title.toLowerCase();
      if (!title || records.has(key)) { omitted++; continue; }
      records.set(key, {title, kind: 'unknown', hidden: null});
    }
    pagesVisited++;
    if (!current.hasNext || pagesVisited >= maxPages) break;

    let next;
    try {
      await tab.playwright.locator(NEXT).click({timeout: pageTimeoutMs || 1});
      const deadline = Date.now() + pageTimeoutMs;
      do {
        const candidate = await read();
        if (candidate.page === current.page + 1 && candidate.expectedCount === first.expectedCount &&
            candidate.totalPages === first.totalPages && candidate.titles.some(Boolean) &&
            JSON.stringify(candidate.titles) !== JSON.stringify(current.titles)) {
          next = candidate;
          break;
        }
        if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
    } catch {
      warnings.push('GOG library paging was interrupted.');
      break;
    }
    if (!next) {
      warnings.push('The next GOG page did not settle with a consistent collection count.');
      break;
    }
    current = next;
  }

  if (current.hasNext && pagesVisited >= maxPages) warnings.push('Collection stopped at the page limit.');
  if (omitted) warnings.push(`${omitted} rows lacked a title or repeated one. Product identity could not be verified for those rows.`);
  if (records.size !== first.expectedCount) warnings.push('The collected title count differs from the displayed collection count.');
  const diagnostics = {pagesVisited, expectedCount: first.expectedCount, filters: 'unknown', hiddenIncluded: 'unknown'};
  if (Number.isSafeInteger(first.totalPages) && first.totalPages >= pagesVisited) {
    diagnostics.pagesPending = first.totalPages - pagesVisited;
  }
  return {format: 'game-curator-store-export', version: 1, store: 'gog', source: 'library',
    capturedAt: new Date().toISOString(), method: 'browser-dom-gog-title-only', coverage: 'partial',
    warnings, diagnostics, account: {alias}, records: [...records.values()]};
}

export function snapshotWishlistEmpty() {
  if (location.origin !== 'https://www.gog.com' || !/^\/(?:en\/)?account\/wishlist\/?$/.test(location.pathname)) {
    throw new Error('Open the verified GOG wishlist in English');
  }
  if (location.search !== '' || location.hash !== '') return false;

  const visible = element => Boolean(element && !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
    element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
  const signedIn = document.querySelector('a.menu-v3__top-bar-logged-in-only[href$="/account/wishlist"]');
  const section = document.querySelector('.account__product-lists');
  if (!visible(signedIn) || !visible(section) || section.closest('[aria-busy="true"]')) return false;

  const message = section.querySelector('.empty-message .empty-message__big');
  const lists = [...section.querySelectorAll('.account__products--wishlist')];
  const ambiguous = section.querySelector(
    '.product-row, input, select, button, [role="combobox"], [aria-busy="true"], [role="progressbar"], .is-loading'
  );
  return visible(message) && message.innerText.trim() === 'YOUR WISHLIST IS CURRENTLY EMPTY' &&
    lists.length > 0 && lists.every(list => !visible(list)) && !ambiguous;
}

export async function collectEmptyWishlist(tab, {alias} = {}) {
  requireAlias(alias);
  if (!await tab.playwright.evaluate(snapshotWishlistEmpty)) {
    throw new Error('The explicit GOG wishlist empty state was not observed');
  }
  return {format: 'game-curator-store-export', version: 1, store: 'gog', source: 'wishlist',
    capturedAt: new Date().toISOString(), method: 'browser-dom-agent', coverage: 'complete',
    warnings: [], diagnostics: {pagesVisited: 1, pagesPending: 0, expectedCount: 0, filters: 'none'},
    account: {alias}, records: []};
}
