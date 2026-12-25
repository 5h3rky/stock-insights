const e = process.env;
const num = (k: string, d: number) => { const n = Number(e[k]); return e[k] && Number.isFinite(n) ? n : d; };
export const config = {
  port: num('PORT', 3000),
  host: e.HOST || '127.0.0.1',
  password: e.APP_PASSWORD || '',
  dbPath: e.DB_PATH || 'data/stock-insights.db',
  synthetic: e.DATA_MODE === 'synthetic',
  twelveData: e.TWELVE_DATA_API_KEY || '',
  finnhub: e.FINNHUB_API_KEY || '',
  alphaVantage: e.ALPHA_VANTAGE_API_KEY || '',
  redditId: e.REDDIT_CLIENT_ID || '',
  redditSecret: e.REDDIT_CLIENT_SECRET || '',
  anthropic: !!e.ANTHROPIC_API_KEY && e.DATA_MODE !== 'synthetic',
  model: e.CLAUDE_MODEL || 'claude-opus-5-6',
  maxAiPerDay: num('MAX_AI_ANALYSES_PER_DAY', 20),
  resend: e.RESEND_API_KEY || '',
  alertTo: e.ALERT_EMAIL_TO || '',
  alertFrom: e.ALERT_EMAIL_FROM || 'Stock Insights <onboarding@resend.dev>',
};
