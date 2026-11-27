// A faster drop-in for makefun-diff 1.0.0's diffPatch (vendor/makefun-diff/index.js states the rule in its header):
// run({ old, new }) returns the very same patch string.
//
// 1. Every line becomes a small integer id (equal lines share one; a last line with no "\n" never equals one with).
// 2. The common prefix and suffix are cut, as the reference cuts them.
// 3. Myers's greedy search runs on Int32Arrays with the reference's tie-break (the deletion on a tie) and edge rules
//    (no move past either end, a diagonal with no move left is dropped). Each d's row of furthest points is kept, and
//    the chosen path is traced back from the end instead of being built as linked lists while searching.
// 4. The search skips cells that cannot matter, exactly (see search() for the proof): with U >= D an upper bound on
//    the edit distance (the length of a real script: an increasing chain of lines unique in both texts, with every
//    gap between chain lines diffed exactly) and h(P) <= g(P) a lower bound on the edits left from a point P to the
//    end, a cell whose point P has d + h(P) > U is dropped like a dead diagonal. Every cell the reference's result
//    depends on keeps its exact value, so the traced path is the reference's.

const CONTEXT = 3;

let HIST = new Int32Array(1 << 21); // every row's furthest x, rows back to back
let V = new Int32Array(1 << 16); // the current furthest x on each diagonal (index offset + k)
let ROWS = new Int32Array(3 << 13); // per d: [start of the row in HIST, its first diagonal, its entries]

/**
 * Both texts' lines as ids. Returns [idsA, idsB, partsA, partsB, bareA, bareB, idCount]: parts are the texts split at
 * "\n", bare whether a text's last line has no "\n". A last line with no newline never equals a line with one, so
 * it is keyed apart ("\n" + the line; no part holds a "\n").
 *
 * The old text's lines go through a Map. Most of the new text's lines equal the old line the two texts line up at,
 * so each is first compared with that line (and the one after), and only when neither is equal looked up; a line
 * found once in the old text then lines the texts up again just after it. Whatever lines up where, an id is only
 * ever taken from an equal line or from the Map, so the ids are the same.
 */
function tokenize(oldText, newText) {
  const pa = oldText.split('\n');
  const pb = newText.split('\n');
  const fa = pa.length - 1; // lines with a "\n"
  const fb = pb.length - 1;
  const bareA = pa[fa] !== '';
  const bareB = pb[fb] !== '';
  const na = bareA ? fa + 1 : fa;
  const nb = bareB ? fb + 1 : fb;
  const a = new Int32Array(na);
  const b = new Int32Array(nb);
  const map = new Map();
  // once[id]: the old line holding the id when it is found there once, -2 when more often, -1 when never.
  const once = new Int32Array(na + nb + 1);
  let next = 0;
  for (let i = 0; i < fa; i++) {
    const s = pa[i];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
      once[id] = i;
    } else once[id] = -2;
    a[i] = id;
  }
  if (bareA) {
    const key = '\n' + pa[fa];
    const id = next++;
    map.set(key, id);
    once[id] = -1;
    a[fa] = id;
  }
  let i = 0;
  for (let j = 0; j < fb; j++) {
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
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
      once[id] = -1;
    } else if (once[id] >= 0) i = once[id] + 1;
    b[j] = id;
  }
  if (bareB) {
    const key = '\n' + pb[fb];
    let id = map.get(key);
    if (id === undefined) id = next++;
    b[fb] = id;
  }
  return [a, b, pa, pb, bareA, bareB, next];
}

function growHist(need) {
  let len = HIST.length;
  while (len < need) len *= 2;
  const h = new Int32Array(len);
  h.set(HIST);
  HIST = h;
  return h;
}

/** The edit distance of a[a0..a1) and b[b0..b1) (Myers, distance only). */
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
  // A large gap with nothing in common is costly to diff exactly; deleting and inserting it all is still a script.
  if (n * m > 4000000) return n + m;
  const off = n + m + 1;
  let v = V;
  if (v.length < 2 * off + 2) v = V = new Int32Array(2 * off + 2);
  v[off + 1] = 0;
  for (let d = 0; d <= n + m; d++) {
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
 * Returns null when the texts share too few unique lines for the bounds to pay.
 *
 * h(x, y) bounds the edit distance g of a[x..n) and b[y..m) from below. g = |A'| + |B'| - 2 LCS(A', B'). Split the
 * ids in three groups: those found in one text only (never matched), anchors (once in each text) and the rest. An
 * LCS's matches of a group form a common subsequence of the two texts' subsequences of that group's lines, so
 *   g >= OA[x] + OB[y] + gAnchor(MA[x], MB[y]) + gOther(RA[x], RB[y]),
 * where OA, MA, RA count a[x..n)'s lines of each group (OB, MB, RB b[y..m)'s), and gAnchor(u, v) is the edit distance
 * of the last u anchor lines of a and the last v of b (gOther the same for the other group). An anchor pair matched
 * is one of a chain, so gAnchor >= MA + MB - 2 min(LA, LB), LA (LB) the longest chain of anchor pairs in a[x..)
 * (b[y..)). gOther is read from a table of the reversed subsequences' furthest points (distTable), which stops at
 * their whole distance, so past it a weaker bound, |RA - RB|, can be the larger; h takes the larger.
 *
 * U is the length of a real script: the longest anchor chain kept, each gap between two of its lines diffed exactly.
 */
