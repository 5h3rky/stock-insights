import type { Candle } from './types.ts';

export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
export const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
export const stdev = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };

/** Every series below is causal: the value at i uses bars 0..i only. NaN means "not enough history". */
export function sma(x: number[], n: number): number[] {
  let sum = 0;
  return x.map((v, i) => { sum += v; if (i >= n) sum -= x[i - n]!; return i >= n - 1 ? sum / n : NaN; });
}
export function ema(x: number[], n: number): number[] {
  const k = 2 / (n + 1); let e = NaN, seed = 0;
  return x.map((v, i) => {
    if (i < n) { seed += v; e = i === n - 1 ? seed / n : NaN; return e; }
    return (e = v * k + e * (1 - k));
  });
}
/** Wilder smoothing, first value is the plain mean of the first n inputs from `from`. */
function wilder(x: number[], n: number, from: number): number[] {
  const out = x.map(() => NaN);
  if (x.length < from + n) return out;
  let v = mean(x.slice(from, from + n)); out[from + n - 1] = v;
  for (let i = from + n; i < x.length; i++) out[i] = v = (v * (n - 1) + x[i]!) / n;
  return out;
}
export function rsi(x: number[], n = 14): number[] {
  const d = x.map((v, i) => i ? v - x[i - 1]! : 0);
  const up = wilder(d.map(v => Math.max(v, 0)), n, 1), dn = wilder(d.map(v => Math.max(-v, 0)), n, 1);
  return up.map((u, i) => u + dn[i]! === 0 ? 50 : 100 * u / (u + dn[i]!));
}
export function atr(c: Candle[], n = 14): number[] {
  return wilder(c.map((b, i) => i ? Math.max(b.h, c[i - 1]!.c) - Math.min(b.l, c[i - 1]!.c) : b.h - b.l), n, 1);
}
export function adx(c: Candle[], n = 14): number[] {
  const plus = c.map((b, i) => { if (!i) return 0; const u = b.h - c[i - 1]!.h, d = c[i - 1]!.l - b.l; return u > d && u > 0 ? u : 0; });
  const minus = c.map((b, i) => { if (!i) return 0; const u = b.h - c[i - 1]!.h, d = c[i - 1]!.l - b.l; return d > u && d > 0 ? d : 0; });
  const p = wilder(plus, n, 1), m = wilder(minus, n, 1);
  // The true-range divisor cancels in DX, so it is left out.
  const dx = p.map((v, i) => v + m[i]! === 0 ? 0 : 100 * Math.abs(v - m[i]!) / (v + m[i]!));
  return wilder(dx, n, n);
}

export interface Features {
  close: number[]; ema20: number[]; sma50: number[]; sma200: number[]; rsi: number[]; hist: number[];
  atr: number[]; adx: number[]; donHi: number[]; donLo: number[]; relVol: number[]; vol: number[];
}
export function features(c: Candle[]): Features {
  const close = c.map(b => b.c), e12 = ema(close, 12), e26 = ema(close, 26);
  const macd = e12.map((v, i) => v - e26[i]!);
  const sig = [...macd.slice(0, 25).map(() => NaN), ...ema(macd.slice(25), 9)];
  const v20 = sma(c.map(b => b.v), 20);
  const ret = close.map((v, i) => i ? Math.log(v / close[i - 1]!) : 0);
  const win = (i: number) => c.slice(Math.max(0, i - 20), i);
  return {
    close, ema20: ema(close, 20), sma50: sma(close, 50), sma200: sma(close, 200), rsi: rsi(close),
    hist: macd.map((v, i) => v - sig[i]!), atr: atr(c), adx: adx(c),
    // Prior 20 bars, excluding the current one, so a close beyond them is a breakout.
    donHi: c.map((_, i) => i < 20 ? NaN : Math.max(...win(i).map(b => b.h))),
    donLo: c.map((_, i) => i < 20 ? NaN : Math.min(...win(i).map(b => b.l))),
    relVol: c.map((b, i) => v20[i]! > 0 ? b.v / v20[i]! : 1),
    vol: ret.map((_, i) => i < 60 ? NaN : stdev(ret.slice(i - 59, i + 1))),
  };
}

