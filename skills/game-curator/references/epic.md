# Epic Games Store

**Status: experimental.** The Purchases request and wishlist were dogfooded on one signed-in Claude in Chrome account. Rendered Purchases and wishlist collection and saving were also verified in Codex Chrome. The fixtures and validators are tested with synthetic data. Report each page, tab and field as verified, untested, needs permission, unavailable or failed; Follow the general procedure in [stores](stores.md).

Shared rules (read-only collection, capability probes, the recovery procedure) are in [acquisition](acquisition.md); ownership and evidence semantics in [stores](stores.md). Steam material does not apply here.

## Sources

| Source | Page | What it is |
| --- | --- | --- |
| `transactions` | [Transaction History](https://www.epicgames.com/account/transactions) | Acquisition receipts. Epic [does not show the Library on its website](https://www.epicgames.com/help/epic-games-store-c-32735058/tutorials-c-31292734/can-i-view-my-epic-games-library-on-the-epic-games-website-a19747728), but [weekly free claims generate receipts](https://www.epicgames.com/help/c-41804731/c-35761596/a14263843), so purchases and free claims can be reconstructed from the history. This is evidence of acquisition, not authoritative current entitlements or a complete Library; an absent row proves nothing. |
| `wishlist` | [Wishlist](https://store.epicgames.com/en-US/wishlist) ([documentation](https://www.epicgames.com/help/c-41804731/a20128508)) | Current wishlist membership. Verify the account, pagination and any filter or sort. |

## Transactions: reading the history

Transaction History has several tabs: Purchases, In-island transactions, Gifts, Subscriptions, Account balance, Code redemptions and V-Bucks Card redemptions. Purchases is a paged table (10 rows a page, no total count) at `https://accounts.epicgames.com/account/transactions/purchases`. Its rows give a title, date and status; a row expands (only a real click expands it, not a scripted one) to show the order ID and prices; an order with several items shows as "Title and N more" until expanded. The list states no item kind. **The Code redemptions tab displays the redemption code itself: never record or repeat it.** The Gifts and Subscriptions tabs were empty on the dogfooded account, so gift classification is untested.

**Page-request workflow for Claude in Chrome and other hosts with verified page-side request support.** The Purchases table loads each page from an undocumented same-origin request (`/account/v2/payment/ajaxGetOrderHistory`, paged by `nextPageToken`, 10 orders a request whatever `count` says). It returns the order ID, per-item offer ID and title, an order type (`PURCHASE` or `REFUND`), and promotion and total fields, and ends with an explicit `null` token. It is read-only and sent as the page itself sends it, but it can change without notice and is not an official API: ask the user first for the page-side access and, separately, for the download and the cache write; do not call it from any other site, read cookies or credentials, or work around a denied permission or a rate limit. If it fails or its shape differs, fall back to paging the table (and report the change).

[`scripts/claude-code/epic-orders-page.js`](../scripts/claude-code/epic-orders-page.js) reads it as shipped; only the options literal on its last line changes: `alias`, `deliver`, `callBudgetMs`, `fresh`, `release`.

- **Before any request** it checks that the tab is on `accounts.epicgames.com/account/transactions` and that `alias` (confirmed with the user) is valid: 1-64 ASCII letters, digits, `-` or `_`, the same vocabulary the saver accepts (no spaces or dots). The alias is pinned for the run: a different alias is refused, on a resume or on a re-delivery of collected data, until the run is released or restarted with `fresh` after the user confirms the account. This is a confirmed alias, never a verified binding; a redirect (signed out or switched account) stops the run.
- **Each response is reduced at once** to minimal records (order ID, offer ID as `productId`, title, date, fixed-vocabulary status and acquisition, short evidence text). Raw orders, prices, recipients and payment fields are never kept in the tab or written to the file.
- **Classification uses positive evidence only.** `kind` is always `unknown` (the list states none and titles are not evidence, so corroborate the game and edition before treating a receipt as base-game evidence. For current Library access, the user can check the Epic Games Launcher). `PURCHASE` is `completed` and `REFUND` is `refunded`; any other order type is `unknown`. A zero total with a promotion is `free-claim`; a single-item order with a positive total is `purchase`; a multi-item order with a positive total is `unknown` (the price is order-level and not allocated to items); an item listing a gift recipient is `gift-unknown` and the recipient is not kept.
- **Fail closed.** The end marker must be an explicit `null`; a missing, empty or wrong-typed token, a rejected request or processing error, an HTTP error, a redirect, a repeated token, a duplicate order ID or the 400-page cap is terminal: the collected data is dropped, only a marker stays, and the run is not resumed into a result. Only `fresh`, after the user agrees, restarts. Only an unfinished time budget (`inProgress`) is resumable. One collection per run: a call made while another is still waiting returns `inProgress` with `busy: true` and does nothing, so wait and call again. A call whose run was released, replaced or retired while it waited returns `cancelled` and fetches and downloads nothing. An order with missing or empty items or a malformed field is skipped, counted and named in `warnings`, never treated as having zero items. An empty history is not saved.
- **The result is always `partial`.** It covers the Purchases list only: the Gifts, Subscriptions, In-island and Code redemptions tabs are not read, so a fully exhausted receipt list is still not a complete history and never a complete Library. `diagnostics.listExhausted: true` records only that the paged list ended by its marker; it does not grant `complete`.
- **Transfer and release.** Claude in Chrome cannot hand a result this large to disk inline ([truncation](claude-code.md#chrome)): with the user's approval use `deliver: 'download'` (file `gc-epic-transactions-<time>.json`, about 130 KB for 500 orders, created in the page with no network request), identify the file by its byte count as described there, then run the saver with `--expect-count` equal to the summary's `records`. Once complete, the tab holds only the serialized minimized envelope, with its `capturedAt` fixed: `deliver: 'download'` again within ten minutes of completion re-issues the same capture (revoking the previous object URL) without extending that window. An unfinished run expires ten minutes after its last call. Expiry is terminal like a failure, so nothing is collected again without `fresh`. **Call `release` after a successful handoff, and also when abandoning or giving up on a run**, then close your tab.

This script was dogfooded in Claude in Chrome on one account. Codex Chrome uses the rendered fallback below. Its DOM evaluator did not supply page-side requests.

## Codex rendered Purchases

Open the verified signed-in English Purchases page from the start. Confirm the local account alias and obtain separate read and cache authorization. Import `collectTransactions(tab, {alias})` from `scripts/browser/epic-transactions.mjs` in the browser REPL, then use the [same-REPL private staging procedure](codex.md#epic-and-gog-rendered-pages). The collector reads the rendered table and its row-associated order identifier. It advances with the visible pagination controls. It deduplicates repeated orders and stops on conflicts, a repeated page, an interrupted navigation, or its page limit. It retains usable pages already read and reports the limitation.

One live Chrome run reached the disabled Next control at the end of 49 pages. It saved 488 named items, one per observed order. Receipt expansion repeated the multi-item summary on the probed order. The table indicated 54 additional items without exposing their names, so they were omitted. Pagination can finish while line-item coverage remains partial.

- Explicit Purchased and Refunded labels determine status. A single-item Purchased row with a visible nonzero USD price is `purchase`. A displayed zero price is retained only as a fixed evidence description because the table cannot establish a promotional claim.
- An explicit gift label is `gift-unknown`. Offer ID and product kind remain unknown. The collector reads the Purchases tab and ignores payment details, recipient data, and the separate Gifts and Code redemptions tabs.
- Treat a rendered record as qualified receipt evidence. The saver preserves an incumbent collected through another method. It also preserves a rendered incumbent when the refresh loses paging coverage through interruption, omits a cached order, or loses a previously known receipt field. An explicit updated refund can replace the older state. If it refuses replacement, keep the incumbent and use the new evidence in the conversation.


## Transactions: what to record

Open every page of the history (use the page's own paging or "show more"; note any date or type filter and whether it was cleared). One record per line item:

`{orderId, productId?, title, date, kind, status, acquisition, evidenceText?}`

- `kind`: `game`, `dlc`, `consumable`, `gift`, `redemption`, `subscription`, `other`, `unknown`. Add-ons, in-game currency and subscriptions are not games.
- `status`: `completed`, `refunded`, `cancelled`, `unknown`. A refunded row is not ownership.
- `acquisition`: `purchase`, `free-claim` (a zero-cost receipt such as a weekly giveaway), `code-redemption`, `gift-received`, `gift-sent`, `gift-unknown` (direction not shown), `subscription`, `unknown`. Use `unknown` or `gift-unknown` rather than guessing; only a received gift is the user's own.
- `date` is `YYYY-MM-DD` or `null`; `evidenceText` is a short excerpt (at most 200 characters) that supports the classification. Never include payment method digits, e-mail or address.
- Put in `diagnostics.dateRangeObserved` the earliest and latest dates you saw; a history that begins mid-way is `partial`.
- Complete means every page was visited with no filter and the page's own stated count equals the unique records. Epic's Purchases shows no count, so an Epic transactions capture is `partial`; an exhausted list (`diagnostics.listExhausted: true`) is a Purchases-list diagnostic, not a completeness claim. Otherwise declare `partial`, and say in `warnings` what is missing (for example a date filter you could not clear).

## Wishlist: what to record

In Codex Chrome, use the [experimental rendered wishlist collector](codex.md#epic-and-gog-rendered-pages) on the verified English wishlist. It reports partial coverage.

`{title, offerId?, slug?, pageStatus?, evidenceText?}`. `pageStatus` is a short label exactly as shown (for example a price tag or "Coming soon"); do not interpret it. A wishlist marks interest only.

## Fallbacks

A user-supplied export or pasted rows from their own account pages is valid; use `method: "user-export"` and honest coverage. [Legendary](https://github.com/legendary-gl/legendary) can list a Library but is unofficial: do not require it, do not claim it is supported, and use it only if the user authorizes it and you can validate it; sign-in stays manual. Launcher UI automation is not part of this milestone.
