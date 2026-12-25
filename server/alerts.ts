import { config } from './config.ts';
import { db, now } from './db.ts';
import { isOpen } from './calendar.ts';
import { isForeign, parseInstrument } from './providers.ts';
import { market } from './mcp.ts';
import { px, type Analysis } from './agents.ts';
import type { Dir } from './types.ts';

export interface AlertRow {
  id: number; analysis_id: number; symbol: string; dir: Dir; type: 'now' | 'pullback' | 'breakout'; lo: number; hi: number; entry: number; stop: number;
  targets: string; reasons: string; status: 'armed' | 'sending' | 'sent' | 'cancelled' | 'missed' | 'expired'; note: string | null; created: number; expires: number; fired: number | null;
}
export const emailReady = () => !!(config.resend && config.alertTo);
export const listAlerts = () => (db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 50').all() as unknown as AlertRow[]).map(a => ({ ...a, targets: JSON.parse(a.targets), reasons: JSON.parse(a.reasons) }));

/** Only worth watching when the desk leans the plan's way and nothing blocks the trade. */
export const canArm = (a: Analysis) => !a.vetoes.length && a.score * a.plan.dir >= 0.2;
export function armFromAnalysis(a: Analysis): number | null {
  if (!canArm(a)) return null;
  const p = a.plan;
  db.prepare("UPDATE alerts SET status = 'cancelled', note = 'Replaced by a newer analysis' WHERE symbol = ? AND status = 'armed'").run(a.instrument.symbol);
  const reasons = [a.brain.summary, ...a.brain.for, `Risk: ${a.brain.against[0] ?? a.flags[0] ?? 'every trade can lose'}`];
  const days = { day: 1, swing: 10, long: 45 }[a.style];
  return Number(db.prepare('INSERT INTO alerts (analysis_id, symbol, dir, type, lo, hi, entry, stop, targets, reasons, created, expires) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(a.id, a.instrument.symbol, p.dir, p.type, p.zone[0], p.zone[1], p.entry, p.stop, JSON.stringify(p.targets), JSON.stringify(reasons), now(), now() + days * 86400).lastInsertRowid);
}

export function check(a: Pick<AlertRow, 'dir' | 'type' | 'lo' | 'hi' | 'entry' | 'stop'>, price: number): 'wait' | 'fire' | 'cancelled' | 'missed' {
  const risk = Math.abs(a.entry - a.stop);
  if (a.dir * (price - a.stop) <= 0) return 'cancelled';
  const past = a.dir * (price - a.entry);
  if (a.type === 'breakout') return past < 0 ? 'wait' : past > 0.5 * risk ? 'missed' : 'fire';
  // Pullback or live entry: fire once price is inside the zone, or better.
  return a.dir > 0 ? (price <= a.hi ? 'fire' : 'wait') : (price >= a.lo ? 'fire' : 'wait');
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export function emailFor(a: AlertRow, price: number) {
  const t = JSON.parse(a.targets) as Analysis['plan']['targets'], why = JSON.parse(a.reasons) as string[], side = a.dir > 0 ? 'Buy' : 'Sell';
  const rows: [string, string][] = [['Price now', px(price)], ['Entry zone', `${px(a.lo)} to ${px(a.hi)}`], ['Stop loss (SL)', px(a.stop)], ...t.map((x, k): [string, string] => [`Take profit ${k + 1} (TP${k + 1})`, `${px(x.price)}: ${x.note}`])];
  const foot = 'Automated analysis, not financial advice. Check the live price with your broker: it may have moved since this was sent.';
  return {
    subject: `${side} zone reached: ${a.symbol} at ${px(price)}`,
    text: [...rows.map(r => r.join(': ')), '', 'Why:', ...why.map(w => `- ${w}`), '', foot].join('\n'),
    html: `<div style="font:16px/1.5 system-ui,sans-serif;max-width:560px"><h1 style="font-size:22px">${side} zone reached: ${esc(a.symbol)}</h1><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#666">${k}</td><td><b>${esc(v)}</b></td></tr>`).join('')}</table><h2 style="font-size:17px">Why this entry</h2><ul>${why.map(w => `<li>${esc(w)}</li>`).join('')}</ul><p style="color:#666;font-size:13px">${foot}</p></div>`,
  };
}
export async function sendEmail(m: { subject: string; text: string; html: string }, key?: string) {
  if (!emailReady()) throw new Error('Email is not set up: add RESEND_API_KEY and ALERT_EMAIL_TO');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${config.resend}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify({ from: config.alertFrom, to: [config.alertTo], ...m }),
  });
  if (!r.ok) throw new Error(`The email service answered ${r.status}`);
}

let running = false;
export async function checkAlerts(quote = (s: string) => market.quote(s), send = sendEmail) {
  if (running) return; running = true;
  const set = (id: number, status: AlertRow['status'], note: string | null = null) => db.prepare('UPDATE alerts SET status = ?, note = ?, fired = ? WHERE id = ?').run(status, note, status === 'sent' ? now() : null, id);
  try {
    db.prepare("UPDATE alerts SET status = 'expired' WHERE status = 'armed' AND expires < ?").run(now());
    for (const a of db.prepare("SELECT * FROM alerts WHERE status = 'armed'").all() as unknown as AlertRow[]) {
      if (!isForeign(a.symbol) && !config.synthetic && !isOpen(parseInstrument(a.symbol).kind)) continue;
      try {
        const q = await quote(a.symbol);
        if (now() - q.t > 3600) continue; // an old quote says nothing about where price is now
        const v = check(a, q.price);
        if (v === 'cancelled') set(a.id, 'cancelled', 'Price reached the stop level before the entry');
        else if (v === 'missed') set(a.id, 'missed', 'Price jumped past the entry');
        else if (v === 'fire') {
          await send(emailFor(a, q.price), `alert-${a.id}`); // on failure it stays armed and retries next minute
          set(a.id, 'sent', `Sent at ${px(q.price)}`);
        }
      } catch (e) { db.prepare('UPDATE alerts SET note = ? WHERE id = ?').run((e as Error).message.slice(0, 200), a.id); }
    }
  } finally { running = false; }
}
