import { createChart, CandlestickSeries, HistogramSeries } from '/vendor/charts.mjs';

const $ = s => document.querySelector(s), view = $('#view');
/** Builds DOM nodes. Text always goes in as text, so headlines can never inject markup. */
function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.'), svg = ['svg', 'path', 'line', 'rect', 'g', 'text', 'circle'].includes(name);
  const n = svg ? document.createElementNS('http://www.w3.org/2000/svg', name) : document.createElement(name || 'div');
  if (cls.length) n.setAttribute('class', cls.join(' '));
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else if (k === 'style') n.style.cssText = v; else if (k === 'value') n.value = v; else if (k === 'checked') n.checked = v; else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat(9).filter(x => x !== null && x !== undefined && x !== false)); return n;
}
const link = (url, text) => h('a', { href: /^https?:/.test(url) ? url : '#', target: '_blank', rel: 'noopener noreferrer' }, text);
async function api(path, method = 'GET', data) {
  const r = await fetch('/api' + path, { method, headers: data ? { 'content-type': 'application/json' } : {}, body: data && JSON.stringify(data) });
  const d = await r.json().catch(() => ({ error: `The server answered ${r.status}` })); if (!r.ok) throw new Error(d.error); return d;
}
let toastT; const toast = m => { const t = $('#toast'); t.textContent = m; t.className = 'on'; clearTimeout(toastT); toastT = setTimeout(() => { t.className = ''; }, 5000); };
const act = fn => async e => { e?.preventDefault?.(); const b = e?.submitter ?? e?.currentTarget; if (b) b.disabled = true; try { await fn(e); } catch (x) { toast(x.message); } finally { if (b) b.disabled = false; } };

const dp = x => Math.abs(x) < 10 ? 4 : Math.abs(x) < 1000 ? 2 : 1;
const num = (x, d = dp(x)) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = x => (x < 0 ? '\u2212$' : '$') + Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: Math.abs(x) < 100 ? 2 : 0 });
const pct = x => Math.round(x * 100) + '%';
const chg = x => x === null || x === undefined ? null : h(`span.${x >= 0 ? 'up' : 'down'}`, null, `${x >= 0 ? '\u25B2' : '\u25BC'} ${Math.abs(x).toFixed(2)}%`);
const signed = x => h(`span.${x >= 0 ? 'up' : 'down'}`, null, (x > 0 ? '+' : '') + usd(x));
const ago = t => { const m = Math.max(0, Date.now() / 6e4 - t / 60); return m < 60 ? `${Math.round(m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
const when = t => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const failed = (e, retry) => h('div.note.bad', null, h('p', null, e.message), retry && h('button.gap', { onclick: retry }, 'Try again'));

let status, cleanup = [];
const loadStatus = async () => { status = await api('/status'); $('#sim').hidden = !status.simulated; return status; };

// ---------- shared pieces ----------
function spark(v) {
  const lo = Math.min(...v), hi = Math.max(...v), d = v.map((y, i) => `${i ? 'L' : 'M'}${(i / (v.length - 1) * 94 + 1).toFixed(1)} ${(32 - (y - lo) / (hi - lo || 1) * 30).toFixed(1)}`).join('');
  return h('svg', { viewBox: '0 0 96 34', 'aria-hidden': 'true' }, h('path', { d, fill: 'none', stroke: 'var(--brand)', 'stroke-width': 1.8 }));
}
const newsList = items => items.length ? h('ul.news', null, items.map(n => h('li', null, link(n.url, n.title), h('span.meta', null, `${n.source}, ${ago(n.t)}`)))) : h('p.empty', null, 'No recent headlines.');
/** Line or band chart with a crosshair readout. */
function plot(el, { series, band, inner, samples, x, fmt, zero, axis }) {
  const W = 640, H = 250, all = [...series, ...(band ? band.flat() : []), ...(zero ? [0] : [])], lo0 = Math.min(...all), hi0 = Math.max(...all), pad = (hi0 - lo0 || 1) * .06, lo = lo0 - pad, hi = hi0 + pad, n = series.length;
  const X = i => i / Math.max(1, n - 1) * W, Y = v => H - (v - lo) / (hi - lo) * H, line = a => a.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join('');
  const area = b => line(b[0]) + b[1].map((v, i) => [i, v]).reverse().map(([i, v]) => `L${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join('') + 'Z';
  const cross = h('line', { y1: 0, y2: H, stroke: 'var(--dim)', 'stroke-width': 1, visibility: 'hidden', 'vector-effect': 'non-scaling-stroke' }), tip = h('div.tip', { hidden: true });
  const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    band && h('path', { d: area(band), fill: 'var(--fan)', opacity: .13 }), inner && h('path', { d: area(inner), fill: 'var(--fan)', opacity: .2 }),
    (samples ?? []).map((s, i) => h('path.path', { d: line(s), pathLength: 1, 'vector-effect': 'non-scaling-stroke', style: `animation-delay:${i * 45}ms` })),
    zero && h('line', { x1: 0, x2: W, y1: Y(0), y2: Y(0), stroke: 'var(--line)', 'vector-effect': 'non-scaling-stroke' }),
    h('path', { d: line(series), fill: 'none', stroke: 'var(--fan)', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }), cross);
  const box = h('div.fan', null, svg, h('span.scale-y', { style: 'top:0' }, axis(hi0)), h('span.scale-y', { style: 'bottom:0' }, axis(lo0)), tip);
  box.addEventListener('pointermove', e => { const r = svg.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round((e.clientX - r.left) / r.width * (n - 1)))); cross.setAttribute('x1', X(i)); cross.setAttribute('x2', X(i)); cross.setAttribute('visibility', 'visible'); tip.hidden = false; tip.textContent = `${x(i)}: ${fmt(i)}`; tip.style.left = Math.min(r.width - tip.offsetWidth, X(i) / W * r.width + 8) + 'px'; });
  box.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
  el.append(box);
}

