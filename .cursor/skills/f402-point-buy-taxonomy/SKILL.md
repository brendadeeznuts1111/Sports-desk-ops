---
name: f402-point-buy-taxonomy
description: Audit Fantasy402 BuyPoints fields, period classification, and quote-versus-settlement evidence using a scoped capture. Use for read-only diagnostics, not live repricing or account changes.
---

# Audit Fantasy402 point-buy evidence

1. Identify the checkout, feed/report, provider scope, capture time, and whether the input is live, retained, or a fixture. Read the raw response shape before trusting normalized fields. Route field and join questions to [the evidence reference](references/evidence.md).
2. Keep the observed market, sport/subsport, period, original and adjusted line, and quoted odds as separate fields. Unknown is neither "game" nor an ordinary point-buy. Do not infer missing scope or a provider-wide rule from one account or capture.
3. Keep **quoted terms**, **graded report values**, **simulated results**, and **verified posted money** distinct. Stake and to-win are not evidence that a credit or debit posted. Count a posting only with an independently verified, properly scoped reference; never use amount/time proximity as proof.
4. For an authorized offline replay, use the checkout's `scripts/shadow_price.ts --help` and an explicit read-only database path. Confirm provenance first. The CLI fails if the DB is missing; a dashboard fixture is not a CLI fallback or a source of real results. Do not display real results when only fixtures are available.

Report counts at their actual grain, exceptions and unresolved links. Historical pricing hypotheses do not authorize a catalog, account, or production change.