function bounds(a, n, b, m, idCount) {
  const ca = new Int32Array(idCount);
  const cb = new Int32Array(idCount);
  for (let i = 0; i < n; i++) ca[a[i]]++;
  for (let j = 0; j < m; j++) cb[b[j]]++;
  // Where each anchor id sits in b.
  const posB = new Int32Array(idCount);
  let anchors = 0;
  for (let j = 0; j < m; j++) {
    const id = b[j];
    if (ca[id] === 1 && cb[id] === 1) {
      posB[id] = j;
      anchors++;
    }
  }
  if (anchors * 4 < n + m) return null;
  const OA = new Int32Array(n + 1);
  const MA = new Int32Array(n + 1);
  const RA = new Int32Array(n + 1);
  const LA = new Int32Array(n + 1);
  const OB = new Int32Array(m + 1);
  const MB = new Int32Array(m + 1);
  const RB = new Int32Array(m + 1);
  const LB = new Int32Array(m + 1);
  // chainAt[j]: the longest chain starting at the anchor at b[j]. A Fenwick tree over b's positions, reversed, holds
  // the longest chain starting at an anchor at or after a position.
  const chainAt = new Int32Array(m + 1);
  const fw = new Int32Array(m + 2);
  for (let i = n - 1; i >= 0; i--) {
    const id = a[i];
    const cbi = cb[id];
    let o = OA[i + 1];
    let an = MA[i + 1];
    let r = RA[i + 1];
    let l = LA[i + 1];
    if (cbi === 0) o++;
    else if (cbi === 1 && ca[id] === 1) {
      an++;
      const j = posB[id];
      let best = 0;
      for (let t = m - 1 - j; t > 0; t -= t & -t) if (fw[t] > best) best = fw[t];
      const len = best + 1;
      chainAt[j] = len;
      for (let t = m - j; t <= m; t += t & -t) if (fw[t] < len) fw[t] = len;
      if (len > l) l = len;
    } else r++;
    OA[i] = o;
    MA[i] = an;
    RA[i] = r;
    LA[i] = l;
  }
  for (let j = m - 1; j >= 0; j--) {
    const id = b[j];
    const cai = ca[id];
    let o = OB[j + 1];
    let an = MB[j + 1];
    let r = RB[j + 1];
    let l = LB[j + 1];
    if (cai === 0) o++;
    else if (cai === 1 && cb[id] === 1) {
      an++;
      if (chainAt[j] > l) l = chainAt[j];
    } else r++;
    OB[j] = o;
    MB[j] = an;
    RB[j] = r;
    LB[j] = l;
  }
  // U: the chain itself, longest first, each gap between two of its lines diffed exactly.
  let need = LA[0];
  let pi = -1;
  let pj = -1;
  let upper = 0;
  for (let i = 0; i < n && need > 0; i++) {
    const id = a[i];
    if (ca[id] !== 1 || cb[id] !== 1) continue;
    const j = posB[id];
    if (j <= pj || chainAt[j] !== need) continue;
    upper += distance(a, pi + 1, i, b, pj + 1, j);
    pi = i;
    pj = j;
    need--;
  }
  upper += distance(a, pi + 1, n, b, pj + 1, m);
  // The other group's subsequences, reversed (so a suffix of a text is a prefix of its reversed subsequence).
  const otA = new Int32Array(RA[0]);
  for (let i = n - 1, q = 0; i >= 0; i--) {
    const id = a[i];
    const cbi = cb[id];
    if (cbi !== 0 && !(cbi === 1 && ca[id] === 1)) otA[q++] = id;
  }
  const otB = new Int32Array(RB[0]);
  for (let j = m - 1, q = 0; j >= 0; j--) {
    const id = b[j];
    const cai = ca[id];
    if (cai !== 0 && !(cai === 1 && cb[id] === 1)) otB[q++] = id;
  }
  const tOther = distTable(otA, otB);
  return { OA, MA, RA, LA, OB, MB, RB, LB, upper, tOther };
}

/** The most entries a distTable keeps (the rows of d = 0 .. D hold (D + 1)(D + 2) / 2). */
const TABLE_MAX = 1 << 23;

