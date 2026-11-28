// Fuzz solve.js against the vendored reference makefun-diff 1.0.0 (vendor/makefun-diff/index.js).
// node tools/fuzz.mjs [small] [generator-cases] [seed] [medium] [skewed]
// Generator cases are drawn by the competition's own generator, read from its kit (MAKEFUN_KIT, by default
// ~/.makefun/kits/diff-speed-01-run-20261126-kit); without the kit they are skipped.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diffPatch } from '../vendor/makefun-diff/index.js';
import { run } from '../solve.js';

const KIT = process.env.MAKEFUN_KIT ?? join(homedir(), '.makefun/kits/diff-speed-01-run-20261126-kit');
const GEN = join(KIT, 'program/generator');
const hasKit = existsSync(join(GEN, 'subject/diff-pairs.mjs'));
const { generate } = hasKit ? await import(pathToFileURL(join(GEN, 'subject/diff-pairs.mjs')).href) : {};
const { streamFor } = hasKit ? await import(pathToFileURL(join(GEN, 'rng.ts')).href) : {};

const SMALL = Number(process.argv[2] ?? 20000);
const BIG = hasKit ? Number(process.argv[3] ?? 4) : 0;
if (!hasKit) console.log('no kit at', KIT, '- generator cases skipped');
let s = Number(process.argv[4] ?? Date.now()) >>> 0 || 1;
console.log('seed', s);
const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

function check(input, label) {
  const want = diffPatch(input);
  const got = run(input);
  if (got !== want) {
    console.error('MISMATCH', label, JSON.stringify(input).slice(0, 2000));
    let i = 0; while (got[i] === want[i]) i++;
    console.error('at', i, JSON.stringify(want.slice(Math.max(0, i - 80), i + 80)), JSON.stringify(got.slice(Math.max(0, i - 80), i + 80)));
    process.exit(1);
  }
}

const ALPH = ['a', 'b', 'c', '', 'a\r', 'd', 'e', 'f', 'g', 'h', '}', 'é', '\u{1F600}', '\ud800'];
function text(len, alph) {
  const lines = [];
  for (let i = 0; i < len; i++) lines.push(ALPH[ri(0, alph - 1)]);
  let t = lines.join('\n');
  const end = ri(0, 2);
  if (end === 0) t += '\n'; else if (end === 1 && t !== '') t += '\n\n';
  return t;
}
function mutate(t, alph) {
  const lines = t.split('\n');
  const edits = ri(0, 6);
  for (let e = 0; e < edits; e++) {
    const at = ri(0, lines.length);
    const op = ri(0, 2);
    if (op === 0) lines.splice(at, ri(1, 3));
    else if (op === 1) lines.splice(at, 0, ...Array.from({ length: ri(1, 3) }, () => ALPH[ri(0, alph - 1)]));
    else if (at < lines.length) lines[at] = ALPH[ri(0, alph - 1)];
  }
  return lines.join('\n');
}

const fixed = [['', ''], ['', 'a'], ['a', ''], ['a', 'a'], ['a', 'a\n'], ['a\n', 'a'], ['\n', ''], ['\n', '\n\n'], ['a\r\nb', 'a\nb'], ['x\ny', 'y\nx']];
for (const [o, n] of fixed) check({ old: o, new: n }, 'fixed');

for (let it = 0; it < SMALL; it++) {
  const alph = ri(1, ALPH.length);
  const len = ri(0, it % 10 === 0 ? 200 : 25);
  const o = text(len, alph);
  const n = rnd() < 0.5 ? mutate(o, alph) : text(ri(0, 25), alph);
  check({ old: o, new: n }, `small ${it}`);
  if (rnd() < 0.1) check({ old: n, new: o }, `small-rev ${it}`);
}
console.log('small ok', SMALL);

