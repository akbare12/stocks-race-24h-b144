# b144 Breakout Sleeve

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b144/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b144/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A deterministic, long-only bot for the 24h stocks race. It holds a fixed
TSLAX/QQQX sleeve for most of the window, adds small NVDAX lots only when
price clears its recent 72-bar high with real momentum behind it, and flips
a tiny SPYX leg on a slow cadence. Each breakout lot has its own
take-profit, stop-loss, and maximum age, a cash reserve is always kept
back, and every leg is tracked separately from its fills so exits sell the
full held quantity of that leg and nothing else.
