# Epic Games Store

**Status: experimental. Dogfooded once, read-only, on one signed-in account (Transaction History Purchases and the wishlist); everything else below is untested.** The fixtures and validators are tested with synthetic data. Report each page, tab and field as verified, untested, needs permission, unavailable or failed; Follow the general procedure in [stores](stores.md).

Shared rules (read-only collection, capability probes, the recovery procedure) are in [acquisition](acquisition.md); ownership and evidence semantics in [stores](stores.md). Steam material does not apply here.

## Sources

| Source | Page | What it is |
| --- | --- | --- |
| `transactions` | [Transaction History](https://www.epicgames.com/account/transactions) | Acquisition receipts. Epic [does not show the Library on its website](https://www.epicgames.com/help/epic-games-store-c-32735058/tutorials-c-31292734/can-i-view-my-epic-games-library-on-the-epic-games-website-a19747728), but [weekly free claims generate receipts](https://www.epicgames.com/help/c-41804731/c-35761596/a14263843), so purchases and free claims can be reconstructed from the history. This is evidence of acquisition, not authoritative current entitlements or a complete Library; an absent row proves nothing. |
| `wishlist` | [Wishlist](https://store.epicgames.com/en-US/wishlist) ([documentation](https://www.epicgames.com/help/c-41804731/a20128508)) | Current wishlist membership. Verify the account, pagination and any filter or sort. |

## Transactions: reading the history

Transaction History has several tabs: Purchases, In-island transactions, Gifts, Subscriptions, Account balance, Code redemptions and V-Bucks Card redemptions. Purchases is a paged table (10 rows a page, no total count) at `https://accounts.epicgames.com/account/transactions/purchases`. Its rows give a title, date and status; a row expands (only a real click expands it, not a scripted one) to show the order ID and prices; an order with several items shows as "Title and N more" until expanded. The list states no item kind. **The Code redemptions tab displays the redemption code itself: never record or repeat it.** The Gifts and Subscriptions tabs were empty on the dogfooded account, so gift classification is untested.

**Preferred: the page's own order-history request.** The Purchases table loads each page from an undocumented same-origin request (`/account/v2/payment/ajaxGetOrderHistory`, paged by `nextPageToken`, 10 orders a request whatever `count` says). It returns `orderId`, per-item `offerId` and title, an `orderType` (`PURCHASE` or `REFUND`), promotions and totals, and ends with a null token. It is read-only and sent as the page itself would send it, but it can change without notice, so use it only with the user's agreement and fall back to paging the table if it fails or its shape differs (report the change). [`scripts/claude-code/epic-orders-page.js`](../scripts/claude-code/epic-orders-page.js) reads it as shipped (the options literal on its last line is the only edit: `alias`, `tabsChecked`, `deliver`) and builds the envelope in the tab, one record per item with `productId` = `offerId`: 488 orders (542 items) took about 15 s. Claude in Chrome cannot hand a result this large to disk inline ([truncation](claude-code.md#chrome)), so use `deliver: 'download'` with the user's approval as described there (the file is `gc-epic-transactions-<time>.json`); then run the saver. Epic claims arrive as `PURCHASE` orders with a zero total and a promotion (`free-claim`); `REFUND` orders are `refunded` with `acquisition: unknown`; a zero total with no promotion is `unknown`. The script judges kind from the title only (bundle/pack/DLC-like words are `unknown`), says so in `warnings`, and sets `tabsChecked` coverage only on your attestation.

## Transactions: what to record

Open every page of the history (use the page's own paging or "show more"; note any date or type filter and whether it was cleared). One record per line item:

`{orderId, productId?, title, date, kind, status, acquisition, evidenceText?}`

- `kind`: `game`, `dlc`, `consumable`, `gift`, `redemption`, `subscription`, `other`, `unknown`. Add-ons, in-game currency and subscriptions are not games.
- `status`: `completed`, `refunded`, `cancelled`, `unknown`. A refunded row is not ownership.
- `acquisition`: `purchase`, `free-claim` (a zero-cost receipt such as a weekly giveaway), `code-redemption`, `gift-received`, `gift-sent`, `gift-unknown` (direction not shown), `subscription`, `unknown`. Use `unknown` or `gift-unknown` rather than guessing; only a received gift is the user's own.
- `date` is `YYYY-MM-DD` or `null`; `evidenceText` is a short excerpt (at most 200 characters) that supports the classification. Never include payment method digits, e-mail or address.
- Put in `diagnostics.dateRangeObserved` the earliest and latest dates you saw; a history that begins mid-way is `partial`.
- Complete means every page was visited with no filter and the page's own stated count equals the unique records. Epic's Purchases shows no count, so there are two routes: the page's own request ending with its explicit end marker (a null `nextPageToken`) attested as `diagnostics.listExhausted: true` (accepted for Epic transactions only), and then only after the Gifts, Subscriptions and Code redemptions tabs were read or seen empty, because `complete` covers the list that was paged and nothing else; or, reading the table, `partial`. Without either, declare `partial`. Otherwise declare `partial`, and say in `warnings` what is missing (for example a date filter you could not clear).

## Wishlist: what to record

`{title, offerId?, slug?, pageStatus?, evidenceText?}`. `pageStatus` is a short label exactly as shown (for example a price tag or "Coming soon"); do not interpret it. A wishlist marks interest only.

## Fallbacks

A user-supplied export or pasted rows from their own account pages is valid; use `method: "user-export"` and honest coverage. [Legendary](https://github.com/legendary-gl/legendary) can list a Library but is unofficial: do not require it, do not claim it is supported, and use it only if the user authorizes it and you can validate it; sign-in stays manual. Launcher UI automation is not part of this milestone.
