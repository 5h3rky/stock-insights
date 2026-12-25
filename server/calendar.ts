import type { Candle, Kind } from './types.ts';

// NYSE full-day closures. Extend this list each year.
const HOLIDAYS = new Set(['2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25']);
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });

export function newYork(ms = Date.now()) {
  const p = Object.fromEntries(fmt.formatToParts(ms).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: p.weekday! };
}
export function isTradingDay(ms = Date.now()) {
  const n = newYork(ms); return n.weekday !== 'Sat' && n.weekday !== 'Sun' && !HOLIDAYS.has(n.date);
}
/** US stock hours, or the Sunday 5pm to Friday 5pm New York forex week. */
export function isOpen(kind: Kind, ms = Date.now()) {
  const n = newYork(ms);
  if (kind === 'stock') return isTradingDay(ms) && n.minutes >= 570 && n.minutes < 960;
  if (n.weekday === 'Sat') return false;
  return n.weekday === 'Sun' ? n.minutes >= 1020 : n.weekday === 'Fri' ? n.minutes < 1020 : true;
}
/** Drops the bar still being formed, so signals never flicker on an unfinished candle. */
export function closedBars(c: Candle[], seconds: number, kind: Kind, us: boolean, ms = Date.now()): Candle[] {
  const last = c.at(-1);
  if (!last) return c;
  let open = (last.t + seconds) * 1000 > ms;
  if (open && kind === 'stock' && us && seconds === 86400) {
    // Daily bars may be stamped at midnight UTC or at the 9:30 open; either way the UTC date is the session date.
    const n = newYork(ms); open = new Date(last.t * 1000).toISOString().slice(0, 10) === n.date && n.minutes < 965;
  }
  return open ? c.slice(0, -1) : c;
}
