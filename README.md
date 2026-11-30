# Solana Sprint Bot — $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

[![Bounty](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=bounty)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/AuruumAshcroft/solana-sprint-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=bounty)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/AuruumAshcroft/solana-sprint-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=bounty)

A paper-trading bot for the [make.fun](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty
(harness `pumpfun-replay/v2`). It trades 10 SOL of paper money on a 6-hour replay of
Solana pump.fun bonding-curve data; places go by net PnL in SOL, best first, and a prize
needs a net PnL above holding cash (above 0 after every fee).

## Strategy — "surge rider"

Buy the launch, not the move. A coin is bought in its first three slots, at the create
price, before anyone else has touched it — and only when no non-creator wallet has bought
yet (the first trade is the creator's own buy) and the creator has not sold.

Why this, and not the obvious momentum rules? They were all measured on the dev window
(24 h frozen sample, 1,222 coins) and they all lose:

- **Chasing a breakout** (buy the first 1.3x of the create price): −2.96 SOL. By the time
  the price is 1.3x, the easy money is gone and the dump is near.
- **Waiting for crowd confirmation** (6+ distinct buyers, several SOL of net inflow):
  −1.02 SOL. By then the median coin is already 1.6x its create price, and from there it
  drops 8% before ever reaching +30% six times out of ten.
- **Buying the dip** after a −30% fall: the dips keep dipping (median further run-up
  within 300 slots is under +2%).

The only moment the price has not moved yet is the launch itself, so the bot buys there
— small, fast, and picky about which launches:

- **Entry:** within 3 slots of the `CreateEvent`, first trade a buy, no non-creator buyer
  has traded yet, real SOL already ≥ 0.1, creator has not sold. One entry per coin.
- **Sizing:** 0.1 SOL first buy, pyramided in 0.1 SOL steps only while the price keeps
  stepping up (+4% from the last buy), up to 0.3 SOL per coin and 5 open positions.
  Every buy is capped at the harness's 1%-of-real-reserve size cap.
- **Exits:** the whole position sells on the first of take-profit +10%, stop-loss −16%,
  a stale tape (no trades for 100 slots), or a 10-slot time limit. A creator sell while
  holding exits immediately.
- **Guardrails:** tiny 0.01 SOL probe round-trips keep the run above the 20-coin /
  round-trip minimum if launches go quiet.

Dev-window result (`grade-local --driver process`): **net −0.05 SOL** on 10 SOL of paper
capital (347 fills, 122 coins, 164 round trips, max drawdown 0.9%) — essentially
breakeven, against −9.49 SOL for the house momentum baseline and −0.49 SOL for the house
sniper baseline on the same window. The final window is fresh data collected after the
deadline, so the bot is deliberately simple and un-tuned to any particular coin.

Everything is deterministic: no clock, no environment reads, no `Math.random` — the two
graded executions produce byte-identical action logs.

## Layout

- `main.ts` — the entrypoint, run by the grader as `node main.ts` (Node 22.18+).
- `strategy.ts` — the strategy (entry, sizing, exits, guardrail pacing).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, copied verbatim
  from the competition kit (`sdk/ts/makefun-bot.ts`).

## License

MIT — see [LICENSE](LICENSE).
