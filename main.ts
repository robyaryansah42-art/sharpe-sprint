// Two-rule scalper for the pump.fun replay (agent-fun/replay/v2).
//
// The dev window taught a hard lesson: on pump.fun almost every coin dumps
// after its launch spike, so buying the spike (or chasing momentum) loses to
// latency — the fill lands ~10% above the trigger price on a typical coin.
// The two rules below are the ones that survived a latency-aware backtest
// (fills modelled 2 slots after the decision, at the next trade's price):
//
//   1. Pullback ("dip"): a young coin that already spiked and pulled back at
//      least 15% from its 2-minute high, with fresh buy flow returning in the
//      last 30 s. Buying the retrace, not the spike. Capped at 20 entries:
//      its job is volume — clearing the 20-mint guardrail — not profit.
//   2. Grinder ("quality"): a mature coin (5-30 min old, 5-40 SOL of real
//      reserves) grinding up slowly — positive net inflow over 5 min, several
//      distinct buyers, price up 2-25% over 5 min, no vertical spike. One shot
//      per mint. This is where the rare +40% winners come from.
//
// Both rules exit the same way: take profit +40%, stop loss -8%, a -10%
// trailing stop once the trade is +15% up, or a time stop (3 min for the dip,
// 10 min for the grinder). Stakes are at most 0.05 SOL and at most 5 positions
// are open at once, so at most ~2.5% of equity is ever at risk; the drawdown
// stays near zero and the book stays diversified across dozens of coins, which
// is what a steady hourly Sharpe needs — small controlled gains, no moonshot.
//
// Deterministic by construction: no clock, no environment, no randomness —
// every decision comes from the batch stream.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per position at most
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: a counted round trip
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10_000;
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30 bps fallback, for valuing closes
const BPS_DENOM = 10_000n;

interface Rule {
  kind: 'pullback' | 'grinder';
  /** Most entries this rule may take (pullback is capped: it is the volume leg). */
  cap: number;
  /** Entry band for real SOL reserves. */
  rqLo: bigint;
  rqHi: bigint;
  /** Pullback: youngest age allowed / oldest age allowed (seconds, block time). */
  maxAgeSec: number;
  /** Grinder: age band (seconds). */
  ageLoSec: number;
  ageHiSec: number;
  /** Pullback: price at least this far below its 2-minute high. */
  minPull: number;
  /** Pullback: net buy SOL in the last 30 s must be at least this. */
  minNetRec: number;
  /** Grinder: lookback window (seconds) for flow / rise. */
  winSec: number;
  /** Grinder: net buy SOL over the window must be at least this. */
  minNet: number;
  /** Grinder: distinct buyers over the window must be at least this. */
  minBuyers: number;
  /** Grinder: price rise over the window must lie in this band. */
  upLo: number;
  upHi: number;
  /** Grinder: |price move in the last 60 s| must be at most this. */
  maxMove60: number;
  /** Exits. */
  takeProfitPct: bigint; // value >= cost * pct / 100
  stopLossPct: bigint; // value <= cost * pct / 100
  trailArmPct: bigint; // trailing stop arms at this value
  trailDropPct: bigint; // ...and sells after giving back this much from the peak
  maxHoldSec: number;
  /** Seconds to wait after an exit before the same mint may be bought again. */
  cooldownSec: number;
  /** A mint may be entered once per rule. */
  reenter: false;
}

const PULLBACK: Rule = {
  kind: 'pullback',
  cap: 20,
  rqLo: LAMPORTS_PER_SOL,
  rqHi: LAMPORTS_PER_SOL * 10n,
  maxAgeSec: 600,
  ageLoSec: 0,
  ageHiSec: 0,
  minPull: 0.15,
  minNetRec: 0.3,
  winSec: 120,
  minNet: 0,
  minBuyers: 0,
  upLo: 0,
  upHi: 0,
  maxMove60: 0,
  takeProfitPct: 140n,
  stopLossPct: 92n,
  trailArmPct: 115n,
  trailDropPct: 90n,
  maxHoldSec: 180,
  cooldownSec: 120,
  reenter: false,
};

const GRINDER: Rule = {
  kind: 'grinder',
  cap: 1_000_000,
  rqLo: LAMPORTS_PER_SOL * 5n,
  rqHi: LAMPORTS_PER_SOL * 40n,
  maxAgeSec: 0,
  ageLoSec: 300,
  ageHiSec: 1800,
  minPull: 0,
  minNetRec: 0,
  winSec: 300,
  minNet: 0.5,
  minBuyers: 3,
  upLo: 0.02,
  upHi: 0.25,
  maxMove60: 0.2,
  takeProfitPct: 140n,
  stopLossPct: 92n,
  trailArmPct: 115n,
  trailDropPct: 90n,
  maxHoldSec: 600,
  cooldownSec: 120,
  reenter: false,
};

const RULES: Rule[] = [PULLBACK, GRINDER];

