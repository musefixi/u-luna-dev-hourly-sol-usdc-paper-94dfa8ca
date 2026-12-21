// Arus Senja — deterministic hourly paper-trading bot for the solana-bars-1h replay.
//
// Idea: start diversified (close to buy-and-hold so no drift is missed while
// history is short), then every twelve hours rotate toward the strongest
// volatility-filtered trends and away from the weakest. Exposure scales with
// market breadth, so a broad downtrend parks most capital in cash instead of
// riding every asset down. Hourly stop rules cut positions that fall hard
// from cost or from their peak while held. No network, no randomness: the
// same bars always produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // hours between trend rotations (fees punish faster churn)
const MAX_POSITIONS = 4; // trend book size after the diversified start
const WEIGHT_CAP = 0.24; // stay just under the 25% harness cap
const TRADE_BAND = 0.035; // ignore target drift smaller than 3.5% of equity
const STOP_FROM_COST = 0.94; // exit a position down 6% from its cost
const TRAIL_DROP = 0.93; // exit after a 7% fall from the peak close while held
const MAX_SLIPPAGE_BPS = 2000;
const MAX_IMPACT_BPS = 80n; // shrink buys whose pool impact would eat the edge

const closes = new Map<string, number[]>();
const lastBarT = new Map<string, number>();
const peakWhileHeld = new Map<string, number>();
let tradeStartSeq = -1;
let ordersSent = 0;
let peakEquity = 0;
let pendingTargets: Map<string, number> | null = null;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function recordBars(state: BarsState): void {
  for (const symbol of state.symbols.keys()) {
    const bar = state.latest.get(symbol);
    if (bar === undefined || lastBarT.get(symbol) === bar.t) continue;
    lastBarT.set(symbol, bar.t);
    const price = priceOf(state, symbol);
    if (price === null || price <= 0) continue;
    const series = closes.get(symbol) ?? [];
    series.push(price);
    if (series.length > 96) series.shift();
    closes.set(symbol, series);
    if (state.positions.has(symbol)) {
      peakWhileHeld.set(symbol, Math.max(peakWhileHeld.get(symbol) ?? price, price));
    } else {
      peakWhileHeld.delete(symbol);
    }
  }
}

// Log return over the last `hours` bars, or null without enough history.
function momentum(symbol: string, hours: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= hours) return null;
  return Math.log(series[series.length - 1] / series[series.length - 1 - hours]);
}

// Standard deviation of hourly log returns over the last day.
function volatility(symbol: string): number {
  const series = closes.get(symbol);
  if (series === undefined || series.length < 8) return 0.02;
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i] / series[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Trend score: blended momentum with a volatility penalty, so a calm steady
// climb outranks a wild spike of the same size.
function score(symbol: string): number | null {
  const m6 = momentum(symbol, 6);
  const m12 = momentum(symbol, 12);
  const m24 = momentum(symbol, 24);
  if (m6 === null && m12 === null) return null;
  let total = 0;
  let weight = 0;
  if (m6 !== null) { total += 0.5 * m6; weight += 0.5; }
  if (m12 !== null) { total += 0.35 * m12; weight += 0.35; }
  if (m24 !== null) { total += 0.15 * m24; weight += 0.15; }
  return total / weight - 0.9 * volatility(symbol);
}

function currentWeight(state: BarsState, symbol: string): number {
  const equity = Number(state.equity);
  if (equity <= 0) return 0;
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  return Number(state.value(symbol, qty)) / equity;
}

// Desired weights for the next rotation, as fractions of equity.
function targetWeights(state: BarsState): Map<string, number> {
  const scored = [...state.symbols.keys()]
    .map((symbol) => ({ symbol, value: score(symbol), m12: momentum(symbol, 12) }))
    .filter((row) => row.value !== null && priceOf(state, row.symbol) !== null)
    .sort((a, b) => (b.value as number) - (a.value as number));
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;

  // Breadth: how much of the universe is trending up over 12 hours.
  const withM12 = scored.filter((row) => row.m12 !== null);
  const breadth = withM12.length === 0
    ? 0.5
    : withM12.filter((row) => (row.m12 as number) > 0).length / withM12.length;
  const sortedM12 = withM12.map((row) => row.m12 as number).sort((a, b) => a - b);
  const medianM12 = sortedM12.length === 0 ? 0 : sortedM12[Math.floor(sortedM12.length / 2)];

  let exposure = 0.35 + 0.6 * breadth;
  if (medianM12 < -0.02) exposure *= 0.6;
  // Drawdown brake: after a 12% fall from peak equity, halve the book.
  if (peakEquity > 0 && Number(state.equity) < 0.88 * peakEquity) exposure *= 0.5;
  exposure = Math.min(exposure, 0.95);

  const leaders = scored.filter((row) => (row.value as number) > 0).slice(0, MAX_POSITIONS);
  if (leaders.length === 0) {
    // Nothing trends up: keep only a small toehold in the least-bad names.
    for (const row of scored.slice(0, 2)) {
      if ((row.value as number) > -0.01) targets.set(row.symbol, 0.1);
    }
    return targets;
  }
  const floor = Math.min(...leaders.map((row) => row.value as number));
  const raw = leaders.map((row) => (row.value as number) - floor + 0.01);
  const rawSum = raw.reduce((a, b) => a + b, 0);
  leaders.forEach((row, i) => {
    targets.set(row.symbol, Math.min(WEIGHT_CAP, (exposure * raw[i]) / rawSum));
  });
  return targets;
}

function buyOrders(state: BarsState, targets: Map<string, number>, band: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cashLeft = Number(state.cash) * 0.98;
  const minNotional = Math.max(Number(state.hello.fees.min_notional_quote_units), equity * 0.005);
  const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, target] of ranked) {
    const delta = target - currentWeight(state, symbol);
    if (delta <= band) continue;
    let notional = Math.min(delta * equity, cashLeft, Number(state.weightRoom(symbol)));
    const impact = state.impactBps(symbol, BigInt(Math.floor(notional)));
    if (impact !== null && impact > MAX_IMPACT_BPS && impact > 0n) {
      notional = (notional * Number(MAX_IMPACT_BPS)) / Number(impact);
    }
    if (notional < minNotional) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(notional)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= notional;
  }
  return orders;
}

