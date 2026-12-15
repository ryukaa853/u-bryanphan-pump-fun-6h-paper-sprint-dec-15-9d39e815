// Pump.fun 6H paper sprint bot (pumpfun-replay/v2), written for this entry.
//
// Idea, from measuring the kit's dev window (128k events) with realistic 2-slot latency
// before settling this design: buying momentum broadly loses heavily (a first version graded
// -1.49 SOL over 490 coins; the kit's pilot baselines are all negative too). The least-bad,
// near-breakeven gross setups were four selective ones, each requiring breadth (many distinct
// buyers, not one whale) plus buy-pressure confirmation:
//   sustained  - real reserve >= 3 SOL, >= 6 buyers/150 slots, buy share >= 65%,
//                150-slot momentum 0..+30%, within 12% of peak;
//   survivor   - age > 750 slots, real >= 8 SOL, >= 8 buyers, buy share >= 60%;
//   early      - age < 300 slots, real 1.5..6 SOL, >= 5 buyers, buy share >= 70%,
//                largest buy < 40% of buy volume;
//   second leg - dumped 25..50% off peak but buy share >= 65% and 30-slot momentum > +3%.
// Combined they fired ~262 times in the 24h dev window, mean gross exit ratio ~1.006 in
// simulation. A buy slippage cap hurt in simulation (the fills it rejects are the
// runners), so buys use a wide cap. Grade-local tuning then tightened the exits (the sell
// fills 2 slots after the trigger, so triggers sit early): -8% stop, trailing 10% below
// peak once +10% was seen, 450-slot time stop, 1500-slot max hold, and every setup runs
// 2 unique buyers stricter than measured. Final form grades -0.521 SOL on the 24h dev
// window over 188 coins (win rate 24%, max drawdown 5.7%, bar met) - still negative, as
// are all kit baselines on this window, but far less than broad momentum (-1.49). Every coin is
// traded at most once, which also keeps the distinct-coin round-trip count climbing; gates
// relax late in the window only if the 20-coin minimum bar is at risk.
//
// Deterministic: no clock, no randomness, no network, no environment. Decisions use only the
// batch slot, the events and the account state the harness hands over, in event order.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry gates -----------------------------------------------------------
const MIN_STAKE_LAMPORTS = 12_000_000; // 0.012 SOL: above the 0.01 bar even after rounding.
const MAX_STAKE_SOL = 0.045;
const RECENT_SLOTS = 150; // ~1 minute of slots: the buy-pressure window
const BUY_SLIPPAGE_BPS = 10000; // wide: simulation showed a cap rejects the runners

// ---- exit rules ------------------------------------------------------------
const HARD_TAKE_RATIO = 3.0; // sell everything
const TRAIL_ARM_RATIO = 1.1; // trailing stop arms once the mark was +10%
const TRAIL_DROP = 0.1; // exit 10% below the peak mark once armed
const STOP_RATIO = 0.92; // cut at -8% mark (trigger early: the sell fills 2 slots later)
const TIME_STOP_SLOTS = 450; // ~3 minutes: if it has not worked by then, free the slot
const TIME_STOP_MIN_RATIO = 1.06;
const MAX_HOLD_SLOTS = 1500;
const QUIET_SLOTS = 450; // no trades at all for this long while holding: liquidity is gone
const RESERVE_DRAIN_SHARE = 0.55; // real reserve fell below 55% of entry: exit
const SELL_SLIPPAGE_BPS = 5000; // exits must fill; a rejected sell leaves the risk on

interface TradeMark {
  slot: number;
  price: number; // lamports per raw token unit (virtual quote / virtual token)
  realSol: number;
}

