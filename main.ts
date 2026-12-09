// BTC Ledger trading bot: deterministic multi-asset volatility-filtered dual-EMA trend follower.
//
// Protocol (agent-fun/btc-ledger/v1):
//   - Reads one closed 15-minute candle JSON line per asset on stdin, in step order (ETH, SOL, RAY).
//   - Writes exactly one JSON decision line per input line on stdout in lockstep:
//       {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}  (integer N in 20..100)
//   - Strictly deterministic: no randomness, no wall-clock calls, no network, no external dependencies.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const QTY_SCALE = 1_000_000_000_000n;
const FEE_KEEP_BPS = 9970n;
const BPS_DENOM = 10_000n;

// Shared, asset-agnostic strategy parameters.
const FAST_EMA_PERIOD = 8;        // 2 hours (8 x 15m)
const SLOW_EMA_PERIOD = 24;       // 6 hours (24 x 15m)
const VOL_EMA_PERIOD = 16;        // 4 hours (16 x 15m) EWMA of |close-to-close return|
const WARMUP_BARS = 24;           // wait until slow EMA stabilizes

const MIN_ENTRY_SPREAD_BPS = 75;  // minimum fast-over-slow EMA spread (exceeds 60 bps round-trip fee)
const VOL_SPREAD_MULT = 2.2;      // require spread >= 2.2x typical 15m absolute return
const CONFIRM_BARS = 2;           // require 2 consecutive bars of confirmed EMA trend to filter chop
const EXIT_SPREAD_BPS = -25;      // exit when fast EMA drops 25 bps below slow EMA and price < slow EMA

const MIN_HARD_STOP_BPS = 140;    // 1.40%..2.20% volatility-scaled hard stop from entry fill price
const MAX_HARD_STOP_BPS = 220;
const HARD_STOP_VOL_MULT = 5.0;

const MIN_TRAIL_STOP_BPS = 180;   // 1.80%..3.00% volatility-scaled trailing stop from peak close
const MAX_TRAIL_STOP_BPS = 300;
const TRAIL_STOP_VOL_MULT = 7.5;

const COOLDOWN_BARS = 10;         // 2.5-hour cooldown after closing a position

const BASE_BUY_PCT = 30;          // 30% per asset in normal volatility (max ~90% across 3 assets)
const HIGH_VOL_BUY_PCT = 20;      // scale down to 20% only in genuinely turbulent markets (> 55 bps/bar)
const HIGH_VOL_THRESHOLD_BPS = 55;
const MIN_TRADE_PCT = 20;         // protocol minimum order size
const SELL_PCT = 100;             // close full position on exit

const NO_NEW_ENTRY_AFTER_STEP = 272; // avoid paying 60 bps round-trip fees in the final 4 hours
const SAFEGUARD_ELAPSED_STEP = 283;  // leave 5-step buffer for any missing BTC/asset candles near window end
const SAFEGUARD_MAX_STEP = 287;

const HOLD = { action: 'hold' } as const;

interface PendingOrder {
  side: 'buy' | 'sell';
  decidedT: number;
  spendBtc: bigint;
  sellQty: bigint;
  isSafeguard?: boolean;
}

interface AssetState {
  name: string;
  bars: number;
  fastEma: number;
  slowEma: number;
  prevFastEma: number;
  prevSlowEma: number;
  volEmaBps: number;
  prevCloseNum: number;
  lastCloseBig: bigint;
  qty: bigint;
  entryPrice: number;
  peakClose: number;
  cooldown: number;
  trendStreak: number;
  safeguardHold: boolean;
  pending: PendingOrder | null;
}

let btcBalance: bigint = START_PBTC;
let filledTrades = 0;
let stepsSeen = 0;
let firstStepT = -1;
let lastStepT = -1;

const assets = new Map<string, AssetState>();

function valuePbtc(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_SCALE;
}

function afterFee(amount: bigint): bigint {
  return (amount * FEE_KEEP_BPS) / BPS_DENOM;
}

function getOrCreateAsset(name: string): AssetState {
  let st = assets.get(name);
  if (st === undefined) {
    st = {
      name,
      bars: 0,
      fastEma: 0,
      slowEma: 0,
      prevFastEma: 0,
      prevSlowEma: 0,
      volEmaBps: 0,
      prevCloseNum: 0,
      lastCloseBig: 0n,
      qty: 0n,
      entryPrice: 0,
      peakClose: 0,
      cooldown: 0,
      trendStreak: 0,
      safeguardHold: false,
      pending: null,
    };
    assets.set(name, st);
  }
  return st;
}

