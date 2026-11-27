# mkfn-diff_speed

[![bounty](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/aditisstillalive/mkfn-diff_speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/aditisstillalive/mkfn-diff_speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

An entry for the make.fun bounty [diff-speed-01-run-20261126](https://make.fun/bounty/diff-speed-01-run-20261126)
("Diff two texts faster"): `solve.js` returns exactly what makefun-diff 1.0.0's `diffPatch` returns, faster.

- `main.ts`: the driver the harness runs (`node /bot/main.ts`): reads `/input/cases.json`, answers each case with
  `run` from `solve.js`, writes `/output/answers.json`.
- `solve.js`: the solver, dependency-free. Lines become integer ids; Myers's greedy search runs on typed arrays with
  the reference's tie-break and edge rules, and skips, exactly, the cells that cannot affect the result (an admissible
  lower bound on the edits left plus an upper bound on the distance; the proof is in the comments).
- `vendor/makefun-diff/`: the reference makefun-diff 1.0.0 (make.fun, MIT; LICENSE and NOTICE inside), used only by
  the fuzzer.
- `tools/fuzz.mjs`: compares `solve.js` with the reference on random small, medium and generator-drawn cases
  (`tools/diff-pairs.mjs` and `tools/rng.ts` are the competition's generator, copied from the kit).

```
node tools/fuzz.mjs [small] [generator-cases] [seed] [medium]
```

MIT licence (LICENSE).
