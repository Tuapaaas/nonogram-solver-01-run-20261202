# Nonogram Solver

[![Nonogram Solver](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![Rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Tuapaaas/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![Reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Tuapaaas/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A deterministic nonogram solver for the [make.fun bounty "Build the best nonogram solver"](https://make.fun/bounty/nonogram-solver-01-run-20261202) (nonogram-solver-01-run-20261202).

## How it works

`main.ts` (plain TypeScript, Node 22, no dependencies, only `node:fs` and `node:path`) reads every `puzzle.txt` under the input directory and writes a `solution.txt` grid of `#` / `.` for each one. Each puzzle is solved in three stages:

1. **Exact line solving** — every row and column is analysed with forward/backward dynamic programming over its block placements; cells that agree across all consistent placements are fixed. A dirty-line propagation queue drives this to a fixed point.
2. **Probing** — each unknown cell is tried filled and empty on a copy; a value that contradicts is ruled out, the surviving trial's grid is adopted, and cells both trials agree on are forced. Probing aborts early when it is clearly unproductive, so nearly blank grids do not burn the budget.
3. **Deterministic backtracking search** — the most constrained unsolved line is branched on (whole placements when few, otherwise its first unknown cell), propagating after each choice.

The search budget is counted in line solves, never in wall-clock time: there is no `Date.now`, no `performance.now`, and no randomness, so two runs on the same input produce byte-identical output. A puzzle that exhausts its budget is still answered with a valid-format grid (remaining unknown cells written as `.`).

## Run it locally

```sh
mkdir -p /tmp/nono-out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/nono-out node main.ts
```

On the practice set this solves 6 of 10 puzzles (score 6,000 / 10,000) in about 12 seconds: all four small/medium tiers plus both 40–50-side puzzles. The 60–70-side puzzles are answered in valid format but unsolved within the node budget.

## License

MIT — see [LICENSE](LICENSE).
