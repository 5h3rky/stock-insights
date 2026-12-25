import type { Candle, Dir, Kind, Style } from './types.ts';
import { type Features, swings, clamp } from './indicators.ts';
import { STYLES, TARGET_R } from './styles.ts';

export interface Plan {
  dir: Dir; type: 'now' | 'pullback' | 'breakout'; entry: number; zone: [number, number];
  stop: number; targets: { price: number; r: number; note: string }[]; riskPerUnit: number;
  atr: number; trail: string; support: number | null; resistance: number | null; why: string; hold: string;
}

export function makePlan(c: Candle[], f: Features, dir: Dir, style: Style, livePrice: number): Plan {
  const i = c.length - 1, a = f.atr[i]!, cfg = STYLES[style], px = livePrice;
  const { highs, lows } = swings(c);
  const below = lows.filter(x => x < px - 0.1 * a), above = highs.filter(x => x > px + 0.1 * a);
  const support = below.length ? Math.max(...below) : null, resistance = above.length ? Math.min(...above) : null;
  const stretch = dir * (px - f.ema20[i]!) / a, r = f.rsi[i]!;
  const hot = dir > 0 ? r > 70 : r < 30;
  const edge = dir > 0 ? Math.max(f.donHi[i]!, c[i]!.h) : Math.min(f.donLo[i]!, c[i]!.l);
  const toEdge = dir * (edge - px) / a;

  let type: Plan['type'] = 'now', entry = px, why = 'Price is close to its 20-bar average, so there is no need to chase or wait.';
  if (cfg.rule === 'trend') why = 'The trend rule enters at the current price. Waiting for a dip did not improve results when tested on 2017 to 2026.';
  else if (stretch > 1.5 || hot) {
    type = 'pullback';
    entry = px - dir * clamp(stretch * 0.6, 0.6, 2) * a;
    why = `Price is ${stretch.toFixed(1)} ATR beyond its 20-bar average with RSI ${r.toFixed(0)}. Entering on a pullback gives a better price and a closer stop.`;
  } else if (toEdge > 0 && toEdge < 0.75 && f.adx[i]! < 20) {
    type = 'breakout'; entry = edge + dir * 0.1 * a;
    why = 'Price is pressed against the edge of a quiet 20-bar range. Entry only triggers if it breaks out.';
  }
  let dist = cfg.atrStop * a;
  // Park the stop just beyond a nearby swing level when that is a similar distance away.
  const lvl = dir > 0 ? support : resistance;
  if (lvl !== null && cfg.rule !== 'trend') { const d = dir * (entry - lvl) + 0.25 * a; if (d > 0.8 * dist && d < 1.4 * dist) dist = d; }
  dist = Math.min(dist, entry * 0.5);
  const trend = cfg.rule === 'trend';
  const at = (k: number) => entry + dir * k * dist;
  return {
    dir, type, entry, zone: [entry - 0.15 * a, entry + 0.15 * a], stop: entry - dir * dist, riskPerUnit: dist, atr: a,
    targets: [
      { price: at(1), r: 1, note: trend ? 'Milestone: hold, and keep raising the trailing stop' : 'Take a third off and move the stop to your entry price' },
      { price: at(TARGET_R), r: TARGET_R, note: trend ? 'Milestone: taking some profit here is optional' : 'Main target: take another third' },
      { price: Math.max(at(3.5), entry * 0.01), r: 3.5, note: trend ? 'Milestone: the trailing stop decides when to leave' : 'Let the last third run on a trailing stop' },
    ],
    trail: `${cfg.atrStop} ATR behind the best close`, support, resistance, why, hold: cfg.hold,
  };
}

export interface Sizing {
  units: number; lots: number; notional: number; riskMoney: number; limitedBy: 'risk' | 'exposure'; atStop: number; atTargets: number[];
}
/** rate converts the instrument's quote currency to the account currency. */
export function sizePosition(p: Plan, kind: Kind, o: { account: number; riskPct: number; rate: number }): Sizing {
  const step = kind === 'forex' ? 1000 : 1; // micro lot, or one share
  const maxNotional = o.account * (kind === 'forex' ? 10 : 0.25);
  const byRisk = o.account * o.riskPct / 100 / (p.riskPerUnit * o.rate);
  // For forex the exposure is the base currency amount; valuing it at price*rate gives account currency.
  const byCap = maxNotional / (p.entry * o.rate);
  const units = Math.floor(Math.min(byRisk, byCap) / step) * step;
  const money = (d: number) => units * d * o.rate;
  return {
    units, lots: units / (kind === 'forex' ? 100_000 : 1), notional: money(p.entry), riskMoney: money(p.riskPerUnit),
    limitedBy: byCap < byRisk ? 'exposure' : 'risk', atStop: -money(p.riskPerUnit), atTargets: p.targets.map(t => money(Math.abs(t.price - p.entry))),
  };
}
