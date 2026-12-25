import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import * as p from './providers.ts';
import type { NewsItem, Quote, Ratings, Series, SocialPost } from './types.ts';

/** The one place market data enters the app. The chart, the agents and any outside MCP client all use these tools. */
export function createMcpServer() {
  const s = new McpServer({ name: 'stock-insights-market', version: '0.1.0' });
  const symbol = z.string().max(20).describe('Stock ticker (AAPL, 1155.KL) or currency pair (EUR/USD)');
  const tool = (name: string, description: string, inputSchema: Record<string, z.ZodType>, fn: (a: any) => Promise<unknown>) =>
    s.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: true } }, async (a: any) => {
      try { const data = (await fn(a)) ?? null; return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] }; }
      catch (e) { return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] }; }
    });
  tool('get_candles', 'Price candles, oldest first. The last one may still be forming.', { symbol, interval: z.enum(p.INTERVALS as [string, ...string[]]) }, async a => p.getCandles(p.parseInstrument(a.symbol), a.interval));
  tool('get_quote', 'Latest price and the change on the day.', { symbol }, async a => p.getQuote(p.parseInstrument(a.symbol)));
  tool('get_news', 'Recent headlines for one instrument, newest first.', { symbol }, async a => p.getNews(p.parseInstrument(a.symbol)));
  tool('get_market_news', 'Recent headlines for the whole market.', {}, () => p.getMarketNews());
  tool('get_reddit_posts', "This week's top Reddit posts about one instrument.", { symbol }, async a => p.getSocial(p.parseInstrument(a.symbol)));
  tool('get_analyst_ratings', 'How many professional analysts rate the stock buy, hold or sell.', { symbol }, async a => p.getRatings(p.parseInstrument(a.symbol)));
  tool('search_symbols', 'Find a ticker by company name.', { query: z.string().min(1).max(50) }, a => p.searchSymbols(a.query));
  return s;
}

let client: Promise<Client> | undefined;
async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(b);
  const c = new Client({ name: 'stock-insights-app', version: '0.1.0' });
  await c.connect(a);
  return c;
}
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await (await (client ??= connect())).callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0]?.text ?? '';
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}
export const market = {
  candles: (symbol: string, interval: string) => call<Series>('get_candles', { symbol, interval }),
  quote: (symbol: string) => call<Quote>('get_quote', { symbol }),
  news: (symbol: string) => call<NewsItem[]>('get_news', { symbol }),
  marketNews: () => call<NewsItem[]>('get_market_news'),
  reddit: (symbol: string) => call<SocialPost[]>('get_reddit_posts', { symbol }),
  ratings: (symbol: string) => call<Ratings | null>('get_analyst_ratings', { symbol }),
  search: (query: string) => call<p.Hit[]>('search_symbols', { query }),
};