// ---------- discover ----------
async function discoverPage() {
  document.title = 'Discover | Stock Insights';
  const picks = h('section.card', null, h('h2', null, 'Gaining attention and strength')), news = h('section.card', null, h('h2', null, 'Latest news'));
  view.replaceChildren(h('div.intro', null, h('h1', null, 'What is moving, and is it worth a trade?'), h('p.dim', null, 'Each trading day, news, Reddit and price data are scanned for stocks picking up momentum. Open one, or search any stock or currency pair, and eight agents will review it.')), h('div.two', null, picks, news));
  const drawPicks = async () => {
    try {
      const d = await api('/discovery');
      picks.replaceChildren(...[h('div.row.between', null, h('h2', null, 'Gaining attention and strength'), h('button', { onclick: act(async () => { await api('/discovery', 'POST', {}); toast('Scanning about 40 stocks. This can take a few minutes.'); setTimeout(drawPicks, 20000); }) }, 'Scan again')),
        h('p.dim.small', null, d.at ? `Scanned ${d.scanned} stocks, ${ago(d.at)}. A place on this list is a reason to look, not to buy.` : 'The first scan is running. This can take a few minutes.'),
        d.error && d.error.at > d.at ? h('div.note.bad.gap', null, `The latest scan could not get any prices. ${d.error.notes.join('. ')}`) : null,
        d.at && !d.picks.length ? h('p.empty', null, 'Nothing passed the filters today. That happens in weak markets.') : null,
        h('div.gap', null, d.picks.map(p => h('a.pick', { href: `#/s/${encodeURIComponent(p.symbol)}` }, h('div', null, h('b', null, p.symbol), h('span.small.dim', null, p.status)), spark(p.spark),
          h('div.small', null, h('div', null, p.reasons.join('. ')), h('div.dim', null, `${p.mentions} Reddit mentions, ${p.headlines} headlines`)), h('div.num', null, h('div', null, num(p.price)), h('div.small', null, chg(p.month * 100), ' month'))))),
        d.notes?.length ? h('p.small.dim.gap', null, `Gaps in this scan: ${d.notes.join('. ')}`) : null].filter(Boolean));
      if (!d.at && !d.error) { const t = setTimeout(drawPicks, 8000); cleanup.push(() => clearTimeout(t)); }
    } catch (e) { picks.append(failed(e, drawPicks)); }
  };
  drawPicks();
  try { const n = await api('/news'); news.append(h('div.scroll', { tabindex: 0, 'aria-label': 'Latest news' }, newsList(n.slice(0, 40)))); } catch (e) { news.append(failed(e)); }
}

// ---------- one instrument ----------
const AGENTS = { market: 'Market analyst', time: 'Time Machine', entry: 'Entry timer', exit: 'Exit planner', risk: 'Risk manager', alert: 'Price alert', earnings: 'Earnings analyst' };
const STYLES = { day: 'Day', swing: 'Swing', long: 'Long term' }, INTERVALS = { '15min': '15 min', '1h': '1 hour', '1day': 'Day', '1week': 'Week' }, SEC = { '15min': 900, '1h': 3600, '1day': 86400, '1week': 604800 }, DEFAULT = { day: '15min', swing: '1day', long: '1day' };
let style = localStorage.style in STYLES ? localStorage.style : 'swing';
const seg = (label, opts, cur, pick) => h('div.seg', { role: 'group', 'aria-label': label }, Object.entries(opts).map(([k, t]) => h('button', { type: 'button', 'aria-pressed': String(k === cur), onclick: e => { for (const b of e.currentTarget.parentNode.children) b.setAttribute('aria-pressed', String(b === e.currentTarget)); pick(k); } }, t)));

