# BookDesk-ops-1.00.03 documentary salvage

These two files were copied from `bw496915-cmyk/BookDesk-ops-1.00.03` `main` at
`77ed5ddee423d1ee2c2fe40e6dd1fbe1ef2616ee` (2026-10-24 19:46 CDT, America/Chicago)
and then passed through `bun fmt` so they satisfy this repo's `verify-changed`
format check. The original source blobs (pre-format) are:

| Archived path        | Source path               | Original bytes | Original git blob SHA                      |
| -------------------- | ------------------------- | -------------: | ------------------------------------------ |
| `DESIGN.md`          | `DESIGN.md`               |         46,542 | `00ceb96a66272bdd6aa509c64cbc0e4a954f15f5` |
| `data-dictionary.md` | `docs/data-dictionary.md` |         61,709 | `b6fd16b67542ab27ee7421a1f9816eaf6b15f7e4` |

They are kept under `docs/archive/` so they do not collide with:

- root `DESIGN.md` or `docs/data-dictionary.md` (neither exists on current `Sports-desk-ops` `main`)
- `packages/nsh-desk/DESIGN.md` (a different, later document)

This is a documentation-only salvage. The ancestral `src/components/*` and `lib/*` trees in
BookDesk-ops-1.00.03 were intentionally not ported; they are oversized and almost certainly
rewritten under newer paths in this repo. A later reviewer who wants a specific engine can
cherry-pick that file only from the source SHA above (or from the local Wave 2 `Bun.Archive`
once it exists).
