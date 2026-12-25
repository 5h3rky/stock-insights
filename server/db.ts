import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.ts';

if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS analyses (
  id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, style TEXT NOT NULL, call TEXT NOT NULL, at INTEGER NOT NULL,
  dir INTEGER, entry REAL, stop REAL, target REAL, expires INTEGER, outcome TEXT, r REAL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS analyses_symbol ON analyses(symbol, style, at);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY, analysis_id INTEGER, symbol TEXT NOT NULL, dir INTEGER NOT NULL, type TEXT NOT NULL,
  lo REAL NOT NULL, hi REAL NOT NULL, entry REAL NOT NULL, stop REAL NOT NULL, targets TEXT NOT NULL, reasons TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'armed', note TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL, fired INTEGER);
CREATE TABLE IF NOT EXISTS agent_votes (
  analysis_id INTEGER NOT NULL, symbol TEXT NOT NULL, style TEXT NOT NULL, day INTEGER NOT NULL, agent TEXT NOT NULL,
  score REAL NOT NULL, code_score REAL NOT NULL, ai INTEGER NOT NULL, price REAL NOT NULL, vol REAL NOT NULL, due INTEGER NOT NULL, z REAL);
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, kind TEXT NOT NULL, dir INTEGER NOT NULL, units REAL NOT NULL,
  entry REAL NOT NULL, stop REAL, target REAL, rate REAL NOT NULL, fees REAL NOT NULL DEFAULT 0, opened INTEGER NOT NULL, exit REAL, closed INTEGER);
`);
export const now = () => Math.floor(Date.now() / 1000);
export function kvGet<T>(k: string, fallback: T): T {
  const r = db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined;
  return r ? JSON.parse(r.v) : fallback;
}
export const kvSet = (k: string, v: unknown) => { db.prepare('INSERT INTO kv VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v)); };

export interface Settings { account: number; riskPct: number; watchlist: string[]; autoAlert: boolean; aiDaily: boolean; debate: boolean }
export const getSettings = (): Settings => ({ account: 10_000, riskPct: 1, watchlist: ['AAPL', 'NVDA', 'EUR/USD'], autoAlert: true, aiDaily: false, debate: true, ...kvGet<Partial<Settings>>('settings', {}) });
