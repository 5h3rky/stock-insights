import type { Candle, Dir } from './types.ts';
import { features, ruleAt, mean, MIN_BARS } from './indicators.ts';
import { TARGET_R } from './styles.ts';

export interface Backtest {
  trades: number; winRate: number; expectancy: number; profitFactor: number | null; maxDrawdownR: number;
  totalR: number; buyHoldPct: number; from: number; to: number;
}
export const ENTRY_SCORE = 0.35;

/**
 * Replays the technical rules only. News and Claude's arguments are NOT included: a language model may
 * already know what happened next, which would make any "backtest" of it look better than it is.
 * Signal on a closed bar, fill at the next open, stop assumed first when a bar spans both levels.
 */
export function backtest(c: Candle[], o: { horizon: number; atrStop: number; cost: number; allowShort: boolean; rule: 'blend' | 'trend' }): Backtest {
  const f = features(c), rs: number[] = [], at = ruleAt(o.rule), trail = o.rule === 'trend';
  for (let i = MIN_BARS; i < c.length - 1; i++) {
    const s = at(f, i);
    if (!s || Math.abs(s.score) < ENTRY_SCORE) continue;
    const dir: Dir = s.score > 0 ? 1 : -1;
    if (dir < 0 && !o.allowShort) continue;
    const entry = c[i + 1]!.o, risk = o.atrStop * f.atr[i]!, target = trail ? dir * Infinity : entry + dir * TARGET_R * risk;
    let r = NaN, j = i + 1, stop = entry - dir * risk, best = entry;
    for (; j < c.length && j <= i + o.horizon; j++) {
      const b = c[j]!;
      if (dir > 0 ? b.l <= stop : b.h >= stop) {
        // A gap through the stop fills at the open, not at the stop.
        const fill = dir > 0 ? Math.min(stop, j > i + 1 ? b.o : stop) : Math.max(stop, j > i + 1 ? b.o : stop);
        r = dir * (fill - entry) / risk; break;
      }
      if (dir > 0 ? b.h >= target : b.l <= target) { r = TARGET_R; break; }
      if (trail) {
        best = dir > 0 ? Math.max(best, b.c) : Math.min(best, b.c);
        const next = best - dir * o.atrStop * f.atr[j]!; stop = dir > 0 ? Math.max(stop, next) : Math.min(stop, next);
      }
    }
    if (Number.isNaN(r)) {
      if (j >= c.length) break; // still open at the end of the data: not a result
      j--; r = dir * (c[j]!.c - entry) / risk;
    }
    rs.push(r - o.cost * entry / risk);
    i = j; // one position at a time
  }
  const wins = rs.filter(r => r > 0), losses = rs.filter(r => r <= 0);
  let eq = 0, peak = 0, dd = 0;
  for (const r of rs) { eq += r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  const gl = -losses.reduce((a, b) => a + b, 0), start = c[Math.min(MIN_BARS, c.length - 1)]!;
  return {
    trades: rs.length, winRate: rs.length ? wins.length / rs.length : 0, expectancy: rs.length ? mean(rs) : 0,
    profitFactor: gl > 0 ? wins.reduce((a, b) => a + b, 0) / gl : null, maxDrawdownR: dd, totalR: eq,
    buyHoldPct: (c.at(-1)!.c / start.c - 1) * 100, from: start.t, to: c.at(-1)!.t,
  };
}