interface FlowMark {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  firstSeenSlot: number;
  createdSlot: number | null;
  peakPrice: number;
  lastTradeSlot: number;
  marks: TradeMark[];
  flow: FlowMark[];
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryRealSol: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>(); // one round trip per coin, ever
const buyLamports = new Map<string, number>();
const countedRoundTrips = new Set<string>();
const lastBuyAttempt = new Map<string, number>();
let firstSlot = -1;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      firstSeenSlot: slot,
      createdSlot: null,
      peakPrice: 0,
      lastTradeSlot: slot,
      marks: [],
      flow: [],
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Price at or just before `slot`, from the marks kept for this coin; null if none that old. */
function priceAt(c: Coin, slot: number): number | null {
  let found: number | null = null;
  for (const m of c.marks) {
    if (m.slot > slot) break;
    found = m.price;
  }
  return found;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // ---- fills: bookkeeping for entries, exits and the round-trip count ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        everBought.add(f.mint);
        buyLamports.set(f.mint, Number(BigInt(f.quote_lamports)));
        const curve = state.curves.get(f.mint);
        held.set(f.mint, {
          entrySlot: slot,
          entryRealSol: curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0,
          peakRatio: 1,
        });
      } else if (!state.positions.has(f.mint)) {
        held.delete(f.mint);
        if ((buyLamports.get(f.mint) ?? 0) >= 10_000_000) countedRoundTrips.add(f.mint);
      }
    }

    // ---- ingest this batch's events ----
    const tradedThisBatch: string[] = [];
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      const c = coinFor(e.mint, slot);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) {
          const price = vq / vt;
          c.peakPrice = Math.max(c.peakPrice, price);
          c.marks.push({ slot: e.slot, price, realSol: 0 });
        }
      } else if (e.event === 'TradeEvent') {
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        const realSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        c.lastTradeSlot = e.slot;
        if (vt > 0) {
          const price = vq / vt;
          c.peakPrice = Math.max(c.peakPrice, price);
          c.marks.push({ slot: e.slot, price, realSol });
        }
        c.flow.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
        });
        // Keep only what the windows below can still read.
        while (c.marks.length > 0 && c.marks[0].slot < slot - 3000) c.marks.shift();
        while (c.flow.length > 0 && c.flow[0].slot < slot - RECENT_SLOTS) c.flow.shift();
        if (!seenThisBatch.has(e.mint)) {
          seenThisBatch.add(e.mint);
          tradedThisBatch.push(e.mint);
        }
      } else {
        c.complete = true;
      }
    }

    // ---- exits first: they free risk even though the slot frees only on fill ----
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
      const vt = Number(curve.virtual_token_reserves);
      if (vt <= 0 || pos.cost_lamports <= 0n) continue;
      const price = Number(curve.virtual_quote_reserves) / vt;
      const markLamports = Number(pos.token_amount) * price;
      const ratio = markLamports / Number(pos.cost_lamports);
      const meta = held.get(mint) ?? {
        entrySlot: slot,
        entryRealSol: Number(curve.real_quote_reserves) / LAMPORTS,
        peakRatio: ratio,
      };
      meta.peakRatio = Math.max(meta.peakRatio, ratio);
      held.set(mint, meta);
      const holdSlots = slot - meta.entrySlot;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;

      let sellAll = false;
      if (ratio >= HARD_TAKE_RATIO) sellAll = true;
      else if (ratio <= STOP_RATIO) sellAll = true;
      else if (meta.peakRatio >= TRAIL_ARM_RATIO && ratio <= meta.peakRatio * (1 - TRAIL_DROP))
        sellAll = true;
      else if (holdSlots >= MAX_HOLD_SLOTS) sellAll = true;
      else if (holdSlots >= TIME_STOP_SLOTS && ratio < TIME_STOP_MIN_RATIO) sellAll = true;
      else if (c !== undefined && holdSlots >= QUIET_SLOTS && slot - c.lastTradeSlot >= QUIET_SLOTS)
        sellAll = true;
      else if (meta.entryRealSol > 0 && realSol < meta.entryRealSol * RESERVE_DRAIN_SHARE)
        sellAll = true;

      if (sellAll && orders.length < state.hello.caps.max_orders_per_batch) {
        if (pos.token_amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
      }
    }

    // ---- entries ----
    // Minimum-bar guard: the selective setups should clear 20 distinct round trips in a
    // 6h window (~54k slots), but if the count is behind late in the window, relax in two
    // steps rather than miss the bar (entries below it rank under every entry that meets it).
    const elapsed = slot - firstSlot;
    const doneOrOpen = countedRoundTrips.size + state.positions.size + pendingBuy.size;
    let relax = 0;
    if (elapsed > 30000 && doneOrOpen < 18) relax = 1;
    if (elapsed > 45000 && doneOrOpen < 22) relax = 2;

    interface Candidate {
      mint: string;
      score: number;
      stakeLamports: number;
    }
    const candidates: Candidate[] = [];

    for (const mint of tradedThisBatch) {
      if (everBought.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
      if (slot - (lastBuyAttempt.get(mint) ?? -100000) < 60) continue; // rejected/failed: cool off
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete || c.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < 1.3 || realSol > 60) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < BigInt(MIN_STAKE_LAMPORTS)) continue;
      const age = slot - (c.createdSlot ?? c.firstSeenSlot);
      if (age < 3) continue;

      const vt = Number(curve.virtual_token_reserves);
      if (vt <= 0) continue;
      const price = Number(curve.virtual_quote_reserves) / vt;
      const ddFromPeak = c.peakPrice > 0 ? price / c.peakPrice - 1 : 0;

      // Recent flow: buy pressure, breadth, whale dominance.
      let buyVol = 0;
      let sellVol = 0;
      let buys = 0;
      let largestBuy = 0;
      const buyers = new Set<string>();
      for (const f of c.flow) {
        if (f.slot < slot - RECENT_SLOTS) continue;
        if (f.isBuy) {
          buyVol += f.sol;
          buys += 1;
          buyers.add(f.user);
          if (f.sol > largestBuy) largestBuy = f.sol;
        } else {
          sellVol += f.sol;
        }
      }
      if (buyVol <= 0) continue;
      const buyShare = buyVol / (buyVol + sellVol);
      const largestShare = largestBuy / buyVol;
      const uniq = buyers.size;

      const pastPrice = priceAt(c, slot - RECENT_SLOTS);
      const mom150 =
        pastPrice !== null && pastPrice > 0 ? price / pastPrice - 1 : null;
      const past30 = priceAt(c, slot - 30);
      const mom30 = past30 !== null && past30 > 0 ? price / past30 - 1 : null;

      // The four measured setups (see header). Relaxation only widens them late.
      // Base gates run 2 unique buyers stricter than the measured setups: grade-local
      // improved from -0.569 to -0.521 SOL (188 coins) with the extra breadth.
      const uniqSlack = relax === 2 ? 3 : relax === 1 ? 0 : -2;
      const shareSlack = relax === 2 ? 0.15 : relax === 1 ? 0.08 : 0;
      const sustained =
        realSol >= 3 &&
        uniq >= 6 - uniqSlack &&
        buyShare >= 0.65 - shareSlack &&
        mom150 !== null &&
        mom150 >= -0.05 &&
        mom150 <= 0.3 &&
        ddFromPeak > -0.12;
      const survivor =
        age > 750 &&
        realSol >= 8 &&
        uniq >= 8 - uniqSlack &&
        buyShare >= 0.6 - shareSlack &&
        ddFromPeak > -0.2;
      const early =
        age < 300 &&
        realSol >= 1.5 &&
        realSol <= 6 &&
        uniq >= 5 - uniqSlack &&
        buyShare >= 0.7 - shareSlack &&
        largestShare < 0.4;
      const secondLeg =
        ddFromPeak <= -0.25 &&
        ddFromPeak >= -0.5 &&
        buyShare >= 0.65 - shareSlack &&
        mom30 !== null &&
        mom30 > 0.03 &&
        uniq >= 5 - uniqSlack &&
        realSol >= 3;
      const barFiller =
        relax === 2 && realSol >= 1.3 && buyShare >= 0.55 && uniq >= 3 && ddFromPeak > -0.2;
      if (!sustained && !survivor && !early && !secondLeg && !barFiller) continue;

      const score =
        buyShare * 2 +
        Math.min(uniq, 15) / 10 +
        Math.min(realSol, 10) / 10 -
        largestShare +
        (survivor ? 0.3 : 0) +
        (sustained ? 0.2 : 0);

      // Stake at the size cap (1% of real reserve), bounded: fewer, larger trades keep
      // fee bleed down while retaining tail upside; floor clears the round-trip bar.
      let stake = (cap * 95n) / 100n;
      const maxStake = BigInt(Math.round(MAX_STAKE_SOL * LAMPORTS));
      if (stake > maxStake) stake = maxStake;
      if (stake < BigInt(MIN_STAKE_LAMPORTS)) continue;
      candidates.push({ mint, score, stakeLamports: Number(stake) });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    for (const cand of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const stake = BigInt(cand.stakeLamports);
      if (freeCash < stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      lastBuyAttempt.set(cand.mint, slot);
      slotsFree -= 1;
      freeCash -= stake + txFee;
    }

    return orders;
  },
});
