import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

// b144 breakout: a fixed long sleeve, NVDAX breakout lots, and a small SPYX pacer.
// Everything is deterministic: decisions depend only on bars, fills, and account state.

const MICRO = 1_000_000n;
const RESERVE = 42n * MICRO;
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const MAX_ORDERS = 16;

const SLEEVE_BAR = 16;
const SLEEVE_EXIT_BAR = 1418;
const SLEEVE: Array<{ symbol: string; notional: bigint }> = [
  { symbol: 'TSLAX', notional: 370n * MICRO },
  { symbol: 'QQQX', notional: 262n * MICRO },
];

const BREAKOUT_SYMBOL = 'NVDAX';
const BREAKOUT_NOTIONAL = 52n * MICRO;
const BREAKOUT_MAX_LOTS = 2;
const BREAKOUT_COOLDOWN = 43;
const BREAKOUT_LAST_ENTRY_BAR = 1288;
const BREAKOUT_LOOKBACK = 72;
const BREAKOUT_MARGIN_BPS = 14n;
const MOMENTUM_BARS = 24;
const MOMENTUM_MIN_BPS = 31n;
const TAKE_PROFIT_BPS = 104n;
const STOP_LOSS_BPS = 64n;
const MAX_LOT_AGE = 96;

const PACER_SYMBOL = 'SPYX';
const PACER_NOTIONAL = 6n * MICRO;
const PACER_START_BAR = 120;
const PACER_INTERVAL = 45;
const PACER_TARGET_TRADES = 26;

type LegKind = 'sleeve' | 'breakout' | 'pacer';

interface Leg {
  id: number;
  kind: LegKind;
  symbol: string;
  qty: bigint;
  entryPrice: bigint;
  entryBar: number;
  pendingSell: boolean;
}

interface Pending {
  action: 'buy' | 'sell';
  kind: LegKind;
  symbol: string;
  legId: number;
  decidedBar: number;
}

let filledTrades = 0;
let orderCounter = 0;
let legCounter = 0;
let lastBreakoutEntryBar = -10_000;
let nextPacerBar = PACER_START_BAR;

const legs = new Map<number, Leg>();
const pending = new Map<string, Pending>();
const sleeveSent = new Set<string>();
const nvdaCloses: bigint[] = [];

function nextClientId(kind: LegKind, symbol: string, bar: number): string {
  orderCounter += 1;
  return `b144-${kind}-${symbol.toLowerCase()}-${bar}-${orderCounter}`;
}

function legOfKind(kind: LegKind, symbol: string): Leg | undefined {
  for (const leg of legs.values()) {
    if (leg.kind === kind && leg.symbol === symbol) return leg;
  }
  return undefined;
}

function breakoutLotCount(): number {
  let count = 0;
  for (const leg of legs.values()) if (leg.kind === 'breakout') count += 1;
  for (const p of pending.values()) {
    if (p.kind === 'breakout' && p.action === 'buy') count += 1;
  }
  return count;
}

function pacerPending(): boolean {
  for (const p of pending.values()) if (p.kind === 'pacer') return true;
  return false;
}

