// Pump.fun 6H paper sprint bot (hello, batch, orders, slot protocol: agent-fun/replay/v2).
//
// What the kit's dev window taught, after building a latency-aware simulator that
// reproduces the official grade: chasing momentum is deeply negative (median coin
// bleeds, round-trip fees are ~3%, and fills land 2 slots after the decision), and
// capping winners with a take-profit or a tight trailing stop destroys the small
// tail of runners that pays for everything. So this bot buys cheap lottery tickets
// instead, in three situations, with a tight stop and no take-profit:
//   1. early strength: a young coin (<=300 slots) that already holds 3-6 SOL of real
//      reserve with broad buying in the last 30 slots;
//   2. deep dip: a coin 50-90% below its peak with buyers stepping back in;
//   3. launch: a coin in its creation slot already holding 1-1.82 SOL real reserve.
// Buys use zero slippage tolerance, so a fill only happens if the price did not run
// away during the 2-slot latency (a free limit-order effect; rejected orders cost
// nothing). Losers are cut at -5%, positions time out after 600 slots, and a
// trailing stop only arms after +150%. The one aggressive rule: add to a position
// that is already up >=50%, in capped steps up to 0.5 SOL total, because the order
// cap (1% of real reserve per batch) otherwise keeps winning stakes tiny exactly
// when the coin proves itself. Paper money only; deterministic, no clock/network.

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 30;
const MAX_STAKE_LAMPORTS = 120_000_000n; // 0.12 SOL per order, harness cap may bind lower
const MIN_STAKE_LAMPORTS = 10_000_000n; // 0.01 SOL, the round-trip guardrail minimum
const BUY_SLIPPAGE_BPS = 0; // fill only if price did not rise during latency
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill

const STOP_LOSS = 0.05;
const TRAIL_ARM = 1.5; // trailing stop arms only after +150%
const TRAIL_GIVEBACK = 0.4;
const MAX_HOLD_SLOTS = 600;
const ADDON_EVERY_SLOTS = 15;
const ADDON_MIN_RETURN = 0.5; // only add to clear winners
const ADDON_MAX_TOTAL_LAMPORTS = 500_000_000n; // 0.5 SOL total cost per coin

interface TradeTick {
  slot: number;
  isBuy: boolean;
  lamports: number;
  user: string;
}

interface CoinTrack {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  peakPrice: number;
  ticks: TradeTick[];
}

interface OpenTrade {
  entrySlot: number;
  peakPrice: number;
  lastBuySlot: number;
  sellSent: boolean;
}

const tracks = new Map<string, CoinTrack>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();