/**
 * Myers's furthest points of p into q, every row d = 0 .. D (D their edit distance), row d holding diagonals -d..d.
 * The grid is taken as unbounded (past either end no line matches), so a row's values are the true furthest points
 * and never fall from d - 2 to d on a diagonal. Returns { rows, D }, or null when the table would be too large.
 */
function distTable(p, q) {
  const n = p.length;
  const m = q.length;
  const off = n + m + 2;
  const v = new Int32Array(2 * off + 2);
  let rows = new Int32Array(1024);
  let w = 0;
  for (let d = 0; ; d++) {
    if (w + d + 1 > rows.length) {
      if (w + d + 1 > TABLE_MAX) return null;
      const r2 = new Int32Array(Math.min(TABLE_MAX, rows.length * 4));
      r2.set(rows);
      rows = r2;
    }
    let done = false;
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (d === 0) x = 0;
      else if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && p[x] === q[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      rows[w++] = x;
      if (x >= n && y >= m) done = true;
    }
    if (done) return { rows, D: d };
  }
}

/** The edit distance of the first u lines of p and the first v of q, at least, by its distTable t. */
function distAt(t, u, v) {
  const k = u - v;
  const dmin = k < 0 ? -k : k;
  const D = t.D;
  if (dmin > D) return dmin;
  const rows = t.rows;
  // The first d = dmin + 2i whose furthest point on diagonal k reaches u (the points before it are no further).
  let lo = 0;
  let hi = ((D - dmin) >> 1) + 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const d = dmin + 2 * mid;
    if (rows[(d * (d + 1)) / 2 + ((k + d) >> 1)] >= u) hi = mid;
    else lo = mid + 1;
  }
  return dmin + 2 * lo;
}

/**
 * Myers's greedy search of a (n lines) into b (m lines) exactly as the reference runs it, returning the kept runs as
 * a flat array [x, y, len, ...] in order.
 *
 * Pruning (when bounds are given): a cell (d, k) whose furthest point P has d + h(P) > U is dropped (as if dead).
 * Why the result is unchanged. Let T be the reference's cells and C ours; g(P) the edit distance from P to the end.
 * (i) Every C cell is dropped or at most its T cell (dropped below every value). By induction: our candidates are at
 * most the reference's, so after the snake (monotone in its start) so is our value, except where the reference's
 * neighbour sits on an edge (x = n, no deletion; y = m, no insertion) and ours sits below it, which would give us a
 * move the reference lacks. But an edge point's remaining edits are exactly its diagonal gap |k - (n - m)|, so a
 * neighbour on an edge with d + gap <= U is relevant (ii) and exact, and one with d + gap > U is dropped by every
 * h >= gap.
 * (ii) Every relevant cell (d + g(T point) <= U) is exact: the neighbour T took (each one, on a tie) reaches its
 * point by one edit and a snake, so it is relevant at d - 1, exact by induction; with (i) our max equals the
 * reference's, and d + h <= d + g <= U keeps the cell. The same comparison picks the same neighbour when tracing.
 * The end cell (D, n - m) is relevant, and no C cell reaches the end sooner, by (i); the traced path runs through
 * relevant cells only. If the pruned search ends without reaching the end (it cannot, U being a script's length),
 * the full search runs instead.
 */
function search(a, n, b, m, idCount) {
  let x0 = 0;
  while (x0 < n && x0 < m && a[x0] === b[x0]) x0++;
  if (x0 >= n && x0 >= m) return x0 > 0 ? [0, 0, x0] : [];
  const bd = n + m > 64 ? bounds(a, n, b, m, idCount) : null;
  if (bd !== null) {
    const r = run_search(a, n, b, m, x0, bd);
    if (r !== null) return r;
  }
  return run_search(a, n, b, m, x0, null);
}

const ST = new Int32Array(4); // a row's outcome: [reached the end, first kept diagonal, last kept diagonal, end diagonal]

