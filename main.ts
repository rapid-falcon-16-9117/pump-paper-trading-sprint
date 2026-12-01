// pump-paper-trading-sprint: a rider + probe bot for the agent-fun pump.fun replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the SDK shim is vendored
// beside it (vendor/makefun-bot.ts is a byte-identical copy of the kit's sdk/ts/makefun-bot.ts).
//
// Strategy (from the 2026-11-27 pump replay lesson, re-validated here against this kit's own
// grade-local, which is the only yardstick that counts; offline sims are reference only):
//
//   RIDER sleeve (the PnL engine): buy a curve once, when its real SOL reserve first climbs
//   into [40, 60] SOL, stake 0.05 SOL, take profit at +100% of the entry price, stop loss at
//   -12%. A curve that has accumulated 40+ SOL of real reserves is usually progressing toward
//   completion, and the run from 40 SOL toward completion carries the price up with it. The
//   launch spike itself is NOT tradeable: orders decided on the batch for slot s only fill at
//   s + hello.latency_slots (2 slots), and ~2.5% of curve fees eats every fast entry, so this
//   bot never chases a fresh launch and never buys on momentum. Buys are one per mint, and a
//   curve that crossed into the band long ago and is still sitting there is stale, so entries
//   are only taken within 3000 slots of first reaching the band.
//
//   PROBE sleeve (the guardrail engine): the competition requires a round trip of at least
//   0.01 SOL on each of at least 20 distinct mints, and ranks anything below that bar under
//   every entry that meets it. The rider alone finds only a few curves per hour, so the bot
//   keeps a pace of one 0.01 SOL probe round trip per 15 minutes of block time (target 24
//   counted trips, rider trips included) on the most liquid traded curve, selling the probe
//   as soon as its buy fills. A probe costs roughly 0.0005 SOL in fees and adds almost no variance.
//
//   Exits: rider sells the full holding at take profit, at the stop loss, or when the real SOL
//   reserve drains under 10 SOL. (An earlier 15000-slot max-hold exit never fired on the dev
//   window, so it is disabled.) The harness itself closes a position when its curve completes.
//
//   Deterministic by construction: no clock, no randomness, no wall time. Block time comes
//   from the batch's own events, iteration is only over the batch's event order and the
//   insertion-ordered state maps, and every order carries a counter client_id, so the two
//   grading runs must produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// Rider: enter when the curve's real SOL reserve first reaches this band.
const RIDER_MIN_RQ = 40n * SOL;
const RIDER_MAX_RQ = 60n * SOL;
// Rider: SOL staked in one position (one buy, no pyramiding).
const RIDER_STAKE = (5n * SOL) / 100n;
// Rider: sell when the price reaches 2x the entry price (take profit +100%).
const RIDER_TP_NUM = 2n;
const RIDER_TP_DEN = 1n;
// Rider: sell when the price falls to 0.88x the entry price (stop loss -12%).
const RIDER_SL_NUM = 88n;
const RIDER_SL_DEN = 100n;
// Rider: sell when the real SOL reserve drains under this floor.
const RIDER_RQ_FLOOR = 10n * SOL;
// Rider: most rider positions open at once (leaves a slot under the 5-position cap).
const RIDER_MAX_OPEN = 4;
// Rider: enter only within this many slots of first reaching the band (stale curves excluded).
const RIDER_FRESH_SLOTS = 3000;
// Rider: exit after this many slots held unless the price reached 1.5x entry.
// Set far beyond any window so the hold exit never fires: in the v1 grade the
// 15000-slot exit sold riders that were still climbing, at a loss.
const RIDER_MAX_HOLD_SLOTS = 1000000000;
// Probe: SOL per guardrail round trip (must be >= 0.01 SOL to count).
const PROBE_STAKE = SOL / 100n;
// Probe: target one counted round trip per this many seconds of block time.
const PROBE_PACE_SEC = 900;
// Probe: stop probing once this many round trips are counted (guardrail needs 20).
// Rider trips count too, so 24 counted trips clears the bar with margin while the
// probe sleeve -- which bleeds about 0.0006 SOL per trip in fees -- stops earlier.
const PROBE_TARGET_TRIPS = 24;
// Probe: only buy curves with at least this much real SOL (keeps the 1% size cap >= stake).
const PROBE_MIN_RQ = 1n * SOL;
// Slippage left wide open so a fill is never refused for the price moving in the latency.
const MAX_SLIPPAGE_BPS = 10_000;

