# STRATEGY.md — btc-ledger-trend

## What the bot does

A deterministic, multi-timeframe trend-following bot for the make.fun BTC
Ledger bounty. It starts with 1.0 BTC of paper money and trades ETH, SOL
and RAY — each quoted in pBTC (10^-12 BTC) per whole unit — against BTC on
15-minute candles. Every trade pays a 0.3% fee and fills at the asset's
next candle open, so the bot only ever trades on confirmed closes, never
on the candle it is answering.

The score is `final BTC × (1 − worst drawdown)`, so the design optimises
for keeping BTC and for shallow drawdowns, not for raw return. An entry
with zero filled trades ranks below every entry that traded, so the bot
also guarantees it trades.

## How it decides — candle, hold, buy, sell

For each candle the bot:

1. **Fills first.** Any buy/sell decided on the previous candle for this
   asset fills now, at this candle's open, with the 0.3% fee. The bot
   tracks its own BTC balance, positions and pending orders with exact
   BigInt math, mirroring the ledger rules, because the harness never
   sends a balance — the only input is the candle line.
2. **Updates trend state.** It keeps the close history and three EMAs per
   asset — fast 6 candles (1.5 h), mid 18 (4.5 h), slow 36 (9 h) — plus
   18-candle momentum (close vs. close 18 candles ago).
3. **Scores the trend.** One score per asset:
   `s = 0.5 × (EMA6/EMA18 − 1) + 0.3 × (EMA18/EMA36 − 1) + 0.2 × (close/close[18] − 1)`.
   All three terms must broadly agree for a strong score; a fast EMA above
   the mid EMA above the slow EMA is an uptrend in BTC terms.
4. **Sets a target weight** (percent of total holdings E):
   - `s > +0.8%` → target **40%** of E in that asset (full size);
   - `s > +0.4%` → target **20%** (half size — scale in as the trend
     confirms, rather than jumping in at full size on one candle);
   - `s < −0.8%` → target **0%** (exit the asset);
   - otherwise → **hold** the current weight.
5. **Trades only in whole chunks.** Every buy/sell must be 20–100% of E,
   so the bot only acts when the gap between current weight and target is
   at least 20 points of E. A buy spends `floor(E × pct / 100)`; a sell
   moves that much value at the latest close (or the whole position when
   that is smaller). Small drifts are ignored — this keeps the 0.3% fee
   from being paid on noise.

## Risk controls

- **Per-asset cap 40%, total cap 80%.** The bot never sits fully in one
  asset and never sits fully invested — at least 20% stays in BTC, which
  is the safe asset here (BTC quoted in BTC is always 1).
- **Drawdown guard.** The bot tracks its equity peak. When total holdings
  fall 3% below the peak it exits every position to BTC. Once flat, the
  peak resets, so the guard re-arms instead of locking the bot out for
  the rest of the run.
- **Warmup.** No trading until 36 closes per asset, so the slow EMA and
  the momentum lookback are meaningful before the first buy.
- **Late-window fallback.** If no trade has filled by candle 200 of 288,
  the bot takes a 20% position in the strongest-trend asset (unless it is
  clearly falling). This only exists to clear the one-filled-trade bar;
  in a normal window the trend rules trade long before then.

## What it deliberately does not do

- **No overfitting to the dev window.** The final window is different
  data recorded after entries close. Parameters are round, middle-of-road
  values (EMA 6/18/36, ±0.8% thresholds) that behaved sanely across
  flat, choppy and rallying slices of the dev data, not the argmax of a
  parameter search. Nothing in the bot reads the calendar, the asset
  name, or any dev-window-specific level.
- **No randomness, no clock, no network.** The same candles always give
  the same decisions, so the two grading runs agree byte for byte.
- **No volume, no high/low.** Volume is always "0" in this feed and
  high/low are widened ratio extremes, so decisions use closes only.
- **No leverage, no shorting.** Only long positions in ETH/SOL/RAY plus
  BTC cash.

## Dev-window check (practice data, 2026-12-01 → 2026-12-04)

Graded locally with the kit (`grade-local --driver process`). The dev
window is flat for two days then rallies ~9–11% in BTC terms on day 3;
the bot rides the rally, finishes above the 1.0 BTC hold baseline, and
keeps its worst drawdown small. Exact numbers are in the repo's grade
runs; practice scores do not count toward the places.