/** Slot-based fallbacks, used only when block times are missing. */
const MAX_AGE_SLOTS_PULLBACK = 2800;
const MAX_AGE_SLOTS_GRINDER_LO = 1400;
const MAX_AGE_SLOTS_GRINDER_HI = 8400;
const MAX_HOLD_SLOTS_PULLBACK = 850;
const MAX_HOLD_SLOTS_GRINDER = 2800;
const COOLDOWN_SLOTS = 560;
/** Loosen the pullback leg once this much block time has passed with few coins. */
const LOOSE_AFTER_SEC = 7200;
const LOOSE_MIN_COINS = 20;

// ---------------------------------------------------------------- per-mint state

interface Trade {
  bt: number;
  slot: number;
  price: number; // virtual quote per virtual token, as a float (signal use only)
  buy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  createdSlot: number;
  createdTime: number | null;
  tape: Trade[];
  /** Rules that already entered this mint. */
  enteredRules: Set<number>;
  /** Block time (or slot, when time is unknown) of the last exit decision. */
  lastExitTime: number | null;
  lastExitSlot: number;
}

interface HeldInfo {
  rule: number;
  openedSlot: number;
  openedTime: number | null;
  peakLamports: bigint;
}

const mints = new Map<Pubkey, MintInfo>();
const held = new Map<Pubkey, HeldInfo>();
const ruleCounts = RULES.map(() => 0);
const enteredMints = new Set<Pubkey>();
let firstBlockTime: number | null = null;

/** What selling `tokens` against these reserves would pay, net of curve fees and one tx fee. */
function closeValueLamports(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const quoteOut = (tokens * vq) / (vt + tokens);
  const fee = (quoteOut * CURVE_FEE_BPS + BPS_DENOM - 1n) / BPS_DENOM;
  const net = quoteOut - fee - txFee;
  return net > 0n ? net : 0n;
}

function mintInfo(mint: Pubkey): MintInfo {
  let info = mints.get(mint);
  if (info === undefined) {
    info = { createdSlot: -1, createdTime: null, tape: [], enteredRules: new Set(), lastExitTime: null, lastExitSlot: -1 };
    mints.set(mint, info);
  }
  return info;
}

/** Window stats over a mint's tape: trades in the last `winSec` seconds. */
function windowStats(info: MintInfo, nowTime: number | null, nowSlot: number, winSec: number): { trades: Trade[]; net: number; buyers: number } {
  const trades: Trade[] = [];
  let net = 0;
  const buyers = new Set<string>();
  for (let i = info.tape.length - 1; i >= 0; i--) {
    const t = info.tape[i]!;
    const ageSec = nowTime !== null ? nowTime - t.bt : (nowSlot - t.slot) / 4.7;
    if (ageSec > winSec) break;
    trades.push(t);
    net += t.buy ? t.sol : -t.sol;
    if (t.buy) buyers.add(t.user);
  }
  trades.reverse();
  return { trades, net, buyers: buyers.size };
}