function chartCard(symbol) {
  const box = h('div', { id: 'chart' }), msg = h('div'), src = h('span.small.dim');
  // light-dark() is not resolved by getPropertyValue, so read colors through a painted element.
  const color = n => { const p = h('i', { style: `color:var(${n})` }); document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; };
  let chart, candles, volume, last, lines = [], interval = DEFAULT[style], plan, seq = 0;
  const paint = () => chart.applyOptions({ layout: { background: { color: 'transparent' }, textColor: color('--dim'), fontFamily: 'Instrument, system-ui' }, grid: { vertLines: { visible: false }, horzLines: { color: color('--line') } }, rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: interval === '15min' || interval === '1h' } });
  const drawPlan = () => {
    for (const l of lines) candles.removePriceLine(l); lines = [];
    if (!plan || !candles) return;
    const add = (price, c, title, lineStyle = 2) => lines.push(candles.createPriceLine({ price, color: color(c), title, lineWidth: 1, lineStyle, axisLabelVisible: true }));
    add(plan.entry, '--hold', 'Entry', 0); add(plan.stop, '--down', 'SL'); plan.targets.forEach((t, i) => add(t.price, '--up', `TP${i + 1}`));
  };
  const load = async () => {
    const me = ++seq; msg.replaceChildren();
    try {
      const s = await api(`/candles?symbol=${encodeURIComponent(symbol)}&interval=${interval}`); if (me !== seq || !box.isConnected) return;
      if (!chart) {
        chart = createChart(box, { autoSize: true, crosshair: { mode: 0 } });
        candles = chart.addSeries(CandlestickSeries, { upColor: color('--up'), wickUpColor: color('--up'), downColor: color('--down'), wickDownColor: color('--down'), borderVisible: false });
        volume = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, color: color('--line'), lastValueVisible: false, priceLineVisible: false });
        chart.priceScale('vol').applyOptions({ scaleMargins: { top: .84, bottom: 0 } }); candles.priceScale().applyOptions({ scaleMargins: { top: .06, bottom: .18 } });
      }
      paint(); last = s.candles.at(-1); const d = last.c < 10 ? 5 : last.c < 1000 ? 2 : 1; candles.applyOptions({ priceFormat: { type: 'price', precision: d, minMove: 10 ** -d } });
      candles.setData(s.candles.map(c => ({ time: c.t, open: c.o, high: c.h, low: c.l, close: c.c }))); volume.setData(s.candles.map(c => ({ time: c.t, value: c.v })));
      chart.timeScale().setVisibleLogicalRange({ from: s.candles.length - 130, to: s.candles.length + 6 }); src.textContent = `Prices: ${s.source}, ${s.currency}`; drawPlan();
    } catch (e) { if (me === seq) msg.replaceChildren(failed(e, load)); }
  };
  const mq = matchMedia('(prefers-color-scheme: dark)'), re = () => chart && load(); mq.addEventListener('change', re);
  cleanup.push(() => { mq.removeEventListener('change', re); chart?.remove(); chart = null; });
  return {
    el: h('section.card', null, h('div.row.between', null, seg('Candle size', INTERVALS, interval, k => { interval = k; load(); }), src), msg, box), load,
    setPlan(p) { plan = p; if (candles) drawPlan(); },
    tick(q) {
      if (!candles || !last) return;
      const day = t => Math.floor(t / 86400), fresh = interval === '1week' ? false : interval === '1day' ? day(q.t) > day(last.t) : q.t >= last.t + SEC[interval];
      if (q.t < last.t) return;
      last = fresh ? { t: interval === '1day' ? day(q.t) * 86400 : Math.floor(q.t / SEC[interval]) * SEC[interval], o: last.c, h: Math.max(last.c, q.price), l: Math.min(last.c, q.price), c: q.price } : { ...last, h: Math.max(last.h, q.price), l: Math.min(last.l, q.price), c: q.price };
      candles.update({ time: last.t, open: last.o, high: last.h, low: last.l, close: last.c });
    },
  };
}

function deskCard() {
  const seats = {}, el = h('section.card', null, h('div.row.between', null, h('h2', null, 'How the desk voted'), h('span.small.dim', null, 'Bigger dot, more confident')), h('div.scale.gap', null, h('span'), h('div', null, h('span', null, 'Sell'), h('span', null, 'Neutral'), h('span', null, 'Buy')), h('span')));
  for (const id of [...Object.keys(AGENTS), 'brain']) {
    const dot = h('span.dot', { style: '--x:0;--s:10px' }), text = h('div.small.dim', null, 'Waiting'), vote = h('span.vote');
    el.append(h(`div.seat${id === 'brain' ? '.brain' : ''}`, null, h('div', null, h('div', null, id === 'brain' ? h('b', null, 'Main brain') : AGENTS[id]), vote), h('div.rail', { role: 'img', 'aria-label': 'No vote yet' }, dot), text)); seats[id] = { dot, text, vote, row: el.lastChild };
  }
  const put = (id, v) => { const s = seats[id]; s.row.classList.remove('thinking'); s.dot.style.cssText = `--x:${v.score};--s:${8 + 12 * v.confidence}px`; s.dot.setAttribute('class', `dot ${v.vote}`); s.vote.textContent = v.vote; s.vote.className = `vote ${v.vote}`; s.dot.parentNode.setAttribute('aria-label', `Score ${v.score.toFixed(2)} from -1 sell to 1 buy`); s.text.className = ''; s.text.replaceChildren(v.reasons ? h('details', null, h('summary', null, v.headline), h('ul', null, v.reasons.map(r => h('li', null, r)), v.concern && h('li', null, `Doubt: ${v.concern}`), v.changed && h('li', null, `Moved after the debate (was ${v.changed.from}): ${v.changed.why}`), h('li', null, v.by === 'claude' ? 'Argued by Claude on calculated numbers' : 'Calculated vote'))) : v.headline); };
  return { el, stage(id, t) { const s = seats[id]; if (s) { s.row.classList.add('thinking'); s.text.textContent = t; } }, vote: v => put(v.agent, v), brain: a => put('brain', { score: a.score, confidence: 1, vote: a.call, headline: a.agree === a.total ? `Unanimous: all ${a.total} agents voted ${a.call}.` : `${a.agree} of ${a.total} agents voted ${a.call}. Weighted score ${a.score.toFixed(2)}.` }) };
}

