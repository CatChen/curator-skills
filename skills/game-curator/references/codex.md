# Codex runtime collectors

Use when the host's JavaScript runtime supplies a `tab` object with `playwright.evaluate` (and `goto` for Reviews and Replay, `scroll` or a body `PageDown` locator for Wishlist and Library). In Claude Code use [claude-code](claude-code.md) instead. Recovery, saving policy and identity are in [steam](steam.md).

The collectors are experimental browser-runtime modules in `scripts/browser/steam.mjs`: `collectWishlist(tab)`, `collectLibrary(tab)`, `collectReviews(tab)`, `collectReplay(tab)` and `collectIdentity(tab, {salt})`. They read the page DOM only and use supported navigation and scrolling; no Python, extension, API key or console paste is needed. Create or select a tab in the user's chosen browser, navigate to the source page, and verify the account and page first: browser access does not prove authentication. `skillPath` is the absolute path of the loaded `SKILL.md`; resolve scripts relative to it.

```js
const { pathToFileURL } = await import('node:url');
const moduleUrl = new URL('./scripts/browser/steam.mjs', pathToFileURL(skillPath));
const { collectWishlist } = await import(moduleUrl.href);
const result = await collectWishlist(tab);
nodeRepl.write({diagnostics: result.diagnostics, warnings: result.warnings});
```

- Results report `coverage: partial` even when counts match. Read `warnings` and `diagnostics` (`missingRanks`, `unsettledYears` and so on). An interrupted run returns what it captured with a warning.
- With a binding, pass `{identity: {salt}}` to a collector; `collectIdentity(tab, {candidate: true})` produces a first-binding probe. If page evaluation is absent or refused the result is `{available: false}`: identity is unobserved, so use the manual flow in acquisition.
- Keep the complete `result` in the host runtime until an authorized save is verified. After the user's cache consent, probe a synthetic object write to a trusted, host-permitted private path, then write the exact result to an exclusive private staging file (`flag: 'wx'`, mode 0600) and run `node scripts/claude-code/save-capture.mjs <staging> --account <confirmed-alias> --access-scope unknown --dry-run`, check the target, then run it without `--dry-run`. When unbound, follow the unbound alias policy in [Steam saving](steam.md#3-saving-a-capture) before passing `--account`. With a binding, omit `--account` if ownership is observed; for Codex Library, owner controls are unavailable, so ask the user to confirm that this is their library and pass the bound alias. This confirmation cannot override a known conflict. Such a manually confirmed library cannot supply verified review names. The saver applies the same successful-snapshot replacement policy as for Claude Code. Remove staging only after verified persistence or abandonment. Never pass a whole capture through model context.
- If the host has no compatible runtime, use supported DOM inspection, an export or conversation, and say what is missing.


## Epic and GOG rendered pages

On a verified signed-in English page, the Chrome browser REPL can import these modules and retain the returned envelope in the same host that writes the private staging file. Select the browser and tab through the documented browser API. Confirm the account alias with the user and obtain separate read and cache consent.

| Module | Function | Evidence |
| --- | --- | --- |
| `scripts/browser/epic-transactions.mjs` | `collectTransactions(tab, {alias})` | Epic Purchases summary rows from page one through the disabled Next control. Records contain each order's named item. Additional unnamed items are counted and omitted. |
| `scripts/browser/epic.mjs` | `collectWishlist(tab, {alias})` | Named links rendered in the wishlist section. Coverage is partial because the total and additional pages are unverified. |
| `scripts/browser/gog.mjs` | `collectLibrary(tab, {alias})` | Pages of the game collection, starting on page one. Coverage is partial because filters, hidden entries, and product kind are unverified. A paging interruption returns the pages already collected. |
| `scripts/browser/gog.mjs` | `collectEmptyWishlist(tab, {alias})` | A visible, signed-in, unfiltered empty state with no product rows, loading state, or competing wishlist view. For a populated wishlist, follow the rendered-page instructions in [GOG](gog.md#wishlist-and-orders). |

Import the chosen module in the browser REPL, using the path relative to the loaded skill as above. Keep the envelope in that REPL and return only counts and diagnostics. Probe read-only browser evaluation and a synthetic mode-0600 staging write in that same browser REPL after the user authorizes the corresponding cache. Verify the probe in a permitted private directory, then write the capture there with `flag: 'wx'` and `mode: 0o600`. Run `node scripts/save-store-capture.mjs --input <staging> --expect-count <observed-count> --dry-run`, check the destination, then apply and verify read-back. For a title-only GOG library refresh, the saver refuses to discard richer fields from an existing capture. Keep the incumbent and use the new observations in the conversation when that happens. Follow the [shared store rules](stores.md#collecting-validating-and-saving-epic-and-gog-agent-driven).

The read-only Codex page evaluator tested in Chrome did not supply `fetch`. Use the rendered Epic Purchases collector with a separate collection authorization. Its result is always partial, and the saver refuses to displace a different same-account Epic transaction snapshot or replace a rendered capture when an interruption reduces paging coverage, a cached order is missing, or known receipt fields become unknown. An explicit updated refund can replace an earlier state. See [Epic Purchases](epic.md#codex-rendered-purchases) for field semantics.
