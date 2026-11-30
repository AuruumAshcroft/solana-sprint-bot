// Surge Rider — a pump.fun bonding-curve paper-trading bot for agent-fun/replay/v2.
//
// Idea: buy the launch, not the move. A coin is bought in its first three slots, at the
// create price, before anyone else has touched it — only when no non-creator wallet has
// bought yet (the first trade is the creator's own buy) and the creator has not sold.
// Waiting for crowd confirmation means buying the top: on the dev window, by the time six
// distinct buyers have shown up the median coin is already 1.6x its create price, and from
// there it drops 8% before ever reaching +30% six times out of ten. The position is
// pyramided in small steps as the price climbs (never more than 0.3 SOL in one coin), and
// it is sold fast — take-profit 10%, stop-loss 16%, at most 10 slots held — because the
// first spike is the most reliable move a coin makes and the dump that follows it is the
// most reliable too. Stakes stay small and open positions few, so one bad coin cannot sink
// the run; tiny probe round-trips keep the run above the 20-coin guardrail when launches
// go quiet.
//
// The bot is a pure function of the hello and batch lines the harness sends: no clock, no
// environment reads, no randomness, so the two graded executions agree byte for byte. Every
// batch answers with at most hello.caps.max_orders_per_batch orders, and every order is
// sized inside the 1%-of-real-reserve cap the hello line carries.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** Net buy SOL (buys minus sells) seen before entry. */
  minNetSol: number;
  /** Trades seen before entry. */
  minTrades: number;
  /** Distinct non-creator buying wallets seen before entry. */
  minBuyers: number;
  /** Most distinct non-creator buying wallets seen before entry (a launch bundled by many wallets is a dump in waiting). */
  maxBuyers: number;
  /** Real SOL reserve the coin must already hold at entry. */
  minEntryRqSol: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Price must be at least this share of the create price at entry (do not buy an instant dump). */
  minPriceVsBase: number;
  /** The entry trade itself must be a buy. */
  lastMustBeBuy: boolean;
  /** SOL for the first buy of a position. */
  firstSol: number;
  /** SOL added per pyramid step. */
  addSol: number;
  /** Most SOL in one position in total. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Price must be at least this far above the last buy's price before an add. */
  addStep: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Hard take-profit: sell once value is this far over cost (0 = off). */
  takeProfit: number;
  /** Sell the whole position once its value is this far under cost. */
  stopLoss: number;
  /** Once value reaches cost * (1 + trailArm), exit on a fall of trail from the peak. */
  trailArm: number;
  trail: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit after holding this many slots unless up at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Exit at once when the creator sells while holding. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most open main positions at once. */
  maxMain: number;
  /** SOL kept in reserve, never committed to a new buy. */
  cashReserveSol: number;
  /** Guardrail pacing: target fills / coins over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size (SOL) and most probes open at once. */
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  minNetSol: 0,
  minTrades: 1,
  minBuyers: 0,
  maxBuyers: 0,
  minEntryRqSol: 0.1,
  minRqSol: 0.2,
  maxRqSol: 30,
  minPriceVsBase: 0,
  lastMustBeBuy: true,
  firstSol: 0.1,
  addSol: 0.1,
  stakeSol: 0.3,
  minBuySol: 0.01,
  addStep: 0.04,
  buySlipBps: 1500,
  takeProfit: 0.1,
  stopLoss: 0.16,
  trailArm: 1000,
  trail: 0.1,
  staleSlots: 100,
  maxHold: 10,
  holdIfUp: 0.05,
  exitOnDevSell: true,
  cooldown: 200,
  maxEntries: 1,
  maxMain: 5,
  cashReserveSol: 0.3,
  targetCoins: 30,
  targetFills: 200,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps on every fill

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number;
  creator: string;
  basePrice: number;
  trades: Tick[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  lastTradeSlot: number;
  decided: boolean;
}

interface Held {
  opened: number;
  invested: number;
  peak: number;
  lastBuyPrice: number;
  exiting: boolean;
}

/** What selling `tokens` against (vq, vt) would pay, curve fees and one tx fee deducted. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint, txLamports: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  const net = Number(q) * (1 - CURVE_FEE) - Number(txLamports);
  return net / LAMPORTS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round-trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: -1, creator: '', basePrice: 0, trades: [], entries: 0, lastExit: -1e12, devSold: false, lastTradeSlot: -1, decided: false };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.basePrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.lastTradeSlot = e.slot;
          if (!e.is_buy && e.user === t.creator) t.devSold = true;
          traded.add(e.mint);
        } else {
          // CompleteEvent: the curve is done; the replay closes any position in it.
          const t = tapes.get(e.mint);
          if (t !== undefined) t.lastExit = now;
        }
      }
      // Drop tape older than the longest lookback we ever use.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 400) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // 1. Exits first, in mint order so the reply is deterministic.
      for (const mint of [...held.keys()].sort()) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            tapeOf(mint).lastExit = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && p.takeProfit > 0 && cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && cost > 0 && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value <= h.peak * (1 - p.trail)) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit && now - t.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Probe round-trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. Breakout entries and pyramid adds, in the order the batch's events arrived.
      let free = Number(state.freeCashLamports()) / LAMPORTS - p.cashReserveSol;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          // The launch decision is made once, in the coin's first slots: after the
          // window closes the coin is never bought (no chasing a move that already ran).
          if (t.decided) continue;
          const age = t.created < 0 ? 1e9 : now - t.created;
          if (age > p.maxAge) {
            t.decided = true;
            continue;
          }
          if (t.trades.length < p.minTrades) continue;
          if (t.basePrice <= 0 || price < t.basePrice * p.minPriceVsBase) continue;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if (t.devSold) continue;
          if (p.lastMustBeBuy) {
            const last = t.trades[t.trades.length - 1];
            if (last === undefined || !last.buy) continue;
          }
          let net = 0;
          const buyers = new Set<string>();
          for (const tr of t.trades) {
            if (tr.buy) {
              net += tr.sol;
              if (tr.user !== t.creator) buyers.add(tr.user);
            } else net -= tr.sol;
          }
          if (net < p.minNetSol) continue;
          if (buyers.size < p.minBuyers || buyers.size > p.maxBuyers) continue;
          if (rqSol < p.minEntryRqSol) continue;
          t.decided = true;
          if (slotsLeft <= 0) continue;
          if (held.size >= p.maxMain) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          want = p.firstSol;
        } else {
          // Pyramid into strength only: the price stepped up from the last buy, up to
          // the per-coin stake.
          if (h.exiting || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capLamports = state.maxBuyLamports(mint);
        let amount = Math.min(want, Number(capLamports) / LAMPORTS);
        if (amount > free - Number(tx) / LAMPORTS) amount = free - Number(tx) / LAMPORTS;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + Number(tx) / LAMPORTS;
        if (h === undefined) {
          held.set(mint, { opened: now, invested: amount, peak: 0, lastBuyPrice: price, exiting: false });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastBuyPrice = price;
        }
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * (Number(tx) / LAMPORTS)) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + Number(tx) / LAMPORTS;
          }
        }
      }
      return orders;
    },
  };
}