function debateCard(d) {
  const side = (name, cls, s) => h('div', null, h(`h3.${cls}`, null, name), h('p', { style: 'margin-top:.35rem' }, s.argument), h('ul.points.small', null, s.points.map(x => h('li', null, x))),
    h('p.small.gap', null, h('b', null, 'Answer: '), s.rebuttal), h('p.small.dim', null, `Concedes: ${s.concede}`), s.unsupported.length ? h('p.small.down', null, `Figures not found in the data: ${s.unsupported.join(', ')}`) : null);
  return h('section.card.pop', null, h('h2', null, 'The debate'), h('div.sides', null, side('\u25B2 The case for up', 'up', d.bull), side('\u25BC The case for down', 'down', d.bear)),
    h('p.small.gap', null, d.changes.length ? `Changed after hearing it: ${d.changes.map(c => `${AGENTS[c.agent]} (${c.fromVote === c.toVote ? `${c.from.toFixed(2)} to ${c.to.toFixed(2)}` : `${c.fromVote} to ${c.toVote}`})`).join(', ')}.` : 'No agent changed its vote.'));
}
function resultCards(a) {
  const p = a.plan, dir = p.dir > 0 ? 'Long' : 'Short', fx = a.instrument.kind === 'forex', lot = fx ? 100000 : 1, tr = a.sim.trade, b = a.backtest;
  const verdict = h('section.card', null, h('div.row.between', null, h(`div.call.pop.${a.call}`, null, a.call), h('div.small.dim', { style: 'text-align:right' }, `${a.styleLabel} view`, h('br'), when(a.at))), h('p.gap', null, a.brain.summary),
    h('dl.advice', null, h('dt', null, 'If you own it'), h('dd', null, a.advice.own), h('dt', null, "If you don't"), h('dd', null, a.advice.flat)),
    h('ul.points', null, a.brain.for.map(x => h('li', null, x))), h('ul.points.con', null, a.brain.against.map(x => h('li', null, x))), h('p.small.dim.gap', null, `What would change this: ${a.brain.changeMind}`),
    !a.vetoes.length && a.score * p.dir >= .2 ? h('button.primary.gap', { onclick: act(async () => { await api('/alerts', 'POST', { analysisId: a.id }); toast(status.email ? 'Alert set. You will get an email when price reaches the entry zone.' : 'Alert set, but email is not configured yet. See Settings.'); }) }, 'Email me at the entry price') : null);
  const top3 = h('section.card', null, h('h2', null, `Top 3 stories for ${a.instrument.symbol}`), a.topNews.length ? h('div.top3', null, a.topNews.map(n => h('article', null, h('div.small', null, n.sentiment > .15 ? h('span.up', null, '\u25B2 Positive') : n.sentiment < -.15 ? h('span.down', null, '\u25BC Negative') : h('span.dim', null, 'Neutral')), link(n.url, n.title), h('p.small.dim', null, n.why ?? n.summary.slice(0, 140)), h('p.small.dim', null, `${n.source}, ${ago(n.t)}`)))) : h('p.empty', null, 'No recent stories found.'));

  const plan = h('section.card', null, h('h2', null, `Entry and exit plan (${dir.toLowerCase()})`), a.call === 'WAIT' || a.call === 'HOLD' ? h('p.small.dim', null, 'Shown for reference. The desk is not calling for a new trade now.') : null, h('div.wide', null, h('table', null, h('thead', null, h('tr', null, h('th', null, 'Level'), h('th.n', null, 'Price'), h('th', null, 'What to do'))), h('tbody', null,
    h('tr', null, h('td', null, h('b', null, 'Entry')), h('td.n', null, num(p.entry)), h('td', null, p.why)), h('tr', null, h('td.down', null, h('b', null, 'Stop loss')), h('td.n', null, num(p.stop)), h('td', null, 'Close the whole trade here')),
    p.targets.map((t, i) => h('tr', null, h('td.up', null, h('b', null, `Take profit ${i + 1}`)), h('td.n', null, num(t.price)), h('td', null, `${t.r}x the risk. ${t.note}`)))))), h('p.small.dim.gap', null, `Trailing stop: ${p.trail}. Close it anyway after ${p.hold.replace('up to ', '')}.`));

  const time = h('section.card', null, h('h2', null, 'Time Machine'), h('p.small.dim', null, `${a.sim.paths.toLocaleString()} possible futures over the next ${a.sim.horizon} ${INTERVALS[a.interval].toLowerCase()} candles, built from how ${a.instrument.symbol} has really moved. It cannot foresee news.`));
  const st = [a.sim.start], q = k => st.concat(a.sim.bands.map(x => x[k]));
  plot(time, { series: q('p50'), band: [q('p5'), q('p95')], inner: [q('p25'), q('p75')], samples: a.sim.samples.slice(0, 14), x: i => i ? `Candle ${i}` : 'Now', axis: v => num(v), fmt: i => i ? `middle ${num(q('p50')[i])}, 90% range ${num(q('p5')[i])} to ${num(q('p95')[i])}` : num(a.sim.start) });
  time.append(h('div.wide', null, h('table', null, h('tbody', null, a.sim.scenarios.slice().reverse().map(s => h('tr', null, h('td', null, s.name), h('td.dim', null, s.from === null ? `below ${num(s.to)}` : s.to === null ? `above ${num(s.from)}` : `${num(s.from)} to ${num(s.to)}`), h('td', { style: 'width:30%' }, h('div.bar.gap', { style: `width:${s.prob * 100}%;margin-top:8px` })), h('td.n', null, pct(s.prob))))))),
    h('p.small.gap', null, `For this trade: main target first in ${pct(tr.pTarget)} of runs, stop first in ${pct(tr.pStop)}, neither in ${pct(tr.pTimeout)}. Average result ${tr.ev.toFixed(2)}x the amount risked.`),
    a.calibration ? h('p.small.dim', null, `Accuracy check: the real price ended inside the 90% range ${pct(a.calibration.inside)} of the time in ${a.calibration.checks} past tests.`) : null);

  const risk = h('section.card', null, h('h2', null, 'Risk check'), a.vetoes.map(v => h('div.note.bad.gap', null, h('b', null, 'Blocked: '), v)), a.flags.length ? h('ul.points.con.gap', null, a.flags.map(x => h('li', null, x))) : a.vetoes.length ? null : h('p.gap', null, 'No red flags found.'),
    a.size ? h('dl.stats', null, [['Largest position', `${a.size.lots.toLocaleString()} ${fx ? 'lots' : 'shares'}`], ['Total value', usd(a.size.notional)], ['Loss at the stop', usd(a.size.riskMoney)]].map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v)))) : null, a.size?.limitedBy === 'exposure' ? h('p.small.dim.gap', null, 'Held down by the exposure limit, not by your risk setting.') : null);

  const out = h('tbody'), qty = h('input', { type: 'number', min: fx ? .01 : 1, step: fx ? .01 : 1, value: a.size?.lots || (fx ? .1 : 10) });
  const calc = () => { const u = (Number(qty.value) || 0) * lot * (a.rate ?? 1), row = (l, x, prob) => h('tr', null, h('td', null, l), h('td.n', null, num(x)), h('td.n', null, signed(p.dir * (x - p.entry) * u)), h('td.n.dim', null, prob ?? '')); out.replaceChildren(row('Stop loss', p.stop, pct(tr.pStop)), row('Take profit 1', p.targets[0].price), row('Take profit 2', p.targets[1].price, pct(tr.pTarget)), row('Take profit 3', p.targets[2].price)); };
  qty.addEventListener('input', calc); calc();
  const earn = h('section.card', null, h('h2', null, 'What you could make or lose'), h('div.form', null, h('label', null, fx ? 'Lots (1 lot is 100,000 units)' : 'Shares', qty)), h('div.wide', null, h('table', null, h('thead', null, h('tr', null, h('th', null, 'If the whole position closes at'), h('th.n', null, 'Price'), h('th.n', null, a.rate ? 'Result, USD' : `Result, ${a.currency}`), h('th.n', null, 'Simulated odds'))), out)),
    h('h3', { style: 'margin-top:1.2rem' }, 'The same rules on past prices'), h('dl.stats', null, [['Trades', b.trades], ['Won', b.trades ? pct(b.winRate) : 'n/a'], ['Average result', `${b.expectancy.toFixed(2)}R`], ['Worst run', `\u2212${b.maxDrawdownR.toFixed(1)}R`], ['Buy and hold', `${b.buyHoldPct.toFixed(0)}%`]].map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v)))), h('p.small.dim.gap', null, `1R is the amount risked on one trade. Costs are included. This tests the chart rules only, not the news reading. ${new Date(b.from * 1000).getFullYear()} to ${new Date(b.to * 1000).getFullYear()}.`));

  const people = h('section.card', null, h('h2', null, 'What people say'), a.ratings ? h('p.gap', null, `Professional analysts: ${a.ratings.buy} buy, ${a.ratings.hold} hold, ${a.ratings.sell} sell.`) : null, a.crowd ? h('p.gap', null, a.crowd) : null, a.posts.length ? h('ul.news.gap', null, a.posts.slice(0, 8).map(x => h('li', null, link(x.url, x.title), h('span.meta', null, `${x.sub}, ${x.score} points, ${x.comments} comments, ${ago(x.t)}`)))) : h('p.empty', null, 'No Reddit posts found this week.'));
  const news = h('section.card', null, h('h2', null, 'Latest news'), h('div.scroll', { tabindex: 0, 'aria-label': 'Latest news' }, newsList(a.news)));
  return { verdict, rest: [a.notes.length ? h('div.note.small', null, a.notes.join('. ') + '.') : null, a.debate ? debateCard(a.debate) : null, top3, h('div.half', null, h('div.stack', null, plan, risk, people), h('div.stack', null, time, earn)), news].filter(Boolean) };
}

