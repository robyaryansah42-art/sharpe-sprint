# Sharpe Sprint — Clean Paper Bot

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/robyaryansah42-art/sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/robyaryansah42-art/sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for make.fun's [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty. One strategy program, `main.ts` on Node 22, trading a 6-hour pump.fun replay. Ranked by hourly Sharpe ratio — steady, controlled gains beat one lucky moonshot.

## Strategy

Two rules, both scalping with tight exits (take profit +40%, stop loss −8%, a −10% trailing stop once +15% up, or a time stop). Stakes are at most 0.05 SOL, at most 5 positions open at once, so at most ~2.5% of equity is ever at risk.

1. **Pullback (volume leg, capped at 20 entries).** A young coin that already spiked and pulled back at least 15% from its 2-minute high, with fresh buy flow returning in the last 30 seconds. Buys the retrace, not the spike. Its job is clearing the 20-mint guardrail.
2. **Grinder (quality leg).** A mature coin (5–30 minutes old, 5–40 SOL of real reserves) grinding up slowly: positive net inflow over 5 minutes, several distinct buyers, price up 2–25% over 5 minutes, no vertical spike. One shot per mint. This is where the rare +40% winners come from.

Why this shape: on the dev window, buying a launch spike loses to latency (the fill lands ~10% above the trigger price), and chasing momentum loses ~94%. The pullback + grinder blend was the best of every family tested in a latency-aware backtest (fills modelled 2 slots after the decision): on the dev window it scored **Sharpe −0.26, net PnL −0.11 SOL, max drawdown 1.25%, 64 round trips over 62 distinct mints, 28% win rate** — versus −0.58 / −9.4 SOL for the kit's momentum pilot.

The bot is fully deterministic (no clock, no environment, no randomness) and self-contained: `main.ts` plus the vendored SDK shim in `vendor/` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`, as its header instructs).

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