/** Entry price of a rider position, as the curve's virtual reserves at decision time. */
interface EntryPrice {
  vq: bigint;
  vt: bigint;
  slot: number;
}

// Entry prices of open rider positions, by mint.
const entryPrices = new Map<Pubkey, EntryPrice>();
// Mints ever bought as a rider (one entry per mint, ever).
const riderMints = new Set<Pubkey>();
// Slot when a mint first entered the rider band (for the freshness filter).
const bandSince = new Map<Pubkey, number>();
// Mints ever bought as a probe (one probe per mint, to spread distinct mints).
const probedMints = new Set<Pubkey>();
// Mints with a probe buy in flight or a probe position awaiting its sell.
const probeMints = new Set<Pubkey>();
// Mints with a sell order decided but not yet reported back in a fill.
const pendingSells = new Set<Pubkey>();
// Mints with a buy order decided but not yet reported back in a fill.
const pendingBuys = new Set<Pubkey>();
// Block time of the last probe buy, null before the first one.
let lastProbeTime: number | null = null;
// Round trips counted when their sell fills (rider + probe, harness closes included).
let countedTrips = 0;
// Counter for deterministic client ids.
let orderCounter = 0;

function nextClientId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

/** True when the curve's current price is at least `num/den` times the entry price. */
function priceAtLeast(
  curVq: bigint,
  curVt: bigint,
  entry: EntryPrice,
  num: bigint,
  den: bigint,
): boolean {
  return curVq * entry.vt * den >= num * entry.vq * curVt;
}

/** True when the curve's current price is at most `num/den` times the entry price. */
function priceAtMost(
  curVq: bigint,
  curVt: bigint,
  entry: EntryPrice,
  num: bigint,
  den: bigint,
): boolean {
  return curVq * entry.vt * den <= num * entry.vq * curVt;
}