async function instrumentPage(symbol) {
  document.title = `${symbol} | Stock Insights`;
  const price = h('span.price', null, '\u2026'), change = h('span'), stamp = h('span.small.dim'), chart = chartCard(symbol), side = h('div'), deskBox = h('div'), rest = h('div.stack'), run = h('button.primary', null, 'Analyse now');
  let seq = 0;
  view.replaceChildren(h('div.head.row.between', null, h('div', null, h('h1', null, symbol), h('div.row', null, price, change, stamp)), h('div.row', null, seg('Trading style', STYLES, style, k => { style = localStorage.style = k; route(); }), run)), h('div.stack', null, h('div.two.call-first', null, chart.el, side), deskBox, rest));
  const show = a => { const r = resultCards(a), d = deskCard(); side.replaceChildren(r.verdict); deskBox.replaceChildren(d.el); a.votes.forEach(d.vote); d.brain(a); rest.replaceChildren(...r.rest); chart.setPlan(a.plan); run.textContent = 'Analyse again'; };
  const analyse = act(async () => {
    const me = ++seq, d = deskCard(); deskBox.replaceChildren(d.el); rest.replaceChildren(); const msg = h('p.dim', null, 'Starting'); side.replaceChildren(h('section.card', null, h('h2', null, 'The desk is working'), h('div.gap', null, msg)));
    try {
      const r = await fetch('/api/analyse', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ symbol, style, ai: true }) });
      if (!r.ok) throw new Error((await r.json()).error);
      const dec = new TextDecoder(), rd = r.body.getReader(); let buf = '', done = null;
      for (;;) {
        const { value, done: end } = await rd.read(); if (end) break; buf += dec.decode(value, { stream: true }); const parts = buf.split('\n'); buf = parts.pop();
        for (const line of parts) { const e = JSON.parse(line); if (me !== seq) return; if (e.type === 'stage') { msg.textContent = e.text; d.stage(e.agent, e.text); } else if (e.type === 'vote') d.vote(e.vote); else if (e.type === 'debate') rest.replaceChildren(debateCard(e.debate)); else if (e.type === 'error') throw new Error(e.message); else if (e.type === 'done') done = e.analysis; }
      }
      if (!done) throw new Error('The connection dropped before the analysis finished. Try again.');
      if (side.isConnected) show(done); loadStatus();
    } catch (e) { if (me === seq) { side.replaceChildren(h('section.card', null, h('h2', null, 'Analysis failed'), h('div.gap', null, failed(e, analyse)))); deskBox.replaceChildren(); } }
  });
  run.addEventListener('click', analyse); chart.load();
  const es = new EventSource(`/api/stream?symbol=${encodeURIComponent(symbol)}`); cleanup.push(() => { seq++; es.close(); }); let prev;
  es.onmessage = e => { const q = JSON.parse(e.data); price.textContent = num(q.price); if (prev !== undefined && prev !== q.price) { price.classList.remove('flash'); void price.offsetWidth; price.classList.add('flash'); } prev = q.price; change.replaceChildren(chg(q.changePct) ?? ''); stamp.textContent = `${q.source}, ${ago(q.t)}`; chart.tick(q); };
  es.addEventListener('problem', () => { if (prev === undefined) price.textContent = 'No live price'; else stamp.textContent = 'Live price paused'; });
  try {
    const a = await api(`/analysis?symbol=${encodeURIComponent(symbol)}&style=${style}`); if (!side.isConnected || seq) return;
    if (a) show(a); else side.replaceChildren(h('section.card', null, h('h2', null, 'No analysis yet'), h('p.gap', null, `Run the eight agents on ${symbol}. ${status.ai ? 'With Claude reading the news and debating, expect a few minutes.' : 'Claude is off, so votes will come from calculations only.'}`), h('button.primary.gap', { onclick: () => run.click() }, 'Analyse now')));
  } catch (e) { side.replaceChildren(failed(e)); }
}