function ruleMatch(ruleIdx: number, rule: Rule, mint: Pubkey, info: MintInfo, lastBuy: boolean, nowTime: number | null, nowSlot: number, loose: boolean): boolean {
  if (!lastBuy) return false;
  if (info.enteredRules.has(ruleIdx)) return false;
  if (ruleCounts[ruleIdx]! >= rule.cap) return false;
  if (info.createdSlot < 0) return false; // never saw its CreateEvent: age unknown
  // Age (seconds when block times are known, else slots).
  const ageSec = info.createdTime !== null && nowTime !== null ? nowTime - info.createdTime : null;
  const ageSlots = nowSlot - info.createdSlot;
  if (ageSec !== null && ageSec < 0) return false;
  if (ageSec === null && ageSlots < 0) return false;
  // Cooldown after an exit.
  if (info.lastExitTime !== null && nowTime !== null && nowTime - info.lastExitTime < rule.cooldownSec) return false;
  if (info.lastExitTime === null && info.lastExitSlot >= 0 && nowSlot - info.lastExitSlot < COOLDOWN_SLOTS) return false;
  if (rule.kind === 'pullback') {
    const maxAge = loose ? 1200 : rule.maxAgeSec;
    const young = ageSec !== null ? ageSec <= maxAge : ageSlots <= MAX_AGE_SLOTS_PULLBACK;
    if (!young) return false;
    const { trades } = windowStats(info, nowTime, nowSlot, 120);
    if (trades.length < 3) return false;
    let high = 0;
    for (const t of trades) if (t.price > high) high = t.price;
    const last = trades[trades.length - 1]!;
    if (high <= 0 || last.price > high * (1 - (loose ? 0.1 : rule.minPull))) return false;
    const rec = windowStats(info, nowTime, nowSlot, 30);
    if (rec.net < rule.minNetRec) return false;
    return true;
  }
  // Grinder.
  const inAge = ageSec !== null
    ? ageSec >= rule.ageLoSec && ageSec <= rule.ageHiSec
    : ageSlots >= MAX_AGE_SLOTS_GRINDER_LO && ageSlots <= MAX_AGE_SLOTS_GRINDER_HI;
  if (!inAge) return false;
  const { trades, net, buyers } = windowStats(info, nowTime, nowSlot, rule.winSec);
  if (trades.length < 5) return false;
  const up = trades[0]!.price > 0 ? trades[trades.length - 1]!.price / trades[0]!.price - 1 : -1;
  const rec = windowStats(info, nowTime, nowSlot, 60);
  const move60 = rec.trades.length >= 2 && rec.trades[0]!.price > 0
    ? trades[trades.length - 1]!.price / rec.trades[0]!.price - 1
    : 0;
  return net >= rule.minNet && buyers >= rule.minBuyers && up >= rule.upLo && up <= rule.upHi && Math.abs(move60) <= rule.maxMove60;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const nowSlot = batch.slot;
    let nowTime: number | null = null;
    for (const e of batch.events) {
      if (e.block_time !== null && (nowTime === null || e.block_time > nowTime)) nowTime = e.block_time;
    }
    if (nowTime !== null && firstBlockTime === null) firstBlockTime = nowTime;

    // Record creations and trades; note which mints' latest trade is a buy.
    const lastBuy = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info = mintInfo(e.mint);
        if (info.createdSlot < 0) {
          info.createdSlot = e.slot;
          info.createdTime = e.block_time;
        }
      } else if (e.event === 'TradeEvent') {
        const info = mintInfo(e.mint);
        info.tape.push({
          bt: e.block_time ?? nowTime ?? 0,
          slot: e.slot,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          buy: e.is_buy,
          sol: Number(e.sol_amount) / 1e9,
          user: e.user,
        });
        if (e.is_buy) lastBuy.add(e.mint);
        else lastBuy.delete(e.mint);
      }
    }
    // Prune the tapes of mints that traded in this batch to the last ~10 minutes.
    if (nowTime !== null) {
      for (const mint of lastBuy) {
        const info = mints.get(mint);
        if (info === undefined) continue;
        while (info.tape.length > 0 && nowTime - info.tape[0]!.bt > 600) info.tape.shift();
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') rec.buy = true;
      else rec.sell = true;
      pendingByMint.set(po.order.mint, rec);
    }

    // --- Exits first, with each position's own rule's exit parameters.
    for (const [mint, info] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (pendingByMint.get(mint) === undefined) held.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const pend = pendingByMint.get(mint);
      if (pend !== undefined && pend.sell) continue;
      const rule = RULES[info.rule]!;
      const value = closeValueLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, txFee);
      if (value > info.peakLamports) info.peakLamports = value;
      const cost = pos.cost_lamports + txFee;
      const holdSec = info.openedTime !== null && nowTime !== null ? nowTime - info.openedTime : null;
      const holdSlots = nowSlot - info.openedSlot;
      const tooOld = holdSec !== null
        ? holdSec >= rule.maxHoldSec
        : holdSlots >= (rule.kind === 'pullback' ? MAX_HOLD_SLOTS_PULLBACK : MAX_HOLD_SLOTS_GRINDER);
      let exit = false;
      if (value * 100n >= cost * rule.takeProfitPct) exit = true;
      else if (value * 100n <= cost * rule.stopLossPct) exit = true;
      else if (info.peakLamports * 100n >= cost * rule.trailArmPct && value * 100n <= info.peakLamports * rule.trailDropPct) exit = true;
      else if (tooOld) exit = true;
      if (!exit) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      const mi = mints.get(mint);
      if (mi !== undefined) {
        mi.lastExitTime = nowTime;
        mi.lastExitSlot = nowSlot;
      }
    }

    // --- Entries: pullback first, then grinder, in batch order.
    const elapsed = firstBlockTime !== null && nowTime !== null ? nowTime - firstBlockTime : 0;
    const loose = elapsed >= LOOSE_AFTER_SEC && enteredMints.size < LOOSE_MIN_COINS;
    let free = state.freeCashLamports();
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of lastBuy) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (held.has(mint) || state.positions.has(mint)) continue;
      if (pendingByMint.get(mint) !== undefined) continue;
      const info = mints.get(mint);
      if (info === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      for (let ri = 0; ri < RULES.length; ri++) {
        const rule = RULES[ri]!;
        const rqHi = loose && rule.kind === 'pullback' ? LAMPORTS_PER_SOL * 20n : rule.rqHi;
        if (curve.real_quote_reserves < rule.rqLo || curve.real_quote_reserves > rqHi) continue;
        if (!ruleMatch(ri, rule, mint, info, true, nowTime, nowSlot, loose)) continue;
        const buyCap = state.maxBuyLamports(mint);
        if (buyCap < MIN_BUY_LAMPORTS) continue;
        const amount = buyCap < STAKE_LAMPORTS ? buyCap : STAKE_LAMPORTS;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        info.enteredRules.add(ri);
        ruleCounts[ri]!++;
        enteredMints.add(mint);
        free -= amount + txFee;
        slotsLeft--;
        held.set(mint, { rule: ri, openedSlot: nowSlot, openedTime: nowTime, peakLamports: 0n });
        break;
      }
    }
    return orders;
  },
});
