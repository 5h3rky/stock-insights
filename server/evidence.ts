import type { Kind, Style } from './types.ts';

/** From research/strategies.ts: rules chosen on 2007-2016, then checked once on 2017-2026. */
export function evidence(kind: Kind, style: Style): { good: boolean; text: string } {
  if (kind === 'forex') return { good: false, text: 'In a test of 10 currency pairs, the chart rules lost money from 2017 to 2026' };
  if (style === 'long') return { good: true, text: 'In a 2017-2026 test of 50 stocks and funds, this trend rule made about 0.2 times the risk per trade, roughly matching buy and hold but not beating it' };
  if (style === 'swing') return { good: false, text: 'In a 2017-2026 test of 50 stocks and funds, the swing rules made under 0.1 times the risk per trade and did worse than simply holding' };
  return { good: false, text: 'Free data goes back only 60 days for day trading, too short to show these rules work' };
}