// ---------- money ----------
async function moneyPage() {
  document.title = 'Money | Stock Insights';
  const d = await api('/ledger'), { scorecard: s, skill: k } = await loadStatus(), f = {};
  const field = (k, label, extra) => h('label', null, label, f[k] = h('input', { type: 'number', min: 0, step: 'any', ...extra }));
  const curve = h('section.card', null, h('h2', null, 'Profit and loss over time'));
  if (d.curve.length > 1) plot(curve, { series: [0, ...d.curve.map(x => x.v)], zero: true, axis: usd, x: i => i ? when(d.curve[i - 1].t) : 'Start', fmt: i => usd(i ? d.curve[i - 1].v : 0) }); else curve.append(h('p.empty', null, 'Close two or more trades to see this chart.'));
  const refresh = () => route(), side = t => t.dir > 0 ? 'Buy' : 'Sell', size = t => t.kind === 'forex' ? `${t.units / 1e5} lots` : `${t.units} shares`;
  f.symbol = h('input', { required: true, placeholder: 'AAPL' }); f.dir = h('select', null, h('option', { value: '1' }, 'Buy'), h('option', { value: '-1' }, 'Sell short'));
  const add = h('form.form', { onsubmit: act(async () => { const v = k => f[k].value === '' ? null : Number(f[k].value), fx = /^[A-Za-z]{3}\/?[A-Za-z]{3}$/.test(f.symbol.value.trim()); await api('/trades', 'POST', { symbol: f.symbol.value, dir: Number(f.dir.value), units: v('units') * (fx ? 1e5 : 1), entry: v('entry'), stop: v('stop'), target: v('target'), fees: v('fees') ?? 0 }); toast('Trade added'); refresh(); }) },
    h('label', null, 'Symbol', f.symbol), h('label', null, 'Side', f.dir), field('units', 'Shares, or forex lots', { required: true }), field('entry', 'Entry price', { required: true }), field('stop', 'Stop loss'), field('target', 'Take profit'), field('fees', 'Fees, USD'), h('button.primary', null, 'Add trade'));
  view.replaceChildren(h('div.head', null, h('h1', null, 'Money'), h('p.dim', null, 'Trades you record here. Nothing is sent to a broker. Amounts are in US dollars.')), h('div.stack', null,
    h('section.card', null, h('dl.stats', { style: 'margin:0' }, [['Put into trades', usd(d.invested)], ['Earned', signed(d.earned)], ['Lost', signed(d.lost)], ['Net result', signed(d.net)], ['Won', d.winRate === null ? 'n/a' : pct(d.winRate)], ['Average trade', d.average === null ? 'n/a' : signed(d.average)], ['At risk now', usd(d.openRisk)]].map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v))))),
    h('section.card', null, h('h2', null, 'Record a trade'), add),
    h('section.card', null, h('h2', null, 'Open trades'), d.open.length ? h('div.wide', null, h('table', null, h('thead', null, h('tr', null, ['Symbol', 'Side', 'Size', 'Entry', 'Now', 'Result', ''].map(x => h('th', null, x)))), h('tbody', null, d.open.map(t => { const x = h('input', { type: 'number', step: 'any', value: t.price ?? t.entry, 'aria-label': `Exit price for ${t.symbol}`, style: 'width:8.5rem' }); return h('tr', null, h('td', null, h('a', { href: `#/s/${encodeURIComponent(t.symbol)}` }, t.symbol)), h('td', null, side(t)), h('td', null, size(t)), h('td', null, num(t.entry)), h('td', null, t.price === null ? 'n/a' : num(t.price)), h('td', null, t.pnl === null ? 'n/a' : signed(t.pnl)), h('td', null, h('div.row', null, x, h('button', { onclick: act(async () => { await api('/trades/close', 'POST', { id: t.id, exit: Number(x.value) }); refresh(); }) }, 'Close')))); })))) : h('p.empty', null, 'No open trades.')),
    h('div.half', null, curve, h('section.card', null, h('h2', null, "The desk's own record"), h('p.small.dim', null, 'Every BUY and SELL call is checked later against what the price did. Judge the agents by this before trusting them with real money.'), h('dl.stats', null, [['Calls checked', s.scored], ['Made money', s.scored ? `${s.wins} (${pct(s.wins / s.scored)})` : 'n/a'], ['Average result', s.averageR === null ? 'n/a' : `${s.averageR.toFixed(2)}R`], ['Still open', s.pending]].map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v)))), s.scored < 30 ? h('p.small.dim.gap', null, 'Fewer than 30 checked calls is too few to mean anything.') : null)),
    h('section.card', null, h('h2', null, 'Who has been right'), h('p.small.dim', null, 'Every vote is checked later, even on WAIT days. Agents that prove right get more say, slowly at first so that early luck does not count for much.'), h('div.wide', null, h('table', null, h('thead', null, h('tr', null, h('th', null, 'Agent'), h('th.n', null, 'Votes checked'), h('th.n', null, 'Right direction'), h('th.n', null, 'Say in the decision'))), h('tbody', null, Object.entries(k.agents).map(([id, v]) => h('tr', null, h('td', null, AGENTS[id]), h('td.n', null, v.n), h('td.n', null, v.right === null ? 'n/a' : pct(v.right)), h('td.n', null, `${v.factor.toFixed(2)}x`)))))), h('p.small.gap', null, k.claude.n ? `When Claude changed a calculated score, it moved the right way ${pct(k.claude.right)} of the time (${k.claude.n} checked). ${k.claude.n < 100 ? 'Too few to judge yet.' : k.claude.right > .53 ? 'It is helping.' : 'It is not clearly helping.'}` : "Whether Claude's reasoning improves the votes will show here once some have been checked.")),
    d.history.length ? h('section.card', null, h('h2', null, 'Closed trades'), h('div.wide', null, h('table', null, h('thead', null, h('tr', null, ['Closed', 'Symbol', 'Side', 'Size', 'Entry', 'Exit', 'Result'].map(x => h('th', null, x)))), h('tbody', null, d.history.map(t => h('tr', null, h('td', null, when(t.closed)), h('td', null, t.symbol), h('td', null, side(t)), h('td', null, size(t)), h('td', null, num(t.entry)), h('td', null, num(t.exit)), h('td', null, signed(t.pnl)))))))) : null));
}

