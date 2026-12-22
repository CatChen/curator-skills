// Codex browser collector for the rendered Epic wishlist.
export function snapshotWishlist() {
  if (location.origin !== 'https://store.epicgames.com' ||
      !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?wishlist\/?$/i.test(location.pathname) ||
      ![...document.querySelectorAll('main h1')].some(h => h.innerText.trim() === 'My Wishlist')) {
    throw new Error('Open the verified Epic Games Store wishlist in English');
  }

  const products = new Map();
  for (const link of document.querySelectorAll('main [data-testid="section-wrapper-content"] li a[href]')) {
    const href = link.getAttribute('href');
    const match = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?p\/([a-z0-9][a-z0-9-]*)(?:[?#].*)?$/i.exec(href);
    if (!match) continue;
    const slug = match[1];
    const title = link.innerText.trim();
    if (!products.has(slug) || title) products.set(slug, title);
  }
  return [...products].map(([slug, title]) => ({slug, title}));
}

export async function collectWishlist(tab, {alias} = {}) {
  if (typeof alias !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(alias)) throw new Error('A confirmed Epic account alias is required');
  const rows = await tab.playwright.evaluate(snapshotWishlist);
  const records = rows.filter(row => row.title);
  if (!records.length) throw new Error('No named Epic wishlist products were rendered');

  const warnings = ['Only rendered products with named store links were captured. The page total and any additional pages were unverified.'];
  if (records.length !== rows.length) warnings.push('Some product links lacked a visible title and were omitted.');
  return {format: 'game-curator-store-export', version: 1, store: 'epic', source: 'wishlist',
    capturedAt: new Date().toISOString(), method: 'browser-dom-agent', coverage: 'partial',
    warnings, diagnostics: {pagesVisited: 1, filters: 'unknown'}, account: {alias}, records};
}
