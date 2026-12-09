// Pump.fun 6H Paper Sprint — scalp + completer-runner.
//
// Strategy (chosen by backtest on the frozen dev window with a calibrated
// slot-based replay simulator that reproduces the real grader within ~10%,
// then verified with the kit's own replay grader):
//
// The dev data is dominated by two facts. First, 28 of 35 completing coins
// migrate in their creation slot and can never be bought (a buy decided on
// the create batch fills after the curve already completed). The money is in
// the few late completers (7 in 24h), which run ~14.7x from create price over
// 350-2200 slots. Second, everything else mean-reverts: buying a pumped coin
// and holding it loses ~5% per round trip after the 2-slot latency and fees.
//
// So the bot does two things at once, per coin:
//   * Entry (selective): age <= 100 slots, real SOL reserve >= 10 SOL and
//     price >= 2x the create price. Only ~216 coins in 24h qualify, but all
//     7 late completers are among them.
//   * Scalp: sell half the position at +3% (banks a small win and de-risks),
//     or sell everything at -10%.
//   * Runner: the remaining half rides with a breakeven stop (sell if it ever
//     falls back to cost), a 40% trailing stop armed at +100%, a 5000-slot
//     hold limit and a stagnation exit (after 1500 slots, out if under +20%).
//     Pyramid adds fire only on proven strength: real reserve >= 35/50/65
//     SOL with price +30%/+25%/+25% from the last add, sizes 0.15/0.25/0.35
//     SOL, total invested per coin capped at 0.80 SOL. Junk pumps rarely
//     reach those reserves, so adds go almost entirely into real runners.
//   * Initial stake 0.04 SOL: big enough that a completer's runner half pays,
//     small enough that the ~200 losing coins cost little.
//
// Guardrails: at most 5 open positions, no shorts, no leverage, at most 16
// orders per batch. Dev window: ~216 distinct coins (final 6h window scales
// to ~54, above the 20-coin minimum), max drawdown ~5%.
//
// Deterministic by construction: no clock, no randomness, no network; all
// iteration is over insertion-ordered maps fed by the batch stream, so the
// two graded executions produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

// Entry rules.
const MAX_AGE_SLOTS = 100;
const MIN_REAL_SOL = 10;
const MIN_RUNUP = 2.0; // price >= 2x the create price
const STAKE_SOL = 0.04;
const MIN_BUY_SOL = 0.01;
const COOLDOWN_SLOTS = 300;
// Scalp phase.
const SCALP_TP = 0.03; // sell half at +3%
const SCALP_SL = 0.10; // sell all at -10%
// Runner phase.
const BE_SL = 0.0; // sell all if back to cost
const TRAIL = 0.4; // -40% from peak
const TRAIL_ARM = 1.0; // arms once +100%
const MAX_HOLD_SLOTS = 5000;
const STAG_SLOTS = 1500;
const STAG_MULT = 1.2; // out if under +20% after the stagnation window
const MAX_INVEST_SOL = 0.8;
// Add ladder: [min real SOL, price step vs last add, size SOL].
const ADD_LADDER: Array<[number, number, number]> = [
  [35, 1.3, 0.15],
  [50, 1.25, 0.25],
  [65, 1.25, 0.35],
];
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 10_000;

interface Book {
  opened: number;
  peakValue: number; // best close value seen, SOL
  invested: number; // SOL sent in buys (fees included)
  lastPrice: number; // price at the last buy decision
  step: number; // adds taken so far
  scalped: boolean; // the +3% half-sale has happened
  filled: boolean; // at least one buy of this position filled
}

const books = new Map<Pubkey, Book>();
const lastExit = new Map<Pubkey, number>();
const createPrice = new Map<Pubkey, number>();

/** Close value of a position now, in SOL, curve + tx fees deducted. */
function closeValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  if (pos === undefined) return 0;
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return Math.max(((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - FEE) - tx, 0);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const orders: OrderInput[] = [];

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createPrice.set(e.mint, Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves));
      }
    }

    // Reconcile books with the account: a buy that was rejected/failed, or a
    // position the harness closed (complete / flatten), drops its book.
    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
      else pendingSell.add(po.order.mint);
    }
    for (const [mint, book] of books) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        books.delete(mint);
        if (book.filled) lastExit.set(mint, now);
      }
    }

    // Exits: scalp phase first, then runner phase.
    for (const [mint, book] of books) {
      const pos = state.positions.get(mint);
      if (pos === undefined || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = closeValue(state, mint);
      if (value > book.peakValue) book.peakValue = value;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (!book.scalped) {
        if (value >= cost * (1 + SCALP_TP)) {
          const half = pos.token_amount / 2n;
          if (half > 0n && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
          book.scalped = true;
          book.peakValue = value;
          continue;
        }
        if (value <= cost * (1 - SCALP_SL)) {
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          continue;
        }
      } else {
        let exit = false;
        if (value <= cost * (1 - BE_SL)) exit = true;
        else if (book.peakValue >= cost * (1 + TRAIL_ARM) && value <= book.peakValue * (1 - TRAIL)) exit = true;
        else if (now - book.opened > MAX_HOLD_SLOTS) exit = true;
        else if (now - book.opened > STAG_SLOTS && value < cost * STAG_MULT) exit = true;
        if (!exit) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // Runner adds: only into proven strength (large real reserve + higher price).
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    for (const [mint, book] of books) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      if (pos === undefined || !book.scalped || !book.filled || pendingBuy.has(mint)) continue;
      if (book.step >= ADD_LADDER.length) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = closeValue(state, mint);
      if (value <= Number(pos.cost_lamports) / LAMPORTS * (1 - BE_SL)) continue;
      const [minReal, stepMult, size] = ADD_LADDER[book.step]!;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < minReal) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price < book.lastPrice * stepMult) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(size, capSol, MAX_INVEST_SOL - book.invested);
      if (amount < MIN_BUY_SOL || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      book.invested += amount;
      book.lastPrice = price;
      book.step += 1;
    }

    // Entries: young, liquid, already 2x from create.
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (seen.has(e.mint)) continue;
      seen.add(e.mint);
      if (books.has(e.mint) || pendingBuy.has(e.mint) || state.positions.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete || curve.created_slot === null) continue;
      if (now - curve.created_slot > MAX_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_SOL) continue;
      const cp = createPrice.get(e.mint);
      if (cp === undefined) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price < cp * MIN_RUNUP) continue;
      const last = lastExit.get(e.mint);
      if (last !== undefined && now - last < COOLDOWN_SLOTS) continue;
      const capSol = Number(state.maxBuyLamports(e.mint)) / LAMPORTS;
      const amount = Math.min(STAKE_SOL, capSol);
      if (amount < MIN_BUY_SOL || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slotsLeft -= 1;
      books.set(e.mint, { opened: now, peakValue: 0, invested: amount, lastPrice: price, step: 0, scalped: false, filled: false });
    }

    // Mark books filled once their position shows up.
    for (const [mint, book] of books) {
      if (state.positions.has(mint)) book.filled = true;
    }
    return orders;
  },
});
