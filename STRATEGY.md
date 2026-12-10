# Strategy: Patient Momentum, One Shot

The bot trades ETH, SOL and RAY quoted in BTC over 288 steps of 15-minute candles. It aims to make one good bet in the
whole window and as few trades as possible: at most one buy and one sell.

## Why so few trades

Every trade costs 0.3%, and the minimum trade is 20% of total holdings. Opening and closing an 80% position costs about
0.48% of equity. Ten round trips cost about 5%, more than a typical 3-day move of these pairs against BTC. A
high-turnover bot loses to fees before it can win on direction. The score is also the final BTC times (1 − worst
drawdown), so churn that adds drawdown is penalised twice. The bot plans for 1 or 2 filled trades.

## How it decides

The code is in `strategy.ts`. `main.ts` only handles the line protocol.

1. **Observe.** For the first 16 steps (4 hours), the bot answers hold to every line and records closes. The step index
   comes from the candle time `t` (15 minutes per step), so a missing candle does not shift the count.
2. **Entry (once).** From step 16 to step 239, on each asset's line, the bot computes 16-step momentum for all three
   assets: latest close / close 16 steps earlier − 1. It buys **pct 80** of this line's asset when:
   - this asset has the strongest 16-step momentum of the three, and all three can be measured;
   - that momentum is at least **+0.5%**;
   - its 4-step momentum is above **−0.5%**, so it is not falling right now.

   80% goes into the confirmed leader, which gives the upside a top-3 prize needs. 20% stays in BTC to soften the
   drawdown.
3. **Fallback.** A bot with no filled trade cannot place. If nothing has been entered by step 240, the bot buys
   **pct 20** of the asset with the strongest 32-step momentum, whatever its sign. The buy goes in on that asset's next
   line. The 20% size limits the damage.
4. **Exit (only while holding, on the held asset's lines).** The bot sells **pct 100**, which closes the whole position,
   when any of these hits:
   - **Hard stop:** the close is 4% or more below the entry fill price.
   - **Trailing stop:** once a close has been 3% or more above the fill price, the bot sells when a close is 2.5% or
     more below the highest close since entry.
   - **Trend break** (momentum entry only): 16-step momentum falls below −1.5%. The fallback position skips this rule
     because it was bought regardless of momentum, and a momentum sell would only pay a second fee.

   After an exit the bot holds BTC and never buys again. A position still open at the end is sold by the harness at the
   last close.

## Tracking its own orders

An order fills at the open of the asset's next candle. When the held asset's next line arrives exactly one step after
the order, the bot records that line's open as its entry fill price. If the asset skipped a step, the harness rejected
the order, so the bot undoes the order in its own state:
- a rejected buy leaves the bot flat and free to enter again;
- a rejected sell leaves it holding, and the exit rules are checked again.

The bot never needs exact balances, because the harness computes pct from total holdings.

## Practice-window evidence

Measured with `grade-local` on the practice window (288 steps, 2026-12-01 to 2026-12-04):

| Bot | Score (BTC) | Final (BTC) | Worst drawdown | Filled trades |
| --- | --- | --- | --- | --- |
| **This bot** | **1.0504** | **1.0661** | **1.47%** | **1** |
| Hold (baseline) | 1.0000 | — | — | 0 (no trade, prize-ineligible) |
| Momentum (baseline) | 0.6209 | — | — | 440 |

- The bot met the bar with exactly one filled trade. A second grading run gave byte-identical output.
- Momentum lost about 23% of equity to fees alone. With a 0.3% fee and a 20% minimum size, each trade costs at least
  0.06% of equity, and 440 trades add up fast. One well-chosen trade keeps fees to about 0.24%.
- Raising the entry threshold to +1.0% made the practice result worse, so the parameters above stay as they are.
- The harness only sends ETH, SOL and RAY lines (the brief's other assets are never recorded), so the three-asset list
  is complete. The window is 288 steps, so the step-240 fallback can be reached.

## Determinism

No clock, no randomness, no file or network reads. Decisions depend only on the candle lines in order. Ties between
assets go to the first in ETH, SOL, RAY order. Two runs on the same window give identical answers.
