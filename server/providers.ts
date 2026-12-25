import { config } from './config.ts';
import { rng } from './simulate.ts';
import type { Candle, Instrument, NewsItem, Quote, Ratings, Series, SocialPost } from './types.ts';

const CCY = new Set('USD EUR GBP JPY CHF AUD NZD CAD SGD HKD CNH CNY SEK NOK DKK PLN MXN ZAR TRY INR THB MYR IDR PHP KRW TWD HUF CZK ILS XAU XAG'.split(' '));
const SECONDS: Record<string, number> = { '15min': 900, '1h': 3600, '1day': 86400, '1week': 604800 };
export const INTERVALS = Object.keys(SECONDS);

export function parseInstrument(input: string): Instrument {
  const s = input.trim().toUpperCase().replace(/^\$/, '');
  const pair = s.replace('=X', '').replace(/[\/\-_ ]/g, '');
  if (pair.length === 6 && CCY.has(pair.slice(0, 3)) && CCY.has(pair.slice(3)) && pair.slice(0, 3) !== pair.slice(3))
    return { symbol: `${pair.slice(0, 3)}/${pair.slice(3)}`, kind: 'forex' };
  if (!/^[A-Z0-9^][A-Z0-9.\-]{0,11}$/.test(s)) throw new Error(`"${input.slice(0, 20)}" is not a valid stock ticker or currency pair`);
  return { symbol: s, kind: 'stock' };
}
/** Exchange suffix such as 1155.KL or VOD.L; BRK.B is a share class, not an exchange. */
export const isForeign = (sym: string) => /\.(?![AB]$)[A-Z]{1,3}$/.test(sym);
const yahooSym = (i: Instrument) => i.kind === 'forex' ? i.symbol.replace('/', '') + '=X' : isForeign(i.symbol) ? i.symbol : i.symbol.replace('.', '-');

// ---------- plumbing ----------
const cache = new Map<string, { until: number; value: Promise<any> }>();
function cached<T>(key: string, seconds: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (cache.size > 2000) for (const [k, v] of cache) if (v.until <= Date.now()) cache.delete(k);
  const value = fn(); cache.set(key, { until: Date.now() + seconds * 1000, value });
  value.catch(() => cache.delete(key));
  return value;
}
/** Per-minute budget. When it runs out the caller falls through to the next source instead of queueing. */
function budget(perMinute: number) {
  let used: number[] = [];
  return () => { const now = Date.now(); used = used.filter(t => now - t < 60_000); if (used.length >= perMinute) throw new Error('request limit reached'); used.push(now); };
}
const spend = { twelve: budget(8), finnhub: budget(55), yahoo: budget(100) };

async function get(url: string, headers: Record<string, string> = {}, init: RequestInit = {}): Promise<any> {
  const host = new URL(url).hostname; // never put the full URL in an error: it can carry an API key
  let r: Response;
  try { r = await fetch(url, { ...init, headers: { 'user-agent': 'Mozilla/5.0 (compatible; stock-insights/0.1)', accept: 'application/json', ...headers }, signal: AbortSignal.timeout(12_000) }); }
  catch { throw new Error(`${host} could not be reached`); }
  if (!r.ok) throw new Error(`${host} answered ${r.status}`);
  return r.json();
}
/** First source that works wins; if none do, the error lists what each one said. */
async function firstOf<T>(what: string, tries: [string, () => Promise<T>][]): Promise<T> {
  const errs: string[] = [];
  for (const [name, fn] of tries) try { return await fn(); } catch (e) { errs.push(`${name}: ${(e as Error).message}`); }
  throw new Error(`No ${what} available. ${errs.join('; ') || 'No source is configured.'}`);
}
const safeUrl = (u: unknown) => typeof u === 'string' && /^https?:\/\//i.test(u) ? u : '';
const valid = (c: Candle) => [c.o, c.h, c.l, c.c].every(x => Number.isFinite(x) && x > 0) && c.h >= c.l;

