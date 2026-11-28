// A faster drop-in for makefun-diff 1.0.0's diffPatch (vendor/makefun-diff/index.js states the rule in its header):
// run({ old, new }) returns the very same patch string.
//
// 1. Every line becomes a small integer id (equal lines share one; a last line with no "\n" never equals one with).
// 2. The common prefix and suffix are cut, as the reference cuts them.
// 3. Myers's greedy search runs on Int32Arrays with the reference's tie-break (the deletion on a tie) and edge rules
//    (no move past either end, a diagonal with no move left is dropped). Each d's row of furthest points is kept, and
//    the chosen path is traced back from the end instead of being built as linked lists while searching.
// 4. The search skips cells that cannot matter, exactly (see search() for the proof): with U >= D an upper bound on
//    the edit distance (the length of a real script) and h(P) <= g(P) a lower bound on the edits left from a point P
//    to the end, a row keeps only the diagonals within U - d of the end's, and its outer cells whose points have
//    d + h(P) > U are dropped like dead diagonals. Every cell the reference's result depends on keeps its exact
//    value, so the traced path is the reference's.
//
// The code is cut into small functions, one loop each, so V8 compiles each hot loop on its own (the compiler's time
// is CPU time too), and a small warm-up diff at the end of this module gives every branch its type feedback first.

import { createRequire } from 'node:module';

const CONTEXT = 3;

const HIST_INIT = 1 << 20;
const HIST_KEEP = 1 << 23; // a HIST grown past this (32 MB) is released after its case
const HIST_SOFT = 1 << 25; // an unpruned search past this (128 MB) gets the bounds anyway (see search())
const HIST_HARD = 1 << 26; // no search's rows outgrow this (256 MB): past it the case goes to the reference
const ROWS_INIT = 3 << 13;
const ROWS_KEEP = 3 << 17;
let HIST = new Int32Array(HIST_INIT); // every row's furthest x, rows back to back, each padded with a -1 either side
let V = new Int32Array(1 << 16); // scratch furthest points for distance()
let ROWS = new Int32Array(ROWS_INIT); // per d: [start of the row in HIST, its first diagonal, its entries]
const ST = new Int32Array(4); // a row's outcome: [unused, first kept diagonal, last kept diagonal, end diagonal]

// ---------------------------------------------------------------- lines to ids

/** The most slots a lookup in a LineTable probes before the table gives up (and the Map takes over). */
const PROBES = 48;

/**
 * A hash of a line's length and eight of its code units spread over it. Not every unit: a whole line's hash (what a
 * Map computes for a fresh string) costs more than the few extra compares a sampled one brings, and a lookup always
 * confirms an equal line with ===.
 */
function lineHash(s) {
  const L = s.length;
  let h = Math.imul(L + 1, 0x9e3779b1);
  if (L !== 0) {
    h = Math.imul(h ^ s.charCodeAt(L - 1), 0x85ebca6b);
    h = Math.imul(h ^ s.charCodeAt(L >> 1), 0xc2b2ae35);
    h = Math.imul(h ^ s.charCodeAt(L >> 2), 0x27d4eb2f);
    h = Math.imul(h ^ s.charCodeAt((L * 3) >> 2), 0x165667b1);
    h = Math.imul(h ^ s.charCodeAt(L >> 3), 0x9e3779b1);
    h = Math.imul(h ^ s.charCodeAt((L * 5) >> 3), 0x85ebca6b);
    h = Math.imul(h ^ s.charCodeAt((L * 7) >> 3), 0xc2b2ae35);
    h = Math.imul(h ^ s.charCodeAt((L * 3) >> 3), 0x27d4eb2f);
  }
  return (h ^ (h >>> 15)) & 0x3fffffff; // a small integer, as V8 keeps it unboxed
}

/** An open-addressing table of lines to ids (slot: id + 1, 0 empty), keys[id] the line. */
function lineTable(lines) {
  let cap = 1024;
  while (cap < 2 * lines) cap *= 2;
  return { tab: new Int32Array(cap), mask: cap - 1, keys: [], next: 0 };
}

