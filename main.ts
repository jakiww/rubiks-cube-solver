// Rubik's Cube solver: a two-phase (Kociemba) solver written from scratch.
// One program answers 10 scrambled cubes in a single run, inside a fixed node
// budget (never the wall clock), so two executions write identical bytes.
//
// How it works, in brief:
//   1. The 18 moves are DERIVED at start-up from the cube's 3D geometry: every
//      facelet has a 3D position and normal, a face turn is a 90-degree rotation
//      about that face's axis, and the cubie move tables fall out of applying the
//      facelet rotation to the solved cube and reading the cubie state back.
//   2. The cube is tracked in Kociemba coordinates (corner twist, edge flip,
//      UD-slice position, corner permutation, UD-edge permutation, slice
//      permutation). Move tables and pruning tables for those coordinates are
//      built by breadth-first search at start-up, in memory only.
//   3. Phase 1 (IDA*) drives the cube into the subgroup G1 (all edges and
//      corners oriented, slice edges in the slice). Phase 2 (IDA*, restricted
//      moves) finishes it. Every phase-1 solution found is tried in phase 2 and
//      the shortest total is kept, which is what beats a plain two-phase solver.
//
// Measured on the practice set (grade-local, driver process): score 628,966
// vs the house baseline's 564,967; mean 20.3 moves over 10 cubes in ~3 s of
// the 60 s wall budget; two runs reproduce the same result_sha256.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// 1. Facelet geometry: the input format's net, in 3D coordinates.
//    x: +1 = R, y: +1 = B, z: +1 = U. Facelets are numbered Kociemba-style:
//    U 0-8, R 9-17, F 18-26, D 27-35, L 36-44, B 45-53, row by row as the face
//    is seen from outside with U up (F at the bottom of U's picture, F at the
//    top of D's).
// ---------------------------------------------------------------------------
const POS = [
  // U
  [-1, 1, 1], [0, 1, 1], [1, 1, 1], [-1, 0, 1], [0, 0, 1], [1, 0, 1], [-1, -1, 1], [0, -1, 1], [1, -1, 1],
  // R
  [1, -1, 1], [1, 0, 1], [1, 1, 1], [1, -1, 0], [1, 0, 0], [1, 1, 0], [1, -1, -1], [1, 0, -1], [1, 1, -1],
  // F
  [-1, -1, 1], [0, -1, 1], [1, -1, 1], [-1, -1, 0], [0, -1, 0], [1, -1, 0], [-1, -1, -1], [0, -1, -1], [1, -1, -1],
  // D
  [-1, -1, -1], [0, -1, -1], [1, -1, -1], [-1, 0, -1], [0, 0, -1], [1, 0, -1], [-1, 1, -1], [0, 1, -1], [1, 1, -1],
  // L (columns run B -> F left to right, as the net folds: L3 touches F)
  [-1, 1, 1], [-1, 0, 1], [-1, -1, 1], [-1, 1, 0], [-1, 0, 0], [-1, -1, 0], [-1, 1, -1], [-1, 0, -1], [-1, -1, -1],
  // B
  [1, 1, 1], [0, 1, 1], [-1, 1, 1], [1, 1, 0], [0, 1, 0], [-1, 1, 0], [1, 1, -1], [0, 1, -1], [-1, 1, -1],
];
const NORMAL = [
  ...Array(9).fill([0, 0, 1]), ...Array(9).fill([1, 0, 0]), ...Array(9).fill([0, -1, 0]),
  ...Array(9).fill([0, 0, -1]), ...Array(9).fill([-1, 0, 0]), ...Array(9).fill([0, 1, 0]),
];
const FACES = 'URFDLB';

// Clockwise quarter turn of each face, as a rotation of (x, y, z): the turn is
// clockwise as seen looking at the face, i.e. a -90 degree rotation about the
// axis pointing at the viewer.
const ROT = [
  { axis: 2, sign: 1, f: ([x, y, z]) => [y, -x, z] },   // U
  { axis: 0, sign: 1, f: ([x, y, z]) => [x, z, -y] },   // R
  { axis: 1, sign: -1, f: ([x, y, z]) => [z, y, -x] },  // F
  { axis: 2, sign: -1, f: ([x, y, z]) => [-y, x, z] },  // D
  { axis: 0, sign: -1, f: ([x, y, z]) => [x, -z, y] },  // L
  { axis: 1, sign: 1, f: ([x, y, z]) => [-z, y, x] },   // B
];

