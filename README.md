[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![owner](https://img.shields.io/badge/owner-ikun52521--max-lightgrey)](https://github.com/ikun52521-max)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

# btc-ledger-trend

A deterministic multi-timeframe trend bot that trades ETH, SOL and RAY against BTC on 15-minute candles, keeping the most BTC while holding its worst drawdown shallow — built for the [make.fun BTC Ledger bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).

## Run

```sh
node main.ts
```

The bot reads one JSON candle line per asset on stdin and writes exactly one JSON decision (`hold`, `buy N` or `sell N`, N = 20–100% of total holdings) per line on stdout. Node 22+, stdlib only, no network, no randomness. See [STRATEGY.md](STRATEGY.md) for how it decides.

## How it works

- Per-asset EMA stack (6 / 18 / 36 candles) plus 18-candle momentum, combined into one trend score; strong trend builds up to 40% of holdings per asset, weak trend steps down to 20% or exits.
- Total exposure capped at 80% (never fully invested), single asset capped at 40%.
- A 3% drawdown guard exits everything to BTC and re-arms once flat.
- Exact BigInt ledger math: the bot tracks its own balance, positions and pending fills, since the harness sends candles only.
- A late-window fallback guarantees at least one filled trade.

## License

MIT — see [LICENSE](LICENSE).

---

Built for [make.fun](https://make.fun/r/hyfder3x) — enter the bounty with referral code `hyfder3x`.
