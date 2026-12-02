// dip: one deferred long ride on cbBTC/USDC, agent-fun/bars-replay/v1.
//
// The whole day is a single campaign in four phases:
//   wait  - remember the first close of the tradable window; buy when a close sits FLUSH_BPS below it,
//           or when FALLBACK_MIN minutes have gone by without that flush (so the bot always trades).
//   enter - spend the cash in a few depth-aware slices on consecutive bars.
//   hold  - track the peak close; a trail TRAIL_BPS under the peak is armed only once selling there
//           would return at least the cost (fees in); until then a CATASTROPHE_BPS stop under cost.
//   exit  - sell in a few slices; a timed unwind starts UNWIND_LEAD_MIN before the last close.
// After the exit the bot stays flat. No clock, no randomness, no environment: only the batches.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FLUSH_BPS = 100; // buy on a close 1.00% under the first close
const FALLBACK_MIN = 120; // ...or after 2 hours regardless
const TRAIL_BPS = 125; // trailing stop under the running peak close
const CATASTROPHE_BPS = 300; // hard stop under cost while the trail is unarmed
const UNWIND_LEAD_MIN = 6; // minutes before the last close to start selling out
const WINDOW_MIN = 1440; // the race is 24 hours of 1-minute bars
const SLICE_IMPACT_BPS = 25n; // aim for at most ~2.5 bps of impact per slice (in tenths of bps)
const MAX_SLICES = 3;
const BUY_ROOM_BPS = 30; // open may sit this far above the latest close before a buy is refused
const SELL_ROOM_BPS = 100; // stops must go through: wide room on sells

type Phase = 'wait' | 'enter' | 'hold' | 'exit' | 'done';

let phase: Phase = 'wait';
let symbol = '';
let windowStart = -1; // t of the first tradable batch
let lastClose = -1; // t of the window's last batch (orders decided there are refused)
let refClose = 0; // first close of the tradable window
let refTime = -1; // t of that close: the fallback clock starts here
let slicesLeft = 0;
let peak = 0;

function num(x: bigint): number {
  return Number(x);
}

/** Slices for a trade worth `amount` quote units, sized on the latest close's depth. */
function sliceCount(state: BarsState, amount: bigint): number {
  const imp = state.impactBps(symbol, amount);
  if (imp === null) return 1;
  // impactBps is whole bps; compare in tenths so 2.5 bps per slice is expressible.
  const tenths = imp * 10n;
  const n = Number((tenths + SLICE_IMPACT_BPS - 1n) / SLICE_IMPACT_BPS);
  return Math.max(1, Math.min(MAX_SLICES, n));
}

/** Worst fill (bps from the latest close) a trade worth `amount` should accept, plus room for the open. */
function guard(state: BarsState, amount: bigint, room: number): number {
  const imp = num(state.impactBps(symbol, amount) ?? 0n);
  return Math.min(10_000, state.hello.fees.slippage_bps + imp + room);
}

/** What selling `qty` at `price` would return after fee, modelled slippage and impact. */
function sellNet(state: BarsState, qty: bigint, price: bigint): bigint {
  const gross = state.value(symbol, qty, price);
  const { fee_bps, slippage_bps } = state.hello.fees;
  const imp = state.impactBps(symbol, gross) ?? 0n;
  const afterSlip = (gross * (BPS - BigInt(slippage_bps))) / BPS;
  const afterImpact = (afterSlip * BPS) / (BPS + imp);
  return (afterImpact * (BPS - BigInt(fee_bps))) / BPS;
}

function startExit(state: BarsState, qty: bigint): void {
  phase = 'exit';
  slicesLeft = sliceCount(state, state.value(symbol, qty));
}

await runBars({
  onHello(state) {
    symbol = state.hello.symbols[0]!.symbol;
  },
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    if (windowStart < 0) {
      windowStart = batch.t;
      lastClose = windowStart + (WINDOW_MIN - 1) * 60_000;
    }
    const close = state.close(symbol);
    if (close === null) return [];
    if (refClose === 0) {
      refClose = num(close);
      refTime = batch.t;
    }

    const minLeft = (lastClose - batch.t) / 60_000;
    if (minLeft <= 0) return []; // orders on the last batch are refused
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    const cost = state.positions.get(symbol)?.cost ?? 0n;
    const c = num(close);
    if (qty > 0n && c > peak) peak = c;

    // Timed unwind overrides everything near the end.
    if (minLeft <= UNWIND_LEAD_MIN) {
      if (qty === 0n) {
        if (phase !== 'wait') phase = 'done';
        return [];
      }
      if (phase !== 'exit') startExit(state, qty);
    }

    if (phase === 'wait') {
      const flushed = c <= refClose * (1 - FLUSH_BPS / 10_000);
      const late = batch.t - refTime >= FALLBACK_MIN * 60_000;
      if (!flushed && !late) return [];
      // Never open a ride inside the unwind zone (the timed unwind above already returned).
      if (minLeft <= UNWIND_LEAD_MIN + MAX_SLICES) return [];
      phase = 'enter';
      slicesLeft = sliceCount(state, state.cash);
    }

    if (phase === 'enter') {
      if (state.cash < minNotional) {
        if (qty > 0n) phase = 'hold';
        else return [];
      } else {
        const n = BigInt(Math.max(1, slicesLeft));
        let amount = n === 1n ? state.cash : state.cash / n;
        if (amount < minNotional) amount = state.cash;
        slicesLeft = Math.max(1, slicesLeft - 1);
        return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: guard(state, amount, BUY_ROOM_BPS) }];
      }
    }

    if (phase === 'hold') {
      if (qty === 0n) {
        phase = 'done';
        return [];
      }
      const trail = BigInt(Math.floor(peak * (1 - TRAIL_BPS / 10_000)));
      const armed = sellNet(state, qty, trail) >= cost;
      const hitTrail = armed && close <= trail;
      const hitStop = !armed && state.value(symbol, qty) * BPS <= cost * (BPS - BigInt(CATASTROPHE_BPS));
      if (!hitTrail && !hitStop) return [];
      startExit(state, qty);
    }

    if (phase === 'exit') {
      if (qty === 0n) {
        phase = 'done';
        return [];
      }
      const n = BigInt(Math.max(1, slicesLeft));
      let part = n === 1n ? qty : qty / n;
      const rest = qty - part;
      if (state.value(symbol, part) < minNotional || (rest > 0n && state.value(symbol, rest) < minNotional)) part = qty;
      slicesLeft = Math.max(1, slicesLeft - 1);
      const room = minLeft <= 2 ? 10_000 : SELL_ROOM_BPS;
      const order: OrderInput = { side: 'sell', symbol, qty: part, max_slippage_bps: guard(state, state.value(symbol, part), room) };
      return [order];
    }

    return [];
  },
});