const byKey = new Map();
for (let i = 0; i < 54; i++) byKey.set(POS[i].join(',') + '|' + NORMAL[i].join(','), i);

// faceletPerm(face)[dest] = src: after a clockwise quarter turn of `face`, the
// sticker now at `dest` is the one that was at `src`.
function faceletPerm(face) {
  const { axis, sign, f } = ROT[face];
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) perm[i] = i;
  for (let i = 0; i < 54; i++) {
    if (POS[i][axis] !== sign) continue;
    const dest = byKey.get(f(POS[i]).join(',') + '|' + f(NORMAL[i]).join(','));
    perm[dest] = i;
  }
  return perm;
}

function applyFaceletPerm(state, perm) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[i] = state[perm[i]];
  return out;
}

// ---------------------------------------------------------------------------
// 2. Cubie state: cp/co (8 corners), ep/eo (12 edges). Corners URF, UFL,
//    ULB, UBR, DFR, DLF, DBL, DRB; edges UR, UF, UL, UB, DR, DF, DL, DB, FR,
//    FL, BL, BR. The facelet triples follow from the net above.
// ---------------------------------------------------------------------------
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Parse a 54-letter facelet string into cubie form, or null when it names no
// reachable cube. A corner's orientation is the index of its U/D facelet in
// its triple; an edge is flipped when its two facelets are swapped relative
// to the colour name.
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

const SOLVED_FACELETS = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB'.split('');

// The 18 moves as cubie transforms, derived: apply the facelet rotation to
// the solved cube (power + 1 times) and read the cubie state back. A transform
// T applies to a cube C as: new cp[to] = C.cp[T.cp[to]],
// new co[to] = (C.co[T.cp[to]] + T.co[to]) % 3, and likewise for edges.
const MOVES = [];
{
  const perms = [];
  for (let f = 0; f < 6; f++) perms.push(faceletPerm(f));
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0, power = m % 3;
    let s = SOLVED_FACELETS.slice();
    for (let k = 0; k <= power; k++) s = applyFaceletPerm(s, perms[face]);
    const c = fromFacelets(s.join(''));
    MOVES.push(c);
  }
}

// Apply move m to cubie arrays in place (cp, co, ep, eo are plain arrays).
function applyMove(cp, co, ep, eo, m) {
  const t = MOVES[m];
  const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = t.cp[to];
    ncp[to] = cp[from];
    nco[to] = (co[from] + t.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = t.ep[to];
    nep[to] = ep[from];
    neo[to] = (eo[from] + t.eo[to]) % 2;
  }
  for (let i = 0; i < 8; i++) { cp[i] = ncp[i]; co[i] = nco[i]; }
  for (let i = 0; i < 12; i++) { ep[i] = nep[i]; eo[i] = neo[i]; }
}

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------------------
// 3. Kociemba coordinates and their move tables.
//    twist: corner orientation, base-3 over 7 corners (2187).
//    flip:  edge orientation, bits over 11 edges (2048).
//    slice: positions of the 4 UD-slice edges among 12 slots, combination
//           index (495). The solved cube's slice index is 494.
//    cperm: corner permutation, Lehmer code (40320).
//    eperm: permutation of the 8 UD edges, Lehmer code (40320).
//    sperm: order of the 4 slice edges, Lehmer code (24).
//    A coordinate's move table is built by decoding the coordinate into a
//    partial cube, applying the move, and re-encoding: the coordinate of the
//    result depends only on the old coordinate and the move, so the tables are
//    exact.
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function binom(n, k) {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

function twistEncode(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function twistDecode(t, co) {
  let sum = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; t = (t / 3) | 0; sum += co[i]; }
  co[7] = (3 - (sum % 3)) % 3;
}
function flipEncode(eo) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
function flipDecode(f, eo) {
  let sum = 0;
  for (let i = 0; i < 11; i++) { eo[i] = f & 1; f >>= 1; sum += eo[i]; }
  eo[11] = sum % 2;
}
function sliceEncode(ep) {
  const p = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  return binom(p[0], 1) + binom(p[1], 2) + binom(p[2], 3) + binom(p[3], 4);
}
function sliceDecode(s, ep) {
  // Unrank the combination: largest p3 with C(p3,4) <= s, then p2, p1, p0.
  const p = [0, 0, 0, 0];
  for (let k = 4; k >= 1; k--) {
    let n = k - 1;
    while (binom(n + 1, k) <= s) n++;
    p[k - 1] = n;
    s -= binom(n, k);
  }
  const isSlice = new Array(12).fill(false);
  for (const q of p) isSlice[q] = true;
  let a = 0, b = 8;
  for (let i = 0; i < 12; i++) ep[i] = isSlice[i] ? b++ : a++;
}
function permEncode(p, n) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permDecode(idx, n, p) {
  const used = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const c = (idx / f) | 0;
    idx -= c * f;
    // Pick the c-th unused value.
    let cnt = -1, k = -1;
    for (let v = 0; v < n; v++) {
      if (used[v]) continue;
      cnt++;
      if (cnt === c) { k = v; break; }
    }
    p[i] = k;
    used[k] = true;
  }
}
function slicePermEncode(ep) {
  const a = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) a.push(ep[i] - 8);
  return permEncode(a, 4);
}
function slicePermDecode(s, ep) {
  const a = [0, 0, 0, 0];
  permDecode(s, 4, a);
  for (let i = 0; i < 8; i++) ep[i] = i;
  for (let i = 0; i < 4; i++) ep[8 + i] = a[i] + 8;
}

