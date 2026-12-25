import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, allowedCalls, blend } from '../server/decision.ts';
import { check, checkAlerts, emailFor, armFromAnalysis, listAlerts } from '../server/alerts.ts';
import { analyse } from '../server/agents.ts';
import { outcome } from '../server/scheduler.ts';
import { summarise } from '../server/ledger.ts';
import { parseInstrument, isForeign } from '../server/providers.ts';
import { closedBars, isOpen, isTradingDay } from '../server/calendar.ts';
import { countMentions } from '../server/discover.ts';
import type { AgentId, Vote } from '../server/types.ts';

const ids: AgentId[] = ['market', 'time', 'entry', 'exit', 'risk', 'alert', 'earnings'];
const votes = (s: number[]): Vote[] => ids.map((agent, i) => ({ agent, score: s[i]!, confidence: 0.6, vote: s[i]! >= 0.3 ? 'BUY' : s[i]! <= -0.3 ? 'SELL' : 'WAIT', headline: '', reasons: [], by: 'code' }));
const now = { vetoes: [], entryType: 'now' as const, dir: 1 as const };

test('decision: agreement buys, disagreement waits, a veto always wins', () => {
  assert.equal(decide(votes(Array(7).fill(0.6)), now).call, 'BUY');
  assert.equal(decide(votes(Array(7).fill(-0.6)), { ...now, dir: -1 }).call, 'SELL');
  assert.equal(decide(votes([0.9, -0.9, 0.5, -0.5, 0, 0, 0]), now).call, 'WAIT');
  assert.equal(decide(votes(Array(7).fill(1)), { ...now, vetoes: ['x'] }).call, 'WAIT');
  assert.equal(decide(votes(Array(7).fill(0.6)), { ...now, entryType: 'pullback' }).call, 'WAIT');
  assert.notEqual(decide(votes([1, 1, 1, 0, 0, 0, 0]), now).call, 'BUY', 'three loud agents are not a majority');
});
test('Claude can only make a call more cautious, and cannot overturn a calculated score', () => {
  assert.deepEqual(allowedCalls('WAIT'), ['WAIT']); assert.ok(!allowedCalls('BUY').includes('SELL'));
  const code = votes(Array(7).fill(-0.5))[2]!;
  assert.ok(blend(code, { score: 1, confidence: 5, headline: '', reasons: [], concern: '' }, 0.3).score <= -0.2 + 1e-9);
});
test('alert triggers', () => {
  const pull = { dir: 1 as const, type: 'pullback' as const, lo: 99, hi: 101, entry: 100, stop: 95 };
  assert.equal(check(pull, 103), 'wait'); assert.equal(check(pull, 100.5), 'fire'); assert.equal(check(pull, 94), 'cancelled');
  const brk = { ...pull, type: 'breakout' as const };
  assert.equal(check(brk, 99.5), 'wait'); assert.equal(check(brk, 100.5), 'fire'); assert.equal(check(brk, 104), 'missed');
  const sh = { dir: -1 as const, type: 'pullback' as const, lo: 99, hi: 101, entry: 100, stop: 105 };
  assert.equal(check(sh, 97), 'wait'); assert.equal(check(sh, 99.5), 'fire'); assert.equal(check(sh, 106), 'cancelled');
});
test('full analysis, then an alert that emails once and only once', async () => {
  let armed = 0;
  for (const s of ['NVDA', 'AAPL', 'AMD', 'EUR/USD', 'USD/JPY', 'TSLA', 'MSFT']) for (const style of ['day', 'swing', 'long'] as const) {
    const a = await analyse(s, style);
    assert.equal(a.votes.length, 7); assert.equal(a.topNews.length, 3); assert.ok(a.plan.dir * (a.plan.entry - a.plan.stop) > 0);
    if (a.vetoes.length) assert.equal(a.call, 'WAIT');
    if (armFromAnalysis(a)) armed++;
  }
  assert.ok(armed > 0, 'at least one alert armed');
  const a = listAlerts().find(x => x.status === 'armed')!, sent: any[] = [];
  const quote = async (symbol: string) => ({ symbol, price: symbol === a.symbol ? a.entry : NaN, changePct: 0, t: Date.now() / 1000, source: 't' });
  await checkAlerts(quote, async () => { throw new Error('mail down'); });
  assert.equal(listAlerts().find(x => x.id === a.id)!.status, 'armed', 'stays armed when sending fails');
  await checkAlerts(quote, async m => { sent.push(m); }); await checkAlerts(quote, async m => { sent.push(m); });
  const mine = sent.filter(m => m.subject.includes(a.symbol));
  assert.equal(mine.length, 1); assert.match(mine[0].text, /Stop loss[\s\S]*Take profit 1[\s\S]*Why:/);
});
test('email escapes headlines', () => {
  const m = emailFor({ symbol: 'X', dir: 1, lo: 1, hi: 2, stop: 0.5, targets: '[]', reasons: '["<img src=x>"]' } as any, 1.5);
  assert.ok(!m.html.includes('<img'));
});
test('scoring: a bar that spans both levels counts as a loss', () => {
  const a = { dir: 1 as const, entry: 100, stop: 95, target: 110, expires: 1000 }, b = (t: number, l: number, h: number) => ({ t, o: 100, h, l, c: 101, v: 0 });
  assert.deepEqual(outcome([b(1, 94, 111)], a, 5), { outcome: 'stop', r: -1 });
  assert.deepEqual(outcome([b(1, 99, 111)], a, 5), { outcome: 'target', r: 2 });
  assert.equal(outcome([b(1, 99, 101)], a, 5), null);
  assert.equal(outcome([b(1, 99, 101)], a, 2000)!.outcome, 'timeout');
});
test('ledger arithmetic, including a short and a yen rate', () => {
  const t = { id: 1, symbol: 'X', kind: 'stock' as const, stop: 9, target: null, fees: 1, opened: 0 };
  const s = summarise([{ ...t, dir: 1, units: 10, entry: 10, rate: 1, exit: 12, closed: 1 }, { ...t, dir: -1, units: 1000, entry: 150, rate: 0.0067, exit: 151, closed: 2 }, { ...t, dir: 1, units: 10, entry: 10, rate: 1, exit: null, closed: null }]);
  assert.equal(s.earned, 19); assert.ok(Math.abs(s.lost + 7.7) < 1e-9); assert.equal(s.winRate, 0.5); assert.equal(s.openRisk, 11);
});
test('symbols', () => {
  assert.deepEqual(parseInstrument('eurusd'), { symbol: 'EUR/USD', kind: 'forex' });
  assert.deepEqual(parseInstrument('$aapl'), { symbol: 'AAPL', kind: 'stock' });
  assert.ok(isForeign('1155.KL') && isForeign('VOD.L') && !isForeign('BRK.B'));
  assert.throws(() => parseInstrument('../etc/passwd'));
});
test('calendar', () => {
  assert.ok(!isTradingDay(Date.UTC(2026, 11, 25, 15))); assert.ok(isTradingDay(Date.UTC(2026, 11, 28, 15))); assert.ok(!isTradingDay(Date.UTC(2026, 11, 26, 15)));
  assert.ok(isOpen('stock', Date.UTC(2026, 11, 28, 15))); assert.ok(!isOpen('stock', Date.UTC(2026, 11, 28, 22))); assert.ok(!isOpen('forex', Date.UTC(2026, 11, 26, 15)));
  const d = (day: number) => ({ t: Date.UTC(2026, 11, day) / 1000, o: 1, h: 1, l: 1, c: 1, v: 1 });
  assert.equal(closedBars([d(24), d(28)], 86400, 'stock', true, Date.UTC(2026, 11, 28, 15)).length, 1);
  assert.equal(closedBars([d(24), d(28)], 86400, 'stock', true, Date.UTC(2026, 11, 28, 21, 30)).length, 2);
});
test('Reddit mentions: once per post, plain words ignored', () => {
  const p = (title: string) => ({ title, text: '', url: '', sub: '', score: 1, comments: 0, t: 0 });
  const m = countMentions([p('$XYZ $XYZ to the moon'), p('NVDA is FOR ALL')], new Set(['NVDA', 'ALL', 'FOR']));
  assert.deepEqual([...m], [['XYZ', 1], ['NVDA', 1]]);
});
