# Evidence and field boundaries

## Raw capture and period

- Begin with the provider response, the matching source adapter/tests, and the capture receipt (source, scope, time basis, window, hash). Then compare the same record through normalization and storage.
- Preserve raw `SportType`, `SportSubType`, period code/description and market side when present. Never label an unknown field from a gap in one feed. Check that period identifiers are from the same provider mapping; "game only" is a policy that needs dated evidence, not a parser default.
- Use the scoped event, market, side, period and line to compare the original quote with an adjusted quote. Rotation or account alone is not an identifier. Distinguish a native alternate line from a point-buy; keep conflicting representations visible.

## Price, grading and postings

- Quoted American, fractional and decimal fields are alternative representations of terms, not independent money evidence. Compare within a documented unit; do not choose one merely to make a mismatch vanish.
- Carry stake, quoted potential return and graded amounts as distinct fields with verified units and sign conventions. Keep zero distinct from missing. A graded report describes what a source reports, not proof a balance was credited. Do not infer realized P&L from stake or a possible win.
- Preserve ticket and wager identity. A ticket can have multiple wager numbers; compare source duplicates/corrections before aggregating. Order-dependent selection is a defect to investigate, not a reconciliation rule.
- To verify money posted, require a trustworthy provider-scoped ticket/wager-to-posting reference with signed cents and applicable reversal IDs. Generic transaction exports may have document/grade IDs with no demonstrated reference to the capture. Treat mismatched, conflicting or missing links as unresolved, not zero. A ticket-labeled buyout verifies only that explicitly linked event, not ordinary grading.

## Offline replay

Read the checkout's CLI help; require an explicit retained DB with a source fingerprint, or label the run synthetic. Validate controls before comparing scenarios. Document cohort grain, exclusions, and assumptions; do not upgrade simulation to observed P&L or reuse a historical number as a current result.
