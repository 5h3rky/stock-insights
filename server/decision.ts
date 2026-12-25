import type { AgentId, Call, Dir, Vote } from './types.ts';
import { clamp } from './indicators.ts';

export const WEIGHTS: Record<AgentId, number> = { market: 0.2, time: 0.15, entry: 0.2, exit: 0.1, risk: 0.2, alert: 0.05, earnings: 0.1 };
export const voteFor = (score: number): Call => score >= 0.3 ? 'BUY' : score <= -0.3 ? 'SELL' : score >= 0.12 ? 'HOLD' : 'WAIT';

export interface Decision { call: Call; score: number; agree: number; total: number; vetoes: string[]; why: string }
/**
 * Turns seven votes into one call. A veto always wins, and a BUY or SELL needs a majority as well as
 * a high enough weighted score, so one loud agent cannot carry the desk.
 */
export function decide(votes: Vote[], ctx: { vetoes: string[]; entryType: 'now' | 'pullback' | 'breakout'; dir: Dir; weights?: Record<AgentId, number> }): Decision {
  let num = 0, den = 0;
  for (const v of votes) { const w = (ctx.weights ?? WEIGHTS)[v.agent] * v.confidence; num += w * v.score; den += w; }
  const score = den ? clamp(num / den, -1, 1) : 0, side = Math.sign(score), want: Call = side > 0 ? 'BUY' : 'SELL';
  const agree = votes.filter(v => v.vote === want).length, total = votes.length;
  const base = { score, agree, total, vetoes: ctx.vetoes };
  if (ctx.vetoes.length) return { ...base, call: 'WAIT', why: `The risk manager blocked new trades: ${ctx.vetoes[0]}` };
  const strong = Math.abs(score) >= 0.25 && agree > total / 2 && side === ctx.dir;
  if (strong && ctx.entryType === 'now') return { ...base, call: want, why: `${agree} of ${total} agents vote ${want}, and the entry is available now.` };
  if (side === ctx.dir && Math.abs(score) >= 0.2 && ctx.entryType !== 'now') return { ...base, call: 'WAIT', why: `The desk leans ${side > 0 ? 'up' : 'down'}, but the better entry is at a ${ctx.entryType === 'pullback' ? 'pullback' : 'breakout'} price that has not been reached.` };
  if (score >= 0.12) return { ...base, call: 'HOLD', why: 'The lean is up but not strong enough to open a new position. Existing holders can stay in.' };
  return { ...base, call: 'WAIT', why: 'The agents do not agree on a direction worth risking money on.' };
}
/** Claude, as the main brain, may only keep the desk's call or make it more cautious. */
export const allowedCalls = (c: Call): Call[] => c === 'BUY' ? ['BUY', 'HOLD', 'WAIT'] : c === 'SELL' ? ['SELL', 'WAIT'] : c === 'HOLD' ? ['HOLD', 'WAIT'] : ['WAIT'];
/** Claude may shade a calculated score but not overturn it. */
export function blend(code: Vote, ai: { score: number; confidence: number; headline: string; reasons: string[]; concern: string }, room: number): Vote {
  const score = clamp(ai.score, Math.max(-1, code.score - room), Math.min(1, code.score + room));
  // A code-level WAIT (for example "price not reached yet") is about timing and stays.
  const vote = code.vote === 'WAIT' && room < 1 ? 'WAIT' : voteFor(score);
  return { agent: code.agent, score, vote, confidence: clamp(ai.confidence, 0, 1), headline: ai.headline, reasons: ai.reasons.slice(0, 4), concern: ai.concern, by: 'claude' };
}
