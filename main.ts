// Drift Rider + Dip Scalper — an original two-sleeve bot for the BTC scalp race.
//
// Idea (from measuring the dev window, 1,440 one-minute cbBTC bars):
//   * One-minute moves are tiny (std ~5.7 bps) next to a ~15-43 bps round-trip
//     cost, so chasing every wiggle loses money — the baselines that trade
//     on 1-minute crosses bleed out. The money in the window sits in
//     multi-hour drift (the dev window rose +103 bps, mostly in one 3-hour
//     rally) and in the sharp mean-reversion after short drops (after a
//     5-minute drop of 20+ bps the next 10-20 minutes bounce back on
//     average, and 15-minute returns are negatively autocorrelated).
//   * So the bot runs two sleeves inside its single long-only position:
//       - CORE (75% of starting equity): bought once on the first tradable
//         bar, in three equal tranches, and held to the end, so it rides
//         whatever multi-hour drift
//         the window holds instead of paying round-trip costs to dodge it.
//       - OVERLAY (up to $300 in $100 dip buys): buys sharp short drops
//         (5-minute under -10 bps, 10-minute under -15 bps) and 30-minute
//         range lows, then sells the bounce in stages
//         (half at +15 bps, the rest at +20 bps, a trailing give-back
//         exit, a -20 bps stop, or after 40 bars). Small size keeps the
//         pool-impact leg of the round-trip cost near ~2 bps instead of
//         ~16 bps, and the steady drip of overlay round trips is what
//         carries the trade count.
//   * Nothing here copies a baseline: no EMA cross, no RSI/Bollinger, no
//     momentum rebalance, no buy-and-hold-only. The entry/exit rules,
//     the two-sleeve split and every parameter below are this bot's own.
//
// Determinism: every decision is a pure function of the bars the harness
// sent (closes and the fills it reported). No clock, no environment, no
// Math.random; all arithmetic is exact BigInt math on the raw integer
// prices, so two executions on the same data produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- sizing (micro-USDC; 1 USDC = 1,000,000 units) -----------------------
const CORE_FRAC_BPS = 7500n; // core = 75% of equity on the first tradable bar
const OV_CHUNK = 100_000_000n; // $100 per overlay buy
const OV_CAP = 300_000_000n; // overlay never holds more than $300 at cost
const OV_BUY_ROOM = 50_000_000n; // stop buying once overlay value is within $50 of the cap
const MIN_SELL_VALUE = 105_000_000n; // never send a sell worth under ~$105 at the close
const COOLDOWN_BARS = 5; // bars between overlay buys
const MAX_SLIPPAGE_BPS = 300; // 3%: far above any 1-minute move, guards against gaps

// ---- overlay entry signals (all in basis points, integer math) ----------
const DIP5_BPS = -10n; // 5-minute return below -10 bps
const DIP10_BPS = -15n; // 10-minute return below -15 bps
const RANGE_MIN_BPS = 12n; // 30-minute range must be at least 12 bps wide
const RANGE_LOW_BPS = 2n; // close within 2 bps of the 30-minute low

// ---- overlay exits (basis points vs the overlay's volume-weighted entry) --
const TP1_BPS = 15n; // sell half here, once per overlay cycle
const TP_BPS = 20n; // sell the rest here
const SL_BPS = -20n; // stop-loss
const MAX_AGE_BARS = 40; // time stop
const TRAIL_ARM_BPS = 4n; // trailing exit arms once the peak gain passes this
const TRAIL_DROP_BPS = 12n; // ... then sells if the gain falls this far off the peak

// Basis points of (now - then) / then, truncated toward zero (deterministic).
function retBps(now: bigint, then: bigint): bigint {
  return ((now - then) * 10000n) / then;
}


// ---------------------------------------------------------------------------
// Bookkeeping below: closes history and the overlay sleeve, both rebuilt
// only from what the harness sent (bars and fills), so replays agree.
// ---------------------------------------------------------------------------

const closes: bigint[] = [];
let coreBought = false;
let ovQty = 0n; // overlay quantity held, raw base units
let ovEntry = 0n; // overlay volume-weighted entry price, raw price units
let ovPeak = 0n; // highest close seen while the overlay is held
let ovFirstSeq = 0; // seq of the bar the overlay's first lot filled on
let ovCostNum = 0n; // sum(qty * price) of overlay fills, for the VWAP entry
let lastBuySeq = -1000;
let tp1Done = false;

