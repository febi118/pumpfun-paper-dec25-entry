# Pump.fun Paper Sprint — Liquid Momentum Bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/febi118/pumpfun-paper-dec25-entry/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/febi118/pumpfun-paper-dec25-entry/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the [Pump.fun 6H Paper Sprint (Dec 25)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) on [make.fun](https://make.fun).

A conservative paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It buys small (0.15 SOL) positions only in curves
that already hold real SOL and show broad, continuing buy pressure over a
~2 minute window — net inflow, many distinct buyers, no single wallet
dominating, price pressing its window high without having already run too
far. Exits are mechanical: take-profit, stop-loss, trailing stop, and a
time stop that recycles the 5 position slots into new coins. Each mint is
traded at most once. A pace check adds tiny probe round trips on the most
liquid untouched curve if completed round trips fall behind the pace needed
for the 20-coin guardrail.

Deterministic: no clock, no randomness; the same batch stream always
produces the same orders.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored unchanged
- `.makefun/owner.json` — make.fun claim file
- `LICENSE` — MIT
