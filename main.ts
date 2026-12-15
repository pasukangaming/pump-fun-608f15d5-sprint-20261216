// Quiet Second-Wave Scalper — pump.fun 6H paper trading (agent-fun/replay/v2).
//
// Idea, in one breath: most fresh pump.fun coins die, and buying the first
// vertical candle mostly means donating exit liquidity to whoever was early.
// So this bot waits for a *second* wave — a young coin that already has a
// few SOL of real reserve, has not run too far from where we first saw it,
// and is still attracting broad, mostly-buy flow right now — then takes a
// tiny position with hard, asymmetric exits. Stakes are deliberately small
// (under the 1%-of-reserve order cap) and spread over many coins, because
// the guardrail needs round trips of >= 0.01 SOL on >= 20 coins while the
// prize needs net PnL > 0 after fees: survival and diversification first,
// hero trades never.
//
// A pace keeper watches the distinct-coin count. If confirmed entries lag
// a linear pace toward ~22 coins over the 6h window, it places tiny probe
// trades on the healthiest available coins and exits them quickly, so the
// distinct-mints guardrail is met even in a quiet window. An equity floor
// stops all new entries if marked equity falls too far, keeping maximum
// drawdown far inside the 50% guardrail.
//
// Deterministic: no clock, no environment, no Math.random. All decisions
// come from batch events, fills, marks and account state.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MIN_ROUND_TRIP = 0.0105; // guardrail counts buys >= 0.01 SOL; stay above it
const CONFIRMED_STAKE = 0.0125;
const PROBE_STAKE = 0.012;
const MAX_CONCURRENT = 4;
const MAX_ENTRIES = 240;
const EQUITY_FLOOR_SOL = 9.25; // capital is 10 SOL; stop entering below this
const TARGET_COINS = 22;
const PACE_SLOTS_PER_COIN = 2500; // ~6h is roughly 54k slots

interface TradeTick {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface PricePoint {
  slot: number;
  price: number;
}

interface CoinWatch {
  firstPrice: number;
  ticks: TradeTick[];
  prices: PricePoint[];
}

interface PositionMeta {
  entrySlot: number;
  probe: boolean;
  peakValueRatio: number;
}

const watches = new Map<string, CoinWatch>();
const metas = new Map<string, PositionMeta>();
const entered = new Set<string>();
const cooldownUntil = new Map<string, number>();
let firstSlot: number | null = null;
let entryCount = 0;

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realReserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function watchFor(state: BotState, mint: string): CoinWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { firstPrice: curvePrice(state, mint), ticks: [], prices: [] };
    watches.set(mint, w);
  }
  return w;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  biggestBuy: number;
}

function flowOver(w: CoinWatch, now: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of w.ticks) {
    if (t.slot < now - window) continue;
    if (t.buy) {
      buySol += t.sol;
      buys += 1;
      buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellSol += t.sol;
    }
  }
  return { buySol, sellSol, buys, buyers: buyers.size, biggestBuy };
}

function momentumOver(w: CoinWatch, now: number, lag: number, current: number): number | null {
  let past: PricePoint | null = null;
  for (const p of w.prices) {
    if (p.slot <= now - lag) past = p;
    else break;
  }
  if (!past || past.price <= 0) return null;
  return current / past.price - 1;
}

function markedEquitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += (Number(holding.token_amount) * curvePrice(state, mint)) / SOL;
  }
  return equity;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const w = watchFor(state, e.mint);
    const price = curvePrice(state, e.mint);
    if (w.firstPrice <= 0 && price > 0) w.firstPrice = price;
    w.ticks.push({
      slot: e.slot,
      sol: Number(BigInt(e.quote_amount)) / SOL,
      buy: e.is_buy,
      user: e.user,
    });
    // Keep roughly the last 260 slots of flow; older ticks only cost memory.
    while (w.ticks.length > 0 && w.ticks[0].slot < batch.slot - 260) w.ticks.shift();
    const last = w.prices[w.prices.length - 1];
    if (price > 0 && (!last || e.slot - last.slot >= 8)) {
      w.prices.push({ slot: e.slot, price });
      if (w.prices.length > 60) w.prices.splice(0, w.prices.length - 60);
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status !== 'filled') {
      // A refused entry should not burn the coin forever, but do not hammer it.
      entered.delete(f.mint);
      metas.delete(f.mint);
      cooldownUntil.set(f.mint, batch.slot + 600);
    }
  }
  return touched;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let meta = metas.get(mint);
    if (!meta) {
      meta = { entrySlot: batch.slot, probe: false, peakValueRatio: 1 };
      metas.set(mint, meta);
    }
    const valueSol = (Number(holding.token_amount) * curvePrice(state, mint)) / SOL;
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const ratio = valueSol / costSol;
    if (ratio > meta.peakValueRatio) meta.peakValueRatio = ratio;
    const held = batch.slot - meta.entrySlot;
    const w = watches.get(mint);
    const recent = w ? flowOver(w, batch.slot, 100) : null;
    const sellShare =
      recent && recent.buySol + recent.sellSol > 0
        ? recent.sellSol / (recent.buySol + recent.sellSol)
        : 0;

    const takeProfit = ratio >= 1.45;
    const stopLoss = ratio <= 0.93;
    const trailing =
      meta.peakValueRatio >= 1.12 && ratio <= meta.peakValueRatio * 0.95;
    const flowFlip = held >= 40 && sellShare >= 0.62 && ratio < 1.1;
    const probeTime = meta.probe && held >= 320;
    const softTime = !meta.probe && held >= 1800 && ratio < 1.05;
    const hardTime = held >= 4200;

    if (takeProfit || stopLoss || trailing || flowFlip || probeTime || softTime || hardTime) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  probe: boolean;
}

