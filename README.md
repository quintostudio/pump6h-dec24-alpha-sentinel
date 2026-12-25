# Flow-Markov Sentinel — Pump.fun 6H Paper Sprint (Dec 24 Alpha)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/quintostudio/pump6h-dec24-alpha-sentinel/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/quintostudio/pump6h-dec24-alpha-sentinel/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Deterministic zero-dependency TypeScript (`node22`) paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 24 Alpha)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) on `make.fun` (`pumpfun-replay/v2`, `10 SOL` paper capital).

## Strategy Overview

Combines Flow-Guard holder concentration checks with Markov bonding-curve state-cell entries:

1. **Uptrend Pause Sleeve (`uptrend_pause`):** One entry per mint when real quote reserves sit in `30–45 SOL` after sustained 300-slot net inflow (`>= +15 SOL`) with a 30-slot pause (`net30 in [-5.0, +1.5] SOL`), active buy tick, and safe holder concentration (`creatorShare <= 25%`, `top10Share <= 85%`).
2. **Whale-Flush Passive Snapback (`whale_flush`):** Passive `0 bps` entry on `45–68 SOL` curves experiencing a sharp 30-slot flush (`<= -5.0 SOL`) inside an uptrend (`net300 >= +10.0 SOL`), targeting a fast `+24%` passive exit.
3. **Adaptive 6-Hour Guardrail Pacer (`pacer`):** Non-blocking `0.0125 SOL` probes after 2.5h only if qualifying coins (`>= 0.01 SOL` round-trips) trail 23 coins.
4. **Portfolio Drawdown Brake:** Reduces risk sizing to `55%` past `12%` drawdown and halts new risk entries past `25%` drawdown.

## Determinism & Runtime

- Entrypoint: `node main.ts` (`node22`, zero external dependencies).
- Pure deterministic function of `hello` and `batch` messages (no clock, no randomness, no network).
- `vendor/makefun-bot.ts` is the unmodified `agent-fun/replay/v2` SDK from the competition kit.

## License

MIT (`LICENSE`).
