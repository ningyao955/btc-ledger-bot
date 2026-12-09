# Strategy: Volatility-Filtered Dual-EMA Trend Follower

## Overview

This bot trades ETH, SOL, and RAY against BTC on 15-minute candles using a strictly deterministic, asset-agnostic trend-following strategy. Because every trade incurs a 0.3% fee (0.6% round trip) and the competition score penalizes worst equity drawdown directly (`Final BTC × (1 − worst drawdown)`), the strategy stays in BTC during sideways or falling markets and only deploys capital into confirmed, multi-hour uptrends with controlled position sizes and explicit stop-losses.

## Indicators (Per Asset, Close-Only)

Only candle `open` and `close` prices are used (never `high`/`low`, which represent widest cross-ratio bounds rather than tradable prices):

1. **Fast EMA (8 bars = 2 hours)** and **Slow EMA (24 bars = 6 hours)** of close prices, after a 24-bar warmup.
2. **Volatility EMA (16 bars = 4 hours)** of absolute 15-minute close-to-close percentage returns (`volEmaBps`).
3. **Trend Spread**: `spreadBps = (fastEma - slowEma) / slowEma × 10,000`.

## Entry Rules

When flat on an asset, after the 24-bar warmup, outside cooldown, and before the final 4 hours of the window (`elapsedStep <= 272`):

- **Fee- and noise-clearing threshold**: `spreadBps >= max(75 bps, 2.2 × volEmaBps)`. The 75 bps floor exceeds the 60 bps round-trip fee, and the volatility multiplier automatically widens the threshold during noisy regimes.
- **Confirmed trend persistence**: Both fast and slow EMAs must be rising (`fastEma > prevFastEma` and `slowEma > prevSlowEma`) while meeting the spread threshold for at least **2 consecutive bars** (30 minutes), filtering out single-bar spikes.
- **Entry-bar confirmation**: On the entry bar, `close > fastEma` and the candle did not drop more than 0.2% below its open.
- **Position sizing**: Targets **30%** of total holdings per trending asset (scaling down to **20%** if asset 15-minute volatility exceeds 55 bps, or to the largest whole percent in `20..30` affordable within free BTC minus a 1% cash buffer). Holding up to three independent asset trends keeps single-asset noise diversified while preserving a BTC buffer.

## Exit Rules

When holding an asset, the bot closes 100% of the position on the first of:

1. **Volatility-scaled hard stop-loss**: Close falls `clamp(5.0 × volEmaBps, 1.40%, 2.20%)` below the entry fill price, strictly capping single-trade losses.
2. **Volatility-scaled trailing stop**: Close falls `clamp(7.5 × volEmaBps, 1.80%, 3.00%)` below the highest close reached since entry, protecting unrealized gains without premature shakeouts.
3. **Trend reversal**: Fast EMA falls at least 25 bps below the slow EMA while `close < slowEma`.

After any exit, a **10-bar (2.5-hour) cooldown** prevents rapid re-entry churn.

## Accounting & Prize-Eligibility Safeguard

- **Exact BigInt ledger tracking**: Mirrors the harness's integer pBTC balance, 0.3% fee math, and next-open fill timing across all assets, including handling skipped candles (`no_candle` expirations).
- **Minimum-trade safeguard**: To guarantee at least 1 filled trade even in a pure bear or flat market (where no uptrend triggers), if zero trades have filled by elapsed step 278 (with a backup window through step 286, accommodating up to 5 missing candles at the start of the window), the bot buys the minimum 20% in ETH (or any available asset from step 279 onward) and closes it on the very next bar, limiting exposure to a single 15-minute candle.

## Determinism & Constraints

- Single-file Node.js TypeScript (`main.ts`) with zero external dependencies.
- Uses no randomness, no system clock/date calls, and no network access.
- Reads stdin line by line and writes one JSON decision per line on stdout in strict lockstep.
