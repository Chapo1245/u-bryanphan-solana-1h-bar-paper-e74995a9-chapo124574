# Solana 1H Bar Paper — Core-Tilt Rotation, Bear-Scaled

![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Chapo1245/u-bryanphan-solana-1h-bar-paper-e74995a9-chapo124574/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Chapo1245/u-bryanphan-solana-1h-bar-paper-e74995a9-chapo124574/reward.svg)

Entry for the [make.fun](https://make.fun) competition
[u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9):
a deterministic paper-trading bot on hourly Solana bars
(`agent-fun/bars-replay/v1`), ranked by net PnL against a buy-and-hold
baseline, with guardrails of at least 8 trades and at most 25% drawdown.

## Strategy

- **Trade rarely.** Rebalance every 12 bars with a 4% weight band, so the
  10 bps fee plus 5 bps slippage per side does not bleed the account.
- **Core.** Half the book spread equally over all seven symbols, so a
  rising tape is never missed entirely.
- **Tilt.** The other half concentrated in the top three symbols by a slow
  momentum score (12h/24h returns and an EMA gap dominate; 3h returns are
  nearly noise at this horizon).
- **Bear scaling.** When fewer than three of seven symbols are up over
  12h, every target weight is cut to 45% — cash beats holding in a
  falling tape.
- **Trailing stop.** Positions exit if the close falls 8% from its peak
  since entry, checked every bar.
- **Guardrail insurance.** If fewer than eight fills have happened by
  bar 36, small probe orders keep the minimum-trade guardrail reachable.

The bot is deterministic (no clock, no randomness, no environment reads)
and speaks the bars-replay protocol through the vendored SDK shim in
`vendor/makefun-bars.ts`. Entrypoint: `main.ts` (Node 22+).
