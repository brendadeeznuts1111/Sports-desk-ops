# Open issue triage (2026-12-04)

Read from `origin/main` at `e466130a`. Titles, labels, and dates come from `gh issue list`. Four issues were opened and compared with this tree: #17, #227, #297, #393. The rest are classified from the report text, not from a fresh reproduction.

No new issues were filed. The reflect follow-ups are agent-skill edits, or checks this repo already runs (`bun run verify:docs` and `bun test tests/` in CI).

## Act on

The report still matches the tree, or the issue is a current bug with no owner decision in the way.

| Issue                                                               | Why it stays in this bucket                                                                                       |
| :------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------- |
| [#227](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/227) | Sunset date was 2026-06-01. `createSportsdeskCodeModeRunner` is still exported and used.                          |
| [#524](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/524) | `prepack` path breaks outside the monorepo. Labeled bug.                                                          |
| [#525](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/525) | Pack-shape test inherits global `ignoreScripts`. Labeled bug.                                                     |
| [#526](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/526) | `allProfiles` ignored. Labeled bug.                                                                               |
| [#527](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/527) | Locked keychain aborts the Chrome cookie scan. Labeled bug.                                                       |
| [#307](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/307) | `getPending` HTTP 500 with an empty HTML body.                                                                    |
| [#311](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/311) | Out-of-range `Team1RotNum` fails the packed key.                                                                  |
| [#349](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/349) | Cross-ref chunk is not checked against the manifest merkle root.                                                  |
| [#350](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/350) | Network boundary for non-networked CLIs is unenforced.                                                            |
| [#393](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/393) | Still open. PR #394 was closed on 2026-12-04 and did not merge. The `fixed-in-pr` label was wrong and is removed. |

## Decide

Someone has to choose a behavior before a code change is the work.

| Issue                                                               | Decision                                                                       |
| :------------------------------------------------------------------ | :----------------------------------------------------------------------------- |
| [#17](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/17)   | Bearer verdict and financial ledger. The title's decision date was 2026-12-03. |
| [#528](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/528) | Is CIDR acceptance in `classifyIp` intended?                                   |
| [#239](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/239) | DOD6 overlay collapses duplicate customer ids.                                 |
| [#240](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/240) | Carry `customerId` on login-level watchlist and weblog pipelines?              |
| [#254](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/254) | DOT/SVG semantics for 12 `escapeHTML` sites.                                   |
| [#275](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/275) | Should empty-wagers copy depend on provenance?                                 |
| [#304](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/304) | Watchlist identities and `getBetReport` defaults need an allow-list decision.  |

## Waiting on an upstream patch

| Issue                                                               | Wait                                                                  |
| :------------------------------------------------------------------ | :-------------------------------------------------------------------- |
| [#228](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/228) | Drop `qs` / `minimatch` overrides after the upstream patch.           |
| [#313](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/313) | Drop the picomatch audit ignore after GHSA-fc5q-39xc-vjpf is patched. |

## Stale snapshot

[#297](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/297) describes `main` ahead 6 / behind 1 against `77fd73c9` (#296) on 2026-11-16. `origin/main` is now `e466130a` (#627). Re-check the five named files against the owner's dirty tree before treating this as a merge blocker.

## Broad burn-down

These are real inventories, not one patch.

| Issue                                                               | Inventory                                                       |
| :------------------------------------------------------------------ | :-------------------------------------------------------------- |
| [#224](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/224) | Floating-promise and useless-assignment lint backlog.           |
| [#253](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/253) | `node:fs` to `Bun.file` / `Bun.write`, called out as 255 sites. |

## Still open, not re-verified on this pass

| Issue                                                               | Topic                                                                                                           |
| :------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------- |
| [#220](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/220) | Gate ranking claims on ticket, statistical, and coverage evidence.                                              |
| [#242](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/242) | Republish the book-wide rankings artifact before it is read.                                                    |
| [#306](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/306) | Deployed Bun pin and production scanner coverage.                                                               |
| [#308](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/308) | Session expiry should come from the bearer JWT `exp`.                                                           |
| [#310](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/310) | Alert on F402 refresh-journal silence.                                                                          |
| [#347](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/347) | Delete the gitignored Scratch contract copy after the rev-3 merge. The tracked path is not in this tree's docs. |
| [#391](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/391) | Dormant corpus CLV can mix distinct events.                                                                     |
| [#396](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/396) | R2 CAS reads ETag and body in separate requests.                                                                |
| [#397](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/397) | Presigned manifest PUTs leave `If-Match` / body unsigned.                                                       |
| [#398](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/398) | Content-addressed R2 writes use `UNSIGNED-PAYLOAD` with no hash read-back.                                      |
| [#399](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/399) | Fetches on non-hot paths have no signal or timeout.                                                             |
| [#400](https://github.com/bw496915-cmyk/Sports-desk-ops/issues/400) | `HTTPS_PROXY=socks5://` throws and fails env-following fetches.                                                 |