/** h(x, y) of bounds() for the point x on diagonal k. */
function lowerAt(x, k, bd) {
  const y = x - k;
  let h = bd.OA[x] + bd.OB[y];
  const la = bd.LA[x];
  const lb = bd.LB[y];
  h += bd.MA[x] + bd.MB[y] - 2 * (la < lb ? la : lb);
  const ra = bd.RA[x];
  const rb = bd.RB[y];
  let ho = ra < rb ? rb - ra : ra - rb;
  if (bd.tOther !== null) {
    const t = distAt(bd.tOther, ra, rb);
    if (t > ho) ho = t;
  }
  return h + ho;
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

function run_search(a, n, b, m, x0, bd) {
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
  let endD = -1;
  let endK = 0;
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
    if (start + count + 1 > h.length) h = growHist(start + count + 1);
    if (3 * d + 3 > rows.length) {
      const r2 = new Int32Array(rows.length * 2);
      r2.set(rows);
      rows = ROWS = r2;
    }
    rows[3 * d] = start;
    rows[3 * d + 1] = k0;
    rows[3 * d + 2] = count;
    h[start - 1] = -1;
    if (rowFull(h, start, ps + ((k0 - 1 - pk0) >> 1), k0, k1, a, n, b, m, ST) === 1) {
      endD = d;
      endK = ST[3];
      break;
    }
    h[start + count] = -1;
    let nlo = ST[1];
    let nhi = ST[2];
    if (hasBounds) {
      // Drop the row's outer cells whose points cannot reach the end within U edits (see search()).
      const lim = U - d;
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
    }
    if (nlo > nhi) return null; // nothing left: only a pruned search can get here
    lo = nlo;
    hi = nhi;
  }
  if (endD < 0) return null;
  // Trace back.
  const rev = [];
  let d = endD;
  let k = endK;
  let xe = n;
  while (d > 0) {
    const ps = rows[3 * d - 3];
    const pk0 = rows[3 * d - 2];
    const pk1 = pk0 + 2 * (rows[3 * d - 1] - 1);
    const r = k - 1 >= pk0 && k - 1 <= pk1 ? h[ps + ((k - 1 - pk0) >> 1)] : -1;
    const ad = k + 1 >= pk0 && k + 1 <= pk1 ? h[ps + ((k + 1 - pk0) >> 1)] : -1;
    const canRemove = r >= 0 && r < n;
    const canAdd = ad >= 0 && ad - k - 1 < m;
    let xs;
    if (canRemove && !(canAdd && ad > r + 1)) {
      xs = r + 1;
      if (xe > xs) rev.push(xs, xs - k, xe - xs);
      xe = r;
      k--;
    } else {
      xs = ad;
      if (xe > xs) rev.push(xs, xs - k, xe - xs);
      xe = ad;
      k++;
    }
    d--;
  }
  if (xe > 0) rev.push(0, 0, xe);
  const segs = [];
  for (let i = rev.length - 3; i >= 0; i -= 3) segs.push(rev[i], rev[i + 1], rev[i + 2]);
  return segs;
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

  // Changes [o, p, dels, ins]: the gaps between kept runs (the prefix, the search's, the suffix).
  const ch = [];
  let co = prefix;
  let cp = prefix;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < segs.length; i += 3) {
    const o2 = segs[i] + prefix;
    const p2 = segs[i + 1] + prefix;
    if (o2 > co || p2 > cp) {
      ch.push(co, cp, o2 - co, p2 - cp);
      deleted += o2 - co;
      inserted += p2 - cp;
    }
    co = o2 + segs[i + 2];
    cp = p2 + segs[i + 2];
  }
  if (n - suffix > co || m - suffix > cp) {
    ch.push(co, cp, n - suffix - co, m - suffix - cp);
    deleted += n - suffix - co;
    inserted += m - suffix - cp;
  }

  const lineA = (i) => (i === n - 1 && bareA ? pa[i] + '\n%\n' : pa[i] + '\n');
  const lineB = (i) => (i === m - 1 && bareB ? pb[i] + '\n%\n' : pb[i] + '\n');

  // Hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  let body = '';
  let hunks = 0;
  const nc = ch.length;
  let i = 0;
  while (i < nc) {
    let j = i;
    while (j + 4 < nc && ch[j + 4] - (ch[j] + ch[j + 2]) <= 2 * CONTEXT) j += 4;
    hunks++;
    const fo = ch[i];
    const fp = ch[i + 1];
    const oldStart = Math.max(0, fo - CONTEXT);
    const newStart = fp - (fo - oldStart);
    const lastEndO = ch[j] + ch[j + 2];
    const after = Math.min(CONTEXT, n - lastEndO);
    const oldEnd = lastEndO + after;
    const newEnd = ch[j + 1] + ch[j + 3] + after;
    body += `@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`;
    let at = oldStart;
    for (let c = i; c <= j; c += 4) {
      const o = ch[c];
      const p = ch[c + 1];
      for (; at < o; at++) body += '=' + lineA(at);
      const de = o + ch[c + 2];
      for (let t = o; t < de; t++) body += '-' + lineA(t);
      const ie = p + ch[c + 3];
      for (let t = p; t < ie; t++) body += '+' + lineB(t);
      at = de;
    }
    for (; at < oldEnd; at++) body += '=' + lineA(at);
    i = j + 4;
  }
  return `makefun-diff/1 old=${n} new=${m} hunks=${hunks} deleted=${deleted} inserted=${inserted}\n` + body;
}