/** The id of line s in table t, a new one (t.next before the call) when s is not in it, or -1 past PROBES slots. */
function idOf(t, s) {
  const tab = t.tab;
  const keys = t.keys;
  const mask = t.mask;
  let slot = lineHash(s) & mask;
  for (let p = 0; p < PROBES; p++) {
    const e = tab[slot];
    if (e === 0) {
      const id = t.next++;
      tab[slot] = id + 1;
      keys.push(s);
      return id;
    }
    if (keys[e - 1] === s) return e - 1;
    slot = (slot + 1) & mask;
  }
  return -1;
}

/**
 * The old text's lines (parts[0..count)) into ids; once[id] the line holding it when it is found once, else -2.
 * Returns false when the table gave up.
 */
function idsOld(parts, count, ids, t, once) {
  for (let i = 0; i < count; i++) {
    const fresh = t.next;
    const id = idOf(t, parts[i]);
    if (id < 0) return false;
    once[id] = id === fresh ? i : -2;
    ids[i] = id;
  }
  return true;
}

/**
 * The new text's lines (pb[0..count)) into ids. Most equal the old line the texts line up at, so each is first
 * compared with that line (and the one after), and only when neither is equal looked up; a line found once in the old
 * text lines the texts up again just after it. An id is only ever taken from an equal line or from the table, so
 * wherever the texts line up, the ids are the same. Returns false when the table gave up.
 */
function idsNew(pa, fa, a, pb, count, b, t, once) {
  let i = 0;
  for (let j = 0; j < count; j++) {
    const s = pb[j];
    if (i < fa && pa[i] === s) {
      b[j] = a[i++];
      continue;
    }
    if (i + 1 < fa && pa[i + 1] === s) {
      b[j] = a[i + 1];
      i += 2;
      continue;
    }
    const fresh = t.next;
    const id = idOf(t, s);
    if (id < 0) return false;
    if (id === fresh) once[id] = -1;
    else if (once[id] >= 0) i = once[id] + 1;
    b[j] = id;
  }
  return true;
}

/** Every line of both texts into ids by a Map (when the sampled hash meets too many lines alike). */
function idsByMap(pa, fa, a, pb, fb, b) {
  const map = new Map();
  let next = 0;
  for (let i = 0; i < fa; i++) {
    const s = pa[i];
    let id = map.get(s);
    if (id === undefined) map.set(s, (id = next++));
    a[i] = id;
  }
  if (a.length > fa) {
    map.set('\n' + pa[fa], next);
    a[fa] = next++;
  }
  for (let j = 0; j < fb; j++) {
    const s = pb[j];
    let id = map.get(s);
    if (id === undefined) map.set(s, (id = next++));
    b[j] = id;
  }
  if (b.length > fb) {
    const id = map.get('\n' + pb[fb]);
    b[fb] = id === undefined ? next++ : id;
  }
  return next;
}

/**
 * Both texts' lines as ids. Returns [idsA, idsB, partsA, partsB, bareA, bareB, idCount]: parts are the texts split
 * at "\n", bare whether a text's last line has no "\n". A last line with no newline never equals a line with one, so
 * it is keyed apart ("\n" + the line; no part holds a "\n").
 */
function tokenize(oldText, newText) {
  const pa = oldText.split('\n');
  const pb = newText.split('\n');
  const fa = pa.length - 1; // lines with a "\n"
  const fb = pb.length - 1;
  const bareA = pa[fa] !== '';
  const bareB = pb[fb] !== '';
  const a = new Int32Array(bareA ? fa + 1 : fa);
  const b = new Int32Array(bareB ? fb + 1 : fb);
  const t = lineTable(fa + fb + 2);
  const once = new Int32Array(fa + fb + 3);
  let ok = idsOld(pa, fa, a, t, once);
  if (ok && bareA) {
    const id = idOf(t, '\n' + pa[fa]);
    once[id < 0 ? 0 : id] = -1;
    a[fa] = id;
    ok = id >= 0;
  }
  ok = ok && idsNew(pa, fa, a, pb, fb, b, t, once);
  if (ok && bareB) {
    b[fb] = idOf(t, '\n' + pb[fb]);
    ok = b[fb] >= 0;
  }
  if (!ok) return [a, b, pa, pb, bareA, bareB, idsByMap(pa, fa, a, pb, fb, b)];
  return [a, b, pa, pb, bareA, bareB, t.next];
}

// ---------------------------------------------------------------- the bounds

