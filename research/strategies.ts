// Usage: node research/strategies.ts            (2007-2016, used to choose)
//        node research/strategies.ts holdout 0,3,4   (2017-2026, looked at once)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const R = '../server/';
const { features, signalAt, sma, rsi } = await import(R + 'indicators.ts');
// Mostly funds: they cannot be cherry-picked survivors the way today's big stocks are.
const ETF = 'SPY QQQ IWM DIA XLF XLK XLE XLV XLY XLP XLI XLU XLB EFA EEM EWJ EWG EWU EWM EWA EWC EWZ EWH EWS EWY EWT GLD SLV TLT IEF'.split(' ');
const STK = 'AAPL MSFT INTC CSCO GE F T PFE XOM C BAC KO WMT IBM DIS BA MMM CAT ORCL NKE'.split(' ');
const FX = 'EURUSD=X GBPUSD=X JPY=X AUDUSD=X CAD=X CHF=X NZDUSD=X EURJPY=X GBPJPY=X EURGBP=X'.split(' ');
const cache = import.meta.dirname + '/hist.json';
let D: Record<string, any[]> = existsSync(cache) ? JSON.parse(readFileSync(cache, 'utf8')) : {};
const need = [...ETF, ...STK, ...FX].filter(s => !D[s]);
for (let i = 0; i < need.length; i += 6) await Promise.all(need.slice(i, i + 6).map(async s => { try {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?interval=1d&period1=1136073600&period2=1798000000`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; stock-insights/0.1)' } });
  const x = (await r.json()).chart.result[0], q = x.indicators.quote[0], a = x.indicators.adjclose?.[0]?.adjclose;
  D[s] = x.timestamp.map((t: number, k: number) => { const m = a?.[k] && q.close[k] ? a[k] / q.close[k] : 1; return { t, o: q.open[k] * m, h: q.high[k] * m, l: q.low[k] * m, c: q.close[k] * m, v: q.volume[k] ?? 0 }; }).filter((b: any) => b.o > 0 && b.c > 0 && b.l > 0 && b.h >= b.l);
} catch (e) { console.log(s, (e as Error).message); } }));
writeFileSync(cache, JSON.stringify(D));
const day = (t: number) => Math.floor(t / 86400), spy = D['SPY']!, s200 = sma(spy.map(b => b.c), 200), regime = new Map(spy.map((b, i) => [day(b.t), b.c > s200[i]!]));
type V = { name: string; enter: (f: any, i: number, c: any[], ok: boolean, s: number, r2: number[]) => number; stop: number; target: number; trail: number; hold: number; exitMA?: boolean };
const V: V[] = [
  { name: 'current swing rules', enter: (_f, _i, _c, _ok, s) => Math.abs(s) >= .35 ? Math.sign(s) : 0, stop: 2, target: 2, trail: 0, hold: 15 },
  { name: 'current + 200d/market filter', enter: (f, i, _c, ok, s) => s >= .35 && f.close[i] > f.sma200[i] && ok ? 1 : s <= -.35 && f.close[i] < f.sma200[i] ? -1 : 0, stop: 2, target: 2, trail: 0, hold: 15 },
  { name: 'filter + trailing exit', enter: (f, i, _c, ok, s) => s >= .35 && f.close[i] > f.sma200[i] && ok ? 1 : s <= -.35 && f.close[i] < f.sma200[i] ? -1 : 0, stop: 3, target: 0, trail: 3, hold: 60 },
  { name: 'pure trend, long hold', enter: (f, i) => { const m = f.close[i] / f.close[i - 120] - 1, u = f.close[i] > f.sma200[i]; return u && m > 0 ? 1 : !u && m < 0 ? -1 : 0; }, stop: 4, target: 0, trail: 4, hold: 120 },
  { name: 'dip in uptrend (RSI2<10)', enter: (f, i, _c, _ok, _s, r2) => f.close[i] > f.sma200[i] && r2[i]! < 10 ? 1 : f.close[i] < f.sma200[i] && r2[i]! > 90 ? -1 : 0, stop: 3, target: 0, trail: 0, hold: 10, exitMA: true },
];
const pre = Object.fromEntries(Object.entries(D).filter(([, c]) => c.length > 1500).map(([s, c]) => { const f = features(c), cl = c.map(b => b.c); return [s, { c, f, r2: rsi(cl, 2), m5: sma(cl, 5), sig: c.map((_, i) => signalAt(f, i)?.score ?? 0) }]; }));
const SPLIT = Date.UTC(2017, 0, 1) / 864e5;
function run(v: V, syms: string[], from: number, to: number) {
  const port = new Map<number, { s: number; b: number; n: number }>(), rs: number[] = []; let expo = 0, bars = 0;
  for (const s of syms) { const p = pre[s]; if (!p) continue; const { c, f } = p, fx = s.includes('=X'), cost = fx ? .0002 : .001;
    const pos = new Float64Array(c.length), ret = new Float64Array(c.length); let next = 0;
    for (let i = 210; i < c.length - 1; i++) {
      if (day(c[i].t) < from || day(c[i].t) >= to || i < next) continue;
      let d = v.enter(f, i, c, regime.get(day(c[i].t)) ?? true, p.sig[i]!, p.r2); if (!d || (d < 0 && !fx)) continue;
      const e = c[i + 1].o, a = f.atr[i] * v.stop; let st = e - d * a, best = e, j = i + 1, px = NaN, last = e;
      for (; j < c.length && j <= i + v.hold && day(c[j].t) < to; j++) { const b = c[j];
        if (d > 0 ? b.l <= st : b.h >= st) px = d > 0 ? Math.min(st, j > i + 1 ? b.o : st) : Math.max(st, j > i + 1 ? b.o : st);
        else if (v.target && (d > 0 ? b.h >= e + v.target * a : b.l <= e - v.target * a)) px = e + d * v.target * a;
        else if (v.exitMA && j > i + 1 && d * (b.c - p.m5[j]!) > 0) px = b.c;
        const m = Number.isNaN(px) ? b.c : px; ret[j]! += d * (m / last - 1); pos[j] = 1; last = m; if (!Number.isNaN(px)) break;
        if (v.trail) { best = d > 0 ? Math.max(best, b.c) : Math.min(best, b.c); const n = best - d * v.trail * f.atr[j]; st = d > 0 ? Math.max(st, n) : Math.min(st, n); } }
      j = Math.min(j, c.length - 1); ret[Math.min(j, c.length - 1)]! -= cost; rs.push((d * (last - e) - cost * e) / a); next = j;
    }
    for (let i = 211; i < c.length; i++) { const k = day(c[i].t); if (k < from || k >= to) continue; const o = port.get(k) ?? { s: 0, b: 0, n: 0 }; o.s += ret[i]!; o.b += fx ? 0 : c[i].c / c[i - 1].c - 1; o.n++; port.set(k, o); expo += pos[i]!; bars++; }
  }
  const x = [...port.entries()].sort((a, b) => a[0] - b[0]).filter(e => e[1].n > syms.length / 3).map(e => e[1]), w = expo / bars, mean = (a: number[]) => a.reduce((p, q) => p + q, 0) / a.length, sd = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map(q => (q - m) ** 2))); };
  const st = x.map(o => o.s / o.n), bh = x.map(o => o.b / o.n), ex = st.map((r, i) => r - w * bh[i]!);
  return { trades: rs.length, avgR: mean(rs), win: rs.filter(r => r > 0).length / rs.length, sharpe: mean(st) / sd(st) * Math.sqrt(252), bhSharpe: mean(bh) / (sd(bh) || 1) * Math.sqrt(252), exYr: mean(ex) * 252 * 100, t: mean(ex) / sd(ex) * Math.sqrt(ex.length), expo: w };
}
const which = process.argv[2] === 'holdout' ? [SPLIT, 1e9] : [0, SPLIT];
for (const [g, l] of [['funds', ETF], ['stocks', STK], ['forex', FX]] as const) { console.log(`\n${g} ${process.argv[2] ?? 'dev (2007-2016)'}`);
  for (const v of V.filter((_, k) => !process.argv[3] || process.argv[3].split(',').includes(String(k)))) { const r = run(v, [...l], which[0]!, which[1]!); console.log(v.name.padEnd(30), `trades ${r.trades} avgR ${r.avgR.toFixed(3)} win ${(r.win * 100).toFixed(0)}% sharpe ${r.sharpe.toFixed(2)} (hold ${r.bhSharpe.toFixed(2)}) timing/yr ${r.exYr.toFixed(2)}% t ${r.t.toFixed(1)} in-market ${(r.expo * 100).toFixed(0)}%`); } }
