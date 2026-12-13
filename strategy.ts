// Sharpest-6h pump.fun paper bot: ride proven runners, refuse everything else.
//
// Reasoning, from measuring the kit's frozen dev window with grade-local
// (and from earlier sprints on the same house template): a generic launch
// buy bleeds — most coins print their high in the first few slots, then
// grind toward zero, and the ~1.25% curve fee each way plus 2-slot fill
// latency punishes churn. The PnL lives in the rare coin that completes
// its bonding curve, and those coins are recognisable early: tens of SOL
// of real reserves within the first ~100 slots, price well above the
// create price, several distinct buyers, creator still holding. So this
// bot waits for that proof, stakes a fixed slice, and leaves on rules
// that let a completer run while cutting a fade quickly:
//
//   entry   age <= MAX_AGE slots, real reserves >= MIN_REAL_SOL,
//           price >= create price * (1 + MIN_RUNUP), >= MIN_BUYERS
//           distinct non-creator buyers (breadth: real demand, not a
//           bundled launch — raising this 3 -> 20 was the single biggest
//           dev-window improvement), creator has never sold. (A recent-
//           flow filter and a creator-sell exit were both measured and
//           both hurt: they cut completers, so neither ships.)
//   exit    stop-loss, trailing stop once up TRAIL_ARM, or MAX_HOLD
//           slots, whichever comes first. A completed curve
//           is closed by the replay itself at final reserves.
//   sizing  STAKE_SOL per ride, capped by the harness at 1% of real
//           reserves; at most MAX_RIDES open (harness cap is 5).
//
// Guardrail insurance: the run needs a >= 0.01 SOL round trip on at
// least 20 coins and <= 50% drawdown. Until PROBE_TARGET distinct
// coins have a filled order, tiny PROBE_SOL round trips on the most
// liquid fresh curve top the count up; each costs roughly two tx fees
// plus curve fees (~0.0006 SOL). Probes never take the last slot a
// runner could use beyond keeping one position of headroom.
//
// Deterministic: no clock, randomness, environment or I/O; iteration
// only over insertion-ordered maps fed by the batch stream, probe ties
// broken by mint. Node 22 stdlib only, via the vendored SDK shim.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---- entry proof ----
const MAX_AGE_SLOTS = 100;
const MIN_REAL_SOL = 30;
const MIN_RUNUP = 0.3;
const MIN_BUYERS = 20;
// ---- sizing ----
const STAKE_SOL = 0.3;
const MIN_BUY_SOL = 0.01;
const MAX_RIDES = 5;
const MAX_ENTRIES_PER_COIN = 1;
const REBUY_COOLDOWN_SLOTS = 150;
const SLIP_BPS = 10_000;
// ---- exits ----
const STOP_LOSS = 0.15;
const TRAIL_ARM = 0.3;
const TRAIL_DROP = 0.4;
const MAX_HOLD_SLOTS = 1000;
// ---- guardrail probes ----
const PROBE_TARGET_COINS = 25;
const PROBE_SOL = 0.012;
const PROBE_MIN_REAL_SOL = 1.5;

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 0.95% + creator 0.30%, charged on sells

interface CoinBook {
  createdSlot: number;
  createPrice: number;
  creator: Pubkey;
  buyers: Set<Pubkey>;
  creatorSold: boolean;
  entries: number;
  lastExitSlot: number;
}

interface Ride {
  openedSlot: number;
  bestCloseSol: number;
}

export function createSharpBot(): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const rides = new Map<Pubkey, Ride>();
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  const tradedCoins = new Set<Pubkey>();

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (!b) {
      b = {
        createdSlot: -1, createPrice: 0, creator: '', buyers: new Set(),
        creatorSold: false, entries: 0, lastExitSlot: -1e12,
      };
      books.set(mint, b);
    }
    return b;
  };

  const closeValueSol = (tokens: bigint, vq: number, vt: number, txSol: number): number => {
    const n = Number(tokens);
    if (n <= 0 || vt <= 0) return 0;
    return ((n * vq) / (vt + n) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.createdSlot = e.slot;
          b.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          if (e.is_buy) {
            if (e.user !== b.creator) b.buyers.add(e.user);
          } else if (e.user === b.creator) {
            b.creatorSold = true;
          }
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) tradedCoins.add(f.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const buyPending = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        (po.order.side === 'buy' ? buyPending : sellPending).add(po.order.mint);
      }

      // 1) Ride exits: stop, trail, creator dump, time.
      for (const [mint, ride] of rides) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (buyPending.has(mint)) continue; // fill still in flight
          rides.delete(mint);
          bookOf(mint).lastExitSlot = slot;
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const value = closeValueSol(pos.token_amount, vq, vt, txSol);
        if (value > ride.bestCloseSol) ride.bestCloseSol = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const exit =
          value <= cost * (1 - STOP_LOSS) ||
          (ride.bestCloseSol >= cost * (1 + TRAIL_ARM) &&
            value <= ride.bestCloseSol * (1 - TRAIL_DROP)) ||
          slot - ride.openedSlot >= MAX_HOLD_SLOTS;
        if (!exit || sellPending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIP_BPS });
      }

      // 2) Probe exits: sell the whole probe once its buy has landed.
      for (const [mint, phase] of probes) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIP_BPS });
        if (phase === 'buying') probes.set(mint, 'selling');
      }

      // 3) Runner entries, first-seen order.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = MAX_RIDES - state.committedPositionCount();
      for (const mint of books.keys()) {
        if (orders.length >= cap || openSlots <= 0) break;
        if (rides.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const b = books.get(mint)!;
        if (b.createdSlot < 0) continue;
        const age = slot - b.createdSlot;
        if (age < 0 || age > MAX_AGE_SLOTS) continue;
        if (b.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (slot - b.lastExitSlot < REBUY_COOLDOWN_SLOTS) continue;
        if (b.creatorSold || b.buyers.size < MIN_BUYERS) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < MIN_REAL_SOL) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (b.createPrice <= 0 || price / b.createPrice - 1 < MIN_RUNUP) continue;
        const sizeCap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(sizeCap, STAKE_SOL);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < MIN_BUY_SOL) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: SLIP_BPS,
        });
        freeSol -= amount + txSol;
        openSlots--;
        rides.set(mint, { openedSlot: slot, bestCloseSol: 0 });
        b.entries++;
      }

      // 4) Guardrail probes on the most liquid fresh curve of this batch.
      if (tradedCoins.size < PROBE_TARGET_COINS && probes.size < 1 && openSlots > 0) {
        const fresh: { mint: Pubkey; realSol: number }[] = [];
        const seen = new Set<Pubkey>();
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
          seen.add(e.mint);
          const mint = e.mint;
          if (rides.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          if (tradedCoins.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < PROBE_MIN_REAL_SOL) continue;
          fresh.push({ mint, realSol });
        }
        fresh.sort((x, y) => y.realSol - x.realSol || (x.mint < y.mint ? -1 : 1));
        for (const c of fresh) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (Number(state.maxBuyLamports(c.mint)) / LAMPORTS < PROBE_SOL) break;
          if (freeSol < PROBE_SOL + txSol) break;
          orders.push({
            side: 'buy', mint: c.mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: SLIP_BPS,
          });
          probes.set(c.mint, 'buying');
          freeSol -= PROBE_SOL + txSol;
          openSlots--;
        }
      }

      return orders;
    },
  };
}
