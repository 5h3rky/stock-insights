import type { Style } from './types.ts';

export interface StyleConfig {
  label: string; interval: string; seconds: number; higher: string; horizon: number; atrStop: number; hold: string;
  /** blend: many indicators, fixed 2R target. trend: long-run direction only, no fixed target, trailing stop. */
  rule: 'blend' | 'trend';
}
/** horizon is in bars of `interval`; it is both the simulation length and the time stop. */
export const STYLES: Record<Style, StyleConfig> = {
  day: { label: 'Day trade', interval: '15min', seconds: 900, higher: '1h', horizon: 26, atrStop: 1.5, hold: 'up to one session', rule: 'blend' },
  swing: { label: 'Swing', interval: '1day', seconds: 86400, higher: '1week', horizon: 15, atrStop: 2, hold: 'up to three weeks', rule: 'blend' },
  long: { label: 'Long term', interval: '1day', seconds: 86400, higher: '1week', horizon: 120, atrStop: 4, hold: 'up to six months', rule: 'trend' },
};
/** Main target in multiples of the risk taken; used by the plan, the simulation and the backtest alike. */
export const TARGET_R = 2;
/** Round-trip cost (spread, slippage, commission) as a fraction of price. */
export const COST = { stock: 0.001, forex: 0.0002 };
