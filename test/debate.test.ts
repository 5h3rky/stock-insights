import test from 'node:test';
import assert from 'node:assert/strict';
import { unsupportedNumbers } from '../server/debate.ts';
import { learn, claudeHelp, logVotes, type Judged } from '../server/skill.ts';
import { features, trendAt } from '../server/indicators.ts';
import { backtest } from '../server/backtest.ts';
import { rng } from '../server/simulate.ts';
import { db } from '../server/db.ts';

test('fact check: rounding and percentages pass, invented figures do not', () => {
  const ev = '{"pTarget":0.2634,"stop":98.6123,"cap":1250000,"rsi":61.4}';
  assert.deepEqual(unsupportedNumbers('Hits target 26% of the time, stop 98.61, RSI 61, 3 reasons, 1,250,000', ev), []);
  assert.deepEqual(unsupportedNumbers('Earnings grew 47% to 12.5', ev), ['47', '12.5']);
});
const row = (agent: any, score: number, z: number, code_score = score): Judged => ({ agent, score, z, code_score, ai: 1 });
test('learning: skill earns weight, always-bullish does not, early luck barely counts', () => {
  const r = rng(3), zs = Array.from({ length: 400 }, () => (r() - 0.4) * 2);
  const l = learn(zs.flatMap(z => [row('time', Math.sign(z - 0.2) * 0.5, z), row('entry', -Math.sign(z - 0.2) * 0.5, z), row('market', 0.8, z)]));
  assert.ok(l.time.factor > 1.3 && l.entry.factor < 0.7, `${l.time.factor} ${l.entry.factor}`); assert.ok(Math.abs(l.market.factor - 1) < 0.1);
  const few = learn([row('time', 1, 1), row('time', 1, 1), row('entry', -1, -1), row('entry', -1, -1)]);
  assert.ok(Math.abs(few.time.factor - 1) < 0.06); assert.equal(learn([]).time.factor, 1);
  assert.equal(claudeHelp([row('time', 0.5, 1, 0.2), row('time', 0.5, -1, 0.2)]).right, 0.5);
});
test('re-running an analysis on the same day replaces its votes', () => {
  const v = { agent: 'time', vote: 'BUY', score: 0.5, confidence: 0.5, headline: '', reasons: [], by: 'code' } as any;
  logVotes(1, 'ZZZ', 'swing', 10, 0.02, [v], { time: v } as any); logVotes(2, 'ZZZ', 'swing', 10, 0.02, [v], { time: v } as any);
  assert.deepEqual((db.prepare("SELECT analysis_id a FROM agent_votes WHERE symbol = 'ZZZ'").all() as any[]).map(x => x.a), [2]);
});
test('trend rule: rides a trend, no look-ahead, stays out without enough history', () => {
  const r = rng(5); let p = 100;
  const c = Array.from({ length: 700 }, (_, i) => { const o = p; p *= Math.exp(0.002 + (r() - 0.5) * 0.03); return { t: i * 86400, o, h: Math.max(o, p) * 1.003, l: Math.min(o, p) * 0.997, c: p, v: 1 }; });
  const f = features(c); assert.ok(trendAt(f, 600)!.score > 0.5); assert.equal(trendAt(f, 150), null);
  assert.equal(trendAt(features(c.slice(0, 601)), 600)!.score, trendAt(f, 600)!.score);
  assert.ok(backtest(c, { horizon: 120, atrStop: 4, cost: 0.001, allowShort: false, rule: 'trend' }).expectancy > 0);
});