/** How many groups the ids in both texts but not anchors are split into, each with its own distance table. */
const GROUPS = 3;
/** The fields per position of bounds()' suffix arrays: [one-text-only, anchors, longest chain, group 0, 1, 2]. */
const W = 6;
/** The field a line of class c counts in (classes: 0 one text only, 1 anchor, 2 + g group g). */
const FIELD = new Int32Array([0, 1, 3, 4, 5]);

/** How many times each id occurs in s[0..n). */
function counts(s, n, idCount) {
  const c = new Int32Array(idCount);
  for (let i = 0; i < n; i++) c[s[i]]++;
  return c;
}

/** The class of every id of b (ids of a alone stay 0) and, for anchors, where they sit in b. Returns the anchors. */
function classify(b, m, ca, cb, cls, posB) {
  let anchors = 0;
  for (let j = 0; j < m; j++) {
    const id = b[j];
    const x = ca[id];
    if (x === 0) continue;
    if (x === 1 && cb[id] === 1) {
      cls[id] = 1;
      posB[id] = j;
      anchors++;
    } else cls[id] = 2 + (id % GROUPS);
  }
  return anchors;
}

/**
 * SA's fields over a[i..n) for every i, and chainAt[j], the longest chain of anchor pairs starting at the anchor at
 * b[j], by a Fenwick tree over b's positions (reversed) of the longest chain starting at or after a position.
 */
function suffixA(a, n, m, cls, posB, chainAt, SA) {
  const fw = new Int32Array(m + 2);
  for (let i = n - 1; i >= 0; i--) {
    const s = (i + 1) * W;
    const t = i * W;
    SA[t] = SA[s];
    SA[t + 1] = SA[s + 1];
    SA[t + 2] = SA[s + 2];
    SA[t + 3] = SA[s + 3];
    SA[t + 4] = SA[s + 4];
    SA[t + 5] = SA[s + 5];
    const c = cls[a[i]];
    if (c === 1) {
      const j = posB[a[i]];
      let best = 0;
      for (let u = m - 1 - j; u > 0; u -= u & -u) if (fw[u] > best) best = fw[u];
      const len = best + 1;
      chainAt[j] = len;
      for (let u = m - j; u <= m; u += u & -u) if (fw[u] < len) fw[u] = len;
      SA[t + 1]++;
      if (len > SA[t + 2]) SA[t + 2] = len;
    } else SA[t + FIELD[c]]++;
  }
}

/** SB's fields over b[j..m) for every j. */
function suffixB(b, m, cls, chainAt, SB) {
  for (let j = m - 1; j >= 0; j--) {
    const s = (j + 1) * W;
    const t = j * W;
    SB[t] = SB[s];
    SB[t + 1] = SB[s + 1];
    SB[t + 2] = SB[s + 2];
    SB[t + 3] = SB[s + 3];
    SB[t + 4] = SB[s + 4];
    SB[t + 5] = SB[s + 5];
    const c = cls[b[j]];
    if (c === 1) {
      SB[t + 1]++;
      if (chainAt[j] > SB[t + 2]) SB[t + 2] = chainAt[j];
    } else SB[t + FIELD[c]]++;
  }
}

/** The length of a real script: a longest anchor chain kept, each gap between two of its lines diffed exactly. */
function chainUpper(a, n, b, m, cls, posB, chainAt, longest) {
  let need = longest;
  let pi = -1;
  let pj = -1;
  let upper = 0;
  for (let i = 0; i < n && need > 0; i++) {
    const id = a[i];
    if (cls[id] !== 1) continue;
    const j = posB[id];
    if (j <= pj || chainAt[j] !== need) continue;
    upper += distance(a, pi + 1, i, b, pj + 1, j);
    pi = i;
    pj = j;
    need--;
  }
  return upper + distance(a, pi + 1, n, b, pj + 1, m);
}

/** The ids of s[0..n) of class c, last first (so a suffix of the text is a prefix of this). */
function groupReversed(s, n, cls, c, len) {
  const out = new Int32Array(len);
  for (let i = n - 1, q = 0; i >= 0; i--) if (cls[s[i]] === c) out[q++] = s[i];
  return out;
}

/** The most edits distance() searches before it settles for the trivial script. */
const DIST_MAX = 2000;

