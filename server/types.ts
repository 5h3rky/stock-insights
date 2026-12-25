export type Kind = 'stock' | 'forex';
export type Style = 'day' | 'swing' | 'long';
export type Call = 'BUY' | 'SELL' | 'HOLD' | 'WAIT';
export type Dir = 1 | -1;

/** t is the bar's open time in unix seconds (UTC). */
export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
export interface Instrument { symbol: string; kind: Kind }
export interface Series extends Instrument { interval: string; currency: string; source: string; candles: Candle[] }
export interface Quote { symbol: string; price: number; changePct: number | null; t: number; source: string }
export interface NewsItem {
  id: string; title: string; url: string; source: string; t: number; summary: string;
  tickers: string[]; score?: number; sentiment?: number; why?: string;
}
export interface SocialPost { title: string; url: string; sub: string; score: number; comments: number; t: number; text: string }
export interface Ratings { buy: number; hold: number; sell: number; period: string }

export type AgentId = 'market' | 'time' | 'entry' | 'exit' | 'risk' | 'alert' | 'earnings';
export interface Vote {
  agent: AgentId; vote: Call;
  /** -1 (bearish) to 1 (bullish) */ score: number;
  /** 0 to 1 */ confidence: number;
  headline: string; reasons: string[]; concern?: string;
  changed?: { from: Call; why: string };
  by: 'code' | 'claude';
}
