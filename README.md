# Breadth-confirmed pump.fun paper bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ryukaa853/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ryukaa853/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness (10 SOL paper,
6-hour final window, ranked by net PnL). Paper money only; no real funds traded.

## Strategy

Measured on the kit's dev window with realistic 2-slot latency before settling the design:
broad momentum buying loses heavily, so the bot only trades four selective setups, each
requiring breadth (many distinct buyers in the last 150 slots, not one whale) plus
buy-pressure confirmation:

- **Sustained** — real reserve ≥ 3 SOL, ≥ 8 buyers, buy share ≥ 65%, 150-slot momentum
  −5%..+30%, within 12% of peak.
- **Survivor** — age > 750 slots, real reserve ≥ 8 SOL, ≥ 10 buyers, buy share ≥ 60%.
- **Early breadth** — age < 300 slots, real reserve 1.5–6 SOL, ≥ 7 buyers, buy share ≥ 70%,
  largest buy < 40% of buy volume.
- **Second leg** — dumped 25–50% off peak, but buy share ≥ 65% and 30-slot momentum > +3%.

Stake is the harness size cap (1% of real reserve), bounded to 0.012–0.045 SOL, one round
trip per coin. Exits trigger early because fills land 2 slots later: −8% stop, trailing
10% below peak once +10% was seen, 450-slot time stop, 1500-slot max hold, plus quiet-market
and reserve-drain exits. Gates relax late in the window only if the 20-coin minimum bar
(round trip ≥ 0.01 SOL on ≥ 20 coins, max drawdown ≤ 50%) is at risk.

Dev-window grade (24h sample, `grade-local --driver process`): net PnL −0.521 SOL over
188 coins, win rate 24%, max drawdown 5.7%, guardrails met. All kit baselines are also
negative on that window; the final window is a different 6 hours.

## Run

`node main.ts` (Node 22.18+; the grader runs it as `node /bot/main.ts`). The bot speaks
`agent-fun/replay/v2` over stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`.
No network, no clock, no randomness: two executions produce byte-identical action logs.

<sub>Entered on [make.fun](https://make.fun/?ref=8tc4hwe6&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
