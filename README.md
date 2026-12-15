# Quiet Second-Wave Scalper — Pump.fun 6H Paper Trading Sprint

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/pasukangaming/pump-fun-608f15d5-sprint-20261216/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/pasukangaming/pump-fun-608f15d5-sprint-20261216/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the
[Pump.fun 6H Paper Trading Sprint on make.fun](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
(`agent-fun/replay/v2`, Node 22, zero dependencies).

## Strategy

Most fresh pump.fun coins die, and chasing the first vertical candle mostly
means providing exit liquidity. This bot instead waits for a second wave:

- **Confirmed entries** — a young coin (150–3000 slots old) with 4–20 SOL of
  real reserve, price at most 1.7x where it was first seen, and broad recent
  buy flow (≥2.2 SOL of buys over 160 slots, ≥82% buy share, ≥6 buys from
  ≥6 distinct buyers, no single buy dominating), with mild positive momentum
  (+2% to +11% over 80 slots). One tiny position per coin, ever.
- **Tiny stakes** — 0.0125 SOL confirmed / 0.012 SOL probes, always under the
  1%-of-reserve order cap, at most 4 concurrent positions. Small, diversified
  bets keep drawdown tiny while still clearing the ≥0.01 SOL round-trip size.
- **Asymmetric exits** — take profit +45%, stop loss −7%, a trailing exit after
  +12%, a flow-flip exit when recent flow turns mostly sells, and time stops
  (probes ~320 slots, confirmed 1800/4200 slots).
- **Pace keeper** — if distinct coins traded lag a linear pace toward ~22 over
  the 6-hour window, tiny probes on the healthiest coins keep the
  ≥20 distinct-mints guardrail safely met.
- **Equity floor** — no new entries once marked equity falls below 9.25 SOL
  of the 10 SOL starting capital.

Everything is deterministic: no clock, no environment, no randomness — the
same replay always produces the same action log.

## Layout

- `main.ts` — the strategy (the entrypoint the grader runs).
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, copied as the kit
  instructs; it owns the wire format and order validation.

## License

MIT — see [LICENSE](LICENSE).