function sellOrders(state: BarsState, targets: Map<string, number>, band: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const target = targets.get(symbol) ?? 0;
    const weight = currentWeight(state, symbol);
    if (weight - target <= band) continue;
    // Sell the excess fraction; a zero target exits the whole position.
    const fraction = target <= 0 ? 1 : Math.min(1, (weight - target) / weight);
    const qty = (position.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

// Hourly exits that cannot wait for the next rotation.
function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const price = priceOf(state, symbol);
    if (price === null) continue;
    const value = Number(state.value(symbol, position.qty));
    const peak = peakWhileHeld.get(symbol) ?? price;
    const m6 = momentum(symbol, 6);
    const broken = value < STOP_FROM_COST * Number(position.cost);
    const trailing = price < TRAIL_DROP * peak && m6 !== null && m6 < 0;
    if (broken || trailing) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state) {
    recordBars(state);
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];
    if (tradeStartSeq < 0) tradeStartSeq = state.seq;
    const elapsed = state.seq - tradeStartSeq;

    // Buys queued behind yesterday's sells: proceeds are cash now.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      const buys = buyOrders(state, targets, TRADE_BAND / 2);
      ordersSent += buys.length;
      return buys;
    }

    if (elapsed === 0) {
      // Diversified start: equal slices of everything priced, like the
      // baseline, unless warm-up history already ranks clear leaders.
      const historyReady = [...closes.values()].some((series) => series.length > 12);
      if (historyReady) {
        const buys = buyOrders(state, targetWeights(state), 0);
        ordersSent += buys.length;
        return buys;
      }
      const priced = [...state.symbols.keys()].filter((s) => priceOf(state, s) !== null);
      const slice = Math.min(0.13, 0.91 / Math.max(1, priced.length));
      const targets = new Map(priced.map((s) => [s, slice]));
      const buys = buyOrders(state, targets, 0);
      ordersSent += buys.length;
      return buys;
    }

    const stops = stopOrders(state);
    if (stops.length > 0) {
      ordersSent += stops.length;
      return stops;
    }

    if (elapsed % REBALANCE_EVERY !== 0) return [];
    // Keep the trade count comfortably over the guardrail minimum.
    const band = ordersSent < 8 && elapsed >= 18 ? TRADE_BAND / 2 : TRADE_BAND;
    const targets = targetWeights(state);
    const sells = sellOrders(state, targets, band);
    if (sells.length > 0) {
      // Sell proceeds land next bar, so queue the buys for then.
      pendingTargets = targets;
      ordersSent += sells.length;
      return sells;
    }
    const buys = buyOrders(state, targets, band);
    ordersSent += buys.length;
    return buys;
  },
});
