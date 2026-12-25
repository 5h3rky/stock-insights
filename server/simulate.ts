import type { Candle, Dir } from './types.ts';
import { mean, stdev, clamp } from './indicators.ts';

/** Small seeded generator so the same candles always give the same forecast. */
export function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pct = (sorted: ArrayLike<number>, p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;

interface Step { c: number; h: number; l: number }
/** Bars as log moves from the previous close, recentred on a shrunken drift and rescaled to current volatility. */
function steps(candles: Candle[]): Step[] {
  const raw = candles.slice(1).map((b, i) => {
    const p = candles[i]!.c;
    return { c: Math.log(b.c / p), h: Math.log(b.h / p), l: Math.log(b.l / p) };
  });
  const r = raw.map(s => s.c), m = mean(r), sd = stdev(r) || 1e-9;
  const recent = stdev(r.slice(-20)) || sd;
  // Half way between long-run and recent volatility: volatility clusters but also reverts.
  const k = clamp((recent + sd) / 2 / sd, 0.5, 2);
  // Past average return is a poor forecast of future return, so only a quarter of it is kept.
  const shift = m * 0.25 - m * k;
  return raw.map(s => ({ c: s.c * k + shift, h: s.h * k + shift, l: s.l * k + shift }));
}

export interface Trade { dir: Dir; entry: number; stop: number; target: number }
export interface Forecast {
  paths: number; horizon: number; start: number;
  bands: { p5: number; p25: number; p50: number; p75: number; p95: number }[];
  samples: number[][]; probUp: number;
  scenarios: { name: string; prob: number; from: number | null; to: number | null }[];
  /** Outcome of the trade if filled at entry: which level is touched first. */
  trade: { pTarget: number; pStop: number; pTimeout: number; ev: number } | null;
}

/**
 * Block bootstrap: future paths are stitched from runs of real past bars, which keeps fat tails and
 * short-term dependence that a bell curve would lose.
 */
export function forecast(candles: Candle[], horizon: number, opts: { paths?: number; trade?: Trade; cost?: number; seed?: number } = {}): Forecast {
  const { paths = 4000, trade, cost = 0, seed = 7 } = opts;
  const st = steps(candles), rand = rng(seed), start = candles.at(-1)!.c, block = 5;
  const grid = Array.from({ length: horizon }, () => new Float64Array(paths));
  const samples: number[][] = [];
  let hitT = 0, hitS = 0, rSum = 0;
  const risk = trade ? Math.abs(trade.entry - trade.stop) : 1;
  for (let p = 0; p < paths; p++) {
    let lp = 0, j = 0, done = false, line: number[] | null = p < 24 ? [start] : null;
    // The trade starts at its own entry price, so a pullback order is judged as if filled.
    const base = trade?.entry ?? start;
    for (let s = 0; s < horizon; s++) {
      j = s % block === 0 ? Math.floor(rand() * st.length) : (j + 1) % st.length;
      const b = st[j]!;
      if (trade && !done) {
        const hi = base * Math.exp(lp + b.h), lo = base * Math.exp(lp + b.l);
        const stopHit = trade.dir > 0 ? lo <= trade.stop : hi >= trade.stop;
        const tgtHit = trade.dir > 0 ? hi >= trade.target : lo <= trade.target;
        // Both in one bar: order unknown, so assume the stop went first.
        if (stopHit) { hitS++; rSum -= 1; done = true; }
        else if (tgtHit) { hitT++; rSum += Math.abs(trade.target - trade.entry) / risk; done = true; }
      }
      lp += b.c;
      grid[s]![p] = start * Math.exp(lp);
      line?.push(grid[s]![p]!);
    }
    if (trade && !done) rSum += trade.dir * (base * Math.exp(lp) - trade.entry) / risk;
    if (line) samples.push(line);
  }
  const bands = grid.map(g => { const x = g.slice().sort(); return { p5: pct(x, .05), p25: pct(x, .25), p50: pct(x, .5), p75: pct(x, .75), p95: pct(x, .95) }; });
  const last = grid[horizon - 1]!;
  const sd = stdev(st.map(s => s.c)) * Math.sqrt(horizon);
  const cut = [-1.5, -0.4, 0.4, 1.5].map(z => start * Math.exp(z * sd));
  const names = ['Sharp drop', 'Drift lower', 'Sideways', 'Drift higher', 'Strong rally'];
  const scenarios = names.map((name, i) => {
    const from = i ? cut[i - 1]! : null, to = i < 4 ? cut[i]! : null;
    let n = 0; for (const v of last) if ((from === null || v >= from) && (to === null || v < to)) n++;
    return { name, prob: n / paths, from, to };
  });
  let up = 0; for (const v of last) if (v > start) up++;
  return {
    paths, horizon, start, bands, samples, probUp: up / paths, scenarios,
    trade: trade ? { pTarget: hitT / paths, pStop: hitS / paths, pTimeout: 1 - (hitT + hitS) / paths, ev: rSum / paths - cost * trade.entry / risk } : null,
  };
}

/** How often did past prices actually land inside the 5-95% band the simulator would have drawn? Ideal is 90%. */
export function calibration(candles: Candle[], horizon: number, checks = 40): { inside: number; checks: number } | null {
  const first = 200, last = candles.length - horizon - 1, n = Math.min(checks, Math.floor((last - first) / Math.max(1, Math.floor(horizon / 2))));
  if (n < 10) return null;
  let inside = 0;
  for (let k = 0; k < n; k++) {
    const i = Math.round(first + (last - first) * k / (n - 1));
    const b = forecast(candles.slice(0, i + 1), horizon, { paths: 400, seed: k + 1 }).bands.at(-1)!;
    const actual = candles[i + horizon]!.c;
    if (actual >= b.p5 && actual <= b.p95) inside++;
  }
  return { inside: inside / n, checks: n };
}
