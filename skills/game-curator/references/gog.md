# GOG

**Status: experimental.** The rendered library pagination and empty wishlist state were verified on one signed-in Codex Chrome account. Populated wishlists, hidden-item handling, and product kind remain unverified; report each as verified, untested, needs permission, unavailable or failed. Follow the general procedure in [stores](stores.md). GOG GALAXY is not required, and unofficial endpoints are not a baseline.

Shared rules (read-only collection, capability probes, the recovery procedure) are in [acquisition](acquisition.md); ownership and evidence semantics in [stores](stores.md). Steam material does not apply here.

## Sources

| Source | Page | What it is |
| --- | --- | --- |
| `library` | [My Collection / Library](https://www.gog.com/account) ([documentation](https://support.gog.com/hc/en-us/articles/213148105-How-do-I-download-my-purchased-items)) | The user's collection listing on the web. |
| `wishlist` | [Wishlist](https://www.gog.com/account/wishlist) ([documentation](https://www.gog.com/en/news/add_games_on_wishlist_and_never_miss_a_discount)) | Current wishlist membership. |
| `orders` | [Order History](https://www.gog.com/account/settings/orders) ([documentation](https://support.gog.com/hc/en-us/articles/212184469-Where-I-can-check-my-previous-orders)) | Supplemental acquisition history (refunds, free claims, gifts). **Optional, not a normal import or refresh source:** as with Steam, prefer Library and Wishlist for ownership-aware curation (GOG's library is readable directly; Epic needs its transaction history only because its Library is not on the website). Collect orders only when the user's task or a concrete evidence gap calls for acquisition or refund history, with separate collection authorization; never routinely request or refresh them, and a partial or missing orders capture is fine. |

Community-documented internal endpoints (for example `/account/getFilteredProducts`, `/account/wishlist/search`, `/user/data/games`, `/user/wishlist.json`; see the [community documentation](https://gogapidocs.readthedocs.io/en/latest/listing.html)) are not an official contract. Use them only where the user authorized it and this runtime supports page-side access, and never as a baseline dependency. Prefer reading the rendered pages.

## Library: what to record

In Codex Chrome, the [experimental rendered collectors](codex.md#epic-and-gog-rendered-pages) can paginate the English library and recognize the explicit empty wishlist state. A populated wishlist still uses the agent-driven procedure below.

`{productId, title, kind, hidden, evidenceText?}` per entry. `productId` is the numeric id the page shows (omit it, or `null`, for a pasted list that has none); `kind` is `game`, `dlc`, `pack`, `other` (soundtracks, extras) or `unknown`; `hidden` is `true`, `false` or `null` when the page does not say. Check filters and the hidden/visible toggle explicitly. Diagnostics must say whether hidden entries were included (`hiddenIncluded` true, false or unknown): the saver accepts a GOG library as `complete` only with hidden entries included, no filter, all pages visited and the page's own stated count matching the unique records; otherwise declare `partial`.

## Wishlist and orders

Wishlist: `{productId?, title, pageStatus?, evidenceText?}`; `pageStatus` is a short label as shown (such as a discount), uninterpreted. Orders: the same record shape as Epic transactions plus `productId`, with refunded, cancelled and gifted rows kept distinct. A refunded order is not ownership.

## Fallbacks

A user-supplied list, a copy of their own account pages, or a conversation is valid (`method: "user-export"`, honest coverage). GOG GALAXY and Playnite integration are out of scope.
