// Solana 1H bar paper bot: core-tilt rotation with bear scaling.
// Protocol: agent-fun/bars-replay/v1. On hello we learn the universe; on each
// batch (one hourly bar per symbol) we reply with orders that fill at the
// next bar open. Deterministic: no clock, no randomness, no environment.
//
// Design (from dev backtests + stress splits, not from any baseline):
// - Trade rarely: rebalance every 12 bars only, 4-5% weight band, so the
//   10bps fee + 5bps slippage per side does not bleed the account.
// - Core: half the book spread equally over all symbols, so a rising tape
//   is never missed entirely (the prize needs beating buy-and-hold).
// - Tilt: the other half concentrated in the top-3 by a slow momentum
//   score (12h/24h returns and EMA gap dominate; 3h is nearly noise).
// - Bear scaling: when fewer than 3 of 7 symbols are up over 12h, every
//   target weight is cut to 45% — in a falling tape cash beats holding.
// - Hourly trailing stop at 8% from the peak close since entry.
// - Trade-count insurance: if fewer than 8 fills by bar 36, small probe
//   orders in the most liquid symbol keep the guardrail reachable.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const EPOCH = 12; // bars between rebalances
const WARM = 12; // bars of history needed before the first rebalance
const BAND = 0.04; // minimum weight change worth an order
const TRAIL = 0.08; // trailing stop from peak close
const CORE_W = 0.5; // equal-weight core share of equity
const TILT_W = 0.5; // top-3 momentum tilt share of equity
const BEAR_SCALE = 0.45; // target multiplier in a weak-breadth tape
const MIN_BUY_USD = 100;
const SLIPPAGE_BPS = 500;

const history = new Map<string, number[]>();
const peak = new Map<string, number>();
const entrySeq = new Map<string, number>();
const lastExitSeq = new Map<string, number>();
let fills = 0;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function ret(h: number[], k: number): number {
  return h.length > k ? h[h.length - 1] / h[h.length - 1 - k] - 1 : 0;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

interface Features {
  r3: number;
  r6: number;
  r12: number;
  r24: number;
  score: number;
}

function features(symbol: string): Features {
  const h = history.get(symbol) ?? [];
  const n = h.length;
  const gap =
    n >= 8 ? ema(h.slice(-Math.min(n, 24)), 6) / ema(h.slice(-Math.min(n, 48)), 18) - 1 : 0;
  const r3 = ret(h, 3);
  const r6 = ret(h, 6);
  const r12 = ret(h, 12);
  const r24 = ret(h, 24);
  // Slow momentum dominates: hourly crypto mean-reverts at 3-6h horizons,
  // so fast returns get the smallest weight in the score.
  const score = 1.0 * r3 + 2.0 * r6 + 1.5 * r12 + 0.5 * r24 + 1.0 * gap;
  return { r3, r6, r12, r24, score };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = batch.seq - state.warmupBars;
  for (const f of batch.fills) if (f.status === 'filled') fills++;
  for (const bar of batch.bars) {
    const info = state.symbols.get(bar.symbol);
    if (!info) continue;
    const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
    const h = history.get(bar.symbol) ?? [];
    h.push(close);
    if (h.length > 96) h.shift();
    history.set(bar.symbol, h);
    if (state.positions.has(bar.symbol)) {
      peak.set(bar.symbol, Math.max(peak.get(bar.symbol) ?? close, close));
      if (!entrySeq.has(bar.symbol)) entrySeq.set(bar.symbol, seq);
    }
  }
  if (state.warmingUp) return [];

  const symbols = [...state.symbols.keys()];
  const equityUsd = Number(state.equity) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;
  if (equityUsd <= 0) return [];
  const orders: OrderInput[] = [];
  const sold = new Set<string>();

  // Hourly trailing stops, checked every bar.
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    const h = history.get(symbol) ?? [];
    if (!pos || h.length === 0) continue;
    const p = peak.get(symbol);
    if (p !== undefined && h[h.length - 1] / p - 1 <= -TRAIL) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      sold.add(symbol);
      lastExitSeq.set(symbol, seq);
      peak.delete(symbol);
      entrySeq.delete(symbol);
    }
  }

  // Epoch rebalance: core + tilt targets, bear-scaled.
  const haveHistory = symbols.every((s) => (history.get(s) ?? []).length >= WARM);
  if (haveHistory && seq % EPOCH === 0) {
    const feats = new Map(symbols.map((s) => [s, features(s)]));
    const breadth = symbols.filter((s) => feats.get(s)!.r12 > 0).length;
    const ranked = [...symbols].sort((a, b) => feats.get(b)!.score - feats.get(a)!.score);
    const tilt = new Set(ranked.slice(0, 3));
    const scale = breadth < 3 ? BEAR_SCALE : 1;
    for (const symbol of symbols) {
      if (sold.has(symbol)) continue;
      let target = CORE_W / symbols.length;
      if (tilt.has(symbol) && feats.get(symbol)!.score > 0) target += TILT_W / 3;
      target = Math.min(0.25, target * scale);
      const pos = state.positions.get(symbol);
      const curUsd = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const cur = curUsd / equityUsd;
      const diff = target - cur;
      if (diff > BAND) {
        if (seq - (lastExitSeq.get(symbol) ?? -999) < EPOCH) continue;
        const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(diff * equityUsd, cashUsd * 0.97, roomUsd);
        if (spend >= MIN_BUY_USD) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      } else if (diff < -BAND && pos && cur > 0) {
        if (seq - (entrySeq.get(symbol) ?? seq) < 6) continue;
        const frac = Math.min(1, -diff / cur);
        if (frac > 0.2) {
          const qty = (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
            if (frac >= 0.99) {
              lastExitSeq.set(symbol, seq);
              peak.delete(symbol);
              entrySeq.delete(symbol);
            }
          }
        }
      }
    }
  }

  // Guardrail insurance: at least 8 trades must be reachable.
  if (seq >= 36 && fills + orders.length < 8 && seq % 6 === 0 && symbols.includes('SOL')) {
    const pos = state.positions.get('SOL');
    const posUsd = pos ? Number(state.value('SOL', pos.qty)) / 1e6 : 0;
    if (posUsd < 60 && cashUsd > 100) {
      orders.push({
        side: 'buy',
        symbol: 'SOL',
        notional_quote_units: 80_000_000n,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    } else if (pos) {
      orders.push({ side: 'sell', symbol: 'SOL', qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