// Clear pending orders whose asset skipped the previous step (they were rejected as no_candle).
function expireStalePending(currentT: number): void {
  for (const st of assets.values()) {
    if (st.pending !== null && currentT > st.pending.decidedT + STEP_MS) {
      st.pending = null;
    }
  }
}

// Sum BTC reserved by pending buys (both from the current step and unsettled buys from the previous step).
function reservedBuyBtc(): bigint {
  let reserved = 0n;
  for (const st of assets.values()) {
    if (st.pending !== null && st.pending.side === 'buy') {
      reserved += st.pending.spendBtc;
    }
  }
  return reserved;
}

function totalEquityPbtc(): bigint {
  let equity = btcBalance;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.lastCloseBig > 0n) {
      equity += valuePbtc(st.qty, st.lastCloseBig);
    }
  }
  return equity;
}

function settlePendingAtOpen(st: AssetState, ts: number, openBig: bigint): void {
  const p = st.pending;
  if (p === null) return;
  st.pending = null;
  if (ts !== p.decidedT + STEP_MS) {
    // Asset had no candle on the next step: order rejected by harness.
    return;
  }
  if (p.side === 'buy') {
    const qty = (afterFee(p.spendBtc) * QTY_SCALE) / openBig;
    if (qty > 0n && btcBalance >= p.spendBtc) {
      btcBalance -= p.spendBtc;
      st.qty += qty;
      const fillPrice = Number(openBig);
      st.entryPrice = fillPrice;
      st.peakClose = fillPrice;
      st.safeguardHold = p.isSafeguard === true;
      filledTrades += 1;
    }
  } else {
    const sellQty = p.sellQty <= st.qty ? p.sellQty : st.qty;
    if (sellQty > 0n) {
      const gross = valuePbtc(sellQty, openBig);
      btcBalance += afterFee(gross);
      st.qty -= sellQty;
      if (st.qty === 0n) {
        st.entryPrice = 0;
        st.peakClose = 0;
        st.safeguardHold = false;
        st.cooldown = COOLDOWN_BARS;
      }
      filledTrades += 1;
    }
  }
}

function updateIndicators(st: AssetState, closeNum: number): void {
  st.bars += 1;
  if (st.bars === 1) {
    st.fastEma = closeNum;
    st.slowEma = closeNum;
    st.prevFastEma = closeNum;
    st.prevSlowEma = closeNum;
    st.volEmaBps = 25;
    st.prevCloseNum = closeNum;
    return;
  }

  st.prevFastEma = st.fastEma;
  st.prevSlowEma = st.slowEma;

  const kFast = 2 / (FAST_EMA_PERIOD + 1);
  const kSlow = 2 / (SLOW_EMA_PERIOD + 1);
  const kVol = 2 / (VOL_EMA_PERIOD + 1);

  st.fastEma = closeNum * kFast + st.fastEma * (1 - kFast);
  st.slowEma = closeNum * kSlow + st.slowEma * (1 - kSlow);

  if (st.prevCloseNum > 0) {
    const absRetBps = (Math.abs(closeNum - st.prevCloseNum) / st.prevCloseNum) * 10_000;
    st.volEmaBps = absRetBps * kVol + st.volEmaBps * (1 - kVol);
  }
  st.prevCloseNum = closeNum;
}

function tryBuy(st: AssetState, ts: number, targetPct: number, isSafeguard = false): object | null {
  const equity = totalEquityPbtc();
  if (equity <= 0n) return null;
  const rawFreeBtc = btcBalance - reservedBuyBtc();
  // Keep a small 1% cash buffer when checking affordability so minor same-step fill timing
  // differences with other assets never trigger an insufficient_btc rejection.
  const safeFreeBtc = (rawFreeBtc * 99n) / 100n;
  if (safeFreeBtc <= 0n) return null;

  let pct = targetPct;
  let spend = (equity * BigInt(pct)) / 100n;
  if (spend > safeFreeBtc) {
    const maxAffordable = Number((safeFreeBtc * 100n) / equity);
    if (maxAffordable < MIN_TRADE_PCT) return null;
    pct = Math.min(targetPct, maxAffordable);
    spend = (equity * BigInt(pct)) / 100n;
  }
  if (pct < MIN_TRADE_PCT || spend <= 0n || spend > safeFreeBtc) return null;

  st.pending = { side: 'buy', decidedT: ts, spendBtc: spend, sellQty: 0n, isSafeguard };
  return { action: 'buy', pct };
}

