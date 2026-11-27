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
let ROWS = new Int32Array(1 << 14); // per d: [start of the row in HIST, its first diagonal]

/** Both texts' lines as ids. Returns [idsA, idsB, partsA, partsB, bareA, bareB, idCount]. */
function tokenize(oldText, newText) {
  const pa = oldText.split('\n');
  const pb = newText.split('\n');
  const map = new Map();
  let next = 0;
  const conv = (parts) => {
    const full = parts.length - 1;
    const last = parts[full];
    const bare = last !== '';
    const ids = new Int32Array(bare ? full + 1 : full);
    for (let i = 0; i < full; i++) {
      const s = parts[i];
      let id = map.get(s);
      if (id === undefined) {
        id = next++;
        map.set(s, id);
      }
      ids[i] = id;
    }
    if (bare) {
      // A last line with no newline never equals a line with one: key it apart ("\n" never occurs in a part).
      const key = '\n' + last;
      let id = map.get(key);
      if (id === undefined) {
        id = next++;
        map.set(key, id);
      }
      ids[full] = id;
    }
    return [ids, bare];
  };
  const [a, bareA] = conv(pa);
  const [b, bareB] = conv(pb);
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
 * h(x, y) bounds the edit distance g of a[x..n) and b[y..m) from below. g = |A'| + |B'| - 2 LCS(A', B'), and an LCS
 * matches, of the ids in each group below, at most:
 *   - ids found in only one text: none, so all their lines count (OA, OB);
 *   - ids once in each text (anchors): an increasing chain of anchor pairs, at most the longest chain among the
 *     anchors in a[x..) (LA) and among those in b[y..) (LB), so their lines count but for 2 min(LA, LB) (MA, MB);
 *   - every other id: at most as many as the fewer of the group's lines, so |RA - RB| count.
 * h(x, y) = OA[x] + MA[x] + OB[y] + MB[y] - 2 min(LA[x], LB[y]) + |RA[x] - RB[y]|, which is at least the diagonal
 * gap |(n - x) - (m - y)| as well.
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
  // SA[x] = OA + MA, RA[x], LA[x] over a[x..n); the same for b. chainAt[j]: the longest chain starting at the anchor
  // at b[j] (0 when b[j] is no anchor).
  const SA = new Int32Array(n + 1);
  const RA = new Int32Array(n + 1);
  const LA = new Int32Array(n + 1);
  const SB = new Int32Array(m + 1);
  const RB = new Int32Array(m + 1);
  const LB = new Int32Array(m + 1);
  const chainAt = new Int32Array(m + 1);
  // A Fenwick tree over b's positions, reversed, of the longest chain starting at an anchor at or after a position.
  const fw = new Int32Array(m + 2);
  for (let i = n - 1; i >= 0; i--) {
    const id = a[i];
    const cbi = cb[id];
    let s = SA[i + 1];
    let r = RA[i + 1];
    let l = LA[i + 1];
    if (cbi === 0) s++;
    else if (cbi === 1 && ca[id] === 1) {
      s++;
      const j = posB[id];
      // the longest chain starting after b[j]: max over positions j' > j, i.e. reversed indices 1..m-1-j
      let best = 0;
      for (let t = m - 1 - j; t > 0; t -= t & -t) if (fw[t] > best) best = fw[t];
      const len = best + 1;
      chainAt[j] = len;
      for (let t = m - j; t <= m; t += t & -t) if (fw[t] < len) fw[t] = len;
      if (len > l) l = len;
    } else r++;
    SA[i] = s;
    RA[i] = r;
    LA[i] = l;
  }
  for (let j = m - 1; j >= 0; j--) {
    const id = b[j];
    const cai = ca[id];
    let s = SB[j + 1];
    let r = RB[j + 1];
    let l = LB[j + 1];
    if (cai === 0) s++;
    else if (cai === 1 && cb[id] === 1) {
      s++;
      if (chainAt[j] > l) l = chainAt[j];
    } else r++;
    SB[j] = s;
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
  return { SA, RA, LA, SB, RB, LB, upper };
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
function lowerAt(x, k, SA, RA, LA, SB, RB, LB) {
  const y = x - k;
  const la = LA[x];
  const lb = LB[y];
  const ra = RA[x] - RB[y];
  return SA[x] + SB[y] - 2 * (la < lb ? la : lb) + (ra < 0 ? -ra : ra);
}

/** One row of the search over diagonals k0..k1 (step 2), written to v and to h from w on. Returns the next w; st gets
 * [reached the end, first defined diagonal, last defined diagonal, end diagonal]. */
function rowFull(v, h, w, k0, k1, offset, a, n, b, m, st) {
  let nlo = 1;
  let nhi = -1;
  st[0] = 0;
  for (let k = k0; k <= k1; k += 2) {
    const r = v[offset + k - 1];
    const ad = v[offset + k + 1];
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
      v[offset + k] = -1;
      h[w++] = -1;
      continue;
    }
    let y = x - k;
    while (x < n && y < m && a[x] === b[y]) {
      x++;
      y++;
    }
    v[offset + k] = x;
    h[w++] = x;
    if (x >= n && y >= m) {
      st[0] = 1;
      st[3] = k;
      return w;
    }
    if (nlo > nhi) nlo = k;
    nhi = k;
  }
  st[1] = nlo;
  st[2] = nhi;
  return w;
}

function run_search(a, n, b, m, x0, bd) {
  const maxEdit = n + m;
  const offset = maxEdit + 2;
  let v = V;
  if (v.length < 2 * offset + 2) v = V = new Int32Array(2 * offset + 2);
  let h = HIST;
  let rows = ROWS;
  const hasBounds = bd !== null;
  const SA = hasBounds ? bd.SA : null;
  const RA = hasBounds ? bd.RA : null;
  const LA = hasBounds ? bd.LA : null;
  const SB = hasBounds ? bd.SB : null;
  const RB = hasBounds ? bd.RB : null;
  const LB = hasBounds ? bd.LB : null;
  const U = hasBounds ? bd.upper : maxEdit;
  // Row 0: diagonal 0.
  v[offset - 2] = -1;
  v[offset] = x0;
  v[offset + 2] = -1;
  v[offset - 1] = -1;
  v[offset + 1] = -1;
  h[0] = x0;
  rows[0] = 0;
  rows[1] = 0;
  let lo = 0; // the defined diagonals of the last row
  let hi = 0;
  let w = 1;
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
    if (w + ((k1 - k0) >> 1) + 1 > h.length) h = growHist(w + ((k1 - k0) >> 1) + 1);
    if (2 * d + 2 > rows.length) {
      const r2 = new Int32Array(rows.length * 2);
      r2.set(rows);
      rows = ROWS = r2;
    }
    const start = w;
    rows[2 * d] = w;
    rows[2 * d + 1] = k0;
    w = rowFull(v, h, w, k0, k1, offset, a, n, b, m, ST);
    if (ST[0] === 1) {
      endD = d;
      endK = ST[3];
      break;
    }
    let nlo = ST[1];
    let nhi = ST[2];
    if (hasBounds) {
      // Drop the row's outer cells whose points cannot reach the end within U edits (see search()).
      const lim = U - d;
      while (nlo <= nhi) {
        const x = v[offset + nlo];
        if (x >= 0) {
          if (lowerAt(x, nlo, SA, RA, LA, SB, RB, LB) <= lim) break;
          v[offset + nlo] = -1;
          h[start + ((nlo - k0) >> 1)] = -1;
        }
        nlo += 2;
      }
      while (nhi > nlo) {
        const x = v[offset + nhi];
        if (x >= 0) {
          if (lowerAt(x, nhi, SA, RA, LA, SB, RB, LB) <= lim) break;
          v[offset + nhi] = -1;
          h[start + ((nhi - k0) >> 1)] = -1;
        }
        nhi -= 2;
      }
    }
    if (nlo > nhi) return null; // nothing left: only a pruned search can get here
    lo = nlo;
    hi = nhi;
    // The next row reads diagonals lo - 2 .. hi + 2 of this one; those two edges may hold stale values.
    v[offset + lo - 2] = -1;
    v[offset + hi + 2] = -1;
  }
  if (endD < 0) return null;
  // Trace back.
  const rev = [];
  let d = endD;
  let k = endK;
  let xe = n;
  while (d > 0) {
    const ps = rows[2 * (d - 1)];
    const pk0 = rows[2 * (d - 1) + 1];
    const pk1 = pk0 + 2 * (rows[2 * d] - ps - 1);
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