/** The edit distance of a[a0..a1) and b[b0..b1) (Myers, distance only), or a1 - a0 + b1 - b0 for a large gap. */
function distance(a, a0, a1, b, b0, b1) {
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
    a0++;
    b0++;
  }
  while (a1 > a0 && b1 > b0 && a[a1 - 1] === b[b1 - 1]) {
    a1--;
    b1--;
  }
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 || m === 0) return n + m;
  // A large gap is costly to diff exactly; deleting and inserting it all is still a script. The search's cost grows
  // as d squared (whatever n * m is, e.g. 1 line against 200000), so it stops at DIST_MAX edits, and a gap whose
  // distance must exceed DIST_MAX (at least |n - m|) is not searched at all.
  if (n * m > 4000000 || n - m > DIST_MAX || m - n > DIST_MAX) return n + m;
  const dMax = n + m < DIST_MAX ? n + m : DIST_MAX;
  const off = dMax + 1;
  let v = V;
  if (v.length < 2 * off + 2) v = V = new Int32Array(2 * off + 2);
  v[off + 1] = 0;
  for (let d = 0; d <= dMax; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return d;
    }
  }
  return n + m;
}

/**
 * The lower bound h and the upper bound U for search() on a (n lines) and b (m lines), both with ids < idCount.
 * Returns null when the texts share too few unique lines for the bounds to pay (unless always).
 *
 * h(x, y) bounds the edit distance g of a[x..n) and b[y..m) from below. g = |A'| + |B'| - 2 LCS(A', B'). The ids
 * fall in classes: found in one text only (never matched), anchors (once in each text), and the rest in GROUPS
 * groups. An LCS's matches of a class form a common subsequence of the two texts' subsequences of that class's
 * lines, so g is at least the sum over the classes of those subsequences' edit distances (each from the suffixes'
 * starts):
 *   - one text only: every line, O;
 *   - anchors: a matched anchor pair is one of a chain, so at least M_A + M_B - 2 min(L_A, L_B), M the anchors in
 *     the suffix and L the longest chain of anchor pairs in a[x..) (L_A) or b[y..) (L_B);
 *   - each group: its distance read from a table of the reversed subsequences' furthest points (distTable), and at
 *     least the gap |C_A - C_B| of its lines in the two suffixes (the table stops at the whole distance, past which
 *     that gap can be the larger).
 *
 * U is the length of a real script (chainUpper).
 */
function bounds(a, n, b, m, idCount, always) {
  const ca = counts(a, n, idCount);
  const cb = counts(b, m, idCount);
  const cls = new Uint8Array(idCount);
  const posB = new Int32Array(idCount);
  if (classify(b, m, ca, cb, cls, posB) * 4 < n + m && !always) return null;
  const SA = new Int32Array((n + 1) * W);
  const SB = new Int32Array((m + 1) * W);
  const chainAt = new Int32Array(m + 1);
  suffixA(a, n, m, cls, posB, chainAt, SA);
  suffixB(b, m, cls, chainAt, SB);
  const upper = chainUpper(a, n, b, m, cls, posB, chainAt, SA[2]);
  const tables = [];
  for (let g = 0; g < GROUPS; g++) {
    const p = groupReversed(a, n, cls, 2 + g, SA[3 + g]);
    const q = groupReversed(b, m, cls, 2 + g, SB[3 + g]);
    tables.push(distTable(p, q));
  }
  return { SA, SB, upper, t0: tables[0], t1: tables[1], t2: tables[2] };
}

/** The most entries a distTable keeps (the rows of d = 0 .. D hold (D + 1)(D + 2) / 2). */
const TABLE_MAX = 1 << 23;

/**
 * One row d of distTable into rows[w..]: returns the next w, negated less one when the end is reached. v[off + k]
 * holds row d - 1 on diagonals -(d - 1)..d - 1, with -2 just below them and -1 just above, so k = -d takes the
 * insertion and k = d the deletion without a test.
 */
function distRow(v, rows, w, d, off, p, n, q, m) {
  let done = false;
  let r = v[off - d - 1];
  for (let k = -d; k <= d; k += 2) {
    const ad = v[off + k + 1];
    let x = r + 1; // x = max(r + 1, ad), without a branch
    const t = ad - x;
    x += t & ~(t >> 31);
    r = ad;
    let y = x - k;
    while (x < n && y < m && p[x] === q[y]) {
      x++;
      y++;
    }
    v[off + k] = x;
    rows[w++] = x;
    if (x >= n && y >= m) done = true;
  }
  v[off - d - 2] = -2;
  v[off + d + 2] = -1;
  return done ? -w - 1 : w;
}