function confirmedCandidate(state: BotState, mint: string, now: number): Candidate | null {
  const curve = state.curves.get(mint);
  const w = watches.get(mint);
  if (!curve || !w || curve.complete) return null;
  const age = curve.created_slot === null ? 999 : now - curve.created_slot;
  if (age < 150 || age > 3000) return null;
  const reserve = realReserveSol(state, mint);
  if (reserve < 4 || reserve > 20) return null;
  const price = curvePrice(state, mint);
  if (price <= 0 || w.firstPrice <= 0) return null;
  const runup = price / w.firstPrice;
  if (runup > 1.7) return null;
  const flow = flowOver(w, now, 160);
  if (flow.buySol < 2.2 || flow.buys < 6 || flow.buyers < 6) return null;
  const total = flow.buySol + flow.sellSol;
  if (total <= 0 || flow.buySol / total < 0.82) return null;
  if (flow.biggestBuy > 0.5 * flow.buySol) return null;
  const momentum = momentumOver(w, now, 80, price);
  if (momentum === null || momentum < 0.02 || momentum > 0.11) return null;
  const score = flow.buySol * (flow.buySol / total) * Math.min(flow.buyers, 12) - runup;
  return { mint, score, probe: false };
}

function probeCandidate(state: BotState, mint: string, now: number): Candidate | null {
  const curve = state.curves.get(mint);
  const w = watches.get(mint);
  if (!curve || !w || curve.complete) return null;
  const age = curve.created_slot === null ? 999 : now - curve.created_slot;
  if (age > 6000) return null;
  const reserve = realReserveSol(state, mint);
  if (reserve < 2.2) return null;
  const price = curvePrice(state, mint);
  if (price <= 0 || w.firstPrice <= 0) return null;
  if (price / w.firstPrice > 3.2) return null;
  const flow = flowOver(w, now, 120);
  if (flow.buySol < 0.3) return null;
  const total = flow.buySol + flow.sellSol;
  if (total <= 0 || flow.buySol / total < 0.62) return null;
  return { mint, score: reserve + flow.buySol, probe: true };
}

function entryOrders(
  state: BotState,
  batch: Batch,
  touched: string[],
  slotsLeft: number,
): OrderInput[] {
  if (slotsLeft <= 0 || entryCount >= MAX_ENTRIES) return [];
  if (markedEquitySol(state) < EQUITY_FLOOR_SOL) return [];
  const now = batch.slot;
  const elapsed = firstSlot === null ? 0 : now - firstSlot;
  const paceDue = Math.min(TARGET_COINS, Math.floor(elapsed / PACE_SLOTS_PER_COIN) + 1);
  const behindPace = entered.size < paceDue && entered.size < TARGET_COINS;

  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (entered.has(mint) || state.positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > now) continue;
    const confirmed = confirmedCandidate(state, mint, now);
    if (confirmed) {
      candidates.push(confirmed);
    } else if (behindPace) {
      const probe = probeCandidate(state, mint, now);
      if (probe) candidates.push(probe);
    }
  }
  // Confirmed entries first, then probes; score breaks ties, mint keeps it stable.
  candidates.sort((a, b) => {
    if (a.probe !== b.probe) return a.probe ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    return a.mint < b.mint ? -1 : 1;
  });

  const orders: OrderInput[] = [];
  let freeCash = Number(state.freeCashLamports()) / SOL;
  for (const cand of candidates) {
    if (orders.length >= slotsLeft) break;
    // Probes exist only to keep the coin-count pace: one at a time is plenty.
    if (cand.probe && orders.some((o) => o.side === 'buy')) break;
    const wanted = cand.probe ? PROBE_STAKE : CONFIRMED_STAKE;
    const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
    const stake = Math.min(wanted, capSol * 0.95);
    if (stake < MIN_ROUND_TRIP) continue;
    if (freeCash < stake + 0.001) break;
    freeCash -= stake + 0.0002;
    entered.add(cand.mint);
    entryCount += 1;
    metas.set(cand.mint, { entrySlot: now, probe: cand.probe, peakValueRatio: 1 });
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(stake * SOL)),
      max_slippage_bps: 700,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const touched = ingest(state, batch);
    const sells = exitOrders(state, batch);
    const committed = state.committedPositionCount();
    const room = Math.max(0, Math.min(MAX_CONCURRENT, state.hello.caps.max_open_positions) - committed);
    const batchRoom = Math.max(0, state.hello.caps.max_orders_per_batch - sells.length);
    const buys = entryOrders(state, batch, touched, Math.min(room, batchRoom));
    return [...sells, ...buys];
  },
});