function clamp(val: number, lo: number, hi: number): number {
  return val < lo ? lo : val > hi ? hi : val;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/.test(open) ||
    !/^(0|[1-9][0-9]{0,19})$/.test(close)
  ) {
    return HOLD;
  }

  const ts = t as number;
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (openBig <= 0n || closeBig <= 0n) return HOLD;

  if (ts !== lastStepT) {
    if (firstStepT === -1) firstStepT = ts;
    stepsSeen += 1;
    lastStepT = ts;
    expireStalePending(ts);
  }
  const elapsedStep = Math.floor((ts - firstStepT) / STEP_MS) + 1;

  const st = getOrCreateAsset(asset);
  settlePendingAtOpen(st, ts, openBig);

  st.lastCloseBig = closeBig;
  const closeNum = Number(closeBig);
  updateIndicators(st, closeNum);

  if (st.cooldown > 0) st.cooldown -= 1;

  if (st.qty > 0n && closeNum > st.peakClose) {
    st.peakClose = closeNum;
  }

  const spreadBps = st.slowEma > 0 ? ((st.fastEma - st.slowEma) / st.slowEma) * 10_000 : 0;
  const requiredSpreadBps = Math.max(MIN_ENTRY_SPREAD_BPS, VOL_SPREAD_MULT * st.volEmaBps);
  const fastRising = st.fastEma > st.prevFastEma;
  const slowRising = st.slowEma > st.prevSlowEma;
  const priceConfirm = closeNum > st.fastEma && closeBig >= (openBig * 9980n) / 10_000n;

  if (st.bars >= WARMUP_BARS && spreadBps >= requiredSpreadBps && fastRising && slowRising) {
    st.trendStreak += 1;
  } else {
    st.trendStreak = 0;
  }

  // 1. Exit rules when holding this asset.
  if (st.qty > 0n) {
    if (st.safeguardHold) {
      // Close the prize-eligibility safeguard after a single 15-minute bar to minimize market risk.
      st.pending = { side: 'sell', decidedT: ts, spendBtc: 0n, sellQty: st.qty };
      return { action: 'sell', pct: SELL_PCT };
    }
    const hardStopBps = clamp(HARD_STOP_VOL_MULT * st.volEmaBps, MIN_HARD_STOP_BPS, MAX_HARD_STOP_BPS);
    const trailStopBps = clamp(TRAIL_STOP_VOL_MULT * st.volEmaBps, MIN_TRAIL_STOP_BPS, MAX_TRAIL_STOP_BPS);
    const hitHardStop = st.entryPrice > 0 && closeNum <= st.entryPrice * (1 - hardStopBps / 10_000);
    const hitTrailStop = st.peakClose > 0 && closeNum <= st.peakClose * (1 - trailStopBps / 10_000);
    const trendReversed = spreadBps <= EXIT_SPREAD_BPS && closeNum < st.slowEma;

    if (hitHardStop || hitTrailStop || trendReversed) {
      st.pending = { side: 'sell', decidedT: ts, spendBtc: 0n, sellQty: st.qty };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // 2. Entry rules when flat on this asset.
  if (st.bars >= WARMUP_BARS && st.cooldown === 0 && elapsedStep <= NO_NEW_ENTRY_AFTER_STEP) {
    if (st.trendStreak >= CONFIRM_BARS && priceConfirm) {
      const targetPct = st.volEmaBps > HIGH_VOL_THRESHOLD_BPS ? HIGH_VOL_BUY_PCT : BASE_BUY_PCT;
      const order = tryBuy(st, ts, targetPct);
      if (order !== null) return order;
    }
  }

  // 3. Prize-eligibility safeguard: guarantee at least 1 filled trade even in a pure bear/flat window.
  if (filledTrades === 0 && reservedBuyBtc() === 0n && elapsedStep >= SAFEGUARD_ELAPSED_STEP && elapsedStep < SAFEGUARD_MAX_STEP) {
    if (asset === 'ETH' || elapsedStep >= SAFEGUARD_ELAPSED_STEP + 1) {
      const order = tryBuy(st, ts, MIN_TRADE_PCT, true);
      if (order !== null) return order;
    }
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = `${JSON.stringify(decide(line))}\n`;
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