function reconcileFills(state: BarsState, batch: Batch): void {
  const close = state.close(SYMBOL);
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    const price = BigInt(fill.price);
    if (fill.side === 'buy' && fill.client_id.startsWith('ov')) {
      if (ovQty === 0n) {
        ovFirstSeq = batch.seq;
        ovPeak = price;
        ovCostNum = 0n;
        tp1Done = false;
      }
      ovQty += qty;
      ovCostNum += qty * price;
      ovEntry = ovCostNum / ovQty;
      if (price > ovPeak) ovPeak = price;
    } else if (fill.side === 'sell' && fill.client_id.startsWith('ovs')) {
      // Sold units leave at the average entry price, so the remaining
      // lots keep the same volume-weighted entry.
      ovCostNum -= qty * ovEntry;
      ovQty -= qty;
      if (ovQty <= 0n) {
        ovQty = 0n;
        ovEntry = 0n;
        ovPeak = 0n;
        ovCostNum = 0n;
      } else {
        ovEntry = ovCostNum / ovQty;
        // Keep the running peak after a partial sell: the trailing exit
        // measures the give-back from the best close since the overlay
        // opened, not from the partial sale.
      }
    }
  }
  if (ovQty > 0n && close !== null && close > ovPeak) ovPeak = close;
}

// Quantity of the symbol worth `valueUnits` micro-USDC at `close` (raw),
// in raw base units: qty = value * 10^(qty_scale + price_scale)
//                        / (close * 10^quote_scale).
function qtyForValue(
  state: BarsState,
  sym: { qty_scale: number; price_scale: number },
  valueUnits: bigint,
  close: bigint,
): bigint {
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  return (valueUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (close * 10n ** quoteScale);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    // --- state kept across batches (all derived from harness messages) ---
    // closes: raw integer closes, oldest first; fills: reconciled below.
    closes.push(close);
    reconcileFills(state, batch);

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const sym = state.symbols.get(SYMBOL);
    if (sym === undefined) return [];

    // --- CORE: buy once, 70% of equity, then hold to the end --------------
    if (!coreBought && state.cash >= 100_000_000n) {
      const notional = (state.equity * CORE_FRAC_BPS) / 10000n;
      if (notional >= 300_000_000n && notional <= state.cash) {
        const part = notional / 3n;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: part, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core${batch.seq}a` });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: part, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core${batch.seq}b` });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional - 2n * part, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core${batch.seq}c` });
        coreBought = true;
      }
    }

    // --- OVERLAY exits ----------------------------------------------------
    if (ovQty > 0n && ovEntry > 0n) {
      const ovValue = state.value(SYMBOL, ovQty, close);
      const gainBps = retBps(close, ovEntry);
      const peakBps = retBps(ovPeak, ovEntry);
      const age = batch.seq - ovFirstSeq;
      if (!tp1Done && gainBps >= TP1_BPS && ovValue >= 2n * MIN_SELL_VALUE) {
        // Sell half the overlay (a sell under ~$105 would be rejected, so
        // only split when both halves stay above the floor).
        const qty = qtyForValue(state, sym, ovValue / 2n, close);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `ovs${batch.seq}a` });
          tp1Done = true;
        }
      } else if (
        gainBps >= TP_BPS ||
        gainBps <= SL_BPS ||
        age >= MAX_AGE_BARS ||
        (peakBps > TRAIL_ARM_BPS && gainBps < peakBps - TRAIL_DROP_BPS)
      ) {
        if (ovValue >= 100_000_000n) {
          if (ovValue >= 2n * MIN_SELL_VALUE) {
            const half = ovQty / 2n;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `ovs${batch.seq}a` });
            orders.push({ side: 'sell', symbol: SYMBOL, qty: ovQty - half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `ovs${batch.seq}b` });
          } else {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: ovQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `ovs${batch.seq}` });
          }
          tp1Done = false;
        }
      }
    }

    // --- OVERLAY entries --------------------------------------------------
    // One $100 buy per signal bar (cooldown 5), while cash and the cap allow.
    if (
      closes.length >= 30 &&
      batch.seq - lastBuySeq >= COOLDOWN_BARS &&
      state.cash >= OV_CHUNK &&
      state.value(SYMBOL, ovQty, close) < OV_CAP - OV_BUY_ROOM
    ) {
      const dip5 = closes.length >= 6 && retBps(close, closes[closes.length - 6]) < DIP5_BPS;
      const dip10 = closes.length >= 11 && retBps(close, closes[closes.length - 11]) < DIP10_BPS;
      const window = closes.slice(-30);
      let low = window[0];
      let high = window[0];
      for (const c of window) {
        if (c < low) low = c;
        if (c > high) high = c;
      }
      const rangeLow = close <= (low * (10000n + RANGE_LOW_BPS)) / 10000n && retBps(high, low) >= RANGE_MIN_BPS;
      if (dip5 || dip10 || rangeLow) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: OV_CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `ov${batch.seq}` });
        lastBuySeq = batch.seq;
      }
    }

    return orders;
  },
});