export interface Signal { score: number; parts: Record<'trend' | 'momentum' | 'breakout' | 'macd' | 'pullback' | 'volume', number> }
const WEIGHTS = { trend: 0.3, momentum: 0.25, breakout: 0.15, macd: 0.1, pullback: 0.15, volume: 0.05 };
export const MIN_BARS = 130;

/**
 * A fixed blend of standard rule families. The weights are round numbers chosen up front, not fitted
 * to history: tuning them on the same data the backtest reports would make that report meaningless.
 */
export function signalAt(f: Features, i: number): Signal | null {
  const px = f.close[i]!, a = f.atr[i]!, vol = f.vol[i]!;
  if (i < MIN_BARS || !(a > 0) || !(vol > 0)) return null;
  const slow = Number.isNaN(f.sma200[i]!) ? f.ema20[i]! > f.sma50[i]! : f.sma50[i]! > f.sma200[i]!;
  const trendRaw = (px > f.sma50[i]! ? 0.5 : -0.5) + (slow ? 0.5 : -0.5);
  const trend = trendRaw * clamp(f.adx[i]! / 25, 0.4, 1);
  const momentum = mean([20, 60, 120].map(n => Math.tanh(Math.log(px / f.close[i - n]!) / (vol * Math.sqrt(n)))));
  const hi = f.donHi[i]!, lo = f.donLo[i]!;
  const breakout = px > hi ? 1 : px < lo ? -1 : hi > lo ? ((px - lo) / (hi - lo) - 0.5) : 0;
  const macd = Math.tanh(f.hist[i]! / (0.25 * a));
  const r = f.rsi[i]!;
  const pullback = trendRaw > 0 ? (r < 40 ? 0.7 : r > 75 ? -0.5 : 0) : trendRaw < 0 ? (r > 60 ? -0.7 : r < 25 ? 0.5 : 0) : 0;
  const volume = Math.sign(px - f.close[i - 5]!) * clamp(f.relVol[i]! - 1, 0, 1);
  const parts = { trend, momentum, breakout, macd, pullback, volume };
  const score = (Object.keys(WEIGHTS) as (keyof typeof WEIGHTS)[]).reduce((s, k) => s + WEIGHTS[k] * parts[k], 0);
  return { score: clamp(score, -1, 1), parts };
}

/** Long-run trend: price against its 200-bar average, confirmed by the 120-bar return. Zero when they disagree. */
export function trendAt(f: Features, i: number): Signal | null {
  const base = signalAt(f, i), s200 = f.sma200[i]!;
  if (!base || Number.isNaN(s200)) return null;
  const move = Math.log(f.close[i]! / f.close[i - 120]!), up = f.close[i]! > s200;
  const dir = up && move > 0 ? 1 : !up && move < 0 ? -1 : 0;
  return { parts: base.parts, score: dir * (0.5 + 0.5 * Math.abs(Math.tanh(move / (f.vol[i]! * Math.sqrt(120))))) };
}
export const ruleAt = (rule: 'blend' | 'trend') => rule === 'trend' ? trendAt : signalAt;

/** Swing highs/lows: bars that are the extreme of the 5 bars either side. Confirmed 5 bars late. */
export function swings(c: Candle[], w = 5, look = 150) {
  const highs: number[] = [], lows: number[] = [];
  for (let i = Math.max(w, c.length - look); i < c.length - w; i++) {
    const n = c.slice(i - w, i + w + 1);
    if (c[i]!.h === Math.max(...n.map(b => b.h))) highs.push(c[i]!.h);
    if (c[i]!.l === Math.min(...n.map(b => b.l))) lows.push(c[i]!.l);
  }
  return { highs, lows };
}
