# Customer performance + daily reconciliation

Read-only operator guide for `bun run performance:player`: the manager's 31-day daily P&L series,
the `getInfoPlayer` carryover split, and the graded-ticket check that proves a day's numbers.

Every call goes through `createF402ReplayTransport()` (session file, `F402_REPLAY_PROXY_URL`, or an
exported WebView session). No token or cookie is printed, written, or accepted on the command line.

## 1. What it reads

| Read                           | Wire shape                                                                                                                        | Used for                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `Manager/getPerformancePlayer` | form `acc, period, operation, RRO, agentID, agentOwner` → 31 × `{ Date, Won, Lost }` cents                                        | daily series, carryover math  |
| `Manager/getInfoPlayer`        | form `customerID, agentID, operation, RRO=0, agentOwner` → `INFO.data.CarryOverAmount`, `thisWeek.PreviousBalance`                | carryover split only          |
| `Report/getWagersByFigureDate` | JSON `{ RRO, agentID, agentOwner, customerID, date, figureDate, graded: 0, path, sort: 1, typeSort: 2, week: 0 }` → `LIST.INFO[]` | per-day ticket reconciliation |

`getInfoPlayer` carries credentials-adjacent fields, so the CLI extracts only the two numbers and
never writes the envelope to an artifact. `RRO=0` is what `manager.html` sends (and what the repo's
probe builder defaults to in `lib/f402_probe.ts`); the earlier `RRO=1` in this CLI was corrected to
match the portal.

## 2. Quick start

```sh
bun run performance:player --acc BB55103 --agent BILLY666
bun run performance:player --acc BB55103 --agent BILLY666 --drill-down
bun run performance:player --acc BB55103 --acc BRT106 --agent BILLY666 --carryover --drill-down --json
bun run performance:player --acc-file watchlist.txt --agent BILLY666 --drill-down --out scratch/perf.json
```

`--agent` falls back to `$F402_AGENT_ID`. `--dry-run` prints the exact request bodies and exits
without building a transport; it is the safe check before a live run.

## 3. Reconciliation contract

A figure date reconciles when `Σ AmountWon − Σ AmountLost` over **distinct wagers** equals that
row's `Won − Lost`. Two details decide the answer:

- **Ticket-level money is repeated on parlay legs.** A five-leg ticket carries the ticket's
  `AmountLost` on every leg row, so a raw row sum overcounts it five times. The reconciler counts
  each `(TicketNumber, WagerNumber)` once and reports `rawRows`, `duplicateRows`, and `wagerRows`.
  Measured 2026-11-28 on BRT106/2026-11-24: 26 rows / 22 distinct wagers; raw sum 1,425,000¢ vs
  performance 2,025,000¢, deduped sum 2,025,000¢. The same dedupe reproduced 2026-11-25 and
  2026-11-26 exactly.
- **Open or void rows contribute their amounts, not an assumed zero.** Rows whose money fields are
  not numeric are excluded and counted in `unreadableAmountRows`; an empty result is reported as a
  mismatch, never as a reconciled day.

Status counts are over distinct wagers (`W`, `L`, `P`, `X`, …). A mismatch is a measurement with a
signed delta, not a verdict; `--fail-on-mismatch` turns any non-zero delta into exit 3 for cron.

## 4. Carryover split

`--carryover` reads `INFO.data.CarryOverAmount` (cents) and `INFO.thisWeek.PreviousBalance` (whole
USD) and runs the existing `reconcilePerformanceWithCarryOver`: it checks
`CarryOverAmount === PreviousBalance × 100` and looks for a contiguous prefix of active days whose
net equals the target. `prefix UNMATCHED` is a legitimate outcome when the 31-day window starts
mid-carryover or the figure week has moved on; the report keeps the target and the post-carryover
net rather than forcing a window.

## 5. Batch, ranking, and exit codes