// True when `value` sits at least `bps` basis points above `base`, in exact
// integer arithmetic so breakout, momentum, and take-profit checks agree.
function atLeastBpsAbove(value: bigint, base: bigint, bps: bigint): boolean {
  return value * 10_000n >= base * (10_000n + bps);
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;

    // Track NVDAX closes on every batch, warm-up included, for the breakout window.
    for (const b of batch.bars) {
      if (b.symbol === BREAKOUT_SYMBOL) nvdaCloses.push(BigInt(b.c));
    }

    // Fold fills into legs, matched by the explicit client_id we sent.
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (fill.status === 'filled') filledTrades += 1;
      if (!p) continue;
      pending.delete(fill.client_id);
      if (fill.status === 'filled' && p.action === 'buy') {
        legCounter += 1;
        legs.set(legCounter, {
          id: legCounter,
          kind: p.kind,
          symbol: p.symbol,
          qty: BigInt(fill.qty),
          entryPrice: BigInt(fill.price),
          entryBar: p.decidedBar,
          pendingSell: false,
        });
      } else if (fill.status === 'filled' && p.action === 'sell') {
        legs.delete(p.legId);
      } else if (p.action === 'buy') {
        // Rejected buy: free the sleeve slot so it can retry on a later bar.
        if (p.kind === 'sleeve') sleeveSent.delete(p.symbol);
        if (p.kind === 'pacer') nextPacerBar = bar;
      } else {
        // Rejected sell: the leg is still held and may be offered again.
        const leg = legs.get(p.legId);
        if (leg) leg.pendingSell = false;
        if (p.kind === 'pacer') nextPacerBar = bar;
      }
    }

    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    let queuedBuyTotal = 0n;
    const queuedBuyBySymbol = new Map<string, bigint>();

    const queueSell = (leg: Leg): void => {
      if (leg.pendingSell || leg.qty <= 0n || orders.length >= MAX_ORDERS) return;
      const clientId = nextClientId(leg.kind, leg.symbol, bar);
      pending.set(clientId, {
        action: 'sell',
        kind: leg.kind,
        symbol: leg.symbol,
        legId: leg.id,
        decidedBar: bar,
      });
      leg.pendingSell = true;
      orders.push({
        side: 'sell',
        symbol: leg.symbol,
        qty: leg.qty,
        max_slippage_bps: SELL_SLIP,
        client_id: clientId,
      });
    };

    const queueBuy = (kind: LegKind, symbol: string, desired: bigint): boolean => {
      if (orders.length >= MAX_ORDERS) return false;
      const cashRoom = state.cash - RESERVE - queuedBuyTotal;
      const weightRoom = state.weightRoom(symbol) - (queuedBuyBySymbol.get(symbol) ?? 0n);
      let amount = desired;
      if (amount > cashRoom) amount = cashRoom;
      if (amount > weightRoom) amount = weightRoom;
      if (amount < 2n * MICRO) return false;
      const clientId = nextClientId(kind, symbol, bar);
      pending.set(clientId, { action: 'buy', kind, symbol, legId: 0, decidedBar: bar });
      queuedBuyTotal += amount;
      queuedBuyBySymbol.set(symbol, (queuedBuyBySymbol.get(symbol) ?? 0n) + amount);
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIP,
        client_id: clientId,
      });
      return true;
    };

    // Exits first: the sleeve leaves in full near the end of the window.
    if (bar >= SLEEVE_EXIT_BAR) {
      for (const leg of [...legs.values()]) {
        if (leg.kind === 'sleeve') queueSell(leg);
      }
    }

    // Breakout lots leave on take-profit, stop-loss, or age.
    const nvdaClose = state.close(BREAKOUT_SYMBOL);
    for (const leg of [...legs.values()]) {
      if (leg.kind !== 'breakout') continue;
      const aged = bar - leg.entryBar >= MAX_LOT_AGE;
      let hitTarget = false;
      let hitStop = false;
      if (nvdaClose !== null && leg.entryPrice > 0n) {
        hitTarget = atLeastBpsAbove(nvdaClose, leg.entryPrice, TAKE_PROFIT_BPS);
        hitStop = nvdaClose * 10_000n <= leg.entryPrice * (10_000n - STOP_LOSS_BPS);
      }
      if (aged || hitTarget || hitStop) queueSell(leg);
    }

    // Sleeve entry: one fixed allocation per symbol, retried if refused.
    if (bar >= SLEEVE_BAR && bar < SLEEVE_EXIT_BAR) {
      for (const sleeve of SLEEVE) {
        if (sleeveSent.has(sleeve.symbol)) continue;
        if (legOfKind('sleeve', sleeve.symbol)) {
          sleeveSent.add(sleeve.symbol);
          continue;
        }
        if (queueBuy('sleeve', sleeve.symbol, sleeve.notional)) {
          sleeveSent.add(sleeve.symbol);
        }
      }
    }

    // Breakout entry: a fresh 72-bar high cleared by 14 bps with 24-bar momentum.
    if (
      bar <= BREAKOUT_LAST_ENTRY_BAR &&
      bar - lastBreakoutEntryBar >= BREAKOUT_COOLDOWN &&
      breakoutLotCount() < BREAKOUT_MAX_LOTS &&
      nvdaCloses.length > BREAKOUT_LOOKBACK
    ) {
      const close = nvdaCloses[nvdaCloses.length - 1]!;
      let priorHigh = 0n;
      const windowStart = nvdaCloses.length - 1 - BREAKOUT_LOOKBACK;
      for (let i = windowStart; i < nvdaCloses.length - 1; i += 1) {
        if (nvdaCloses[i]! > priorHigh) priorHigh = nvdaCloses[i]!;
      }
      const momentumBase = nvdaCloses[nvdaCloses.length - 1 - MOMENTUM_BARS]!;
      const breaksOut = atLeastBpsAbove(close, priorHigh, BREAKOUT_MARGIN_BPS);
      const hasMomentum = atLeastBpsAbove(close, momentumBase, MOMENTUM_MIN_BPS);
      if (breaksOut && hasMomentum) {
        if (queueBuy('breakout', BREAKOUT_SYMBOL, BREAKOUT_NOTIONAL)) {
          lastBreakoutEntryBar = bar;
        }
      }
    }

    // Pacer: flip a small SPYX leg on a fixed cadence until enough trades filled.
    if (bar >= nextPacerBar && !pacerPending()) {
      const pacerLeg = legOfKind('pacer', PACER_SYMBOL);
      if (filledTrades >= PACER_TARGET_TRADES) {
        if (pacerLeg) queueSell(pacerLeg);
      } else if (pacerLeg) {
        queueSell(pacerLeg);
        nextPacerBar = bar + PACER_INTERVAL;
      } else if (queueBuy('pacer', PACER_SYMBOL, PACER_NOTIONAL)) {
        nextPacerBar = bar + PACER_INTERVAL;
      }
    }

    return orders.slice(0, MAX_ORDERS);
  },
});
