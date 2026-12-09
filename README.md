# Pump.fun 6H Paper Sprint — Scalp + Completer-Runner

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/calebakinjomo/pump-fun-6h-paper-sprint-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/calebakinjomo/pump-fun-6h-paper-sprint-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) bounty on make.fun (`pumpfun-replay/v2`, 10 SOL paper capital, ranked by Net PnL).

## Strategy

Two facts from the frozen dev window drive the design:

1. **28 of 35 completing coins migrate in their creation slot** and can never be bought — a buy decided on the create batch fills after the curve already completed. The money is in the few *late* completers (7 in 24h), which run ~14.7x from create price over 350–2200 slots.
2. **Everything else mean-reverts.** Buying a pumped coin and holding it loses ~5% per round trip after the 2-slot latency and ~1.25% + fixed fees.

So the bot does two things at once, per coin:

- **Entry (selective):** age ≤ 100 slots, real SOL reserve ≥ 10 SOL, price ≥ 2x the create price. Only ~216 coins in 24h qualify — but all 7 late completers are among them.
- **Scalp:** sell half the position at +3% (banks a small win and de-risks), or sell everything at −10%.
- **Runner:** the remaining half rides with a breakeven stop (out if it ever falls back to cost), a 40% trailing stop armed at +100%, a 5000-slot hold limit, and a stagnation exit (out after 1500 slots if under +20%). Pyramid adds fire only on proven strength — real reserve ≥ 35/50/65 SOL with price +30%/+25%/+25% from the last add, sizes 0.15/0.25/0.35 SOL, total invested per coin capped at 0.80 SOL. Junk pumps rarely reach those reserves, so adds go almost entirely into real runners.
- **Initial stake 0.04 SOL:** big enough that a completer's runner half pays, small enough that the ~200 losing coins cost little.

## Local grading (dev window, kit replay grader)

- Net PnL: **+0.259 SOL** (return +2.6%, 90% interval −0.55 … +1.67 SOL)
- Fills: 529 over 215 coins (215 round trips ≥ 0.01 SOL), win rate 42.8%
- Max drawdown: 4.4% (guardrail ≤ 50% — met)
- Fees: 0.252 SOL curve + 0.056 SOL tx
- Determinism: two executions reproduce byte for byte

## Layout

- `main.ts` — the bot (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored byte for byte

No randomness, no wall-clock reads, no network: the bot is a pure function of the batches it is fed, so the two graded executions produce identical action logs.
