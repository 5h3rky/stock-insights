import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { z } from 'zod';
import { config } from './config.ts';
import { db, getSettings, kvGet, kvSet, now } from './db.ts';
import { market } from './mcp.ts';
import { INTERVALS, parseInstrument, toUsd } from './providers.ts';
import { analyse, type Analysis } from './agents.ts';
import { armFromAnalysis, emailReady, listAlerts, sendEmail } from './alerts.ts';
import { ledgerView, scorecard } from './ledger.ts';
import { skill } from './skill.ts';
import { discover } from './discover.ts';
import { aiReady, aiUsed } from './llm.ts';
import { startScheduler } from './scheduler.ts';
import type { Style } from './types.ts';

const root = join(import.meta.dirname, '..');
const local = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
if (!config.password && !local) { console.error('Refusing to start: set APP_PASSWORD before listening on a public address.'); process.exit(1); }

class Bad extends Error { status: number; constructor(m: string, status = 400) { super(m); this.status = status; } }
const hash = (s: string) => createHash('sha256').update(s).digest();
const sign = (exp: number) => createHmac('sha256', config.password).update(`session:${exp}`).digest('base64url');
const SESSION = 30 * 86400;
const authed = (q: IncomingMessage) => {
  if (!config.password) return true;
  const [exp, mac] = (/(?:^|; )session=([^;]+)/.exec(q.headers.cookie ?? '')?.[1] ?? '').split('.');
  if (exp && mac && Number(exp) > now() && timingSafeEqual(hash(mac), hash(sign(Number(exp))))) return true;
  const given = Buffer.from((q.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
  return timingSafeEqual(hash(given.slice(given.indexOf(':') + 1)), hash(config.password));
};
async function body<T>(q: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  // Requiring JSON makes browsers block cross-site form posts.
  if (!q.headers['content-type']?.startsWith('application/json')) throw new Bad('Send JSON', 415);
  let s = ''; for await (const c of q) { s += c; if (s.length > 20_000) throw new Bad('Too large', 413); }
  let raw: unknown; try { raw = JSON.parse(s); } catch { throw new Bad('Invalid JSON'); }
  const r = schema.safeParse(raw);
  if (!r.success) throw new Bad(r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}
const json = (r: ServerResponse, d: unknown, status = 200) => { r.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); r.end(JSON.stringify(d)); };

const style = z.enum(['day', 'swing', 'long']), pos = z.number().positive().finite();
const sym = z.string().min(1).max(20).transform((s, c) => { try { return parseInstrument(s).symbol; } catch (e) { c.addIssue({ code: 'custom', message: (e as Error).message }); return z.NEVER; } });
const Settings = z.object({ account: pos, riskPct: z.number().min(0.1).max(5), watchlist: z.array(sym).max(15), autoAlert: z.boolean(), aiDaily: z.boolean(), debate: z.boolean() });
const Trade = z.object({ symbol: sym, dir: z.union([z.literal(1), z.literal(-1)]), units: pos, entry: pos, stop: pos.nullable(), target: pos.nullable(), fees: z.number().min(0) });
const latest = (symbol: string, st: string) => { const r = db.prepare('SELECT body FROM analyses WHERE symbol = ? AND style = ? ORDER BY id DESC LIMIT 1').get(symbol, st) as { body: string } | undefined; return r ? JSON.parse(r.body) as Analysis : null; };
const running = new Set<string>();

type Handler = (q: IncomingMessage, r: ServerResponse, u: URL) => Promise<unknown>;
const need = (u: URL, k: string) => { const v = u.searchParams.get(k); if (!v) throw new Bad(`Missing ${k}`); return v; };
const routes: Record<string, Handler> = {
  'GET /api/status': async () => ({ simulated: config.synthetic, ai: aiReady(), aiUsed: aiUsed(), aiMax: config.maxAiPerDay, email: emailReady(), sources: { twelveData: !!config.twelveData, finnhub: !!config.finnhub, alphaVantage: !!config.alphaVantage, reddit: !!config.redditId }, settings: getSettings(), scorecard: scorecard(), skill: skill() }),
  'GET /api/search': async (_q, _r, u) => market.search(need(u, 'q').slice(0, 50)),
  'GET /api/news': async () => market.marketNews(),
  'GET /api/discovery': async () => ({ ...kvGet('discovery', { at: 0, scanned: 0, notes: [] as string[], picks: [] }), error: kvGet('discoveryError', null) }),
  'POST /api/discovery': async q => { await body(q, z.object({})); void discover().catch(e => console.error('Scan:', e.message)); return { started: true }; },
  'GET /api/candles': async (_q, _r, u) => { const i = need(u, 'interval'); if (!INTERVALS.includes(i)) throw new Bad('Unknown interval'); return market.candles(need(u, 'symbol'), i); },
  'GET /api/analysis': async (_q, _r, u) => latest(parseInstrument(need(u, 'symbol')).symbol, need(u, 'style')),
  'POST /api/analyse': async (q, r) => {
    const b = await body(q, z.object({ symbol: sym, style, ai: z.boolean() })), key = `${b.symbol}:${b.style}`;
    if (running.has(key)) throw new Bad('That analysis is already running', 409);
    running.add(key);
    r.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const send = (e: unknown) => { if (!r.destroyed) r.write(JSON.stringify(e) + '\n'); };
    const beat = setInterval(() => send({ type: 'beat' }), 15_000);
    try { send({ type: 'done', analysis: await analyse(b.symbol, b.style as Style, { ai: b.ai, emit: send }) }); }
    catch (e) { send({ type: 'error', message: (e as Error).message }); }
    finally { clearInterval(beat); running.delete(key); r.end(); }
  },
  'GET /api/stream': async (q, r, u) => {
    const s = parseInstrument(need(u, 'symbol')).symbol;
    r.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    let stop = false; q.on('close', () => { stop = true; });
    // Quotes are cached, so many open tabs cost the same as one.
    while (!stop) {
      try { r.write(`data: ${JSON.stringify(await market.quote(s))}\n\n`); } catch (e) { r.write(`event: problem\ndata: ${JSON.stringify((e as Error).message)}\n\n`); }
      await new Promise(f => setTimeout(f, config.synthetic ? 3000 : 15_000));
    }
  },
  'GET /api/alerts': async () => listAlerts(),
  'POST /api/alerts': async q => {
    const { analysisId } = await body(q, z.object({ analysisId: z.number().int() }));
    const row = db.prepare('SELECT body FROM analyses WHERE id = ?').get(analysisId) as { body: string } | undefined;
    if (!row) throw new Bad('Analysis not found', 404);
    const id = armFromAnalysis(JSON.parse(row.body));
    if (!id) throw new Bad('The desk does not lean strongly enough toward this trade to set an alert');
    return { id };
  },
  'DELETE /api/alerts': async (_q, _r, u) => { db.prepare("UPDATE alerts SET status = 'cancelled', note = 'Cancelled by you' WHERE id = ? AND status = 'armed'").run(Number(need(u, 'id'))); return {}; },
  'POST /api/test-email': async q => { await body(q, z.object({})); await sendEmail({ subject: 'Stock Insights test', text: 'Email alerts are working.', html: '<p>Email alerts are working.</p>' }); return { sent: true }; },
  'GET /api/ledger': async () => ledgerView(),
  'POST /api/trades': async q => {
    const t = await body(q, Trade), i = parseInstrument(t.symbol);
    for (const [k, s] of [['stop', -1], ['target', 1]] as const) if (t[k] !== null && t.dir * (t[k]! - t.entry) * s <= 0) throw new Bad(`The ${k} is on the wrong side of the entry price`);
    const ccy = i.kind === 'forex' ? i.symbol.slice(4) : (await market.candles(t.symbol, '1day')).currency;
    const r = db.prepare('INSERT INTO trades (symbol, kind, dir, units, entry, stop, target, rate, fees, opened) VALUES (?,?,?,?,?,?,?,?,?,?)').run(t.symbol, i.kind, t.dir, t.units, t.entry, t.stop, t.target, await toUsd(ccy), t.fees, now());
    return { id: Number(r.lastInsertRowid) };
  },
  'POST /api/trades/close': async q => {
    const t = await body(q, z.object({ id: z.number().int(), exit: pos }));
    const r = db.prepare('UPDATE trades SET exit = ?, closed = ? WHERE id = ? AND exit IS NULL').run(t.exit, now(), t.id);
    if (!r.changes) throw new Bad('That trade is not open', 404); return {};
  },
  'DELETE /api/trades': async (_q, _r, u) => { db.prepare('DELETE FROM trades WHERE id = ?').run(Number(need(u, 'id'))); return {}; },
  'PUT /api/settings': async q => { const s = await body(q, Settings); kvSet('settings', s); return s; },
};

/** Files a phone fetches without signing in, to draw the sign-in page and the home-screen icon. */
const PUBLIC = new Set(['/manifest.webmanifest', '/icon.svg', '/icon-180.png', '/icon-512.png', '/styles.css', '/vendor/instrument.woff2']);
let misses: number[] = [];
async function login(q: IncomingMessage, r: ServerResponse) {
  misses = misses.filter(t => now() - t < 600);
  let s = ''; for await (const c of q) { s += c; if (s.length > 2000) throw new Bad('Too large', 413); }
  if (misses.length >= 10) return loginPage(r, 'Too many wrong passwords. Try again in ten minutes.', 429);
  if (!timingSafeEqual(hash(new URLSearchParams(s).get('password') ?? ''), hash(config.password))) { misses.push(now()); return loginPage(r, 'That password is not right.', 401); }
  const exp = now() + SESSION, secure = q.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  r.writeHead(303, { location: '/', 'set-cookie': `session=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION}${secure}` }); r.end();
}
function loginPage(r: ServerResponse, problem = '', status = 401) {
  r.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  r.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Sign in | Stock Insights</title><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/icon-180.png"><link rel="manifest" href="/manifest.webmanifest"><link rel="stylesheet" href="/styles.css"><main style="max-width:24rem;padding-top:16vh"><form class="card stack" method="post" action="/login"><h1>Stock Insights</h1>${problem ? `<p class="down" role="alert">${problem}</p>` : ''}<label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label><button class="primary">Sign in</button></form></main></html>`);
}

const TYPES: Record<string, string> = { '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const VENDOR: Record<string, string> = {
  '/vendor/charts.mjs': 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.mjs',
  '/vendor/instrument.woff2': 'node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2',
};
export const server = createServer(async (q, r) => {
  const u = new URL(q.url ?? '/', 'http://x');
  r.setHeader('x-content-type-options', 'nosniff'); r.setHeader('referrer-policy', 'no-referrer');
  r.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    if (u.pathname === '/healthz') return json(r, { ok: true });
    if (q.method === 'POST' && u.pathname === '/login' && config.password) return await login(q, r);
    if (!PUBLIC.has(u.pathname) && !authed(q)) return u.pathname.startsWith('/api/') ? json(r, { error: 'Sign in again: reload the page.' }, 401) : loginPage(r);
    if (u.pathname.startsWith('/api/')) {
      if (q.headers['sec-fetch-site'] === 'cross-site') throw new Bad('Cross-site request blocked', 403);
      const h = routes[`${q.method} ${u.pathname}`]; if (!h) throw new Bad('Not found', 404);
      const d = await h(q, r, u); if (!r.headersSent) json(r, d ?? null); return;
    }
    const rel = VENDOR[u.pathname] ?? join('public', normalize(u.pathname === '/' ? '/index.html' : u.pathname));
    if (!VENDOR[u.pathname] && !rel.startsWith('public')) throw new Bad('Not found', 404);
    const file = await readFile(join(root, rel)).catch(() => { throw new Bad('Not found', 404); });
    r.writeHead(200, { 'content-type': TYPES[extname(rel)] ?? 'application/octet-stream', 'cache-control': VENDOR[u.pathname] ? 'max-age=86400' : 'no-cache' }); r.end(file);
  } catch (e) {
    if (r.headersSent) return r.end();
    // Data-source failures are expected and explained to the user; they are not server bugs.
    json(r, { error: (e as Error).message }, e instanceof Bad ? e.status : 502);
  }
});
server.listen(config.port, config.host, () => {
  console.log(`Stock Insights on http://${config.host}:${config.port}${config.synthetic ? ' (SIMULATED DATA)' : ''}`);
  startScheduler();
});
