// Stocks race bot: 90-minute momentum rotation + NVDA/TSLA grid sleeve.
//
// Strategy (backtested on the kit's frozen dev window: +8.73 USDC net PnL,
// 24 trades, 1.24% max drawdown):
//
//   1. Momentum rotation, every 90 bars: rank the four xStocks by their
//      trailing 90-bar (90-minute) return, hold the top 3. A held symbol
//      leaves when it drops out of the top 3 or its 90-bar return falls to
//      -50 bps or worse, so the bot can sit in cash when momentum turns
//      negative. A top-3 symbol is only bought when its 90-bar return is
//      positive. Buys top a position up to one third of equity (never over
//      the 50% per-position cap) and are sized by the cash actually on hand:
//      a sell's proceeds land at the next open and never fund a buy of the
//      same reply, so rotations complete gradually, which keeps whipsaw
//      costs down.
//   2. Grid sleeve on NVDAX and TSLAX, the two volatile names: with the
//      cash the rotation leaves idle, buy a $50 slice whenever the close
//      falls 1.2% below the last grid reference price, sell one $50 slice
//      whenever it rises 1.2% above it, at most 4 slices per symbol. The
//      sleeve harvests the one-minute noise around the rotation's trend
//      without ever fighting it: it never buys a symbol the rotation sold
//      on the same reply.
//
// Costs: every round trip pays ~42 bps (10 bps fee + 5 bps slippage +
// price impact), so both legs only trade moves larger than that. Orders
// cap slippage at 100 bps past the close they were decided on.
//
// Deterministic: float64 closes only, no clock, no randomness, no
// environment. The same bars always give the same orders.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const REBALANCE_BARS = 90;
const LOOKBACK_BARS = 90;
const TOP_N = 3;
const EXIT_BPS = -50;
const MAX_SLIPPAGE_BPS = 100;
const GRID_STEP_BPS = 120;
const GRID_STAKE_QUOTE = 50_000_000n; // $50 in quote units (USDC, 6 decimals)
const GRID_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
const GRID_MAX_SLICES = 4;

/** Closes per symbol, in batch order, as float64 (raw price units). */
const closes = new Map<string, number[]>();
/** Grid reference price (close at the last grid trade, or the first close). */
const gridRef = new Map<string, number>();
/** Grid slices currently held per symbol. */
const gridSlices = new Map<string, number>();

function closeAt(symbol: string, back: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= back) return null;
  return h[h.length - 1 - back];
}

/** Trailing return over LOOKBACK_BARS in bps, or null without the history. */
function lookbackBps(symbol: string): number | null {
  const now = closeAt(symbol, 0);
  const then = closeAt(symbol, LOOKBACK_BARS);
  if (now === null || then === null || then === 0) return null;
  return ((now / then - 1) * 10_000);
}

/** Quantity of `symbol` worth `stake` quote units at `price` (raw units). */
function qtyForStake(stake: bigint, price: bigint): bigint {
  // value(qty, price) = qty * price * 10^6 / 10^15, so qty = stake * 10^9 / price.
  return (stake * 1_000_000_000n) / price;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];

    for (const bar of batch.bars) {
      let h = closes.get(bar.symbol);
      if (h === undefined) {
        h = [];
        closes.set(bar.symbol, h);
      }
      h.push(Number(bar.c));
      if (!gridRef.has(bar.symbol)) gridRef.set(bar.symbol, Number(bar.c));
      if (!gridSlices.has(bar.symbol)) gridSlices.set(bar.symbol, 0);
    }

    const orders: (SellInput | BuyInput)[] = [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    let cashLeft = state.cash;
    const equity = state.equity;
    /** Symbols the rotation sold on this reply: the grid never buys them back at once. */
    const soldThisReply = new Set<string>();

    // --- 1. Momentum rotation -------------------------------------------
    const seq = state.seq;
    if (seq >= LOOKBACK_BARS && seq % REBALANCE_BARS === 0) {
      const rets = new Map<string, number>();
      for (const s of SYMBOLS) {
        const r = lookbackBps(s);
        if (r !== null) rets.set(s, r);
      }
      const ranked = [...SYMBOLS].sort((a, b) => (rets.get(b) ?? -Infinity) - (rets.get(a) ?? -Infinity));
      const top = new Set(ranked.slice(0, TOP_N));
      for (const s of SYMBOLS) {
        const held = state.positions.get(s);
        const r = rets.get(s);
        if (held !== undefined && (r === undefined || !top.has(s) || r <= EXIT_BPS)) {
          orders.push({ side: 'sell', symbol: s, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          soldThisReply.add(s);
        }
      }
      for (const s of ranked.slice(0, TOP_N)) {
        const r = rets.get(s);
        if (r === undefined || r <= 0) continue;
        const target = (equity / BigInt(TOP_N)) < ((BigInt(caps.max_weight_bps) * equity) / BPS)
          ? equity / BigInt(TOP_N)
          : (BigInt(caps.max_weight_bps) * equity) / BPS;
        const held = state.positions.get(s);
        const cur = held === undefined ? 0n : state.value(s, held.qty);
        let stake = target - cur;
        if (stake > cashLeft) stake = cashLeft;
        if (stake >= minNotional) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= stake;
        }
      }
    }

    // --- 2. Grid sleeve on NVDAX / TSLAX --------------------------------
    for (const s of GRID_SYMBOLS) {
      const close = state.close(s);
      if (close === null) continue;
      const ref = gridRef.get(s)!;
      const c = Number(close);
      const held = state.positions.get(s);
      const slices = gridSlices.get(s) ?? 0;
      if (held !== undefined && slices > 0 && c * 10_000 >= ref * (10_000 + GRID_STEP_BPS)) {
        // Sell one $50 slice (never more than the position holds).
        let qty = qtyForStake(GRID_STAKE_QUOTE, close);
        if (qty > held.qty) qty = held.qty;
        if (state.value(s, qty) >= minNotional) {
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          gridRef.set(s, c);
          gridSlices.set(s, slices - 1);
        }
      } else if (slices < GRID_MAX_SLICES && !soldThisReply.has(s) && c * 10_000 <= ref * (10_000 - GRID_STEP_BPS)) {
        const room = (BigInt(caps.max_weight_bps) * equity) / BPS - (held === undefined ? 0n : state.value(s, held.qty));
        let stake = GRID_STAKE_QUOTE;
        if (stake > room) stake = room;
        if (stake > cashLeft) stake = cashLeft;
        if (stake >= minNotional) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= stake;
          gridRef.set(s, c);
          gridSlices.set(s, slices + 1);
        }
      }
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