function trackFor(mint: string): CoinTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, creator: null, creatorSold: false, peakPrice: 0, ticks: [] };
    tracks.set(mint, t);
  }
  return t;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const tradedThisBatch = new Set<string>();

    // A sell that was rejected or whose tx failed must be retried, not forgotten.
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status !== 'filled') {
        const trade = openTrades.get(f.mint);
        if (trade !== undefined) trade.sellSent = false;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = trackFor(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.creator;
        const p = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > t.peakPrice) t.peakPrice = p;
      } else if (e.event === 'TradeEvent') {
        const t = trackFor(e.mint);
        if (t.creator === null) t.creator = e.creator;
        if (!e.is_buy && e.user === t.creator) t.creatorSold = true;
        const p = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > t.peakPrice) t.peakPrice = p;
        t.ticks.push({
          slot: e.slot,
          isBuy: e.is_buy,
          lamports: Number(BigInt(e.quote_amount)),
          user: e.user,
        });
        // Keep only the lookback window so hot coins stay cheap to scan.
        while (t.ticks.length > 0 && t.ticks[0].slot <= e.slot - WINDOW_SLOTS) t.ticks.shift();
        tradedThisBatch.add(e.mint);
      }
    }

    if (batch.seq % 2000 === 1999) {
      for (const [mint, t] of tracks) {
        const last = t.ticks.length > 0 ? t.ticks[t.ticks.length - 1].slot : (t.createdSlot ?? slot);
        if (slot - last > 20_000 && !state.positions.has(mint)) tracks.delete(mint);
      }
    }

    // Exits first, then add-ons to winners, then new tickets.
    for (const [mint, holding] of state.positions) {
      let trade = openTrades.get(mint);
      if (trade === undefined) {
        trade = { entrySlot: slot, peakPrice: 0, lastBuySlot: slot, sellSent: false };
        openTrades.set(mint, trade);
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || trade.sellSent) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const ret = price / entryPrice - 1;
      const peakRet = trade.peakPrice / entryPrice - 1;
      const stopHit = ret <= -STOP_LOSS;
      const trailHit = peakRet >= TRAIL_ARM && price <= trade.peakPrice * (1 - TRAIL_GIVEBACK);
      const timeHit = slot - trade.entrySlot >= MAX_HOLD_SLOTS;
      if ((stopHit || trailHit || timeHit) && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        trade.sellSent = true;
      }
    }
    for (const mint of [...openTrades.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingSell = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
        if (!pendingSell) openTrades.delete(mint);
      }
    }

    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Add to clear winners in capped steps.
    for (const [mint, holding] of state.positions) {
      const trade = openTrades.get(mint);
      const curve = state.curves.get(mint);
      if (trade === undefined || curve === undefined || curve.complete || trade.sellSent) continue;
      if (slot - trade.lastBuySlot < ADDON_EVERY_SLOTS) continue;
      if (holding.cost_lamports >= ADDON_MAX_TOTAL_LAMPORTS) continue;
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (pendingBuy) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (price <= 0 || price / entryPrice - 1 < ADDON_MIN_RETURN) continue;
      const cap = state.maxBuyLamports(mint);
      const room = ADDON_MAX_TOTAL_LAMPORTS - holding.cost_lamports;
      let stake = cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS;
      if (stake > room) stake = room;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < stake + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      trade.lastBuySlot = slot;
      freeCash -= stake + txFee;
    }

    // New tickets.
    interface Candidate {
      mint: string;
      priority: number;
      score: number;
      stake: bigint;
    }
    const candidates: Candidate[] = [];
    for (const mint of tradedThisBatch) {
      if (tradedMints.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (curve === undefined || t === undefined || curve.complete || t.creatorSold) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const age = t.createdSlot === null ? Number.MAX_SAFE_INTEGER : slot - t.createdSlot;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      let buyVol = 0;
      let sellVol = 0;
      const buyers = new Set<string>();
      for (const x of t.ticks) {
        if (x.slot <= slot - WINDOW_SLOTS) continue;
        if (x.isBuy) {
          buyVol += x.lamports;
          buyers.add(x.user);
        } else {
          sellVol += x.lamports;
        }
      }
      const drawdown = t.peakPrice > 0 ? price / t.peakPrice - 1 : 0;
      const earlyOk =
        age <= 300 && realSol >= 3 && realSol <= 6 &&
        buyVol >= 1 * SOL && buyVol >= 2 * Math.max(sellVol, 1) && buyers.size >= 5;
      const dipOk =
        realSol >= 5 && drawdown <= -0.5 && drawdown >= -0.9 &&
        buyVol >= 0.5 * SOL && buyVol >= 1.5 * Math.max(sellVol, 1) && buyers.size >= 3;
      const launchOk = age === 0 && realSol >= 1 && realSol <= 1.82;
      if (!earlyOk && !dipOk && !launchOk) continue;

      const cap = state.maxBuyLamports(mint);
      const stake = cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      candidates.push({
        mint,
        priority: earlyOk ? 3 : dipOk ? 2 : 1,
        score: buyVol,
        stake,
      });
    }
    candidates.sort(
      (a, b) => b.priority - a.priority || b.score - a.score || (a.mint < b.mint ? -1 : 1),
    );

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const c of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < c.stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      tradedMints.add(c.mint);
      openTrades.set(c.mint, {
        entrySlot: slot,
        peakPrice: 0,
        lastBuySlot: slot,
        sellSent: false,
      });
      freeCash -= c.stake + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});