Repeated `--acc` flags or `--acc-file` (one login per line, `#` comments skipped) produce one JSON
report with `accounts[]` and a `ranking[]` ordered by absolute delta, then absolute net. Accounts
run sequentially; `--concurrency` (default 4, max 32) parallelises the ticket reads inside an
account.

Exit codes: `0` success, `1` transport/HTTP/payload error, `2` usage error, `3` a day diverged
under `--fail-on-mismatch`.

## 5a. Rate limits and IP bans

Every call this CLI makes is a manager **POST**, even though it only reads; the portal's WAF counts
POSTs as writes. On 2026-11-28 a bulk `--carryover` run (one `getInfoPlayer` POST per account, no
pacing) earned the desk IP a "too many writes" block. The CLI now paces every request and fails
closed on a block:

- minimum spacing between POSTs: **350 ms** (`--min-interval-ms`, env `F402_MIN_INTERVAL_MS`);
- on HTTP **403/429** (or a Cloudflare challenge body) the run stops and writes
  `scratch/f402-portal-cooldown.json` with the status, endpoint, and `blockedUntilMs`
  (default **60 min**; `--cooldown-min` / env `F402_COOLDOWN_MIN`);
- while the marker is unexpired, a new run sends **nothing** and exits **75** with the remaining
  time, so re-running to "see if it works" cannot extend the ban;
- a 401/5xx is not a block and keeps the normal error path.

Carryover values are cached separately, so a repeated sweep does not re-POST `getInfoPlayer` for
every account: `scratch/f402-carryover-cache.json` (TTL 24 h by default,
`--carryover-cache-ttl-min`; `--refresh-carryover` forces a refetch). A run that would fetch more
than `--max-carryover-fetches` uncached values (default 40) refuses **before** the first request
and names the count, so an accidental large watchlist cannot become a burst of writes. The cache is
keyed by agent, owner and account; fetched values are written after each success, so an interrupted
run keeps what it already paid for.

After the window, probe once from a different egress (phone hotspot) with a harmless GET; only if
that is clear, delete the marker and run again. Do not lower `--min-interval-ms` below the default
to finish a sweep faster — that is the behaviour that caused the ban.

## 6. Offline replay

`--drill-down --dump-wagers <dir>` saves each day's raw ticket response under
`<dir>/<account>/<YYYY-MM-DD>.json`. Replay it without the network:

```sh
bun run performance:player --from-file scratch/perf.json --acc BRT106 --wagers-dir scratch/wagers --drill-down
```

`--from-file` accepts the raw `[{Date,Won,Lost}]` array, `-` for stdin, or a report written by
`--out`; a report replays the figure dates it recorded, so a `--max-days 3` capture does not demand
files for the other 21 active days. Wager files are looked up under `<wagers-dir>/<acc>/` first,
then flat. `--carryover` is live-only because it needs `getInfoPlayer`.

## 7. Cron example

Read-only; keep artifacts under the gitignored `scratch/` tree and let the exit code carry the
verdict.

```cron
# 07:10 desk time, weekdays: reconcile the watchlist, fail loudly on a divergent day
10 7 * * 1-5 cd /srv/sportsdesk-ops && bun run performance:player --acc-file watchlist.txt --agent BILLY666 --carryover --drill-down --fail-on-mismatch --out "scratch/perf-$(date +\%F).json" >> scratch/perf-cron.log 2>&1
```

A non-zero exit is the signal: `3` means a day's tickets and the daily figure disagree (read the
`deltaCents` for that date), `1` means the transport or a payload failed, `2` means the watchlist or
flags are wrong.

## 8. Evidence status

Validated 2026-11-28 through the session-file transport: BB55103 reconciled 24/24 active days
(70 tickets, net +$23,100.00) and BRT106 3/3 sampled days after dedupe. Those runs are read-only
probes; their artifacts are gitignored and are not committed captures. The wire semantics above are
therefore labeled observed with the date and account, and the reconciliation is re-checked per run
rather than assumed.
