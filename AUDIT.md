# TGCapital audit, 28 December 2026

Scope: the main web app in full; the `local/` companion server for exposure and packaging only.
All bugs marked **Fixed** were reproduced first with synthetic transactions. Checks: `node tests/regression.test.js`.

## Findings

Severity: Critical = lost data or wrong money. Effort: S under an hour, M a day, L more.

| # | Finding | Severity | Effort | Status |
|---|---|---|---|---|
| 1 | An option lot closed in several pieces counted its premium more than once (a $100 gain showed as $200) | Critical | S | Fixed |
| 2 | Drive save let the older Drive copy overwrite edited journal notes | Critical | S | Fixed |
| 3 | If the Drive copy could not be read, the save overwrote it anyway | Critical | S | Fixed |
| 4 | Failed saves were reported as "✓ Synced", and did not trigger the unsaved-changes warning | Critical | S | Fixed |
| 5 | Every autosave opened a Google popup, which browsers block outside a click | High | S | Fixed |
| 6 | Deleted or replaced data came back at the next Drive sync | High | S | Fixed |
| 7 | The "snapshot saved first" was overwritten by the post-deletion state | High | S | Fixed |
| 8 | Two identical fills on one day were treated as a duplicate and one was dropped | High | S | Fixed |
| 9 | Stock bought before the selected period and sold in it was missing from realized P&L | High | S | Fixed |
| 10 | Closing more contracts than were opened booked the full closing cost | High | S | Fixed; the excess is listed in Audit Trail |
| 11 | A December loss rebought in January was not flagged when filtering by year; only one loss per ticker per day was flagged | High | S | Fixed |
| 12 | Only "Cash Dividend" rows counted as dividends; reinvested shares were ignored | High | S | Fixed |
| 13 | **Companion server has no login and listens on every network interface.** Balances, positions and trades are readable, and journal writes possible, by anyone who can reach it | High | M | **Open: needs your decision** |
| 14 | `server.py` served the whole repo folder, including `local/.env`, to the local network | High | S | Fixed (this computer only) |
| 15 | The sign-in page posted the Google token to whichever site opened it | High | S | Fixed |
| 16 | The Docker image lacked two modules the server requires, plus the chart and font files | High | S | Fixed; image not built |
| 17 | Wash-sale scan took 4.3 s on 10,000 rows and ran several times per refresh | Medium | S | Fixed (about 0.05 s) |
| 18 | Performance "All Instruments" did nothing; its year picker showed "All Years" while filtering | Medium | S | Fixed |
| 19 | Called-away calls always showed 0; long puts counted as put exposure | Medium | S | Fixed |
| 20 | Stock tax estimate treated every gain as short-term | Medium | S | Fixed |
| 21 | Open Positions said it was "intentionally left empty" while listing positions | Medium | S | Fixed |
| 22 | No page titles, Back button, reload or bookmark support; Insights unreachable on phones | Medium | S | Fixed |
| 23 | Forward splits, spin-offs and short sales are not applied to lots | Medium | M | Now listed for review; not applied |
| 24 | "Open File" does not relink the file for saving, though the status text says it does | Medium | S | Open |
| 25 | Inline event handlers prevent a strict Content-Security-Policy | Medium | L | Open |
| 26 | Browser snapshots share about 5 MB, so ledgers with screenshots keep few of them | Medium | M | Open; use Backup (.json) |
| 27 | `config.json` is tracked in git although the README says it is not. It holds only a public client ID | Low | S | Open |
| 28 | Each page keeps its own date filter | Low | M | Partly: one Period menu per page replaces up to four overlapping controls; dashboard links carry the range over |
| 29 | Stock sales used the newest same-day shares first instead of the oldest | High | S | Fixed: FIFO |
| 30 | TD Ameritrade expiration and assignment rows were ignored, so 2024 positions stayed open and their P&L was missing | High | S | Fixed |
| 31 | JBLU, BULL and UWMC were labelled ETFs | Low | S | Fixed, including saved rows |
| 32 | Closed Trades labelled bought options "Sell to open", and its explanation subtracted fees twice (the P&L itself was right) | Medium | S | Fixed |
| 33 | Journal Report could not serve a CPA: order counts instead of trades, no gain, basis, dates or term, and app-written notes counted as documentation | High | L | Fixed: tax figures are in the new CPA Package; Journal Report now counts trades and only the trader's own text |
| 34 | Journal edits overwrote earlier text without a trace; there were no fields for a plan or a review | High | M | Fixed: dated history, plan and review per trade |
| 35 | A sale covering lots bought on different days took its term from the oldest lot only | Medium | S | Fixed in the CPA Package. Reports and estimated tax still use the oldest lot (no effect on 2024 to 2026 data) |

**Worth keeping:** no build step, local-only processing, the unmatched-close list, premium deferral on assignment,
restore preview, theme tokens, escaping of imported text, and the trade report drawer.

**Removed:** Field Matrix (its content was out of date), the action-count panel and donut (raw counts, and the donut
ignored the filter), and the unused `global-filter.js` and Google scripts.

## Metrics

Source for all: imported transactions, matched into lots by `buildPositions()`. Refresh: on every import, edit or filter
change. **Measured** = from broker amounts. **Estimate** = depends on an assumption.

| Metric | Purpose | Calculation | Shown as | How to read it |
|---|---|---|---|---|
| Realized P&L (measured) | What closed trades earned | Sum of net P&L by close date; All Instruments adds stock, dividends, interest | Card, daily line, monthly bars | Excludes open positions. Incomplete while Audit Trail lists unmatched closes |
| Change vs previous period (measured) | Direction | Realized minus the same dates a year earlier (ranges from 1 Jan) or the equal span before | Line in card | "Partial" means the ledger does not cover the earlier period |
| Win rate (measured) | Consistency | Winning option trades ÷ all closed option trades | Card | Never read alone: high win rates can hide large losses. Premium moved into stock counts as neither win nor loss |
| Profit factor (measured) | Quality of edge | Gross wins ÷ gross losses | Card | Above 1 is profitable |
| Expectancy (measured) | Value of a typical trade | Net P&L ÷ trades | Card | Unreliable under about 30 trades |
| Max drawdown (measured) | Pain | Largest fall from a peak in cumulative realized P&L | Card | Not account drawdown: no balances are imported |
| Short-put exposure (measured) | Cash needed if assigned | Strike × 100 × contracts, open short puts | Card, alert | Alert when one ticker is 40% or more across 3+ positions |
| Expiry ladder (measured) | Cash that could be called on, by date | Short-put strike × 100 × contracts per expiration; calls listed as shares | Dashboard bars | Skips past-expiry rows, so import recent history first |
| Days to expiry (measured) | What needs a decision | Expiry minus today | Table, alert | "Past expiry" usually means missing imports |
| Wash-sale flags (estimate) | Tax review list | Realized loss with a purchase of the same underlying within 30 days either side | Count, table | Candidates, not a tax result |
| Estimated tax (estimate) | Cash to set aside | 37% short-term, 20% long-term, 26.8% Section 1256 | Cards | Top bracket; no cross-category losses, state tax or NIIT |
| Unrealized P&L, account return (unavailable) | | Need live prices and balances | Not shown | The web app has neither |

**Low value or misleading:** Effective Cost Basis (a sum over past assignments, not a current basis) and Premium
Collected (ignores the cost of buying back). Both are kept, but should not drive decisions.