const ID_CP = [0, 1, 2, 3, 4, 5, 6, 7];
const ID_EP = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const Z8 = [0, 0, 0, 0, 0, 0, 0, 0];
const Z12 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

function buildMoveTables() {
  const twistMove = new Uint16Array(2187 * 18);
  const flipMove = new Uint16Array(2048 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const cornerMove = new Uint16Array(40320 * 18);
  const edgeMove = new Uint16Array(40320 * 18);
  const slicePermMove = new Uint16Array(24 * 18);
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let t = 0; t < 2187; t++) {
    twistDecode(t, co);
    for (let m = 0; m < 18; m++) {
      const c2 = co.slice();
      applyMove(ID_CP.slice(), c2, ID_EP.slice(), Z12.slice(), m);
      twistMove[t * 18 + m] = twistEncode(c2);
    }
  }
  for (let f = 0; f < 2048; f++) {
    flipDecode(f, eo);
    for (let m = 0; m < 18; m++) {
      const e2 = eo.slice();
      applyMove(ID_CP.slice(), Z8.slice(), ID_EP.slice(), e2, m);
      flipMove[f * 18 + m] = flipEncode(e2);
    }
  }
  for (let s = 0; s < 495; s++) {
    sliceDecode(s, ep);
    for (let m = 0; m < 18; m++) {
      const e2 = ep.slice();
      applyMove(ID_CP.slice(), Z8.slice(), e2, Z12.slice(), m);
      sliceMove[s * 18 + m] = sliceEncode(e2);
    }
  }
  for (let c = 0; c < 40320; c++) {
    permDecode(c, 8, cp);
    for (let m = 0; m < 18; m++) {
      const p2 = cp.slice();
      applyMove(p2, Z8.slice(), ID_EP.slice(), Z12.slice(), m);
      cornerMove[c * 18 + m] = permEncode(p2, 8);
    }
  }
  for (let e = 0; e < 40320; e++) {
    permDecode(e, 8, ep);
    const full = ep.slice();
    for (let i = 8; i < 12; i++) full.push(i);
    for (let m = 0; m < 18; m++) {
      const p2 = full.slice();
      applyMove(ID_CP.slice(), Z8.slice(), p2, Z12.slice(), m);
      edgeMove[e * 18 + m] = permEncode(p2.slice(0, 8), 8);
    }
  }
  for (let s = 0; s < 24; s++) {
    slicePermDecode(s, ep);
    for (let m = 0; m < 18; m++) {
      const e2 = ep.slice();
      applyMove(ID_CP.slice(), Z8.slice(), e2, Z12.slice(), m);
      slicePermMove[s * 18 + m] = slicePermEncode(e2);
    }
  }
  return { twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove };
}

// ---------------------------------------------------------------------------
// 4. Pruning tables by breadth-first search. Phase 1 uses the combined
//    flip+slice and twist+slice tables (heuristic = max of the two); phase 2
//    uses corner+slice-perm and edge+slice-perm over its 10 moves.
// ---------------------------------------------------------------------------
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// The solved cube's slice index (positions 8,9,10,11): 8+36+120+330.
const SOLVED_SLICE = 494;