async function alertsPage() {
  document.title = 'Alerts | Stock Insights';
  const list = await api('/alerts'), LABEL = { armed: 'Watching', sent: 'Email sent', cancelled: 'Cancelled', missed: 'Missed', expired: 'Expired' };
  view.replaceChildren(h('div.head', null, h('h1', null, 'Alerts'), h('p.dim', null, 'Prices are checked every minute while the market is open. You get one email when the entry zone is reached.')), h('div.stack', null, status.email ? null : h('div.note', null, 'Email is not set up yet, so alerts cannot be sent. See Settings.'),
    h('section.card', null, list.length ? h('div.wide', null, h('table', null, h('thead', null, h('tr', null, ['Symbol', 'Side', 'Entry zone', 'Stop loss', 'Take profit', 'Status', ''].map(x => h('th', null, x)))), h('tbody', null, list.map(a => h('tr', null, h('td', null, h('a', { href: `#/s/${encodeURIComponent(a.symbol)}` }, a.symbol)), h('td', null, a.dir > 0 ? 'Buy' : 'Sell'), h('td', null, `${num(a.lo)} to ${num(a.hi)}`), h('td', null, num(a.stop)), h('td', null, a.targets.map(t => num(t.price)).join(', ')), h('td', null, LABEL[a.status] ?? a.status, a.note && h('div.small.dim', null, a.note)), h('td', null, a.status === 'armed' ? h('button', { onclick: act(async () => { await api(`/alerts?id=${a.id}`, 'DELETE'); route(); }) }, 'Cancel') : null)))))) : h('p.empty', null, 'No alerts yet. Analyse a stock, then choose "Email me at the entry price".'))));
}

