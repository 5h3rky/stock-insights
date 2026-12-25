import { db, now } from './db.ts';
import { clamp, mean } from './indicators.ts';
import { market } from './mcp.ts';
import { WEIGHTS } from './decision.ts';
import type { AgentId, Style, Vote } from './types.ts';

/** Calendar days until a vote is judged. Shorter than the full trade, so the desk learns sooner. */
const REVIEW: Record<Style, number> = { day: 1, swing: 21, long: 60 };
export interface Judged { agent: AgentId; score: number; code_score: number; ai: number; z: number }

/** Every vote is logged, including on days the desk says WAIT, so learning does not depend on rare trades. */
export function logVotes(id: number, symbol: string, style: Style, price: number, dailyVol: number, votes: Vote[], code: Record<AgentId, Vote>) {
  const day = Math.floor(now() / 86400);
  // Re-running an analysis must not count twice: only the day's latest stays.
  db.prepare('DELETE FROM agent_votes WHERE symbol = ? AND style = ? AND day = ? AND z IS NULL').run(symbol, style, day);
  const q = db.prepare('INSERT INTO agent_votes (analysis_id, symbol, style, day, agent, score, code_score, ai, price, vol, due) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  for (const v of votes) q.run(id, symbol, style, day, v.agent, v.score, code[v.agent].score, v.by === 'claude' ? 1 : 0, price, dailyVol, now() + REVIEW[style] * 86400);
}
export async function judgeVotes() {
  const rows = db.prepare('SELECT DISTINCT analysis_id, symbol, style, price, vol, due FROM agent_votes WHERE z IS NULL AND due < ?').all(now()) as { analysis_id: number; symbol: string; style: Style; price: number; vol: number; due: number }[];
  for (const r of rows) try {
    const bar = (await market.candles(r.symbol, '1day')).candles.find(b => b.t + 86400 > r.due && b.t + 86400 < now());
    if (!bar) continue;
    // Move measured against what is normal for this instrument over that many days.
    const z = Math.log(bar.c / r.price) / (r.vol * Math.sqrt(Math.max(1, REVIEW[r.style] * 5 / 7)));
    db.prepare('UPDATE agent_votes SET z = ? WHERE analysis_id = ?').run(clamp(z, -4, 4), r.analysis_id);
  } catch (e) { console.error(`Judging ${r.symbol}:`, (e as Error).message); }
}
const judged = () => db.prepare('SELECT agent, score, code_score, ai, z FROM agent_votes WHERE z IS NOT NULL').all() as unknown as Judged[];

/**
 * An agent's say grows or shrinks with its record, never below half or above 1.5 times its starting weight.
 * The average move is subtracted first, so always voting BUY in a rising market earns nothing.
 * The n/(n+100) factor keeps early luck from mattering: at 10 votes only 9% of the measured skill counts.
 */
export function learn(rows: Judged[]) {
  const drift = rows.length ? mean(rows.map(r => r.z)) : 0;
  return Object.fromEntries((Object.keys(WEIGHTS) as AgentId[]).map(id => {
    const mine = rows.filter(r => r.agent === id && Math.abs(r.score) >= 0.12), n = mine.length;
    const edge = n ? mean(mine.map(r => Math.sign(r.score) * (r.z - drift))) : 0, factor = clamp(1 + 2 * edge * n / (n + 100), 0.5, 1.5);
    return [id, { n, right: n ? mine.filter(r => r.score * r.z > 0).length / n : null, factor, weight: WEIGHTS[id] * factor }];
  })) as Record<AgentId, { n: number; right: number | null; factor: number; weight: number }>;
}
/** Did Claude's changes to the calculated scores point the right way? Positive means it helped. */
export function claudeHelp(rows: Judged[]) {
  const moved = rows.filter(r => r.ai && Math.abs(r.score - r.code_score) >= 0.05), drift = rows.length ? mean(rows.map(r => r.z)) : 0;
  return { n: moved.length, right: moved.length ? moved.filter(r => (r.score - r.code_score) * (r.z - drift) > 0).length / moved.length : null };
}
export const skill = () => { const r = judged(); return { agents: learn(r), claude: claudeHelp(r) }; };
