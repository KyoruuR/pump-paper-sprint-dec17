// Pump.fun 6H paper sprint bot (hello, batch, orders, slot protocol: agent-fun/replay/v2).
//
// Idea, from analysing the kit's dev window offline: most fresh coins bleed out, and the
// median coin that reaches a few SOL of real reserve is down double digits minutes later,
// while the mean is carried by a small tail of runners. So this bot only buys coins that
// have already proven real demand (real SOL reserve in a mid band, broad-based buying in
// the last ~100 slots, price rising but not vertical, creator not seen selling), sizes
// each buy at the harness cap up to a small fixed stake, cuts losers fast, and lets
// winners run under a tight trailing stop instead of a fixed take-profit: in the dev
// window, capping gains at +30..+100% destroyed the tail that pays for the losers.
// Paper money only; deterministic (no clock, no randomness, no network).

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const WINDOW_SLOTS = 100; // lookback for buy/sell pressure
const MIN_REAL_SOL = 8; // proven demand: real reserve at least this
const MAX_REAL_SOL = 35; // past this the easy part of the curve is gone
const MAX_AGE_SLOTS = 3000; // only young coins
const MIN_BUY_VOL_SOL = 1.0; // buy volume inside the window
const MIN_BUY_SELL_RATIO = 2.5; // buyers clearly in control
const MIN_BUYERS = 5; // broad-based, not one wallet painting
const MAX_SINGLE_BUYER_SHARE = 0.45; // no single buyer dominating the window
const MIN_WINDOW_CHANGE = 0.05; // price rising over the window
const MAX_WINDOW_CHANGE = 1.2; // but not already vertical
const MAX_STAKE_LAMPORTS = 120_000_000n; // 0.12 SOL, further capped by the harness
const MIN_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL, above the 0.01 round-trip bar
const BUY_SLIPPAGE_BPS = 800; // refuse to chase a price that ran during latency

// Exit rules.
const STOP_LOSS = 0.07; // cut at -7% versus all-in cost
const TRAIL_ARM = 0.12; // trailing stop arms once up +12%
const TRAIL_GIVEBACK = 0.15; // sell 15% below the peak price
const MAX_HOLD_SLOTS = 500; // time exit: momentum here decays in minutes
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill

interface TradeTick {
  slot: number;
  isBuy: boolean;
  lamports: number;
  user: string;
  price: number;
}

interface CoinTrack {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  ticks: TradeTick[];
}

interface OpenTrade {
  entrySlot: number;
  peakPrice: number;
  sellSent: boolean;
}

const tracks = new Map<string, CoinTrack>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();

function trackFor(mint: string): CoinTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, creator: null, creatorSold: false, ticks: [] };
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

    // Fold this batch's events into our per-coin tracks.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = trackFor(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = trackFor(e.mint);
        if (t.creator === null) t.creator = e.creator;
        if (!e.is_buy && e.user === t.creator) t.creatorSold = true;
        t.ticks.push({
          slot: e.slot,
          isBuy: e.is_buy,
          lamports: Number(BigInt(e.quote_amount)),
          user: e.user,
          price: curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        tradedThisBatch.add(e.mint);
      }
    }

    // Prune stale tracks so memory stays bounded over a long replay.
    if (batch.seq % 2000 === 1999) {
      for (const [mint, t] of tracks) {
        const last = t.ticks.length > 0 ? t.ticks[t.ticks.length - 1].slot : (t.createdSlot ?? slot);
        if (slot - last > 20_000 && !state.positions.has(mint)) tracks.delete(mint);
      }
    }

    // Exits first: they free position slots and cash for new entries.
    for (const [mint, holding] of state.positions) {
      let trade = openTrades.get(mint);
      if (trade === undefined) {
        trade = { entrySlot: slot, peakPrice: 0, sellSent: false };
        openTrades.set(mint, trade);
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || trade.sellSent) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      // All-in entry price per token (cost includes curve and tx fees).
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const ret = price / entryPrice - 1;
      const peakRet = trade.peakPrice / entryPrice - 1;
      const heldSlots = slot - trade.entrySlot;
      const stopHit = ret <= -STOP_LOSS;
      const trailHit = peakRet >= TRAIL_ARM && price <= trade.peakPrice * (1 - TRAIL_GIVEBACK);
      const timeHit = heldSlots >= MAX_HOLD_SLOTS;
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
    // Forget trades whose position is gone (sold, completed or flattened).
    for (const mint of [...openTrades.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingSell = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
        if (!pendingSell) openTrades.delete(mint);
      }
    }

    // Entries: score every coin that traded in this batch, best pressure first.
    interface Candidate {
      mint: string;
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
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (t.createdSlot !== null && slot - t.createdSlot > MAX_AGE_SLOTS) continue;

      const win = t.ticks.filter((x) => x.slot > slot - WINDOW_SLOTS);
      if (win.length === 0) continue;
      let buyVol = 0;
      let sellVol = 0;
      let biggestBuy = 0;
      const buyers = new Set<string>();
      for (const x of win) {
        if (x.isBuy) {
          buyVol += x.lamports;
          buyers.add(x.user);
          if (x.lamports > biggestBuy) biggestBuy = x.lamports;
        } else {
          sellVol += x.lamports;
        }
      }
      if (buyVol < MIN_BUY_VOL_SOL * SOL) continue;
      if (buyVol < MIN_BUY_SELL_RATIO * Math.max(sellVol, 1)) continue;
      if (buyers.size < MIN_BUYERS) continue;
      if (biggestBuy > MAX_SINGLE_BUYER_SHARE * buyVol) continue;
      const priceNow = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const priceStart = win[0].price;
      if (priceStart <= 0 || priceNow <= 0) continue;
      const change = priceNow / priceStart - 1;
      if (change < MIN_WINDOW_CHANGE || change > MAX_WINDOW_CHANGE) continue;

      const cap = state.maxBuyLamports(mint);
      const stake = cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      const ratio = buyVol / Math.max(sellVol, 1);
      const score = (buyVol / SOL) * Math.min(ratio, 10) * Math.min(buyers.size, 20);
      candidates.push({ mint, score, stake });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch will free their slots once filled; do not count on it yet.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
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
      openTrades.set(c.mint, { entrySlot: slot, peakPrice: 0, sellSent: false });
      freeCash -= c.stake + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});