/**
 * Myers's furthest points of p into q, every row d = 0 .. D (D their edit distance), row d holding diagonals -d..d.
 * The grid is taken as unbounded (past either end no line matches), so a row's values are the true furthest points
 * and never fall from d - 2 to d on a diagonal. Returns { rows, D }, or null when the table would be too large.
 */
function distTable(p, q) {
  const n = p.length;
  const m = q.length;
  const off = n + m + 2;
  const v = new Int32Array(2 * off + 4);
  v[off - 1] = -2; // row 0 reads diagonal 1 of a row -1 as its start, x = 0
  v[off + 1] = 0;
  let rows = new Int32Array(4096);
  let w = 0;
  for (let d = 0; ; d++) {
    if (w + d + 1 > rows.length) {
      if (w + d + 1 > TABLE_MAX) return null;
      const r2 = new Int32Array(Math.min(TABLE_MAX, rows.length * 4));
      r2.set(rows);
      rows = r2;
    }
    w = distRow(v, rows, w, d, off, p, n, q, m);
    if (w < 0) return { rows, D: d };
  }
}

/** The edit distance of the first u lines of p and the first v of q, at least, by its distTable t (or null). */
function distAt(t, u, v) {
  const k = u - v;
  const dmin = k < 0 ? -k : k;
  if (t === null) return dmin;
  const D = t.D;
  if (dmin > D) return dmin;
  const rows = t.rows;
  // The first d = dmin + 2i whose furthest point on diagonal k reaches u (the points before it are no further).
  let lo = 0;
  let hi = ((D - dmin) >> 1) + 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const d = dmin + 2 * mid;
    if (rows[((d * (d + 1)) >> 1) + ((k + d) >> 1)] >= u) hi = mid;
    else lo = mid + 1;
  }
  return dmin + 2 * lo;
}

/** h(x, y) of bounds() for the point x on diagonal k. */
function lowerAt(x, k, bd) {
  const SA = bd.SA;
  const SB = bd.SB;
  const sa = x * W;
  const sb = (x - k) * W;
  const la = SA[sa + 2];
  const lb = SB[sb + 2];
  return SA[sa] + SB[sb] + SA[sa + 1] + SB[sb + 1] - 2 * (la < lb ? la : lb) + distAt(bd.t0, SA[sa + 3], SB[sb + 3]) + distAt(bd.t1, SA[sa + 4], SB[sb + 4]) + distAt(bd.t2, SA[sa + 5], SB[sb + 5]);
}

// ---------------------------------------------------------------- the search

/**
 * Myers's greedy search of a (n lines) into b (m lines) exactly as the reference runs it, returning the kept runs as
 * a flat array [x, y, len, ...] in order.
 *
 * Pruning (when bounds are given): row d keeps only diagonals k with |k - (n - m)| <= U - d (the cone), and drops an
 * outer cell (d, k) whose furthest point P has d + h(P) > U, as if dead.
 * Why the result is unchanged. Let T be the reference's cells and C ours; g(P) the edit distance from P to the end.
 * (i) Every C cell is dropped or at most its T cell (dropped below every value). By induction: our candidates are at
 * most the reference's, so after the snake (monotone in its start) so is our value, except where the reference's
 * neighbour sits on an edge (x = n, no deletion; y = m, no insertion) and ours sits below it, which would give us a
 * move the reference lacks. But an edge point's remaining edits are exactly its diagonal gap |k - (n - m)|, so a
 * neighbour on an edge inside the cone is relevant (ii) and exact, and one outside it is dropped.
 * (ii) Every relevant cell (d + g(T point) <= U) is exact: the neighbour T took (each one, on a tie) reaches its
 * point by one edit and a snake, so it is relevant at d - 1, exact by induction; with (i) our max equals the
 * reference's, and d + h <= d + g <= U keeps the cell (inside the cone too, g being at least the diagonal gap). The
 * same comparison picks the same neighbour when tracing back. Dropping fewer cells than the rule allows (only the
 * outer ones are tried) keeps (i) and (ii).
 * The end cell (D, n - m) is relevant, and no C cell reaches the end sooner, by (i); the traced path runs through
 * relevant cells only. If the pruned search ends without reaching the end (it cannot, U being a script's length),
 * the full search runs instead.
 */
