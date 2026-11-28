# mkfn-diff_speed

[![bounty](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/aditisstillalive/mkfn-diff_speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/aditisstillalive/mkfn-diff_speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

An entry for the make.fun bounty [diff-speed-01-run-20261126](https://make.fun/bounty/diff-speed-01-run-20261126)
("Diff two texts faster"): `solve.js` returns exactly what makefun-diff 1.0.0's `diffPatch` returns, faster.

## Files

- `main.ts`: the driver the harness runs (`node /bot/main.ts`). It reads `/input/cases.json`, answers each case with
  `run` from `solve.js` and writes `/output/answers.json`. It sets V8 flags before importing `solve.js`:
  `--no-incremental-marking` (as the house baseline does), and `--no-turbofan` on node 26 and later. On node 26 the
  Turbofan compiles cost more CPU than they save in a run this short; on node 22 they pay, so there it stays on.
- `solve.js`: the solver, dependency-free.
- `vendor/makefun-diff/`: the reference makefun-diff 1.0.0 (make.fun, MIT; LICENSE and NOTICE inside). The fuzzer
  compares against it, and `solve.js` loads it only for a diff too large for its own search's memory (below).
- `tools/fuzz.mjs`: compares `solve.js` with the reference on random small cases (tiny alphabets, every kind of line
  ending), medium cases (mostly unique lines, repeated lines, moved blocks, swaps, CRLF), skewed cases (anchors with
  gaps of a few lines against thousands) and cases drawn by the competition's generator, which it reads from the kit.

```
node tools/fuzz.mjs [small] [generator-cases] [seed] [medium] [skewed]
```

## How solve.js works

1. Lines become integer ids through an open-addressing table keyed on a hash of the line's length and eight sampled
   characters, each hit confirmed with `===`. If the table meets too many alike lines, a Map takes over. New-text
   lines are first compared with the old line the texts line up at.
2. The common prefix and suffix are cut, as the reference cuts them.
3. Myers's greedy search runs on typed arrays with the reference's tie-break (deletion on a tie) and edge rules. Every
   row of furthest points is kept, and the chosen path is traced back from the end.
4. The search skips, exactly, the cells that cannot affect its result:
   - U, an upper bound on the edit distance: the length of a real script (a longest chain of lines unique in both
     texts, each gap diffed exactly).
   - h(P), a lower bound on the edits left from a point P to the end. It adds, per class of line ids, a lower bound
     on that class's edit distance: lines found in one text only, anchors (bounded by the longest anchor chain), and
     three groups of the remaining ids, each read from a distance table of its reversed subsequences.
   - Row d keeps only diagonals within U - d of the end's, and drops outer cells with d + h(P) > U.

   The proof that every cell the result depends on stays exact is in the comment above `search()`.
5. Costs stay bounded. The gap diffs behind U stop at 2000 edits (a gap of 1 line against 200000 takes no time), and
   the rows' memory is capped: an unpruned search past 128 MB of rows gets the bounds after all, and one past 256 MB
   (only texts with almost nothing in common, tens of thousands of lines long, where the reference itself is near the
   10 s budget) hands its case to the reference, which needs far less memory. Rows grown past 32 MB are released
   after their case.

On the practice set, in a 1-CPU node 26 container on the development machine, the whole program takes about 0.32 s
of CPU against about 2.0 s for makefun-diff 1.0.0 (an empty program takes about 0.10 s).

MIT licence (LICENSE).