async function settingsPage() {
  document.title = 'Settings | Stock Insights';
  const st = await loadStatus(), s = st.settings, acc = h('input', { type: 'number', min: 1, step: 'any', value: s.account, required: true }), risk = h('input', { type: 'number', min: .1, max: 5, step: .1, value: s.riskPct, required: true }), watch = h('input', { value: s.watchlist.join(', ') }), auto = h('input', { type: 'checkbox', checked: s.autoAlert }), ai = h('input', { type: 'checkbox', checked: s.aiDaily }), deb = h('input', { type: 'checkbox', checked: s.debate });
  const src = st.sources, rows = [['Claude (agent reasoning)', st.ai, `ANTHROPIC_API_KEY. Used today: ${st.aiUsed} of ${st.aiMax} analyses`], ['Email alerts (Resend)', st.email, 'RESEND_API_KEY and ALERT_EMAIL_TO'], ['Twelve Data (candles, forex)', src.twelveData, 'TWELVE_DATA_API_KEY'], ['Finnhub (live stock prices, news, ratings, earnings dates)', src.finnhub, 'FINNHUB_API_KEY'], ['Reddit', src.reddit, 'REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET'], ['Alpha Vantage (top movers)', src.alphaVantage, 'ALPHA_VANTAGE_API_KEY']];
  view.replaceChildren(h('div.head', null, h('h1', null, 'Settings')), h('div.half', null,
    h('form.card.stack', { onsubmit: act(async () => { await api('/settings', 'PUT', { account: Number(acc.value), riskPct: Number(risk.value), watchlist: watch.value.split(',').map(x => x.trim()).filter(Boolean), autoAlert: auto.checked, aiDaily: ai.checked, debate: deb.checked }); toast('Settings saved'); }) }, h('h2', null, 'Trading'), h('label', null, 'Account size, USD', acc), h('label', null, 'Risk per trade, % of account (most professionals stay at or below 1)', risk), h('label', null, 'Watchlist, reviewed every trading morning (up to 15)', watch), h('label.check', null, auto, 'Set price alerts for the watchlist automatically'), h('label.check', null, ai, 'Use Claude for the morning watchlist review (each stock counts as one paid analysis)'), h('label.check', null, deb, 'Hold a bull and bear debate before the final call (more thorough but not yet proven, and more than twice as many Claude requests)'), h('div', null, h('button.primary', null, 'Save'))),
    h('section.card', null, h('h2', null, 'Connections'), h('p.small.dim', null, 'Keys are set on the server, never in the browser.'), h('table', null, h('tbody', null, rows.map(([n, on, how]) => h('tr', null, h('td', null, n, h('div.small.dim', null, how)), h('td.n', null, on ? h('span.up', null, '\u2713 On') : h('span.dim', null, 'Not set')))))), st.email ? h('button.gap', { onclick: act(async () => { await api('/test-email', 'POST', {}); toast('Test email sent'); }) }, 'Send a test email') : null)));
}

// ---------- routing and search ----------
async function route() {
  cleanup.forEach(f => f()); cleanup = [];
  const [, page, arg] = location.hash.split('/'), pages = { money: moneyPage, alerts: alertsPage, settings: settingsPage };
  for (const a of document.querySelectorAll('nav a')) a.toggleAttribute('aria-current', a.hash === (page ? `#/${page}` : '#/'));
  try { status ?? await loadStatus(); await (page === 's' && arg ? instrumentPage(decodeURIComponent(arg)) : (pages[page] ?? discoverPage)()); } catch (e) { view.replaceChildren(failed(e, route)); }
}
addEventListener('hashchange', () => { scrollTo(0, 0); route().then(() => view.focus({ preventScroll: true })); });
const q = $('#q'), hits = $('#hits'); let found = [], at = -1, timer, asked = 0;
const close = () => { hits.hidden = true; q.setAttribute('aria-expanded', 'false'); at = -1; q.removeAttribute('aria-activedescendant'); };
const go = s => { close(); clearTimeout(timer); asked++; q.value = ''; q.blur(); location.hash = `#/s/${encodeURIComponent(s.trim().toUpperCase().replace(/^([A-Z]{3})([A-Z]{3})$/, (m, a, b) => /^(USD|EUR|GBP|JPY|CHF|AUD|NZD|CAD|SGD|MYR|XAU)$/.test(a) && /^(USD|EUR|GBP|JPY|CHF|AUD|NZD|CAD|SGD|MYR)$/.test(b) ? `${a}/${b}` : m))}`; };
const mark = i => { at = i; [...hits.children].forEach((x, k) => x.setAttribute('aria-selected', String(k === i))); q.setAttribute('aria-activedescendant', `hit${i}`); };
q.addEventListener('input', () => { clearTimeout(timer); const v = q.value.trim(); if (!v) return close(); timer = setTimeout(async () => { const me = ++asked; try { const r = await api(`/search?q=${encodeURIComponent(v)}`); if (me !== asked) return; found = r; at = -1; hits.replaceChildren(...r.map((x, i) => h('li', { id: `hit${i}`, role: 'option', onmousedown: e => { e.preventDefault(); go(x.symbol); } }, h('b', null, x.symbol), h('span', null, `${x.name}${x.exchange ? `, ${x.exchange}` : ''}`)))); hits.hidden = !r.length; q.setAttribute('aria-expanded', String(!!r.length)); } catch { close(); } }, 250); });
q.addEventListener('keydown', e => { if (e.key === 'Escape') close(); if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !hits.hidden) { e.preventDefault(); mark((at + (e.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length); } });
q.addEventListener('blur', close);
$('#search').addEventListener('submit', e => { e.preventDefault(); const v = found[at]?.symbol ?? q.value; if (v.trim()) go(v); });
route();