function search(a, n, b, m, idCount) {
  let x0 = 0;
  while (x0 < n && x0 < m && a[x0] === b[x0]) x0++;
  if (x0 >= n && x0 >= m) return x0 > 0 ? Int32Array.of(0, 0, x0) : new Int32Array(0);
  let bd = n + m > 64 ? bounds(a, n, b, m, idCount, false) : null;
  let r = bd !== null ? runSearch(a, n, b, m, x0, bd, HIST_HARD) : null;
  if (r === null && bd === null) {
    // Without bounds the rows are kept whole, up to D^2 / 2 entries. A search that outgrows HIST_SOFT gets the bounds
    // after all, as pruning is then what keeps the rows' memory in check.
    r = runSearch(a, n, b, m, x0, null, HIST_SOFT);
    if (r === undefined) {
      bd = bounds(a, n, b, m, idCount, true);
      r = runSearch(a, n, b, m, x0, bd, HIST_HARD);
    }
  }
  if (r === null) r = runSearch(a, n, b, m, x0, null, HIST_HARD);
  // A large diff's rows are not kept for the next case (the runs returned are a copy). r is undefined when the rows
  // outgrew HIST_HARD: run() then hands the case to the reference.
  if (HIST.length > HIST_KEEP) HIST = new Int32Array(HIST_INIT);
  if (ROWS.length > ROWS_KEEP) ROWS = new Int32Array(ROWS_INIT);
  return r;
}

/**
 * One row of the search over diagonals k0..k1 (step 2), into h[w..]. The previous row sits in h too, j being the
 * index of its diagonal k0 - 1 (each row is padded with a -1 on either side, so its neighbours past either end read as
 * undefined). Returns 0, or 1 when diagonal st[3] reached the end; st[1], st[2] get the first and last defined
 * diagonals.
 */
function rowFull(h, w, j, k0, k1, a, n, b, m, st) {
  let nlo = 1;
  let nhi = -1;
  let r = h[j];
  for (let k = k0; k <= k1; k += 2) {
    const ad = h[++j];
    const canRemove = r >= 0 && r < n;
    const canAdd = ad >= 0 && ad - k - 1 < m;
    let x;
    if (canRemove) {
      x = r + 1;
      if (canAdd) {
        const t = ad - x; // x = max(x, ad), without a branch
        x += t & ~(t >> 31);
      }
    } else if (canAdd) {
      x = ad;
    } else {
      h[w++] = -1;
      r = ad;
      continue;
    }
    r = ad;
    let y = x - k;
    while (x < n && y < m && a[x] === b[y]) {
      x++;
      y++;
    }
    h[w++] = x;
    if (x >= n && y >= m) {
      st[3] = k;
      return 1;
    }
    if (nlo > nhi) nlo = k;
    nhi = k;
  }
  st[1] = nlo;
  st[2] = nhi;
  return 0;
}

/** Drops row d's outer cells (row at h[start..], first diagonal k0) whose points cannot reach the end within lim. */
function trimRow(h, start, k0, lim, bd, st) {
  let nlo = st[1];
  let nhi = st[2];
  while (nlo <= nhi) {
    const at = start + ((nlo - k0) >> 1);
    const x = h[at];
    if (x >= 0) {
      if (lowerAt(x, nlo, bd) <= lim) break;
      h[at] = -1;
    }
    nlo += 2;
  }
  while (nhi > nlo) {
    const at = start + ((nhi - k0) >> 1);
    const x = h[at];
    if (x >= 0) {
      if (lowerAt(x, nhi, bd) <= lim) break;
      h[at] = -1;
    }
    nhi -= 2;
  }
  st[1] = nlo;
  st[2] = nhi;
}

/**
 * The search's rows; returns the kept runs, null when a pruned search found nothing (see search()), or undefined when
 * the rows would outgrow limit entries of HIST (0: no limit).
 */