// Medium cases: mostly unique lines (so the pruned search runs), repeated lines, moved blocks, both edges.
const MED = Number(process.argv[5] ?? 2000);
const REP = ['', '}', '  }', 'end', '#'];
for (let it = 0; it < MED; it++) {
  const len = ri(20, it % 50 === 0 ? 3000 : 400);
  const rep = rnd() * 0.6;
  const old = [];
  for (let i = 0; i < len; i++) old.push(rnd() < rep ? REP[ri(0, REP.length - 1)] : `l${ri(0, len * 4)}`);
  const neu = old.slice();
  const edits = ri(0, Math.max(1, len >> ri(2, 5)));
  for (let e = 0; e < edits; e++) {
    const at = ri(0, neu.length);
    const op = ri(0, 5);
    if (op === 0) neu.splice(at, ri(1, 4));
    else if (op === 1) neu.splice(at, 0, ...Array.from({ length: ri(1, 3) }, () => (rnd() < rep ? REP[ri(0, 4)] : `n${ri(0, 1e6)}`)));
    else if (op === 2 && at < neu.length) neu[at] = `r${ri(0, 1e6)}`;
    else if (op === 3) { const blk = neu.splice(at, ri(2, 20)); neu.splice(ri(0, neu.length), 0, ...blk); }
    else if (op === 4 && at + 1 < neu.length) { const t = neu[at]; neu[at] = neu[at + 1]; neu[at + 1] = t; }
    else neu.splice(at, 0, neu[at] ?? 'x');
  }
  const fin = (ls) => { const e = ri(0, 2); return e === 0 ? ls.join('\n') : ls.join('\n') + '\n'; };
  const crlf = rnd() < 0.2;
  const cr = (ls) => (crlf ? ls.map((l) => (rnd() < 0.01 ? l : l + '\r')) : ls);
  const input = rnd() < 0.5 ? { old: fin(cr(old)), new: fin(cr(neu)) } : { old: fin(cr(neu)), new: fin(cr(old)) };
  check(input, `medium ${it}`);
}
console.log('medium ok', MED);

// Skewed gaps: shared unique lines (anchors) with, between some of them, a few lines on one side against thousands
// on the other, or two long gaps of different lines, so bounds() meets gaps that are costly to diff exactly.
const SKEW = Number(process.argv[6] ?? 30);
for (let it = 0; it < SKEW; it++) {
  const old = [];
  const neu = [];
  const anchors = ri(5, 30);
  for (let i = 0; i < anchors; i++) {
    const kind = ri(0, 5);
    const big = ri(500, it % 5 === 0 ? 8000 : 3000);
    const fill = (out, len, tag) => { for (let j = 0; j < len; j++) out.push(rnd() < 0.3 ? REP[ri(0, 4)] : `${tag}${ri(0, 1e6)}`); };
    if (kind === 0) { fill(old, ri(0, 3), 'o'); fill(neu, big, 'n'); }
    else if (kind === 1) { fill(old, big, 'o'); fill(neu, ri(0, 3), 'n'); }
    else if (kind === 2) { fill(old, ri(1000, 2500), 'o'); fill(neu, ri(1000, 2500), 'n'); }
    else if (kind === 3) { const t = []; fill(t, ri(0, 300), 's'); old.push(...t); neu.push(...t, ...(rnd() < 0.5 ? [`x${i}`] : [])); }
    else { fill(old, ri(0, 5), 'o'); fill(neu, ri(0, 5), 'n'); }
    old.push(`A${it}_${i}`);
    neu.push(`A${it}_${i}`);
  }
  const input = rnd() < 0.5 ? { old: old.join('\n'), new: neu.join('\n') + '\n' } : { old: neu.join('\n') + '\n', new: old.join('\n') };
  check(input, `skewed ${it}`);
}
console.log('skewed ok', SKEW);

for (let i = 0; i < BIG; i++) {
  const seed = (s.toString(16) + i.toString(16)).padStart(64, '0').slice(-64);
  const input = generate(streamFor(seed, 'case', i), i);
  check(input, `gen ${i}`);
}
console.log('generator ok', BIG);
