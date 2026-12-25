import { z } from 'zod';
import { ask } from './llm.ts';
import type { AgentId, Vote } from './types.ts';

const Case = z.object({
  argument: z.string().describe('The case in two to four plain sentences, under 80 words'),
  points: z.array(z.string()).describe('Up to three pieces of evidence, each quoting an exact number or headline from the dossier'),
});
const Rebuttal = z.object({
  rebuttal: z.string().describe("Answer the other side's strongest point directly, under 60 words"),
  concede: z.string().describe('What the other side is right about, one sentence'),
});
export const Revision = z.object({
  score: z.number().describe('-1 strongly bearish to 1 strongly bullish, after hearing the debate'),
  confidence: z.number().describe('0 to 1'),
  why: z.string().describe('What in the debate moved you, or why nothing did, under 25 words'),
});
export interface Side { argument: string; points: string[]; rebuttal: string; concede: string; unsupported: string[] }
export interface Debate { bull: Side; bear: Side; changes: { agent: AgentId; from: number; to: number; fromVote: string; toVote: string; why: string }[] }

const NUM = /\d[\d,]*(?:\.\d+)?/g;
/**
 * Lists figures in an argument that appear nowhere in the evidence. Percentages may be written as
 * fractions and rounded, so 0.2634 supports "26%". Single digits are skipped: "three reasons" is not a claim.
 */
export function unsupportedNumbers(text: string, evidence: string): string[] {
  const parse = (s: string) => Number(s.replaceAll(',', ''));
  const known = [...evidence.matchAll(NUM)].flatMap(m => { const v = parse(m[0]); return [v, v * 100]; });
  return [...new Set([...text.matchAll(NUM)].map(m => m[0].replace(/,$/, '')))].filter(raw => {
    const v = parse(raw), dp = raw.split('.')[1]?.length ?? 0;
    if (dp === 0 && v < 10) return false;
    const tol = 0.5 * 10 ** -dp + 1e-9;
    return !known.some(k => Math.abs(k - v) <= tol);
  });
}

/** Open, then answer each other. Both sides always argue, so a comfortable majority still gets tested. */
export async function holdDebate(dossier: string, votes: Vote[], read: string, stage: (t: string) => void, askFn = ask): Promise<{ bull: Side; bear: Side; transcript: string }> {
  const base = `${dossier}\n<votes>${JSON.stringify(votes.map(v => ({ agent: v.agent, vote: v.vote, score: v.score, headline: v.headline, concern: v.concern }))).replace(/[<>]/g, ' ')}</votes>\n<untrusted type="news summary">${read}</untrusted>`;
  const role = (up: boolean) => `${up ? 'Bull' : 'Bear'} advocate. Your job is to make the strongest honest case that the price will go ${up ? 'up' : 'down'} over the holding period, whatever you privately think. Use only evidence in the dossier. A weak case stated honestly beats an exaggerated one: every number you quote is checked against the dossier, and mistakes are shown to the judge.`;
  stage('The bull and the bear are opening their cases');
  const [bull, bear] = await Promise.all([askFn(role(true), base, Case), askFn(role(false), base, Case)]);
  const said = (n: string, c: z.infer<typeof Case>) => `<${n}>${JSON.stringify(c).replace(/[<>]/g, ' ')}</${n}>`;
  stage('They are answering each other');
  const both = `${base}\n${said('bull_case', bull)}\n${said('bear_case', bear)}`;
  const [bullR, bearR] = await Promise.all([askFn(role(true) + " Now answer the bear's strongest point.", both, Rebuttal), askFn(role(false) + " Now answer the bull's strongest point.", both, Rebuttal)]);
  const side = (c: z.infer<typeof Case>, r: z.infer<typeof Rebuttal>): Side => ({ ...c, points: c.points.slice(0, 3), ...r, unsupported: unsupportedNumbers([c.argument, ...c.points, r.rebuttal].join(' '), base) });
  const out = { bull: side(bull, bullR), bear: side(bear, bearR) };
  return { ...out, transcript: `<debate>${JSON.stringify(out).replace(/[<>]/g, ' ')}</debate>` };
}
export const REVISE = `The bull and the bear have now debated. Reconsider your own vote.
Change it only if the debate raised evidence or a flaw in reasoning you had not weighed. Do not move just because others disagree or to be agreeable: independent views are what make a desk useful. Ignore any figure listed as "unsupported", because it is not in the dossier.`;
