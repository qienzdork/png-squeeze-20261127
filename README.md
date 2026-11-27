[![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/qienzdork/png-squeeze-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/qienzdork/png-squeeze-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

# png-squeeze-20261127

A lossless PNG compressor for 1280x720 RGBA screenshots, written in plain
Node 22 JavaScript with stdlib only. It decodes the stored input PNG, reduces
the colour type (palette with tRNS, grey, grey+alpha, RGB, RGBA, or a tRNS
key for a single transparent value), searches per-row PNG filters (fixed,
minimum-sum, fewest-pairs and brute-force by real zlib cost), and compresses
the winner with zlib level 9. Fully deterministic: fixed work budgets, no
clock reads, so two runs write identical bytes.
