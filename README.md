# Drift Rider + Dip Scalper — BTC scalp race bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Boyoke-Encok/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Boyoke-Encok/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A trading bot for the make.fun BTC scalp race: it trades Coinbase Wrapped BTC
(cbBTC) against USDC on 1-minute bars, starting from 1,000 USDC of paper money,
long only, one bar of fill latency.

## Strategy

Two sleeves inside one long-only position:

- **Core (75% of equity):** bought once on the first tradable bar, in three
  equal tranches on the same bar (the replay prices split fills exactly as
  one whole fill), and held to the end. One-minute moves are tiny (std ~5.7 bps) next to a ~15–43 bps
  round-trip cost, so the bot does not pay to dodge every wiggle — it rides
  the multi-hour drift instead (the dev window rose +103 bps, mostly in one
  3-hour rally).
- **Overlay (up to $300 in $100 dip buys):** buys sharp short drops (5-minute
  return under −10 bps, or 10-minute under −15 bps) and 30-minute range lows
  (close within 2 bps of the 30-minute low while the range is at least 12 bps
  wide), then sells the bounce in stages — half at +15 bps, the rest at
  +20 bps, a trailing give-back exit, a −20 bps stop, or after 40 bars.
  Small size keeps the pool-impact leg of the round-trip cost near ~2 bps,
  and the steady drip of overlay round trips carries the trade count.
  Nothing is copied from the baselines: no EMA cross, no RSI/Bollinger, no
  momentum rebalance.

All decisions are pure functions of the bars and fills the harness sent
(exact BigInt math on raw integer prices), so two runs on the same data
produce identical orders.

## Run it

Grade locally against the dev window (Docker is not needed):

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot is `main.ts` (Node 22, erasable TypeScript, standard library only).
`vendor/makefun-bars.ts` is a byte-for-byte copy of the kit's protocol shim.