function runSearch(a, n, b, m, x0, bd, limit) {
  const maxEdit = n + m;
  let h = HIST;
  let rows = ROWS;
  const hasBounds = bd !== null;
  const U = hasBounds ? bd.upper : maxEdit;
  // Row 0: diagonal 0. rows holds per d: [index of the row's first entry in h, its first diagonal, its entries].
  h[0] = -1;
  h[1] = x0;
  h[2] = -1;
  rows[0] = 1;
  rows[1] = 0;
  rows[2] = 1;
  let lo = 0; // the defined diagonals of the last row
  let hi = 0;
  const kEnd = n - m;
  for (let d = 1; d <= maxEdit; d++) {
    let k0 = lo - 1;
    let k1 = hi + 1;
    if (hasBounds) {
      // The cone: a cell more than U - d diagonals from the end's can never get there in time.
      const span = U - d;
      if (k0 < kEnd - span) k0 = kEnd - span + ((kEnd - span - k0) & 1);
      if (k1 > kEnd + span) k1 = kEnd + span - ((k1 - kEnd - span) & 1);
      if (k0 > k1) return null;
    }
    const ps = rows[3 * d - 3];
    const pk0 = rows[3 * d - 2];
    const count = ((k1 - k0) >> 1) + 1;
    const start = ps + rows[3 * d - 1] + 2;
    if (start + count + 1 > h.length) {
      if (limit > 0 && start + count + 1 > limit) return undefined;
      h = growHist(start + count + 1, limit);
    }
    if (3 * d + 3 > rows.length) rows = growRows(rows);
    rows[3 * d] = start;
    rows[3 * d + 1] = k0;
    rows[3 * d + 2] = count;
    h[start - 1] = -1;
    if (rowFull(h, start, ps + ((k0 - 1 - pk0) >> 1), k0, k1, a, n, b, m, ST) === 1) return traceBack(h, rows, d, ST[3], n, m);
    h[start + count] = -1;
    if (hasBounds) trimRow(h, start, k0, U - d, bd, ST);
    lo = ST[1];
    hi = ST[2];
    if (lo > hi) return null; // nothing left: only a pruned search can get here
  }
  return null;
}

function growHist(need, limit) {
  let len = HIST.length;
  while (len < need) len *= 2;
  // Past 64M entries, grow no more than needed plus a quarter (a full doubling there costs 256 MB at a time), and
  // never past the limit.
  if (len > 1 << 26 && len > need + (need >> 2)) len = need + (need >> 2);
  if (limit > 0 && len > limit) len = limit;
  const h = new Int32Array(len);
  h.set(HIST);
  HIST = h;
  return h;
}

function growRows(rows) {
  const r2 = new Int32Array(rows.length * 2);
  r2.set(rows);
  ROWS = r2;
  return r2;
}

/** The kept runs [x, y, len, ...] of the path ending at diagonal k of row d, traced back through the rows. */
function traceBack(h, rows, d, k, n, m) {
  // At most one run per row and one more; written from the back, so the runs come out in order.
  const segs = new Int32Array(3 * d + 3);
  let at = segs.length;
  let xe = n;
  while (d > 0) {
    const ps = rows[3 * d - 3];
    const pk0 = rows[3 * d - 2];
    const pk1 = pk0 + 2 * (rows[3 * d - 1] - 1);
    const r = k - 1 >= pk0 && k - 1 <= pk1 ? h[ps + ((k - 1 - pk0) >> 1)] : -1;
    const ad = k + 1 >= pk0 && k + 1 <= pk1 ? h[ps + ((k + 1 - pk0) >> 1)] : -1;
    const canRemove = r >= 0 && r < n;
    const canAdd = ad >= 0 && ad - k - 1 < m;
    if (canRemove && !(canAdd && ad > r + 1)) {
      const xs = r + 1;
      if (xe > xs) {
        segs[--at] = xe - xs;
        segs[--at] = xs - k;
        segs[--at] = xs;
      }
      xe = r;
      k--;
    } else {
      if (xe > ad) {
        segs[--at] = xe - ad;
        segs[--at] = ad - k;
        segs[--at] = ad;
      }
      xe = ad;
      k++;
    }
    d--;
  }
  if (xe > 0) {
    segs[--at] = xe;
    segs[--at] = 0;
    segs[--at] = 0;
  }
  return segs.subarray(at);
}

// ---------------------------------------------------------------- the patch

