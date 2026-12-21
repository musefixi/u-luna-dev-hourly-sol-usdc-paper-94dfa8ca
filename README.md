# Arus Senja — hourly SOL/USDC paper-trading bot

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/musefixi/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/musefixi/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic trend-rotation bot for the `solana-bars-1h` hourly replay
(SOL, WETH, JITOSOL, RAY, WIF, POPCAT, FARTCOIN against USDC). It starts with
equal slices of every priced asset so no early drift is missed, then rotates
every twelve hours into the four strongest volatility-filtered trends
(6h/12h/24h momentum blend minus a volatility penalty, weights capped at
24%). Total exposure scales with market breadth — a broad downtrend parks
most capital in cash — and hourly stops exit positions down 6% from cost or
7% from their peak while held. Buys shrink when pool price impact would eat
the edge, and small target drift is ignored to save fees. No network, no
randomness: identical bars always produce identical orders.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
via the vendored SDK in `vendor/makefun-bars.ts` (byte-identical copy of the
competition kit's SDK). Requires Node 22.18 or later.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ad7vmw7e&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
