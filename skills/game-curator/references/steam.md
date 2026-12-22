# Steam: collection, saving and account identity

Steam-specific reference. Read it for Steam data requests, Steam cache use and Steam account binding. Rules shared by every store (read-only collection, capability inspection, the recovery procedure) are in [acquisition](acquisition.md); ownership and evidence semantics across stores are in [stores](stores.md). Epic and GOG have their own references ([epic](epic.md), [gog](gog.md)) and do not use the Steam collectors, identity binding or cache; nothing here applies to them.

## 1. Collect

1. **Reuse first.** Use a suitable authorized capture (freshness in `SKILL.md`). Collect only the sources that matter and are stale, missing or insufficient. A user-provided export or conversation is a valid source.
2. **Inspect capabilities** as in [acquisition](acquisition.md#1-choose-a-path), opening the Steam page only if authorized.
3. **Pick the collector for the runtime in use** and verify its prerequisites:
   - Claude Code built-in browser (`mcp__Claude_Browser__*`) or Claude in Chrome (`mcp__claude-in-chrome__*`): [claude-code](claude-code.md).
   - Codex runtime that supplies a `tab` with `playwright.evaluate`: [codex](codex.md).
   - Otherwise: a temporary script using only supported capabilities, direct DOM or page reads, public pages, or a user export. Keep the same record contract and validate the result.
4. A failing collector is an adapter failure, not proof the browser is unavailable: use the [recovery procedure](acquisition.md#2-recovery). Coverage stays `partial` unless the collector proves otherwise; a matching count is evidence, not proof.

| Source | Page | Notes |
| --- | --- | --- |
| Library | Steam Community all-games page | membership plus labeled playtime, last played, achievements; English labels only; missing is `null`, never 0 |
| Wishlist | Steam Store wishlist | rank is a displayed position; verify account, filters and coverage |
| Reviews | Community `/recommended` | paginated; public views omit private reviews; names only via verified same-account library enrichment |
| Replay | annual Replay reports | per-year; semantic text and AppIDs; image-asset AppIDs are possible references, not proof of play; percentages are not hours |

Each capture is `format: game-curator-steam-export` version 1 with `source`, `capturedAt`, `method`, `coverage`, `warnings`, `diagnostics`, `records`. Check source, account, AppIDs, missing fields and warnings. There is no multi-capture merge or historical importer. A historical wishlist is not current membership. Library v2 `hours` from older exports are unreliable. Combine captures only for the same confirmed account.

## 2. Reading a cached capture

Read the relevant canonical source file (Replay: one file per year) and check its account, capture date, scope, warnings and diagnostics before use. If a binding exists, compare `diagnostics.attestations.identity.generation` with the current binding generation: a different generation is not current-account evidence even if aliases match; a missing generation is unverified, not a match. Reject known foreign or conflicting accounts; treat missing identity or scope as uncertain. Never merge accounts or treat an incomplete capture as current membership. Needs `steamCache: true` ([persistence](../SKILL.md#persistence)).

## 3. Saving a capture

Needs `steamCache: true` in the Curator Home settings (the saver checks again and fails closed); a current instruction can revoke or decline it, never grant beyond it. Keep the complete result in memory (or a private staging file) until the write is verified; never pass whole captures through model context.

**Unbound alias (the one policy; collector references link here).** Reuse a local alias without asking again only if the user themself gave or approved it, in this conversation or in their own recorded profile or feedback, and nothing suggests the account changed (same signed-in session, no signed-out or identity-changed signal, no mention of switching). An `account` field in a cache is not proof of that: it may be legacy or attested by the caller. Offer it back as a candidate in one question instead. Reuse implies no identity verification, so call it a local alias the user confirmed, never verified identity, and never use it where a verified match or ownership is required. Ask for the first alias, and ask again if the account may have changed. Known conflicts are still rejected and a bound account follows [Account identity](#4-account-identity). Run `node scripts/claude-code/save-capture.mjs <file> --account <confirmed-alias> --dry-run`, inspect `curatorHome` and `destination`, then repeat without `--dry-run`. Use `--provenance hook-capture` only for a hook-staged file. The same policy applies to either runtime: a successful full snapshot replaces the canonical source file, with no merging or field comparisons. Clearly failed or incomplete collections and known account conflicts are rejected without changing the cache. Missing legacy coverage or transfer evidence alone does not block replacement. The saver checks consent and account binding again before an atomic write and verifies the result by reading it back. Preserve an unsaved partial result privately if useful, and report it; the saver does not manage partial snapshots or backups. `--dest` and `--settings` must belong to the selected Curator Home. Read existing v1 files with their recorded identity and coverage caveats; do not migrate or delete them.

## 4. Account identity

Game Curator is single-user: at most one Steam account is bound. Browser sign-in, observed identity, approved binding, page ownership, cache consent, scope/completeness, and host permissions are separate facts; approving one never approves another. Identity is read narrowly (`logged_in`, `steamid`, `accountid` by name, on the two Steam origins) and returned only as a salted fingerprint; a display name or vanity URL is never identity.

- **Bound:** `node scripts/bind-account.mjs status --settings <settings>` prints the alias and the binding's salt. Pass `identity: {salt: '<salt>'}` on the first collector call (the Codex form is in [codex](codex.md)); the collector checks identity at the start, at every navigation and at the end, and stops with `identity-changed` if it changes. The saver derives the verdict itself; with a verified match and observed ownership you need no `--account` and no question. Codex Library has no owner-control evidence: if the identity matches with stable continuity and no known foreign page, ask the user to confirm ownership and pass `--account <bound-alias>`. This confirmation is recorded separately from observed ownership and cannot be used for verified review-name enrichment.
- **Not bound or not observable:** follow the unbound alias policy in [Saving a capture](#3-saving-a-capture); otherwise ask which account this is and for a local alias. Pass `--account <alias>` (recorded as manual confirmation, never as a match), and use `--access-scope signed-in` only if the page showed owner-only controls.

| Verdict | Effect |
| --- | --- |
| match, ownership verified | proceed; normal completeness rules still apply |
| match, ownership unverified | for Codex Library with unavailable owner evidence and no known conflict, request explicit page ownership confirmation and pass the bound alias; otherwise do not save |
| mismatch (different account signed in) | write nothing to the verified cache; the user can switch accounts or explicitly change the binding |
| ambiguous (unusable or contradictory markers, identity changed during the run, partial observation) | do not save; stop and report; a manual alias cannot override it |
| signed-out | do not save; the user signs in; a manual alias cannot override it |
| unobserved, unbound | manual flow above; no match claimed |

A capture is current evidence only under the binding generation it was verified under; alias equality never proves the same binding. Never attribute an older capture without an account to the bound account, and never merge unknown or different accounts.

**Binding** (never from what a browser shows; only on the user's explicit instruction): run `scripts/claude-code/steam-identity-page.js` with `({candidate: true})` signed in as that account (Codex: `collectIdentity(tab, {candidate: true})`); propose an alias and ask approval; then `node scripts/bind-account.mjs bind --settings <real settings.json> --probe <result> --alias <alias>` prints a plan with digests and writes nothing; after the user's yes repeat with `--apply --expect-settings <sha> --expect-candidate <sha>`. `change` and `revoke` work the same way; each bind or change makes a new generation. After a change, ask whether the existing profile and feedback may be reused for the new account; nothing is deleted or reassigned. Binding applies only to an existing valid settings file and does not authorize any cache, profile or feedback.
