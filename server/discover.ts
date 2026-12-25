import { backtest } from './backtest.ts';
import { closedBars } from './calendar.ts';
import { features, signalAt, trendAt, clamp } from './indicators.ts';
import { getHotPosts, getMovers, parseInstrument } from './providers.ts';
import { market } from './mcp.ts';
import { kvSet, now } from './db.ts';
import { COST, STYLES } from './styles.ts';
import type { NewsItem, SocialPost } from './types.ts';

const LARGE = 'AAPL MSFT NVDA AMZN GOOGL META TSLA AVGO AMD NFLX COST JPM V LLY PLTR CRM ORCL UBER COIN SHOP MU INTC QCOM ARM SMCI'.split(' ');
const NOT_TICKERS = new Set('ALL ARE FOR NOW NEW CEO CFO USA IPO ETF EPS ATH FDA SEC IRS LOL IMO YOLO EDIT TLDR GDP CPI FED'.split(' '));

// Funds, not companies: they would crowd out the stocks this scan is for.
const FUNDS = new Set('SPY IVV VOO VTI QQQ QQQM DIA IWM XLF XLK XLE XLV XLY XLP XLI XLU XLB XLC XLRE SMH SOXX SOXL SOXS TQQQ SQQQ SPXL SPXS UVXY VXX GLD SLV TLT HYG LQD EEM EFA VEA VWO ARKK VUG VTV SCHD BND AGG'.split(' '));

/** Counts how many posts mention each ticker. A bare word only counts if it is already a known ticker. */
export function countMentions(posts: SocialPost[], known: Set<string>) {
  const m = new Map<string, number>();
  for (const p of posts) {
    const text = `${p.title} ${p.text}`, found = new Set<string>();
    for (const x of text.matchAll(/\$([A-Z]{1,5})\b/g)) found.add(x[1]!);
    for (const x of text.matchAll(/\b[A-Z]{3,5}\b/g)) if (known.has(x[0]) && !NOT_TICKERS.has(x[0])) found.add(x[0]);
    for (const s of found) m.set(s, (m.get(s) ?? 0) + 1);
  }
  return m;
}
export interface Pick { symbol: string; price: number; score: number; tech: number; month: number; relVol: number; mentions: number; headlines: number; status: string; reasons: string[]; spark: number[] }

let running: Promise<void> | null = null;
export const discover = () => running ??= run().finally(() => { running = null; });
async function run() {
  const notes: string[] = [];
  const soft = async <T>(what: string, p: Promise<T>, d: T) => { try { return await p; } catch (e) { notes.push(`${what}: ${(e as Error).message}`); return d; } };
  const [hot, news, movers] = await Promise.all([soft('Reddit', getHotPosts(), [] as SocialPost[]), soft('News', market.marketNews(), [] as NewsItem[]), soft('Movers', getMovers(), [])]);
  const heads = new Map<string, number>();
  for (const a of news) for (const t of a.tickers) heads.set(t, (heads.get(t) ?? 0) + 1);
  const talk = countMentions(hot, new Set([...LARGE, ...movers, ...heads.keys()]));
  const buzz = (s: string) => (talk.get(s) ?? 0) * 2 + (heads.get(s) ?? 0) + (movers.includes(s) ? 1.5 : 0);
  const pool = [...new Set([...talk.keys(), ...heads.keys(), ...movers, ...LARGE])].filter(s => /^[A-Z]{1,5}(\.[AB])?$/.test(s) && !FUNDS.has(s)).sort((a, b) => buzz(b) - buzz(a)).slice(0, 40);
  const picks: Pick[] = []; let failed = 0;
  for (const s of pool) try {
    const inst = parseInstrument(s), c = closedBars((await market.candles(s, '1day')).candles, 86400, inst.kind, true), f = features(c), i = c.length - 1, sig = signalAt(f, i), trend = trendAt(f, i);
    // Only the long-run trend held up on unseen years, so a pick must have it.
    if (!sig || !trend || trend.score <= 0) continue;
    const last = c[i]!.c, turnover = c.slice(-20).reduce((x, b) => x + b.v * b.c, 0) / 20;
    // Penny stocks and thin names are where hype turns into pump-and-dump, so they are left out.
    if (last < 5 || turnover < 2e7) continue;
    const month = last / c[i - 21]!.c - 1, relVol = f.relVol[i]!, stretch = (last - f.ema20[i]!) / f.atr[i]!, hotNow = f.rsi[i]! > 75 || stretch > 3;
    const bt = backtest(c, { ...STYLES.long, cost: COST.stock, allowShort: false });
    const score = 0.3 * sig.score + 0.3 * trend.score + 0.2 * clamp((relVol - 1) / 2, 0, 1) + 0.2 * clamp(buzz(s) / 12, 0, 1) - (hotNow ? 0.15 : 0);
    picks.push({
      symbol: s, price: last, score, tech: sig.score, month, relVol, mentions: talk.get(s) ?? 0, headlines: heads.get(s) ?? 0, status: hotNow ? 'Running hot' : sig.score > 0.35 ? 'Trending up' : 'Building',
      reasons: [`${month >= 0 ? 'Up' : 'Down'} ${Math.abs(month * 100).toFixed(0)}% in a month`, relVol > 1.3 ? `Volume ${relVol.toFixed(1)}x normal` : '', last > f.sma50[i]! ? 'Above its 50-day average' : 'Below its 50-day average',
        bt.trades >= 10 ? `Past signals here averaged ${bt.expectancy.toFixed(2)}x the amount risked` : ''].filter(Boolean),
      spark: c.slice(-40).map(b => b.c),
    });
  } catch { failed++; }
  if (failed) notes.push(`${failed} of ${pool.length} tickers had no usable price history`);
  // Keep the previous list if every source failed, rather than replacing it with nothing.
  if (picks.length || !pool.length) kvSet('discovery', { at: now(), scanned: pool.length, notes, picks: picks.filter(p => p.tech > 0.1).sort((a, b) => b.score - a.score).slice(0, 10) });
  else kvSet('discoveryError', { at: now(), notes });
}
