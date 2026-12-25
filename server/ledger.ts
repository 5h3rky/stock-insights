import { db, now, getSettings } from './db.ts';
import { market } from './mcp.ts';
import type { Dir, Kind } from './types.ts';

export interface TradeRow { id: number; symbol: string; kind: Kind; dir: Dir; units: number; entry: number; stop: number | null; target: number | null; rate: number; fees: number; opened: number; exit: number | null; closed: number | null }
export const pnl = (t: Pick<TradeRow, 'dir' | 'units' | 'entry' | 'rate' | 'fees'>, price: number) => t.dir * (price - t.entry) * t.units * t.rate - t.fees;
export const allTrades = () => db.prepare('SELECT * FROM trades ORDER BY opened').all() as unknown as TradeRow[];

export function summarise(rows: TradeRow[]) {
  const closed = rows.filter(t => t.exit !== null).sort((a, b) => a.closed! - b.closed!), open = rows.filter(t => t.exit === null);
  const res = closed.map(t => pnl(t, t.exit!)), wins = res.filter(x => x > 0), losses = res.filter(x => x <= 0);
  const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
  let eq = 0;
  const day = now() - 86400;
  return {
    closed: closed.length, invested: sum(rows.map(t => t.entry * t.units * t.rate)), earned: sum(wins), lost: sum(losses), net: sum(res),
    winRate: closed.length ? wins.length / closed.length : null, average: closed.length ? sum(res) / closed.length : null,
    curve: closed.map((t, i) => ({ t: t.closed!, v: (eq += res[i]!) })),
    today: sum(closed.map((t, i) => t.closed! >= day ? res[i]! : 0)),
    /** Money lost if every open trade hits its stop. A trade with no stop counts in full. */
    openRisk: sum(open.map(t => t.stop === null ? t.entry * t.units * t.rate : Math.max(0, -pnl(t, t.stop)))),
  };
}
export async function ledgerView() {
  const rows = allTrades();
  const open = await Promise.all(rows.filter(t => t.exit === null).map(async t => {
    const price = await market.quote(t.symbol).then(q => q.price, () => null);
    return { ...t, price, pnl: price === null ? null : pnl(t, price) };
  }));
  return { ...summarise(rows), account: getSettings().account, open, history: rows.filter(t => t.exit !== null).map(t => ({ ...t, pnl: pnl(t, t.exit!) })).reverse() };
}

/** Scores past BUY/SELL calls against what the price then did: the only honest measure of the whole desk. */
export function scorecard() {
  const rows = db.prepare("SELECT outcome, r FROM analyses WHERE outcome IN ('target','stop','timeout')").all() as { outcome: string; r: number }[];
  const pending = (db.prepare("SELECT count(*) n FROM analyses WHERE outcome = 'pending'").get() as { n: number }).n;
  return { scored: rows.length, pending, wins: rows.filter(r => r.r > 0).length, averageR: rows.length ? rows.reduce((s, r) => s + r.r, 0) / rows.length : null };
}
