import test from 'node:test';
import assert from 'node:assert/strict';
import { sma, ema, rsi, atr, adx, features, signalAt } from '../server/indicators.ts';
import { forecast, calibration, rng } from '../server/simulate.ts';
import { backtest } from '../server/backtest.ts';
import { makePlan, sizePosition } from '../server/plan.ts';
import type { Candle } from '../server/types.ts';

export function walk(n: number, drift: number, vol: number, seed = 1, start = 100): Candle[] {
  const r = rng(seed), g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  let p = start; const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const o = p, ticks = Array.from({ length: 12 }, () => (p *= Math.exp(drift / 12 + vol / Math.sqrt(12) * g())));
    out.push({ t: 1.6e9 + i * 86400, o, h: Math.max(o, ...ticks), l: Math.min(o, ...ticks), c: p, v: 1e6 });
  }
  return out;
}
const near = (a: number, b: number, e = 1e-6) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);

test('moving averages', () => {
  near(sma([1, 2, 3, 4], 2)[3]!, 3.5);
  near(ema([1, 2, 3, 4], 3)[3]!, 3); // seed 2, k .5 -> 3
});
test('RSI matches the published Wilder worked example', () => {
  const x = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00];
  near(rsi(x)[14]!, 70.46, 0.1); near(rsi(x)[15]!, 66.25, 0.15);
});
test('ATR of constant-range bars is that range; ADX of a straight trend is high', () => {
  const c = Array.from({ length: 80 }, (_, i) => ({ t: i, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i, v: 1 }));
  near(atr(c)[79]!, 2); assert.ok(adx(c)[79]! > 95);
});
test('no look-ahead: features and signals do not change when future bars are added', () => {
  const c = walk(400, 0, 0.02), a = features(c.slice(0, 300)), b = features(c);
  for (const k of Object.keys(a) as (keyof typeof a)[]) near(a[k][299]!, b[k][299]!);
  assert.deepEqual(signalAt(a, 299), signalAt(b, 299));
});
test('signal follows the trend', () => {
  assert.ok(signalAt(features(walk(400, 0.004, 0.01)), 399)!.score > 0.3);
  assert.ok(signalAt(features(walk(400, -0.004, 0.01)), 399)!.score < -0.3);
});
test('forecast: repeatable, ordered bands, probabilities sum to 1', () => {
  const c = walk(500, 0, 0.02), f = forecast(c, 15, { trade: { dir: 1, entry: c.at(-1)!.c, stop: c.at(-1)!.c * 0.95, target: c.at(-1)!.c * 1.1 } });
  assert.deepEqual(f, forecast(c, 15, { trade: { dir: 1, entry: c.at(-1)!.c, stop: c.at(-1)!.c * 0.95, target: c.at(-1)!.c * 1.1 } }));
  for (const b of f.bands) assert.ok(b.p5 <= b.p25 && b.p25 <= b.p50 && b.p50 <= b.p75 && b.p75 <= b.p95);
  near(f.scenarios.reduce((s, x) => s + x.prob, 0), 1);
  near(f.trade!.pStop + f.trade!.pTarget + f.trade!.pTimeout, 1);
});
test('forecast claims no edge on a random walk, and its bands are roughly calibrated', () => {
  let ev = 0, inside = 0;
  for (let s = 1; s <= 8; s++) {
    const c = walk(900, 0, 0.02, s), e = c.at(-1)!.c;
    ev += forecast(c, 15, { trade: { dir: 1, entry: e, stop: e * 0.94, target: e * 1.12 } }).trade!.ev / 8;
    inside += calibration(c, 15)!.inside / 8;
  }
  assert.ok(Math.abs(ev) < 0.12, `ev ${ev}`); assert.ok(inside > 0.8 && inside < 0.98, `inside ${inside}`);
});
test('backtest finds no meaningful edge in pure noise', () => {
  const o = { horizon: 15, atrStop: 2, cost: 0.001, allowShort: true, rule: 'blend' as const };
  let sum = 0, n = 0;
  for (let s = 1; s <= 60; s++) { const b = backtest(walk(900, 0, 0.02, s), o); sum += b.totalR; n += b.trades; }
  assert.ok(n > 500); assert.ok(sum / n < 0.08 && sum / n > -0.2, `expectancy ${sum / n} over ${n}`);
});
test('plan levels sit on the correct sides and sizing respects both caps', () => {
  for (const dir of [1, -1] as const) for (let s = 1; s < 30; s++) {
    const c = walk(400, 0, 0.02, s), p = makePlan(c, features(c), dir, 'swing', c.at(-1)!.c);
    assert.ok(dir * (p.entry - p.stop) > 0); assert.ok(p.targets.every(t => dir * (t.price - p.entry) > 0));
    const z = sizePosition(p, 'stock', { account: 10_000, riskPct: 1, rate: 1 });
    assert.ok(z.riskMoney <= 100.0001 && z.notional <= 2500.0001);
  }
});
test('forex sizing: 1 standard lot of EUR/USD loses $10 per pip', () => {
  const p = { dir: 1, entry: 1.1, stop: 1.095, riskPerUnit: 0.005, targets: [{ price: 1.11, r: 2, note: '' }] } as any;
  const z = sizePosition(p, 'forex', { account: 50_000, riskPct: 1, rate: 1 });
  near(z.lots, 1); near(z.riskMoney, 500, 1e-3); near(z.atTargets[0]!, 1000, 1e-3);
});
