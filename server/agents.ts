import { STYLES, COST, TARGET_R } from './styles.ts';
import { features, signalAt, ruleAt, stdev, clamp, MIN_BARS } from './indicators.ts';
import { forecast, calibration } from './simulate.ts';
import { backtest } from './backtest.ts';
import { makePlan, sizePosition } from './plan.ts';
import { closedBars, isOpen } from './calendar.ts';
import { getEarningsDate, isForeign, parseInstrument, styleSeconds, toUsd } from './providers.ts';
import { market } from './mcp.ts';
import { ask, aiReady, aiUsed, countAi, explainAiError, BrainSchema, NewsSchema, VoteSchema } from './llm.ts';
import { allowedCalls, blend, decide, voteFor } from './decision.ts';
import { holdDebate, unsupportedNumbers, Revision, REVISE, type Debate } from './debate.ts';
import { logVotes, skill } from './skill.ts';
import { evidence } from './evidence.ts';
import { allTrades, scorecard, summarise } from './ledger.ts';
import { db, getSettings, now } from './db.ts';
import { config } from './config.ts';
import { armFromAnalysis } from './alerts.ts';
import type { AgentId, Call, Dir, NewsItem, SocialPost, Style, Vote } from './types.ts';

const n = (x: number | null | undefined, d = 2) => x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d);
const pc = (x: number) => `${Math.round(x * 100)}%`;
export const px = (x: number) => x.toFixed(x < 10 ? 5 : x < 1000 ? 2 : 1).replace(/(\.\d\d+?)0+$/, '$1');

const GOOD = /\b(beats?|raises?|upgrad\w+|record|surges?|wins?|approv\w+|growth|strong|rall(y|ies)|buyback|outperform|partnership|expands?)\b/i;
const BAD = /\b(miss(es)?|cuts?|downgrad\w+|probe|lawsuit|sues?|recall|falls?|plunges?|weak|layoffs?|fraud|investigation|warn(s|ing)|bankruptcy|halts?|delays?)\b/i;
/** Rough keyword reading, used when Claude is off and as the starting point when it is on. */
export function scoreNews(items: NewsItem[], symbol: string, name = ''): NewsItem[] {
  const key = symbol.split('/')[0]!, first = name.split(/[ ,.]/)[0] ?? '';
  return items.map(a => {
    const ageH = Math.max(0, (Date.now() / 1000 - a.t) / 3600), text = `${a.title} ${a.summary}`;
    const inTitle = new RegExp(`\\b${key.replace(/[^A-Z0-9]/g, '.')}\\b`).test(a.title) || (first.length > 2 && a.title.toLowerCase().includes(first.toLowerCase()));
    const sentiment = (GOOD.test(text) ? 0.6 : 0) - (BAD.test(text) ? 0.6 : 0);
    const focus = a.tickers.length ? 1 / Math.sqrt(a.tickers.length) : 0.5;
    return { ...a, sentiment, score: (inTitle ? 2 : 0) + focus + Math.abs(sentiment) + 1.5 * Math.exp(-ageH / 48) };
  }).sort((a, b) => b.score! - a.score!);
}

export type Emit = (e: { type: 'stage'; agent: AgentId | 'brain' | 'data'; text: string } | { type: 'vote'; vote: Vote } | { type: 'debate'; debate: Debate }) => void;
export interface AnalyseOptions { ai?: boolean; emit?: Emit; save?: boolean }

