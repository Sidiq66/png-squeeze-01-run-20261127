# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Sidiq66/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Sidiq66/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for screenshots: it reads 8 screenshots of 1280×720 RGBA and rewrites each one as a PNG in as few bytes as it can, every pixel's red, green, blue and alpha decoding exactly as they are. Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty, $100 in USDC.

## How it wins bytes

1. **Colour-type reduction.** A screenshot with at most 256 colours becomes a palette PNG (one byte a pixel instead of four); a grey one becomes colour type 0 (or 4 with alpha); an opaque one drops its alpha channel. When every transparent pixel shares one colour value that no opaque pixel uses, a tRNS key replaces the alpha channel instead.
2. **Per-row filter search.** For every row it tries all five PNG filters and keeps the best by three heuristics — minimum signed sum, fewest distinct byte pairs, fixed filters — plus a brute-force pass that weighs each row's five filters by actually deflating the row at level 4 against the 32 KiB written before it.
3. **Deflate at level 9.** Every candidate form/filter is screened by its real compressed size, first at level 6, then the best two are re-compressed at level 9 under two strategies (default, filtered) and the smaller stream wins.

## Practice score

On the kit's practice set, scored with the kit's own scorer: **705,347 / 1,000,000** (house baseline fixed-paeth: 420,399), all 8 instances answered in the stated format, in **~16.5 s** of the 60 s wall budget. Two runs write byte-identical outputs (deterministic: no clock, no randomness, no environment input beyond the input/output directories).

Per instance (bytes, floor → target): i001 12,496 (27,094 → 6,773), i002 51,852 (110,126 → 27,531), i003 106,644 (215,784 → 53,946), i004 105,605 (221,042 → 55,260), i005 16,552 (37,338 → 9,334), i006 178,840 (370,590 → 92,647), i007 60,890 (128,570 → 32,142), i008 24,897 (53,614 → 13,403).

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` (Node 22, standard library only) answers every instance under `/input/<id>/image.png` and writes `/output/<id>/image.png`, creating each output directory itself. The repository is 25 KB, well under the 1 MiB cap.
