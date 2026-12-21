# Epic Games Store

**Status: experimental, agent-driven, unverified against a live account.** The fixtures and validators are tested with synthetic data; the page layout, pagination and fields below come from Epic's public help pages and must be confirmed on the user's own signed-in session. Report each as verified, untested, needs permission, unavailable or failed. Follow the general procedure in [stores](stores.md).

Shared rules (read-only collection, capability probes, the recovery procedure) are in [acquisition](acquisition.md); ownership and evidence semantics in [stores](stores.md). Steam material does not apply here.

## Sources

| Source | Page | What it is |
| --- | --- | --- |
| `transactions` | [Transaction History](https://www.epicgames.com/account/transactions) | Acquisition receipts. Epic [does not show the Library on its website](https://www.epicgames.com/help/epic-games-store-c-32735058/tutorials-c-31292734/can-i-view-my-epic-games-library-on-the-epic-games-website-a19747728), but [weekly free claims generate receipts](https://www.epicgames.com/help/c-41804731/c-35761596/a14263843), so purchases and free claims can be reconstructed from the history. This is evidence of acquisition, not authoritative current entitlements or a complete Library; an absent row proves nothing. |
| `wishlist` | [Wishlist](https://store.epicgames.com/en-US/wishlist) ([documentation](https://www.epicgames.com/help/c-41804731/a20128508)) | Current wishlist membership. Verify the account, pagination and any filter or sort. |

## Transactions: what to record

Open every page of the history (use the page's own paging or "show more"; note any date or type filter and whether it was cleared). One record per line item:

`{orderId, productId?, title, date, kind, status, acquisition, evidenceText?}`

- `kind`: `game`, `dlc`, `consumable`, `gift`, `redemption`, `subscription`, `other`, `unknown`. Add-ons, in-game currency and subscriptions are not games.
- `status`: `completed`, `refunded`, `cancelled`, `unknown`. A refunded row is not ownership.
- `acquisition`: `purchase`, `free-claim` (a zero-cost receipt such as a weekly giveaway), `code-redemption`, `gift-received`, `gift-sent`, `gift-unknown` (direction not shown), `subscription`, `unknown`. Use `unknown` or `gift-unknown` rather than guessing; only a received gift is the user's own.
- `date` is `YYYY-MM-DD` or `null`; `evidenceText` is a short excerpt (at most 200 characters) that supports the classification. Never include payment method digits, e-mail or address.
- Put in `diagnostics.dateRangeObserved` the earliest and latest dates you saw; a history that begins mid-way is `partial`.
- Complete means every page was visited with no filter and the page's own stated count equals the unique records; without a stated count, declare `partial`. Otherwise declare `partial`, and say in `warnings` what is missing (for example a date filter you could not clear).

## Wishlist: what to record

`{title, offerId?, slug?, pageStatus?, evidenceText?}`. `pageStatus` is a short label exactly as shown (for example a price tag or "Coming soon"); do not interpret it. A wishlist marks interest only.

## Fallbacks

A user-supplied export or pasted rows from their own account pages is valid; use `method: "user-export"` and honest coverage. [Legendary](https://github.com/legendary-gl/legendary) can list a Library but is unofficial: do not require it, do not claim it is supported, and use it only if the user authorizes it and you can validate it; sign-in stays manual. Launcher UI automation is not part of this milestone.
