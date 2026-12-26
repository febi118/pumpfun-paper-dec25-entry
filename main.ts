// Pump.fun 6H Paper Sprint (Dec 25) entry: conservative liquid-momentum bot.
//
// Candidate strategies considered, and why this one:
//  - Equal-weight buy-and-hold (the house baseline shape): buys the first
//    coins it can and never sells. With only 5 open positions it fills up on
//    early coins, most pump.fun curves bleed toward zero, and it cannot
//    recycle slots into the 20 distinct round trips the guardrail asks for.
//    Expected PnL is negative and the guardrail is at risk. Rejected.
//  - Sniping brand-new curves: fresh launches are dominated by bundled
//    supply that dumps into the first buyers, and with 2 slots of latency
//    the bot is structurally late to that game. Rejected.
//  - Dip-buying / mean reversion: on a bonding curve a falling price usually
//    means the crowd left; there is no market maker pulling it back, so
//    "cheap" mostly gets cheaper. Rejected.
//  - Momentum on already-liquid curves (chosen): a curve that has real SOL
//    in it, many distinct buyers, net inflow over the last few minutes and a
//    price pressing its window high is showing continuing demand, which is
//    the one signal a bonding curve gives for free. Entries are small
//    (0.05 SOL of the 10 SOL capital, at most 5 at once, so even a total
//    wipeout of every position is ~2.5% drawdown, far under the 50% cap;
//    dev-window grading showed gap-downs blow through stops, which is why
//    the stake is this small and the entry filters this strict),
//    exits are mechanical (take-profit, stop-loss, trailing stop, time
//    stop), and each mint is traded at most once so slots recycle into new
//    coins instead of churning one name.
//
// Fee arithmetic drives the thresholds: protocol+creator fees are about
// 125 bps per side, so a round trip needs roughly +2.6% before it makes a
// lamport, plus 0.000105 SOL of tx fees per order. That is why the stake is
// 0.05 SOL rather than the 0.01 SOL guardrail minimum (at 0.01 SOL the tx
// fees alone are ~2% of the round trip) and why the take-profit sits at
// +25%: small scalps cannot clear the fee hurdle reliably, so the bot only
// stays in trades that are actually moving.
//
// Guardrail insurance: the bar is a >=0.01 SOL round trip on >=20 coins.
// If the momentum entries are not keeping pace (one completed round trip per
// ~7000 slots, capped at 22), the bot spends a 0.02 SOL "probe" on the most
// liquid curve it has not touched and sells it as soon as the buy lands.
// A probe costs roughly 0.0007 SOL in fees; missing the guardrail ranks the
// entry below every entry that meets it, so the probe is cheap insurance.
//
// Deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. Same batches in, same
// orders out, byte for byte.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---- parameters -----------------------------------------------------------
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 5n) / 100n; // 0.05 SOL: dev grading showed gap-downs blow through stops, so size down
const MIN_ENTRY_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL: below this, fees eat the trade
const PROBE_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL, safely over the 0.01 guardrail buy
const MIN_AGE_SLOTS = 150; // let the launch bundle settle before judging a curve
const WINDOW_SLOTS = 300; // ~2 minutes of tape
const MIN_REAL_SOL = 10; // curve must already hold real SOL (liquidity + size cap headroom)
const MAX_REAL_SOL = 62; // stay clear of the completion cliff near ~85 SOL
const MIN_NET_INFLOW_SOL = 3;
const MIN_BUYS = 20;
const MIN_BUYERS = 12;
const MIN_BUY_SHARE = 0.7; // buy SOL / all SOL in window
const MIN_PRICE_UP = 0.03;
const MAX_PRICE_UP = 0.35; // already ran too far in one window: chasing
const NEAR_HIGH = 0.97; // price at least 97% of window high
const MAX_BUYER_SHARE = 0.45; // one wallet dominating buys smells like a bundle
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 600;
const TAKE_PROFIT = 1.25; // value / cost
const STOP_LOSS = 0.9;
const TRAIL_ARM = 1.12; // trailing stop arms once value/cost reached this
const TRAIL_DROP = 0.92; // exit if value falls to 92% of its peak
const TIME_STOP_SLOTS = 1500; // ~10 minutes, then free the slot
const PROBE_PACE_SLOTS = 7000; // one round trip per this many slots keeps the guardrail pace
const PROBE_TARGET = 22; // a little over the 20-coin bar

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

const tapes = new Map<Pubkey, TapeTrade[]>();
const attempted = new Set<Pubkey>(); // one entry per mint, ever (probes included)
const probeMints = new Set<Pubkey>();
const forceExit = new Set<Pubkey>(); // exit decided; keep selling until flat
const entrySlot = new Map<Pubkey, number>();
const peakRatio = new Map<Pubkey, number>();
const boughtEnough = new Set<Pubkey>(); // filled buys of >= 0.01 SOL
let completedRoundTrips = 0;
let firstSlot = -1;
let lastProbeCheckSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function recordTape(batch: Batch): Set<Pubkey> {
  const traded = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    traded.add(e.mint);
    let tape = tapes.get(e.mint);
    if (tape === undefined) {
      tape = [];
      tapes.set(e.mint, tape);
    }
    tape.push({
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(BigInt(e.sol_amount)) / 1e9,
      user: e.user,
      price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
    });
    // Keep a little more than one window so the window start price exists.
    const cutoff = batch.slot - WINDOW_SLOTS * 2;
    while (tape.length > 0 && tape[0].slot < cutoff) tape.shift();
    if (tape.length > 400) tape.splice(0, tape.length - 400);
  }
  return traded;
}

function trackFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      entrySlot.set(f.mint, f.slot);
      if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtEnough.add(f.mint);
    } else if (boughtEnough.has(f.mint)) {
      boughtEnough.delete(f.mint);
      completedRoundTrips += 1;
      forceExit.delete(f.mint);
      peakRatio.delete(f.mint);
      entrySlot.delete(f.mint);
    }
  }
}

interface Signal {
  mint: Pubkey;
  netInflow: number;
}

function momentumSignal(state: BotState, mint: Pubkey): Signal | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || curve.created_slot === null) return null;
  if (state.slot - curve.created_slot < MIN_AGE_SLOTS) return null;
  const realSol = Number(curve.real_quote_reserves) / 1e9;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;

  const tape = tapes.get(mint);
  if (tape === undefined) return null;
  const from = state.slot - WINDOW_SLOTS;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let firstPrice = 0;
  let highPrice = 0;
  let lastPrice = 0;
  const buyerSol = new Map<Pubkey, number>();
  for (const t of tape) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > highPrice) highPrice = t.price;
    lastPrice = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  const netInflow = buySol - sellSol;
  if (buys < MIN_BUYS || buyerSol.size < MIN_BUYERS) return null;
  if (netInflow < MIN_NET_INFLOW_SOL) return null;
  if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < MIN_BUY_SHARE) return null;
  if (firstPrice <= 0 || lastPrice <= 0 || highPrice <= 0) return null;
  const priceUp = lastPrice / firstPrice - 1;
  if (priceUp < MIN_PRICE_UP || priceUp > MAX_PRICE_UP) return null;
  if (lastPrice < highPrice * NEAR_HIGH) return null;
  let biggestBuyer = 0;
  for (const sol of buyerSol.values()) if (sol > biggestBuyer) biggestBuyer = sol;
  if (buySol > 0 && biggestBuyer / buySol > MAX_BUYER_SHARE) return null;
  return { mint, netInflow };
}

function exitOrders(state: BotState, orders: OrderInput[]): void {
  const pendingSell = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let sell = forceExit.has(mint) || probeMints.has(mint);
    if (!sell && holding.cost_lamports > 0n) {
      const value = Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = value / Number(holding.cost_lamports);
      const peak = Math.max(peakRatio.get(mint) ?? 0, ratio);
      peakRatio.set(mint, peak);
      const heldSlots = state.slot - (entrySlot.get(mint) ?? state.slot);
      sell =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (peak >= TRAIL_ARM && ratio <= peak * TRAIL_DROP) ||
        heldSlots >= TIME_STOP_SLOTS;
    }
    if (sell) {
      forceExit.add(mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
}

function probeOrder(state: BotState, orders: OrderInput[]): void {
  if (firstSlot < 0) return;
  const elapsed = state.slot - firstSlot;
  if (elapsed < PROBE_PACE_SLOTS) return;
  if (state.slot - lastProbeCheckSlot < 100) return;
  lastProbeCheckSlot = state.slot;
  const paceTarget = Math.min(PROBE_TARGET, Math.floor(elapsed / PROBE_PACE_SLOTS));
  const inFlight = state.committedPositionCount();
  if (completedRoundTrips + inFlight >= paceTarget) return;
  if (inFlight >= state.hello.caps.max_open_positions) return;
  for (const p of state.pending.values()) if (p.order.side === 'buy') return; // one probe at a time

  // Most liquid untouched curve that traded recently: the probe should fill
  // and exit cleanly, its job is the round trip, not a view on the coin.
  let best: Pubkey | null = null;
  let bestReal = 0n;
  for (const curve of state.curves.values()) {
    if (curve.complete || attempted.has(curve.mint) || state.positions.has(curve.mint)) continue;
    if (state.slot - curve.reserves_slot > 50) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < 5 || realSol > 70) continue;
    if (state.maxBuyLamports(curve.mint) < PROBE_LAMPORTS) continue;
    if (curve.real_quote_reserves > bestReal) {
      bestReal = curve.real_quote_reserves;
      best = curve.mint;
    }
  }
  if (best === null) return;
  const tx = state.txFeeLamports();
  if (state.freeCashLamports() < PROBE_LAMPORTS + tx) return;
  attempted.add(best);
  probeMints.add(best);
  orders.push({ side: 'buy', mint: best, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    trackFills(batch);
    const traded = recordTape(batch);
    const orders: OrderInput[] = [];

    exitOrders(state, orders);

    // Entries: strongest net inflow first, one per mint, slots and cash permitting.
    const signals: Signal[] = [];
    for (const mint of traded) {
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      const signal = momentumSignal(state, mint);
      if (signal !== null) signals.push(signal);
    }
    signals.sort((a, b) => b.netInflow - a.netInflow || (a.mint < b.mint ? -1 : 1));

    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const signal of signals) {
      if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(signal.mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_ENTRY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      attempted.add(signal.mint);
      orders.push({ side: 'buy', mint: signal.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
    }

    if (orders.length < caps.max_orders_per_batch) probeOrder(state, orders);
    return orders;
  },
});
