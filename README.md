# Rubik's Cube Solver

[![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/c/rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/jakiww/rubiks-cube-solver/rank.svg)](https://make.fun/c/rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/jakiww/rubiks-cube-solver/reward.svg)](https://make.fun/c/rubiks-cube-solver-01-run-20261129)

Entry for the [Rubik's Cube solver bounty](https://make.fun/c/rubiks-cube-solver-01-run-20261129) on make.fun.
Play code: `makefun-glove-pony-raven`.

## What it does

`main.ts` reads ten scrambled cubes (`/input/<id>/cube.txt`, a 54-letter
facelet string in Kociemba order U,R,F,D,L,B) and writes one
`/output/<id>/solution.txt` per cube: a whitespace-separated move list in
half-turn metric (`U U2 U'` …), at most 1,024 bytes each.

## How it solves

A from-scratch two-phase (Kociemba) solver, written for this entry:

- The cube is a cubie model (corner/edge permutation + orientation).
- The 18 move transforms are *derived* at start-up from 3D facelet geometry:
  every facelet has a position and a normal, a face turn is a 90° rotation
  about that face's axis, and applying the rotation to the solved cube gives
  the move tables. The derivation was checked move-by-move against the kit's
  own cube model; all 18 match.
- Phase 1 drives the cube into the subgroup G1 (all edges oriented, all
  corners oriented, middle slice solved) with an IDA* search over two
  pattern-database heuristics (flip+slice, twist+slice).
- Phase 2 solves inside G1 with a second IDA* search over two more tables
  (corner-perm+slice-perm, UD-edge-perm+slice-perm).
- All four pruning tables are built by breadth-first search at start-up
  (about 0.6 s) — nothing is shipped as data, so the repo stays tiny.
- The search samples a spread of phase-1 solutions (at most 3 per 3-move
  prefix, up to 150 per depth, depths up to 14) and keeps the shortest
  total. All budgets are node counts, never the wall clock, so two runs
  write byte-identical output.

## Practice-set result

Local grade (`grade-local`, practice set, 10 instances):

| | score | mean moves |
| --- | --- | --- |
| this solver | **628,966** | 20.3 |
| house baseline (two-phase 1.0.0) | 564,967 | 21.3 |

Per-instance moves: i001 16, i002 21, i003 22, i004 21, i005 20, i006 20,
i007 21, i008 19, i009 22, i010 21. Every instance solves; the whole set
runs in about 3 s of the 60 s wall budget. Two consecutive `grade-local`
runs reproduce the same `result_sha256`, so the output is deterministic.
Verify with (from the unpacked kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Run it

```sh
node main.ts
```

It reads `MAKEFUN_INPUT_DIR` (default `/input`) and writes
`MAKEFUN_OUTPUT_DIR` (default `/output`). Needs Node 22+ and no
dependencies beyond the Node standard library.

## License

MIT — see [LICENSE](LICENSE).