// ---------- candles ----------
async function twelveCandles(i: Instrument, interval: string): Promise<Series> {
  spend.twelve();
  const d = await get(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(i.symbol)}&interval=${interval}&outputsize=1500&order=ASC&timezone=UTC&apikey=${config.twelveData}`);
  if (d.status === 'error' || !Array.isArray(d.values)) throw new Error(String(d.message ?? 'no data').replaceAll(config.twelveData, '***').slice(0, 120));
  const candles = d.values.map((v: any) => ({
    t: Date.parse(v.datetime.length === 10 ? v.datetime + 'T00:00:00Z' : v.datetime.replace(' ', 'T') + 'Z') / 1000,
    o: +v.open, h: +v.high, l: +v.low, c: +v.close, v: +(v.volume ?? 0),
  })).filter(valid);
  return { ...i, interval, currency: d.meta?.currency ?? d.meta?.currency_quote_code ?? (i.kind === 'forex' ? i.symbol.slice(4) : 'USD'), source: 'Twelve Data', candles };
}
async function yahooChart(i: Instrument, interval: string, range: string) {
  spend.yahoo();
  const d = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym(i))}?interval=${interval}&range=${range}`);
  const r = d.chart?.result?.[0]; if (!r) throw new Error(d.chart?.error?.description ?? 'no data');
  return r;
}
async function yahooCandles(i: Instrument, interval: string): Promise<Series> {
  const [yi, range] = ({ '15min': ['15m', '60d'], '1h': ['60m', '730d'], '1day': ['1d', '5y'], '1week': ['1wk', '10y'] } as Record<string, [string, string]>)[interval]!;
  const r = await yahooChart(i, yi, range), q = r.indicators.quote[0], adj = r.indicators.adjclose?.[0]?.adjclose;
  const candles = (r.timestamp ?? []).map((t: number, k: number) => {
    // Adjust open/high/low by the same dividend factor as the close, so old bars stay comparable.
    const a = adj?.[k] && q.close[k] ? adj[k] / q.close[k] : 1;
    return { t, o: q.open[k] * a, h: q.high[k] * a, l: q.low[k] * a, c: q.close[k] * a, v: q.volume?.[k] ?? 0 };
  }).filter(valid);
  return { ...i, interval, currency: r.meta.currency ?? 'USD', source: 'Yahoo Finance (unofficial)', candles };
}
export function getCandles(i: Instrument, interval: string): Promise<Series> {
  if (!SECONDS[interval]) throw new Error(`Unknown interval ${interval}`);
  return cached(`c:${i.symbol}:${interval}`, interval === '15min' ? 60 : 600, async () => {
    if (config.synthetic) return synthetic(i, interval);
    const s = await firstOf('price history', [
      ...(config.twelveData && !isForeign(i.symbol) ? [['Twelve Data', () => twelveCandles(i, interval)] as [string, () => Promise<Series>]] : []),
      ['Yahoo', () => yahooCandles(i, interval)],
    ]);
    if (s.candles.length < 2) throw new Error(`No price history for ${i.symbol}`);
    return s;
  });
}

// ---------- quotes ----------
export function getQuote(i: Instrument): Promise<Quote> {
  return cached(`q:${i.symbol}`, 10, async () => {
    if (config.synthetic) {
      const c = synthetic(i, '15min').candles, p = c.at(-1)!.c * (1 + 0.0008 * Math.sin(Date.now() / 7000));
      return { symbol: i.symbol, price: p, changePct: (p / c.at(-27)!.c - 1) * 100, t: Date.now() / 1000, source: 'SIMULATED' };
    }
    const finnhub = async (): Promise<Quote> => {
      spend.finnhub();
      const d = await get(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(i.symbol)}`, { 'X-Finnhub-Token': config.finnhub });
      if (!(d.c > 0)) throw new Error('no quote');
      return { symbol: i.symbol, price: d.c, changePct: d.dp ?? null, t: d.t, source: 'Finnhub' };
    };
    const twelve = async (): Promise<Quote> => {
      spend.twelve();
      const d = await get(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(i.symbol)}&apikey=${config.twelveData}`);
      if (!(+d.close > 0)) throw new Error('no quote');
      return { symbol: i.symbol, price: +d.close, changePct: +d.percent_change, t: d.last_quote_at ?? d.timestamp, source: 'Twelve Data' };
    };
    const yahoo = async (): Promise<Quote> => {
      const m = (await yahooChart(i, '1d', '1d')).meta, prev = m.chartPreviousClose ?? m.previousClose;
      if (!(m.regularMarketPrice > 0)) throw new Error('no quote');
      return { symbol: i.symbol, price: m.regularMarketPrice, changePct: prev ? (m.regularMarketPrice / prev - 1) * 100 : null, t: m.regularMarketTime, source: 'Yahoo Finance (unofficial)' };
    };
    const home = !isForeign(i.symbol);
    return firstOf('live price', [
      ...(i.kind === 'stock' && config.finnhub && home ? [['Finnhub', finnhub] as [string, () => Promise<Quote>]] : []),
      ...(i.kind === 'forex' && config.twelveData ? [['Twelve Data', twelve] as [string, () => Promise<Quote>]] : []),
      ['Yahoo', yahoo],
      ...(i.kind === 'stock' && config.twelveData && home ? [['Twelve Data', twelve] as [string, () => Promise<Quote>]] : []),
    ]);
  });
}
/** Multiplier from a quote currency to US dollars. */
export async function toUsd(ccy: string): Promise<number> {
  if (ccy === 'USD') return 1;
  if (ccy === 'GBp' || ccy === 'GBX') return (await toUsd('GBP')) / 100;
  if (config.synthetic) return ccy === 'JPY' ? 0.0067 : 1;
  return (await getQuote({ symbol: `${ccy}/USD`, kind: 'forex' })).price;
}