function sellAll(mint: Pubkey, tokens: bigint, prefix: string): SellInput {
  return {
    side: 'sell',
    mint,
    token_amount: tokens,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: nextClientId(prefix),
  };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // Fills reported in this batch clear the pending sets (filled, rejected or failed:
    // in every case the order is no longer in flight). A filled sell is what closes a
    // round trip: only then is the entry price forgotten and the trip counted. Counting
    // or forgetting at send time is a real bug the diagnostics caught -- a failed sell
    // (about 2% of transactions fail) left the position unsellable forever, because
    // the entry was already forgotten, and the whole 0.05 SOL stake was lost twice.
    // A failed or rejected sell now simply leaves the exit condition standing, so the
    // next batch retries it, while a sell still in flight is not duplicated.
    for (const fill of batch.fills) {
      pendingBuys.delete(fill.mint);
      if (fill.side === 'sell') {
        pendingSells.delete(fill.mint);
        if (fill.status === 'filled') {
          entryPrices.delete(fill.mint);
          probeMints.delete(fill.mint);
          countedTrips += 1;
        }
      }
    }

    // Latest block time seen in this batch's events (deterministic: from the data, not a clock).
    let now: number | null = null;
    for (const e of batch.events) {
      if (e.block_time !== null) now = e.block_time;
    }
    if (now === null) now = lastProbeTime ?? 0;

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    // Open slots, counting positions held plus buys in flight (the harness cap counts both).
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    const maxOrders = caps.max_orders_per_batch;

    // --- Exits first: rider take-profit / stop-loss / reserve floor / max hold, probe sell. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders || holding.token_amount <= 0n) continue;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (probeMints.has(mint)) {
        // Probe buy filled: sell the whole probe at once, whatever the price did.
        orders.push(sellAll(mint, holding.token_amount, 'ps'));
        pendingSells.add(mint);
        continue;
      }
      const entry = entryPrices.get(mint);
      if (entry === undefined) continue;
      const atTp = priceAtLeast(curve.virtual_quote_reserves, curve.virtual_token_reserves, entry, RIDER_TP_NUM, RIDER_TP_DEN);
      const atSl = priceAtMost(curve.virtual_quote_reserves, curve.virtual_token_reserves, entry, RIDER_SL_NUM, RIDER_SL_DEN);
      const drained = curve.real_quote_reserves < RIDER_RQ_FLOOR;
      const heldLong = batch.slot - entry.slot > RIDER_MAX_HOLD_SLOTS;
      const heldWell = priceAtLeast(curve.virtual_quote_reserves, curve.virtual_token_reserves, entry, 3n, 2n);
      if (atTp || atSl || drained || (heldLong && !heldWell)) {
        orders.push(sellAll(mint, holding.token_amount, 'rs'));
        pendingSells.add(mint);
      }
    }

    // --- Rider entries: curves in the [40, 60] SOL band, fresh, never bought before. ---
    let riderOpen = 0;
    for (const mint of state.positions.keys()) if (riderMints.has(mint)) riderOpen += 1;
    for (const e of batch.events) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      const inBand =
        curve.real_quote_reserves >= RIDER_MIN_RQ && curve.real_quote_reserves <= RIDER_MAX_RQ;
      if (inBand) {
        if (!bandSince.has(e.mint)) bandSince.set(e.mint, batch.slot);
      } else {
        bandSince.delete(e.mint);
        continue;
      }
      if (riderMints.has(e.mint)) continue;
      if (state.positions.has(e.mint) || pendingBuys.has(e.mint)) continue;
      if (riderOpen >= RIDER_MAX_OPEN || openSlots <= 0) continue;
      const firstSeen = bandSince.get(e.mint) ?? batch.slot;
      if (batch.slot - firstSeen > RIDER_FRESH_SLOTS) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < RIDER_STAKE) continue;
      if (free < RIDER_STAKE + tx) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint: e.mint,
        quote_lamports: RIDER_STAKE,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextClientId('rb'),
      };
      orders.push(buy);
      pendingBuys.add(e.mint);
      riderMints.add(e.mint);
      entryPrices.set(e.mint, {
        vq: curve.virtual_quote_reserves,
        vt: curve.virtual_token_reserves,
        slot: batch.slot,
      });
      riderOpen += 1;
      openSlots -= 1;
      free -= RIDER_STAKE + tx;
    }

    // --- Probe: one 0.01 SOL round trip per 15 minutes of block time, until the target. ---
    const probeDue =
      countedTrips < PROBE_TARGET_TRIPS &&
      (lastProbeTime === null || now - lastProbeTime >= PROBE_PACE_SEC);
    if (probeDue && orders.length < maxOrders && openSlots > 0 && free >= PROBE_STAKE + tx) {
      // Most liquid eligible curve in this batch: traded, real reserves >= 1 SOL, never probed.
      let bestMint: Pubkey | null = null;
      let bestRq = 0n;
      for (const e of batch.events) {
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete || curve.trades === 0) continue;
        if (curve.real_quote_reserves < PROBE_MIN_RQ) continue;
        if (state.positions.has(e.mint) || pendingBuys.has(e.mint)) continue;
        if (probedMints.has(e.mint) || probeMints.has(e.mint)) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          bestMint = e.mint;
        }
      }
      if (bestMint !== null && state.maxBuyLamports(bestMint) >= PROBE_STAKE) {
        const buy: BuyInput = {
          side: 'buy',
          mint: bestMint,
          quote_lamports: PROBE_STAKE,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId('pb'),
        };
        orders.push(buy);
        pendingBuys.add(bestMint);
        probedMints.add(bestMint);
        probeMints.add(bestMint);
        lastProbeTime = now;
        openSlots -= 1;
        free -= PROBE_STAKE + tx;
      }
    }

    return orders;
  },
});
