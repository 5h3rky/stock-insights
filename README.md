# Stock Insights

Finds stocks gaining attention, then has eight agents review any stock or currency pair and vote BUY, SELL, HOLD or WAIT, with entry, stop loss and take profit levels.

**It cannot promise profit.** Test it on paper first and judge it by the "desk's own record" on the Money page.

## Run it

Needs Node 22.18 or newer.

```
npm install
npm run demo                # simulated data, no keys needed: http://localhost:3000
cp .env.example .env        # add your keys
npm start                   # real data
npm test
```

## Keys

| Key | What it adds | Without it |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude reads the news and argues each agent's case | Calculated votes and keyword news scoring |
| `TWELVE_DATA_API_KEY` | Candles for US stocks and forex | Yahoo's unofficial feed, which can break or lag |
| `FINNHUB_API_KEY` | Live US prices, company news, analyst ratings, earnings dates | Yahoo prices and news; no ratings or earnings warnings |
| `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | Reliable Reddit access | Public pages, which Reddit often blocks from servers |
| `ALPHA_VANTAGE_API_KEY` | Top movers for the daily scan | Yahoo trending list |
| `RESEND_API_KEY`, `ALERT_EMAIL_TO` | Email alerts | Alerts show in the app only |
| `APP_PASSWORD` | Protects the site | The server refuses to start on a public address |

Check each provider's current free limits and terms; several allow personal use only.

## Deploy

On Render: New > Blueprint, pick this repository, fill in the keys. `render.yaml` uses a paid plan because the free one sleeps, which would stop alerts. Any host that runs the `Dockerfile` with a disk mounted at `/data` works too.

## On your phone

Deploy first, so the site has an `https` address, then open it on the phone and sign in.

- iPhone (Safari): Share > Add to Home Screen
- Android (Chrome): menu > Add to Home screen, or Install app

You stay signed in for 30 days. It needs a connection: prices are never shown from an old saved copy.

## The agents

| Agent | Works from |
|---|---|
| Market analyst | News, Reddit posts, analyst ratings |
| Time Machine | 4,000 futures resampled from real past candles, with a check of how accurate past forecasts were |
| Entry timer | Trend, momentum, breakout, MACD and RSI on two timeframes; enter now, on a pullback or on a breakout |
| Exit planner | Stop from volatility (ATR) and swing levels; targets at 1x, 2x and 3.5x the risk |
| Risk manager | Earnings dates, volatility, liquidity, losses and open risk. Can block any trade |
| Price alert | Checks prices every minute and emails once when the entry zone is reached |
| Earnings analyst | The rules' past results, the desk's record, your ledger, and profit or loss for your lot size |
| Main brain | Weighs the votes and makes the call |

Rules that code enforces, whatever Claude says:

- Every price, probability and position size is calculated in code. Claude may shade a calculated score by 0.3 at most.
- BUY or SELL needs a majority of the seven votes and a strong enough weighted score. The main brain can keep that call or make it more cautious, never bolder.
- New trades are blocked within two days of earnings (except long term), after losing 3% in 24 hours, above 6% total open risk, on stale prices, when the simulated result is clearly negative, or when the same rules have not made money on that instrument over 30 or more past trades.
- Positions are capped by your risk setting, and by 25% of the account for stocks or 10x for forex.

## What real data showed

Checked on 25 December 2026 with AAPL, 1155.KL, EUR/USD, USD/JPY and BRK.B, average result per trade after estimated costs, in multiples of the amount risked:

| Style | Result | Reading |
|---|---|---|
| Day | -0.54 to +0.02 | Loses money on four of the five |
| Swing | -0.07 to +0.10 | About break-even: no proven edge |
| Long term | +0.04 to +0.58 | Only 11 to 16 trades each, in mostly rising markets |

So the chart rules alone are not a reason to trade. Whether the news reading adds anything is unknown until the desk has built up its own record.

## What it does not do

- It places no orders.
- The backtest covers the chart rules only. Claude's reading of news is not backtested, because a model may already know what happened next.
- "Live" prices are polled about every 15 seconds. That is too slow for scalping.
- Stock exchange holidays are listed in `server/calendar.ts` up to 2028.

## MCP

All market data comes through one MCP server (`server/mcp.ts`): candles, quotes, news, Reddit, ratings and search. The chart uses it, and you can use it from Claude too:

```
claude mcp add stock-insights -- npm --silent --prefix /path/to/stock-insights run mcp
```

## Research behind the defaults

- Trend and momentum: [Hurst, Ooi and Pedersen, a century of evidence on trend following](https://fairmodel.econ.yale.edu/ec439/hurst.pdf)
- Multi-agent desks: [TradingAgents](https://arxiv.org/abs/2412.20138)
- Why the limits above exist: [LLM trading advantages shrink sharply in longer, broader tests](https://arxiv.org/html/2505.07078v1)
