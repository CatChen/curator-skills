// Synthetic Epic Games Store and GOG captures. Every title, id and alias is invented; none is a real account, order or library.
const T = '2026-03-10T12:00:00Z';
export const base = (store, source, records, extra = {}) => ({
  format: 'game-curator-store-export', version: 1, store, source, capturedAt: T, method: 'browser-dom-agent', coverage: 'complete', warnings: [],
  diagnostics: {pagesVisited: 2, pagesPending: 0, filters: 'none', expectedCount: records.length}, account: {alias: 'fixture-a'}, records, ...extra,
});
const tx = (o) => ({orderId: 'ORD-1', title: 'Lantern Archive', date: '2026-01-05', kind: 'game', status: 'completed', acquisition: 'purchase', ...o});

// Epic: a free weekly claim, a purchase, a refunded purchase, DLC, a consumable and a gift; one title also owned on GOG.
export const epicTransactions = (extra = {}) => base('epic', 'transactions', [
  tx({orderId: 'ORD-1', title: 'Lantern Archive', acquisition: 'free-claim', evidenceText: 'Free'}),
  tx({orderId: 'ORD-2', title: 'Moss Garden', date: '2026-01-12'}),
  tx({orderId: 'ORD-3', title: 'Brass Tide', date: '2026-01-20', status: 'refunded'}),
  tx({orderId: 'ORD-4', title: 'Moss Garden: Night Pack', date: '2026-02-01', kind: 'dlc'}),
  tx({orderId: 'ORD-5', title: '500 Gems', date: '2026-02-02', kind: 'consumable'}),
  tx({orderId: 'ORD-6', title: 'Quiet Orbit', date: '2026-02-03', kind: 'game', acquisition: 'gift-received'}),
  tx({orderId: 'ORD-7', title: 'Glass Harbor Definitive Edition', date: '2026-02-10'}),
], extra);
export const epicWishlist = (extra = {}) => base('epic', 'wishlist', [
  {title: 'Salt Meridian', offerId: 'offer-100', slug: 'salt-meridian', pageStatus: 'Coming soon'},
  {title: 'Cinder Postal', offerId: 'offer-101', slug: 'cinder-postal'},
], extra);
export const gogLibrary = (extra = {}) => base('gog', 'library', [
  {productId: '1000000001', title: 'Cinder Postal', kind: 'game', hidden: false},
  {productId: '1000000002', title: 'Glass Harbor', kind: 'game', hidden: false},
  {productId: '1000000003', title: 'Glass Harbor Soundtrack', kind: 'other', hidden: false},
  {productId: '1000000004', title: 'Old Signal', kind: 'game', hidden: true},
  {productId: '1000000005', title: 'Lantern Archive', kind: 'game', hidden: false, evidenceText: 'DRM-free'},
], {diagnostics: {pagesVisited: 3, pagesPending: 0, filters: 'none', hiddenIncluded: true, expectedCount: 5}, ...extra});
export const gogWishlist = (extra = {}) => base('gog', 'wishlist', [
  {productId: '1000000010', title: 'Moss Garden', pageStatus: '-20%'},
  {productId: null, title: 'Unlisted Wish'},
], extra);
export const gogOrders = (extra = {}) => base('gog', 'orders', [
  tx({orderId: 'G-1', productId: '1000000001', title: 'Cinder Postal', date: '2026-02-20'}),
], extra);

// Steam-shaped snapshots as the existing saver writes them (only the fields the reader uses).
export const steamLibrary = records => ({format: 'game-curator-steam-export', version: 1, source: 'library', capturedAt: T, method: 'browser-dom', coverage: 'complete', warnings: [], diagnostics: {}, account: 'fixture-steam', records: records.map(r => ({pageText: r.name ?? 'row', ...r}))});
export const clone = o => JSON.parse(JSON.stringify(o));