// ---------- news ----------
const day = (off = 0) => new Date(Date.now() + off * 864e5).toISOString().slice(0, 10);
const finnhubNews = (d: any[]): NewsItem[] => d.map(n => ({
  id: `fh${n.id}`, title: String(n.headline ?? ''), url: safeUrl(n.url), source: String(n.source ?? 'Finnhub'), t: n.datetime,
  summary: String(n.summary ?? '').slice(0, 400), tickers: String(n.related ?? '').split(',').filter(Boolean),
}));
async function yahooSearch(q: string, news: number, quotes: number) {
  spend.yahoo();
  return get(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&newsCount=${news}&quotesCount=${quotes}`);
}
const yahooNews = (d: any): NewsItem[] => (d.news ?? []).map((n: any) => ({
  id: `y${n.uuid}`, title: String(n.title ?? ''), url: safeUrl(n.link), source: String(n.publisher ?? 'Yahoo Finance'), t: n.providerPublishTime,
  summary: '', tickers: (n.relatedTickers ?? []).map(String),
}));
async function yahooNewsFor(i: Instrument): Promise<NewsItem[]> {
  // Yahoo files dollar pairs under the other currency alone: USD/JPY news is under JPY=X.
  const sym = i.kind === 'forex' && i.symbol.startsWith('USD/') ? `${i.symbol.slice(4)}=X` : yahooSym(i);
  const bySymbol = yahooNews(await yahooSearch(sym, 20, 0));
  if (bySymbol.length || i.kind === 'forex') return bySymbol;
  // Some listings (BRK-B, most non-US shares) only have stories under the company name.
  const c = (await yahooSearch(sym, 0, 1)).quotes?.[0], name = String(c?.longname ?? c?.shortname ?? '').replace(/,? (inc|corp|corporation|company|berhad|bhd|plc|ltd|limited|co)\b.*$/i, '');
  return name ? yahooNews(await yahooSearch(name, 20, 0)) : [];
}
/** Gathers from every configured source, because coverage matters more than speed here. */
async function gather(tries: Promise<NewsItem[]>[]): Promise<NewsItem[]> {
  const done = await Promise.allSettled(tries), ok = done.filter(r => r.status === 'fulfilled');
  if (tries.length && !ok.length) throw new Error(`No news source answered. ${done.map(r => (r as PromiseRejectedResult).reason.message).join('; ')}`);
  const seen = new Set<string>();
  return ok.flatMap(r => r.value).filter(n => {
    const k = n.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
    return n.url && k && n.t > Date.now() / 1000 - 10 * 86400 && !seen.has(k) && seen.add(k);
  }).sort((a, b) => b.t - a.t);
}
export function getNews(i: Instrument): Promise<NewsItem[]> {
  return cached(`n:${i.symbol}`, 600, () => {
    if (config.synthetic) return Promise.resolve(fakeNews(i.symbol));
    const jobs = [yahooNewsFor(i)];
    if (config.finnhub && i.kind === 'stock' && !isForeign(i.symbol)) { jobs.push((async () => { spend.finnhub(); return finnhubNews(await get(`https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(i.symbol)}&from=${day(-7)}&to=${day()}`, { 'X-Finnhub-Token': config.finnhub })); })()); }
    if (config.finnhub && i.kind === 'forex') jobs.push((async () => { spend.finnhub(); return finnhubNews(await get('https://finnhub.io/api/v1/news?category=forex', { 'X-Finnhub-Token': config.finnhub })); })());
    return gather(jobs);
  });
}
export function getMarketNews(): Promise<NewsItem[]> {
  return cached('n:market', 600, () => {
    if (config.synthetic) return Promise.resolve(['NVDA', 'AAPL', 'EUR/USD', 'AMD'].flatMap(s => fakeNews(s).slice(0, 3)));
    const jobs = ['SPY', 'QQQ', 'EURUSD=X'].map(q => yahooSearch(q, 15, 0).then(yahooNews));
    if (config.finnhub) jobs.push((async () => { spend.finnhub(); return finnhubNews(await get('https://finnhub.io/api/v1/news?category=general', { 'X-Finnhub-Token': config.finnhub })); })());
    return gather(jobs);
  });
}

// ---------- people: Reddit posts and analyst ratings ----------
let token = { value: '', until: 0 };
async function reddit(path: string): Promise<any> {
  if (!config.redditId) return get(`https://www.reddit.com${path}`);
  if (token.until < Date.now()) {
    const d = await get('https://www.reddit.com/api/v1/access_token', {
      authorization: 'Basic ' + Buffer.from(`${config.redditId}:${config.redditSecret}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded',
    }, { method: 'POST', body: 'grant_type=client_credentials' });
    token = { value: d.access_token, until: Date.now() + (d.expires_in - 60) * 1000 };
  }
  return get(`https://oauth.reddit.com${path.replace('.json', '')}`, { authorization: `Bearer ${token.value}` });
}
const posts = (d: any): SocialPost[] => (d.data?.children ?? []).map((x: any) => x.data).filter((p: any) => p && !p.over_18 && !p.stickied).map((p: any) => ({
  title: String(p.title), url: `https://www.reddit.com${p.permalink}`, sub: `r/${p.subreddit}`, score: p.score, comments: p.num_comments, t: p.created_utc, text: String(p.selftext ?? '').slice(0, 500),
}));
export function getSocial(i: Instrument, name = ''): Promise<SocialPost[]> {
  return cached(`s:${i.symbol}`, 900, async () => {
    if (config.synthetic) return [1, 2, 3].map(k => ({ title: `[Simulated] What does everyone think about ${i.symbol}? (${k})`, url: 'https://www.reddit.com/r/stocks/', sub: 'r/stocks', score: 120 * k, comments: 30 * k, t: Date.now() / 1000 - k * 7200, text: 'Simulated post' }));
    const subs = i.kind === 'forex' ? 'Forex+Daytrading' : 'stocks+investing+wallstreetbets+StockMarket+options';
    const q = i.kind === 'forex' ? i.symbol.replace('/', '') : name ? `"${i.symbol}" OR "${name}"` : `"${i.symbol}"`;
    return posts(await reddit(`/r/${subs}/search.json?q=${encodeURIComponent(q)}&restrict_sr=1&sort=top&t=week&limit=15&raw_json=1`));
  });
}
export const getHotPosts = (): Promise<SocialPost[]> => cached('s:hot', 900, async () => {
  if (config.synthetic) return ['$NVDA', '$AMD', '$PLTR'].map((s, k) => ({ title: `[Simulated] ${s} is all anyone talks about`, url: 'https://www.reddit.com/r/stocks/', sub: 'r/stocks', score: 900 - k * 200, comments: 200, t: Date.now() / 1000, text: s }));
  return posts(await reddit('/r/stocks+investing+wallstreetbets+StockMarket/hot.json?limit=100&raw_json=1'));
});
export function getRatings(i: Instrument): Promise<Ratings | null> {
  return cached(`r:${i.symbol}`, 86400, async () => {
    if (config.synthetic && i.kind === 'stock') return { buy: 21, hold: 9, sell: 2, period: 'simulated' };
    if (!config.finnhub || i.kind !== 'stock' || isForeign(i.symbol)) return null;
    spend.finnhub();
    const d = (await get(`https://finnhub.io/api/v1/stock/recommendation?symbol=${encodeURIComponent(i.symbol)}`, { 'X-Finnhub-Token': config.finnhub }))[0];
    return d ? { buy: d.strongBuy + d.buy, hold: d.hold, sell: d.sell + d.strongSell, period: d.period } : null;
  });
}
/** Next earnings report within 45 days, as YYYY-MM-DD. undefined means "could not check". */
export function getEarningsDate(i: Instrument): Promise<string | null | undefined> {
  return cached(`e:${i.symbol}`, 43200, async () => {
    if (i.kind === 'forex' || config.synthetic) return null;
    if (!config.finnhub || isForeign(i.symbol)) return undefined;
    spend.finnhub();
    const d = await get(`https://finnhub.io/api/v1/calendar/earnings?symbol=${encodeURIComponent(i.symbol)}&from=${day()}&to=${day(45)}`, { 'X-Finnhub-Token': config.finnhub });
    return (d.earningsCalendar ?? []).map((x: any) => String(x.date)).sort()[0] ?? null;
  });
}

// ---------- discovery feeds and search ----------
export async function getMovers(): Promise<string[]> {
  if (config.synthetic) return ['NVDA', 'AMD', 'PLTR', 'AAPL', 'MSFT', 'TSLA'];
  const jobs: Promise<string[]>[] = [cached('m:y', 3600, async () => { spend.yahoo(); return ((await get('https://query1.finance.yahoo.com/v1/finance/trending/US?count=25')).finance?.result?.[0]?.quotes ?? []).map((q: any) => String(q.symbol)); })];
  if (config.alphaVantage) jobs.push(cached('m:av', 21600, async () => {
    const d = await get(`https://www.alphavantage.co/query?function=TOP_GAINERS_LOSERS&apikey=${config.alphaVantage}`);
    if (!d.top_gainers) throw new Error('Alpha Vantage limit reached');
    return [...d.most_actively_traded, ...d.top_gainers].map((x: any) => String(x.ticker));
  }));
  return (await Promise.allSettled(jobs)).flatMap(r => r.status === 'fulfilled' ? r.value : []);
}
export interface Hit { symbol: string; name: string; kind: string; exchange: string }
export const searchSymbols = (q: string): Promise<Hit[]> => cached(`f:${q.toLowerCase()}`, 3600, async () => {
  if (config.synthetic) return [['NVDA', 'NVIDIA'], ['AAPL', 'Apple'], ['AMD', 'Advanced Micro Devices'], ['EUR/USD', 'Euro / US Dollar']].filter(x => x.join(' ').toLowerCase().includes(q.toLowerCase())).map(([symbol, name]) => ({ symbol: symbol!, name: name!, kind: symbol!.includes('/') ? 'forex' : 'stock', exchange: 'SIMULATED' }));
  const d = await yahooSearch(q, 0, 8);
  return (d.quotes ?? []).filter((x: any) => ['EQUITY', 'ETF', 'CURRENCY'].includes(x.quoteType)).flatMap((x: any) => {
    try { const i = parseInstrument(x.quoteType === 'EQUITY' || x.quoteType === 'ETF' ? String(x.symbol).replace(/-([AB])$/, '.$1') : x.symbol); return [{ symbol: i.symbol, name: String(x.shortname ?? x.longname ?? ''), kind: i.kind, exchange: String(x.exchDisp ?? '') }]; } catch { return []; }
  });
});

// ---------- simulated data for tests and offline demos; the UI labels it as such ----------
function synthetic(i: Instrument, interval: string): Series {
  const sec = SECONDS[interval]!, seed = [...i.symbol].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7), r = rng(seed + sec);
  const g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const fx = i.kind === 'forex', vol = (fx ? 0.006 : 0.021) * Math.sqrt(sec / 86400), drift = ((Math.abs(seed) % 7) - 2) * 0.05 * vol;
  const base = fx ? (i.symbol.endsWith('JPY') ? 150 : 1.1) : 40 + Math.abs(seed) % 300;
  const n = 900, end = Math.floor(Date.now() / 1000 / sec) * sec, out: Candle[] = [];
  let p = base;
  for (let k = 0; k < n; k++) {
    const o = p, t = Array.from({ length: 8 }, () => (p *= Math.exp(drift / 8 + vol / Math.sqrt(8) * g())));
    out.push({ t: end - (n - 1 - k) * sec, o, h: Math.max(o, ...t), l: Math.min(o, ...t), c: p, v: fx ? 0 : Math.round(2e7 * (0.6 + r())) });
  }
  const k = base / p; for (const c of out) { c.o *= k; c.h *= k; c.l *= k; c.c *= k; }
  return { ...i, interval, currency: fx ? i.symbol.slice(4) : 'USD', source: 'SIMULATED', candles: out };
}
function fakeNews(sym: string): NewsItem[] {
  return ['beats expectations and raises outlook', 'faces new regulatory probe', 'wins large multi-year contract', 'downgraded on valuation worries', 'what to watch this week', 'announces product event'].map((x, k) => ({
    id: `sim-${sym}-${k}`, title: `[Simulated] ${sym} ${x}`, url: 'https://example.com/', source: 'Simulated', t: Math.floor(Date.now() / 1000) - k * 9000 - 600, summary: 'Placeholder text, not a real story.', tickers: [sym],
  }));
}
export const styleSeconds = (interval: string) => SECONDS[interval]!;