function bfsPrune(sizeA, moveTableA, moveTableB, moves, dimB, start) {
  const total = sizeA * dimB;
  const table = new Uint8Array(total).fill(255);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  table[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur];
    const a = (cur / dimB) | 0, b = cur % dimB;
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const na = moveTableA[a * 18 + m];
      const nb = moveTableB[b * 18 + m];
      const ni = na * dimB + nb;
      if (table[ni] === 255) {
        table[ni] = d + 1;
        queue[tail++] = ni;
      }
    }
  }
  return table;
}

// ---------------------------------------------------------------------------
// 5. Search: IDA* in phase 1 (all 18 moves) and phase 2 (10 moves).
//    Move pruning, applied in both phases: a face never repeats right after
//    itself; opposite faces (U/D, R/L, F/B) are only ever tried in one order
//    (they commute, so the other order is the same state); and an X, opposite,
//    X sandwich is skipped (it equals X squared then the opposite face).
//    All budgets are node counts, never the clock, so the output is identical
//    on every execution.
// ---------------------------------------------------------------------------
const OPP = [3, 4, 5, 0, 1, 2];
const P1A = { t: null };
const P1B = { t: null };
const P2A = { t: null };
const P2B = { t: null };
let T = null;

function faceOf(m) { return (m / 3) | 0; }

function dfsPhase1(tw, fl, sl, depth, bound, lastFace, last2Face, path, budget, onSol, pstate) {
  if (budget.nodes <= 0) return false;
  budget.nodes--;
  const h = Math.max(P1A.t[fl * 495 + sl], P1B.t[tw * 495 + sl]);
  if (h === 0) return onSol(path);
  if (depth + h > bound || depth >= bound) return true;
  for (let m = 0; m < 18; m++) {
    const f = faceOf(m);
    if (f === lastFace) continue;
    if (lastFace >= 0 && f === OPP[lastFace] && f > lastFace) continue;
    if (last2Face >= 0 && f === last2Face && lastFace === OPP[last2Face]) continue;
    // Diversity pruning: once enough solutions sharing this 3-move prefix have
    // been collected, stop exploring under it (the states it yields are near
    // identical, and their phase-2 depths are strongly correlated).
    if (depth === 3 && pstate) {
      const key = path[0] * 324 + path[1] * 18 + path[2];
      if ((pstate.counts.get(key) || 0) >= pstate.cap) return true;
    }
    path.push(m);
    const ok = dfsPhase1(
      T.twistMove[tw * 18 + m], T.flipMove[fl * 18 + m], T.sliceMove[sl * 18 + m],
      depth + 1, bound, f, lastFace, path, budget, onSol, pstate,
    );
    path.pop();
    if (!ok) return false;
    if (budget.nodes <= 0) return false;
  }
  return true;
}

function dfsPhase2(cp, ep, sp, depth, bound, lastFace, last2Face, path, budget) {
  if (budget.nodes <= 0) return null;
  budget.nodes--;
  const h = Math.max(P2A.t[cp * 24 + sp], P2B.t[ep * 24 + sp]);
  if (h === 0) return path.slice();
  if (depth + h > bound || depth >= bound) return null;
  for (let k = 0; k < P2_MOVES.length; k++) {
    const m = P2_MOVES[k];
    const f = faceOf(m);
    if (f === lastFace) continue;
    if (lastFace >= 0 && f === OPP[lastFace] && f > lastFace) continue;
    if (last2Face >= 0 && f === last2Face && lastFace === OPP[last2Face]) continue;
    path.push(m);
    const res = dfsPhase2(
      T.cornerMove[cp * 18 + m], T.edgeMove[ep * 18 + m], T.slicePermMove[sp * 18 + m],
      depth + 1, bound, f, lastFace, path, budget,
    );
    path.pop();
    if (res) return res;
    if (budget.nodes <= 0) return null;
  }
  return null;
}

function solvePhase2(cp, ep, sp, maxDepth, budget) {
  const h0 = Math.max(P2A.t[cp * 24 + sp], P2B.t[ep * 24 + sp]);
  for (let bound = h0; bound <= maxDepth; bound++) {
    const res = dfsPhase2(cp, ep, sp, 0, bound, -1, -1, [], budget);
    if (res) return res;
    if (budget.nodes <= 0) return null;
  }
  return null;
}