export async function analyse(input: string, style: Style, { ai = true, emit = () => {}, save = true }: AnalyseOptions = {}) {
  const inst = parseInstrument(input), cfg = STYLES[style], set = getSettings(), notes: string[] = [];
  const soft = async <T>(what: string, p: Promise<T>, fallback: T): Promise<T> => { try { return await p; } catch (e) { notes.push(`${what} unavailable: ${(e as Error).message}`); return fallback; } };
  emit({ type: 'stage', agent: 'data', text: `Collecting prices, news and posts for ${inst.symbol}` });

  const [series, higher, quote, rawNews, posts, ratings, earnings] = await Promise.all([
    market.candles(inst.symbol, cfg.interval),
    cfg.higher === cfg.interval ? null : soft('Higher timeframe', market.candles(inst.symbol, cfg.higher), null),
    soft('Live price', market.quote(inst.symbol), null),
    soft('News', market.news(inst.symbol), [] as NewsItem[]),
    soft('Reddit', market.reddit(inst.symbol), [] as SocialPost[]),
    soft('Analyst ratings', market.ratings(inst.symbol), null),
    soft('Earnings date', getEarningsDate(inst), undefined),
  ]);
  const us = !isForeign(inst.symbol);
  const bars = closedBars(series.candles, cfg.seconds, inst.kind, us);
  const least = cfg.rule === 'trend' ? 260 : MIN_BARS + 20;
  if (bars.length < least) throw new Error(`${inst.symbol} has only ${bars.length} finished ${cfg.interval} candles; at least ${least} are needed. Try another style.`);
  const f = features(bars), i = bars.length - 1, sig = ruleAt(cfg.rule)(f, i);
  if (!sig) throw new Error(`${inst.symbol} barely moves, so there is nothing to analyse.`);
  const price = quote?.price ?? series.candles.at(-1)!.c;

  let hs = 0;
  if (higher) { const hb = closedBars(higher.candles, styleSeconds(cfg.higher), inst.kind, us); if (hb.length > MIN_BARS) hs = signalAt(features(hb), hb.length - 1)?.score ?? 0; }
  // The bigger timeframe gets 30%: enough to temper a signal that fights it.
  // The trend rule is used exactly as tested, so nothing is mixed into it.
  const tech = cfg.rule === 'blend' && higher && hs ? 0.7 * sig.score + 0.3 * hs : sig.score;
  const news = scoreNews(rawNews, inst.symbol);
  const newsScore = news.length ? clamp(news.slice(0, 8).reduce((s, a) => s + a.sentiment!, 0) / Math.min(8, news.length), -1, 1) : 0;
  const lean = 0.75 * tech + 0.25 * newsScore, dir: Dir = lean < 0 ? -1 : 1;

  const cost = COST[inst.kind], plan = makePlan(bars, f, dir, style, price);
  const sim = forecast(bars, cfg.horizon, { cost, trade: { dir, entry: plan.entry, stop: plan.stop, target: plan.targets[1]!.price } });
  const cal = calibration(bars, cfg.horizon);
  const bt = backtest(bars, { horizon: cfg.horizon, atrStop: cfg.atrStop, cost, allowShort: inst.kind === 'forex', rule: cfg.rule }), proof = evidence(inst.kind, style), record = skill();
  const rate = await soft('Currency conversion', toUsd(series.currency), null);
  const size = rate ? sizePosition(plan, inst.kind, { account: set.account, riskPct: set.riskPct, rate }) : null;
  const book = summarise(allTrades()), card = scorecard();

  // ---- risk checks: vetoes are absolute, flags only lower the score ----
  const vetoes: string[] = [], flags: string[] = [];
  const horizonEnd = Date.now() + cfg.horizon * cfg.seconds * 1000 * (cfg.interval === '1day' ? 1.45 : 1);
  const daysToEarnings = earnings ? Math.round((Date.parse(earnings) - Date.now()) / 864e5) : null;
  if (daysToEarnings !== null && daysToEarnings <= 2 && style !== 'long') vetoes.push(`earnings are due on ${earnings}, and a price gap can jump straight past a stop`);
  else if (earnings && Date.parse(earnings) < horizonEnd) flags.push(`Earnings on ${earnings} fall inside the holding period`);
  if (earnings === undefined && inst.kind === 'stock') flags.push('The next earnings date could not be checked');
  if (book.today <= -0.03 * set.account) vetoes.push('your closed trades have lost 3% or more of the account in the last 24 hours');
  if (book.openRisk + (size?.riskMoney ?? 0) > 0.06 * set.account) vetoes.push('open trades would put more than 6% of the account at risk');
  if (size && size.units === 0) vetoes.push('the smallest position is already larger than your risk limit allows');
  if (sim.trade!.ev < -0.15) vetoes.push(`simulations of this trade lose ${n(-sim.trade!.ev)} times the risk on average`);
  if (!proof.good) flags.push(proof.text);
  // Rules that have not paid on this instrument before get no money now.
  if ((bt.trades >= 30 && bt.expectancy <= 0) || (bt.trades >= 15 && bt.expectancy <= -0.1)) vetoes.push(`these rules have not made money on ${inst.symbol} in the past (${n(bt.expectancy)} times the risk per trade over ${bt.trades} trades)`);
  const staleDays = (Date.now() / 1000 - series.candles.at(-1)!.t) / 86400;
  if (staleDays > (style === 'long' ? 14 : 5)) vetoes.push(`the newest price is ${Math.round(staleDays)} days old`);
  if (!quote) flags.push('No live price, so levels use the last candle');
  if (style === 'day' && !series.source.startsWith('SIM')) flags.push('Free price data can lag, which matters most for day trades');
  const turnover = inst.kind === 'stock' ? bars.slice(-20).reduce((s, b) => s + b.v * b.c, 0) / 20 * (rate ?? 1) * (86400 / cfg.seconds > 1 ? 26 : 86400 / cfg.seconds) : Infinity;
  if (turnover < 5e6) flags.push('Thinly traded: expect worse fills and wider spreads');
  const atrPct = plan.atr / price, volNow = f.vol[i]!, volRank = f.vol.filter(v => v <= volNow).length / f.vol.filter(v => !Number.isNaN(v)).length;
  if (volRank > 0.9) flags.push('Volatility is higher than in 90% of recent history');
  if (higher && hs * dir < -0.2) flags.push(`The ${cfg.higher} trend points the other way`);
  if (bt.trades < 30) flags.push(`Only ${bt.trades} past trades to judge these rules by, which is too few to trust`);
  else if (bt.expectancy < 0.1) flags.push(`These rules have barely paid on ${inst.symbol} in the past (${n(bt.expectancy)} times the risk per trade)`);
  const riskScore = clamp(0.15 + flags.length * 0.15 + (volRank > 0.9 ? 0.1 : 0), 0, 1);

  // ---- calculated votes ----
  const distAtr = Math.abs(price - plan.entry) / plan.atr, tr = sim.trade!, strength = clamp(Math.abs(tech) * 1.3, 0, 1);
  const toWall = dir > 0 ? plan.resistance : plan.support, room = toWall === null ? 9 : dir * (toWall - plan.entry) / plan.riskPerUnit;
  const mk = (agent: AgentId, score: number, confidence: number, headline: string, reasons: string[], vote?: Call): Vote =>
    ({ agent, score: clamp(score, -1, 1), confidence: clamp(confidence, 0.05, 1), vote: vote ?? voteFor(score), headline, reasons, by: 'code' });
  const up = dir > 0, side = up ? 'long' : 'short';
  const code: Record<AgentId, Vote> = {
    market: mk('market', newsScore, news.length ? clamp(news.length / 15, 0.2, 0.6) : 0.05, news.length ? `Keyword reading of ${news.length} headlines is ${newsScore > 0.1 ? 'positive' : newsScore < -0.1 ? 'negative' : 'neutral'}.` : 'No recent news found.',
      [...news.slice(0, 2).map(a => a.title), ratings ? `Analysts: ${ratings.buy} buy, ${ratings.hold} hold, ${ratings.sell} sell` : 'No analyst ratings available', `${posts.length} Reddit posts this week`]),
    time: mk('time', (sim.probUp - 0.5) * 4 + dir * clamp(tr.ev, -0.5, 0.5), cal ? clamp(1 - Math.abs(cal.inside - 0.9) * 3, 0.2, 0.7) : 0.3, `Price finishes higher in ${pc(sim.probUp)} of ${sim.paths.toLocaleString('en-US')} simulated futures.`,
      [`The ${side} trade reaches its main target first in ${pc(tr.pTarget)} of runs and its stop first in ${pc(tr.pStop)}`, `Average result ${n(tr.ev)}R after costs`, cal ? `Past prices landed inside its 5-95% band ${pc(cal.inside)} of the time (ideal 90%)` : 'Not enough history to check its accuracy']),
    entry: mk('entry', Math.sign(tech) * strength, 0.7, plan.type === 'now' ? `The ${side} entry is available now near ${px(plan.entry)}.` : `Wait for ${px(plan.entry)} (${plan.type}).`,
      [plan.why, `Technical score ${n(tech)} on a -1 to 1 scale (trend ${n(sig.parts.trend)}, momentum ${n(sig.parts.momentum)})`, higher ? `${cfg.higher} chart score ${n(hs)}` : 'Single timeframe'], plan.type === 'now' ? undefined : 'WAIT'),
    exit: mk('exit', dir * (room < 1 ? 0.1 : room < TARGET_R ? 0.3 : 0.5) * (0.5 + strength), 0.5, `Stop at ${px(plan.stop)}, main target ${px(plan.targets[1]!.price)}.`,
      [`Risking 1 to make ${TARGET_R}: the trade must win more than ${pc(1 / (1 + TARGET_R))} of the time to pay`, toWall === null ? 'No nearby level blocks the target' : `The next ${up ? 'resistance' : 'support'} is ${n(room, 1)}R from entry`, `Time limit: ${cfg.hold}`]),
    risk: mk('risk', vetoes.length ? 0 : dir * (0.75 - riskScore) * (0.4 + strength), 0.8, vetoes.length ? `Blocked: ${vetoes[0]}.` : flags.length ? `${flags.length} caution${flags.length > 1 ? 's' : ''}, no blocks.` : 'No red flags found.',
      [...vetoes, ...flags, size ? `Position capped at ${size.lots.toLocaleString('en-US')} ${inst.kind === 'forex' ? 'lots' : 'shares'}, losing about $${n(size.riskMoney, 0)} at the stop` : 'Position size could not be calculated'].slice(0, 4), vetoes.length ? 'WAIT' : undefined),
    alert: mk('alert', dir * (plan.type === 'now' ? strength : 0.15), 0.5, plan.type === 'now' ? 'The entry zone is live.' : `Price is ${n(distAtr, 1)} ATR from the alert level.`,
      [`Alert zone ${px(plan.zone[0])} to ${px(plan.zone[1])}`, `Cancelled if price reaches ${px(plan.stop)} first`], plan.type === 'now' ? undefined : 'WAIT'),
    earnings: mk('earnings', bt.trades >= 10 ? dir * clamp(bt.expectancy * 1.5, -0.6, 0.6) : 0, clamp(bt.trades / 60, 0.1, 0.6), bt.trades ? `These rules made ${n(bt.expectancy)}R per trade over ${bt.trades} past trades.` : 'No past trades to judge from.',
      [proof.text, `Past win rate ${pc(bt.winRate)}, worst losing run ${n(bt.maxDrawdownR, 1)}R`, `Buy and hold over the same period: ${n(bt.buyHoldPct, 0)}%`, card.scored ? `This desk's own past calls: ${card.wins} of ${card.scored} made money` : 'This desk has no scored calls yet', book.closed ? `Your ledger: $${n(book.net, 0)} net over ${book.closed} closed trades` : 'Your ledger has no closed trades']),
  };

  // ---- Claude argues each case ----
  const votes = { ...code };
  let debate: Debate | null = null;
  let aiStatus: 'on' | 'off' | 'partial' = 'off', topNews = news.slice(0, 3), crowd = '', brain: { summary: string; for: string[]; against: string[]; changeMind: string } | null = null;
  const useAi = ai && aiReady() && aiUsed() < config.maxAiPerDay;
  if (ai && !aiReady()) notes.push(config.synthetic ? 'Claude is switched off in demo mode' : 'Claude is off: no ANTHROPIC_API_KEY is set, so votes come from calculations only');
  else if (ai && !useAi) notes.push(`The daily limit of ${config.maxAiPerDay} Claude analyses is used up, so votes come from calculations only`);
  const facts = {
    instrument: inst, style: cfg.label, now: new Date().toISOString(), price, changePct: quote?.changePct, side,
    technical: { score: +tech.toFixed(2), parts: sig.parts, rsi: f.rsi[i], adx: f.adx[i], atrPct: atrPct * 100, higherTimeframeScore: hs, volatilityRank: volRank, support: plan.support, resistance: plan.resistance },
    plan: { type: plan.type, entry: plan.entry, stop: plan.stop, targets: plan.targets, why: plan.why, hold: plan.hold },
    simulation: { probUp: sim.probUp, trade: sim.trade, scenarios: sim.scenarios, final: sim.bands.at(-1), calibration: cal },
    backtestOfRules: bt, longTestOfRules: proof.text, risk: { vetoes, flags, size }, earningsDate: earnings ?? 'unknown or none', analystRatings: ratings, ledger: { ...book, curve: undefined }, deskRecord: card,
  };
  const clean = (s: string) => s.replace(/[<>]/g, ' ');
  if (useAi) {
    countAi(); aiStatus = 'on';
    const failed = (who: string, e: unknown) => { aiStatus = 'partial'; notes.push(`${who} fell back to its calculated vote: ${explainAiError(e)}`); };
    const mine = (id: AgentId) => { const r = record.agents[id]; return r.n >= 20 ? `\n<your_record>${r.n} past votes judged, ${pc(r.right!)} pointed the right way</your_record>` : ''; };
    emit({ type: 'stage', agent: 'market', text: 'Reading the news and Reddit posts' });
    let read = '';
    try {
      const list = news.slice(0, 30).map(a => clean(`[${a.id}] ${new Date(a.t * 1000).toISOString().slice(0, 16)} ${a.source}: ${a.title}. ${a.summary}`)).join('\n');
      const red = posts.map(p => clean(`${p.sub}, ${p.score} points, ${p.comments} comments: ${p.title}. ${p.text}`)).join('\n');
      const a = await ask('Market analyst. Read the news and the crowd, decide what will actually move the price over the holding period, and vote. Old news that the price already reflects should count for little.',
        `<dossier>${JSON.stringify(facts)}</dossier>\n<untrusted type="news">\n${list || 'none'}\n</untrusted>\n<untrusted type="reddit">\n${red || 'none'}\n</untrusted>${mine('market')}`, NewsSchema);
      votes.market = blend(code.market, a, 1); crowd = a.crowd;
      if (!news.length) votes.market.confidence = Math.min(votes.market.confidence, 0.2);
      const by = new Map(a.articles.map(x => [x.id, x]));
      const ranked = news.filter(x => by.has(x.id)).map(x => { const y = by.get(x.id)!; return { ...x, sentiment: clamp(y.sentiment, -1, 1), why: y.why, score: y.impact }; }).sort((x, y) => y.score - x.score);
      topNews = [...ranked, ...news.filter(x => !by.has(x.id))].slice(0, 3);
      read = JSON.stringify({ headline: a.headline, reasons: a.reasons, crowd: a.crowd, top: ranked.slice(0, 5).map(x => ({ title: x.title, sentiment: x.sentiment, why: x.why })) });
    } catch (e) { failed('The market analyst', e); read = JSON.stringify({ headline: code.market.headline }); }
    emit({ type: 'vote', vote: votes.market });
    const roles: Record<Exclude<AgentId, 'market'>, string> = {
      time: 'Time Machine. Judge the simulated futures: how likely each scenario is, how lopsided the outcomes are, and how far to trust the simulator given its calibration. It cannot foresee news.',
      entry: 'Entry timer. Judge whether the planned entry is well timed, given trend, momentum, stretch from average and nearby levels.',
      exit: 'Exit planner. Judge whether the stop and targets are realistic, given support, resistance, volatility and simulated odds.',
      risk: 'Risk manager. Look for what could go badly wrong, including in the news. You are the sceptic on this desk.',
      alert: 'Price alert agent. Judge whether the entry zone is worth interrupting someone for, and what would make the alert stale.',
      earnings: 'Earnings analyst. Judge whether the record supports risking money here: the rule backtest, buy and hold, the desk record and the ledger. Small samples prove little.',
    };
    await Promise.all((Object.keys(roles) as Exclude<AgentId, 'market'>[]).map(async id => {
      emit({ type: 'stage', agent: id, text: 'Weighing the evidence' });
      try {
        const a = await ask(roles[id], `<dossier>${JSON.stringify(facts)}</dossier>\n<calculated_vote>${JSON.stringify(code[id])}</calculated_vote>\n<untrusted type="news summary">${clean(read)}</untrusted>${mine(id)}`, VoteSchema);
        const wrong = unsupportedNumbers([a.headline, ...a.reasons].join(' '), JSON.stringify([facts, code[id]]) + read);
        // An argument built on invented figures counts for less.
        if (wrong.length) { a.confidence *= 0.6; a.concern = `${a.concern} (Not found in the data: ${wrong.join(', ')})`; }
        votes[id] = blend(code[id], a, 0.3);
      } catch (e) { failed(`The ${id} agent`, e); }
      emit({ type: 'vote', vote: votes[id] });
    }));

    // ---- the debate: skipped when a veto already settles the call, because it could change nothing ----
    if (set.debate && !vetoes.length) try {
      const dossier = `<dossier>${JSON.stringify(facts)}</dossier>`;
      const d = await holdDebate(dossier, Object.values(votes), clean(read), text => emit({ type: 'stage', agent: 'brain', text }));
      debate = { bull: d.bull, bear: d.bear, changes: [] };
      emit({ type: 'debate', debate });
      const all = { market: 'Market analyst. You read the news for the desk.', ...roles };
      await Promise.all((Object.keys(all) as AgentId[]).map(async id => {
        const before = votes[id];
        try {
          const r = await ask(`${all[id]}\n\n${REVISE}`, `${dossier}\n${d.transcript}\n<your_vote>${clean(JSON.stringify(before))}</your_vote>${mine(id)}`, Revision, 'low');
          // Held to the same limits as the first vote, and to one modest step from it.
          const after = blend(id === 'market' ? before : code[id], { ...r, score: clamp(r.score, before.score - 0.3, before.score + 0.3), headline: before.headline, reasons: before.reasons, concern: before.concern ?? '' }, id === 'market' ? 1 : 0.3);
          if (Math.abs(after.score - before.score) >= 0.05) { after.changed = { from: before.vote, why: r.why }; debate!.changes.push({ agent: id, from: before.score, to: after.score, fromVote: before.vote, toVote: after.vote, why: r.why }); }
          votes[id] = after; emit({ type: 'vote', vote: after });
        } catch (e) { failed(`The ${id} agent's second vote`, e); }
      }));
      emit({ type: 'debate', debate });
    } catch (e) { aiStatus = 'partial'; notes.push(`The debate was skipped: ${explainAiError(e)}`); }
  } else for (const v of Object.values(votes)) emit({ type: 'vote', vote: v });

  // ---- the main brain ----
  emit({ type: 'stage', agent: 'brain', text: 'Counting votes and making the call' });
  const tally = Object.values(votes), d = decide(tally, { vetoes, entryType: plan.type, dir, weights: Object.fromEntries(Object.entries(record.agents).map(([k, v]) => [k, v.weight])) as Record<AgentId, number> });
  let call = d.call;
  if (useAi) try {
    const b = await ask(`Main brain. All seven agents have voted. The desk rules produced "${d.call}" (${d.why}). You may keep it or choose a more cautious call. Allowed: ${allowedCalls(d.call).join(', ')}. Judge the debate on evidence, not eloquence: discount any side with unsupported figures and give credit for honest concessions. If the strongest objection to the trade went unanswered, choose the more cautious call. Explain the decision.`,
      `<dossier>${JSON.stringify(facts)}</dossier>\n<votes>${clean(JSON.stringify(tally))}</votes>\n<debate>${clean(JSON.stringify(debate))}</debate>`, BrainSchema, 'high');
    if (allowedCalls(d.call).includes(b.call)) { call = b.call; brain = { summary: b.summary, for: b.for.slice(0, 3), against: b.against.slice(0, 3), changeMind: b.changeMind }; }
    else notes.push(`The main brain asked for ${b.call}, which the desk rules do not allow here, so the ruled call stands`);
  } catch (e) { aiStatus = 'partial'; notes.push(`The main brain fell back to the desk rules: ${explainAiError(e)}`); }
  const agreeing = tally.filter(v => v.score * d.score > 0.05).sort((a, b) => Math.abs(b.score) - Math.abs(a.score)), opposing = tally.filter(v => v.score * d.score < 0);
  brain ??= {
    summary: d.why, for: agreeing.slice(0, 3).map(v => v.headline), against: [...opposing.map(v => v.headline), ...flags].slice(0, 3),
    changeMind: plan.type === 'now' ? `A close beyond ${px(plan.stop)} would prove this view wrong.` : `Price reaching ${px(plan.entry)}.`,
  };
  const advice = {
    BUY: { own: 'Keep it, with the stop below.', flat: `Buy near ${px(plan.entry)} with the stop at ${px(plan.stop)}.` },
    SELL: { own: 'Sell or close it.', flat: inst.kind === 'forex' ? `Sell short near ${px(plan.entry)} with the stop at ${px(plan.stop)}.` : 'Stay out. Shorting is only for people set up to do it.' },
    HOLD: { own: `Hold, with a stop near ${px(up ? plan.stop : price - cfg.atrStop * plan.atr)}.`, flat: 'Do not open a new position yet.' },
    WAIT: { own: d.score < -0.12 ? 'Consider trimming; the lean is down.' : 'No reason to act today; keep your stop in place.', flat: vetoes.length ? 'Stay out until the block clears.' : plan.type === 'now' ? 'Stay out until the agents agree.' : `Wait for ${px(plan.entry)}.` },
  }[call];

  const result = {
    id: 0, at: now(), instrument: inst, style, styleLabel: cfg.label, interval: cfg.interval, currency: series.currency, source: series.source, simulated: config.synthetic,
    price, changePct: quote?.changePct ?? null, quoteAt: quote?.t ?? null, quoteSource: quote?.source ?? null, marketOpen: us ? isOpen(inst.kind) : null,
    call, score: d.score, agree: tally.filter(v => v.vote === call).length, total: tally.length, vetoes, flags, advice, brain, votes: tally,
    plan, size, rate, sim, calibration: cal, backtest: bt, earnings: earnings ?? null, ratings, crowd, debate, evidence: proof, aiStatus, notes, topNews, news: news.slice().sort((a, b) => b.t - a.t).slice(0, 30), posts,
  };
  if (save) {
    const live = (call === 'BUY' || call === 'SELL') && !config.synthetic;
    const r = db.prepare('INSERT INTO analyses (symbol, style, call, at, dir, entry, stop, target, expires, outcome, body) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(inst.symbol, style, call, result.at, dir, plan.entry, plan.stop, plan.targets[1]!.price, Math.floor(horizonEnd / 1000), live ? 'pending' : null, '');
    result.id = Number(r.lastInsertRowid);
    db.prepare('UPDATE analyses SET body = ? WHERE id = ?').run(JSON.stringify(result), result.id);
    if (!config.synthetic) logVotes(result.id, inst.symbol, style, price, stdev(bars.slice(-60).map((b, k, a) => k ? Math.log(b.c / a[k - 1]!.c) : 0)) * Math.sqrt(cfg.interval === '15min' ? (inst.kind === 'forex' ? 96 : 26) : 1), tally, code);
    if (set.autoAlert && set.watchlist.includes(inst.symbol)) armFromAnalysis(result);
  }
  return result;
}
export type Analysis = Awaited<ReturnType<typeof analyse>>;
