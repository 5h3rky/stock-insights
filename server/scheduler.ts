import { analyse } from './agents.ts';
import { checkAlerts } from './alerts.ts';
import { isTradingDay, newYork } from './calendar.ts';
import { db, getSettings, kvGet, kvSet, now } from './db.ts';
import { discover } from './discover.ts';
import { judgeVotes } from './skill.ts';
import { market } from './mcp.ts';
import type { Candle, Dir, Style } from './types.ts';

export function outcome(bars: Candle[], a: { dir: Dir; entry: number; stop: number; target: number; expires: number }, at = now()): { outcome: string; r: number } | null {
  const risk = Math.abs(a.entry - a.stop);
  for (const b of bars) {
    if (b.t > a.expires) break;
    if (a.dir > 0 ? b.l <= a.stop : b.h >= a.stop) return { outcome: 'stop', r: -1 };
    if (a.dir > 0 ? b.h >= a.target : b.l <= a.target) return { outcome: 'target', r: Math.abs(a.target - a.entry) / risk };
  }
  const last = bars.filter(b => b.t <= a.expires).at(-1);
  return at > a.expires && last ? { outcome: 'timeout', r: a.dir * (last.c - a.entry) / risk } : null;
}
export async function scoreCalls() {
  type Row = { id: number; symbol: string; style: Style; at: number; dir: Dir; entry: number; stop: number; target: number; expires: number };
  for (const a of db.prepare("SELECT * FROM analyses WHERE outcome = 'pending'").all() as unknown as Row[]) try {
    // Finer candles than the analysis used, starting after the call, so nothing before it can count.
    const s = await market.candles(a.symbol, a.style === 'day' ? '15min' : '1h');
    const o = outcome(s.candles.filter(b => b.t >= a.at), a);
    if (o) db.prepare('UPDATE analyses SET outcome = ?, r = ? WHERE id = ?').run(o.outcome, o.r, a.id);
  } catch (e) { console.error(`Scoring ${a.symbol}:`, (e as Error).message); }
}
async function watchlist() {
  const s = getSettings();
  for (const sym of s.watchlist) await analyse(sym, 'swing', { ai: s.aiDaily }).catch(e => console.error(`Watchlist ${sym}:`, e.message));
}
export function startScheduler() {
  let busy = false;
  const tick = async () => {
    void checkAlerts();
    if (busy) return; busy = true;
    try {
      const ny = newYork();
      if (!isTradingDay()) return;
      if (ny.minutes >= 510 && kvGet('ranMorning', '') !== ny.date) { kvSet('ranMorning', ny.date); await discover(); await watchlist(); }
      if (ny.minutes >= 980 && kvGet('ranClose', '') !== ny.date) { kvSet('ranClose', ny.date); await scoreCalls(); await judgeVotes(); await discover(); }
    } catch (e) { console.error('Scheduled job:', e); } finally { busy = false; }
  };
  setInterval(tick, 60_000); void tick();
  if (!kvGet('discovery', null)) void discover().catch(e => console.error('First scan:', e.message));
}