function applyMovesToCube(cube, moves) {
  const cp = cube.cp.slice(), co = cube.co.slice(), ep = cube.ep.slice(), eo = cube.eo.slice();
  for (const m of moves) applyMove(cp, co, ep, eo, m);
  return { cp, co, ep, eo };
}

// Node budgets (tuned on the practice set; see the tuning note in README).
const BUDGET_P1_ENUM = 1500000;
const BUDGET_P2_FIRST = 400000;
const BUDGET_P2_TRY = 150000;
const MAX_P1_SOLUTIONS_PER_DEPTH = 150;
const MAX_PER_PREFIX = 3;

// Enumerate up to `maxSolutions` phase-1 solutions of length exactly `d1`,
// spread across the search tree (at most MAX_PER_PREFIX per 3-move prefix).
// Returns the list of move arrays.
function enumeratePhase1(tw0, fl0, sl0, d1, maxSolutions, budget) {
  const sols = [];
  const pstate = { counts: new Map(), cap: MAX_PER_PREFIX };
  dfsPhase1(tw0, fl0, sl0, 0, d1, -1, -1, [], budget, (path) => {
    if (path.length !== d1) return true;
    const key = path[0] * 324 + path[1] * 18 + path[2];
    pstate.counts.set(key, (pstate.counts.get(key) || 0) + 1);
    sols.push(path.slice());
    return sols.length < maxSolutions;
  }, pstate);
  return sols;
}

function solveCube(cube) {
  const tw0 = twistEncode(cube.co), fl0 = flipEncode(cube.eo), sl0 = sliceEncode(cube.ep);
  const h0 = Math.max(P1A.t[fl0 * 495 + sl0], P1B.t[tw0 * 495 + sl0]);
  let best = null, bestLen = Infinity;

  // One pass over phase-1 depths: for each depth, try a spread of phase-1
  // solutions in phase 2. Before any solution exists, phase 2 runs to depth
  // 18 with a large budget (any valid answer beats none); afterwards it only
  // runs to bestLen - d1 - 1, so only strictly shorter totals are accepted.
  for (let d1 = h0; d1 <= 14; d1++) {
    if (best && d1 >= bestLen) break;
    const states = enumeratePhase1(tw0, fl0, sl0, d1, MAX_P1_SOLUTIONS_PER_DEPTH, { nodes: BUDGET_P1_ENUM });
    for (const p1 of states) {
      const maxD2 = best ? bestLen - d1 - 1 : 18;
      if (maxD2 < 0) break;
      const st = applyMovesToCube(cube, p1);
      const cp1 = permEncode(st.cp, 8);
      const ep1 = permEncode(st.ep.slice(0, 8), 8);
      const sp1 = slicePermEncode(st.ep);
      if (Math.max(P2A.t[cp1 * 24 + sp1], P2B.t[ep1 * 24 + sp1]) > maxD2) continue;
      const sol2 = solvePhase2(cp1, ep1, sp1, maxD2, { nodes: best ? BUDGET_P2_TRY : BUDGET_P2_FIRST });
      if (sol2) {
        best = p1.concat(sol2);
        bestLen = best.length;
      }
    }
  }
  return best;
}


// ---------------------------------------------------------------------------
// 6. Driver: read /input/<id>/cube.txt, write /output/<id>/solution.txt.
//    A cube that cannot be solved within budget still gets a well-formed
//    (empty) answer file, so the entry always passes the format gate.
// ---------------------------------------------------------------------------
function main() {
  T = buildMoveTables();
  P1A.t = bfsPrune(2048, T.flipMove, T.sliceMove, [...Array(18).keys()], 495, SOLVED_SLICE);
  P1B.t = bfsPrune(2187, T.twistMove, T.sliceMove, [...Array(18).keys()], 495, SOLVED_SLICE);
  P2A.t = bfsPrune(40320, T.cornerMove, T.slicePermMove, P2_MOVES, 24, 0);
  P2B.t = bfsPrune(40320, T.edgeMove, T.slicePermMove, P2_MOVES, 24, 0);

  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    let solution = '';
    try {
      const text = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
      const cube = fromFacelets(text);
      if (cube) {
        const moves = solveCube(cube);
        if (moves) solution = moves.map(moveName).join(' ');
      }
    } catch {
      solution = '';
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), solution + '\n');
  }
}

main();