/** The change runs [o, p, dels, ins] between the kept runs (the prefix, segs shifted by it, the suffix). */
function changes(segs, prefix, n, m, suffix) {
  const ch = [];
  let co = prefix;
  let cp = prefix;
  for (let i = 0; i < segs.length; i += 3) {
    const o2 = segs[i] + prefix;
    const p2 = segs[i + 1] + prefix;
    if (o2 > co || p2 > cp) ch.push(co, cp, o2 - co, p2 - cp);
    co = o2 + segs[i + 2];
    cp = p2 + segs[i + 2];
  }
  if (n - suffix > co || m - suffix > cp) ch.push(co, cp, n - suffix - co, m - suffix - cp);
  return ch;
}

/** The lines [from, to) of a text's parts, each with op before it, as the patch writes them. */
function lines(out, op, parts, from, to, bareAt) {
  for (let i = from; i < to; i++) out.push(i === bareAt ? op + parts[i] + '\n%\n' : op + parts[i] + '\n');
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const [a, b, pa, pb, bareA, bareB, idCount] = tokenize(input.old, input.new);
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const segs = search(a.subarray(prefix, n - suffix), n - prefix - suffix, b.subarray(prefix, m - suffix), m - prefix - suffix, idCount);
  // A diff too large for the rows' memory (see HIST_HARD), which pruning could not make small: the reference's own
  // answer, which needs far less memory (and far more time).
  if (segs === undefined) return referencePatch(input);
  return patch(changes(segs, prefix, n, m, suffix), pa, pb, n, m, bareA ? n - 1 : -1, bareB ? m - 1 : -1);
}

/** The reference's answer, its module loaded on first use only (require of an ES module, node 22.12 and later). */
function referencePatch(input) {
  return createRequire(import.meta.url)('./vendor/makefun-diff/index.js').diffPatch(input);
}

/** The patch of the change runs ch (old text's parts pa, n lines; new's pb, m lines; bareAt a bare last line or -1). */
function patch(ch, pa, pb, n, m, bareAtA, bareAtB) {
  // Hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const out = [''];
  let hunks = 0;
  let deleted = 0;
  let inserted = 0;
  const nc = ch.length;
  let i = 0;
  while (i < nc) {
    let j = i;
    while (j + 4 < nc && ch[j + 4] - (ch[j] + ch[j + 2]) <= 2 * CONTEXT) j += 4;
    hunks++;
    const fo = ch[i];
    const fp = ch[i + 1];
    const oldStart = fo > CONTEXT ? fo - CONTEXT : 0;
    const newStart = fp - (fo - oldStart);
    const lastEndO = ch[j] + ch[j + 2];
    const after = n - lastEndO < CONTEXT ? n - lastEndO : CONTEXT;
    const oldEnd = lastEndO + after;
    const newEnd = ch[j + 1] + ch[j + 3] + after;
    out.push('@ ' + (oldStart + 1) + ' ' + (oldEnd - oldStart) + ' ' + (newStart + 1) + ' ' + (newEnd - newStart) + '\n');
    let at = oldStart;
    for (let c = i; c <= j; c += 4) {
      const o = ch[c];
      const p = ch[c + 1];
      const de = o + ch[c + 2];
      lines(out, '=', pa, at, o, bareAtA);
      lines(out, '-', pa, o, de, bareAtA);
      lines(out, '+', pb, p, p + ch[c + 3], bareAtB);
      deleted += ch[c + 2];
      inserted += ch[c + 3];
      at = de;
    }
    lines(out, '=', pa, at, oldEnd, bareAtA);
    i = j + 4;
  }
  out[0] = 'makefun-diff/1 old=' + n + ' new=' + m + ' hunks=' + hunks + ' deleted=' + deleted + ' inserted=' + inserted + '\n';
  return out.join('');
}

// ---------------------------------------------------------------- warm-up

// A small diff that runs every path above once (both texts bare-ended, repeated lines, moved and changed lines, the
// bounds and the pruned search), so V8 has type feedback for all of them before it compiles them for the cases.
{
  const old = [];
  for (let i = 0; i < 160; i++) old.push(i % 9 === 0 ? '' : i % 13 === 0 ? '}' : `w${i}`);
  const neu = old.slice();
  neu.splice(20, 3);
  neu.splice(50, 0, 'x1', '', 'x2');
  neu[90] = 'y';
  neu.splice(120, 0, ...neu.splice(100, 6));
  run({ old: old.join('\n'), new: neu.join('\n') });
  run({ old: old.join('\n') + '\n', new: neu.join('\n') + '\n' });
  run({ old: 'a\nb\n', new: 'a\nc' });
}
