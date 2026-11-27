// diff-speed-01's case generator (scripts/releases/new-speed-home.ts: generate(rng, index) => input, drawing only from
// rng). Each case is a pair of texts, { old, new }: an old text of 20,000 to 40,000 lines, code-like and full of lines
// that repeat (blank lines, closing braces, boilerplate), and a new text that is the old one with 1,200 to 2,000 of its
// lines changed, 3% to 10% of them: lines replaced, deleted, inserted, doubled and swapped, blocks of lines moved, and
// runs of repeated lines grown or shrunk, so many edit scripts are equally short and make.fun's tie-break decides
// between them. The changed lines are drawn from a band, not from a share, so every case costs the search about the
// same (its cost grows with the square of the edits) and a set's house time moves little with the seed.
//
// What a case's index names (so every set of 4 cases or more holds each): case 0 and every fifth after it are CRLF
// texts (every line ends "\r\n", a few of the new text's lines lose their "\r" and a few of the old text's never had
// it); of every four cases, the second's old text, the third's new text and the fourth's both end with no final newline.
//
// Pure: every draw is from rng, the vocabulary below is a fixed table, and nothing reads a clock, the environment or
// Math.random, so one seed draws the same texts on every engine.

/** The fewest and most lines of a case's old text, and of the lines a case changes (3% of the most, 10% of the fewest). */
export const LINES_MIN = 20_000;
export const LINES_MAX = 40_000;
export const CHANGED_MIN = 1_200;
export const CHANGED_MAX = 2_000;

/** The syllables the vocabulary's words are made of. */
const SYLLABLES = ['ka', 'lo', 'mi', 'ne', 'ru', 'ta', 'shi', 'vo', 'zen', 'pa', 'qui', 'dor', 'el', 'fa', 'gu', 'hy', 'jo', 'ix', 'bra', 'ost', 'um', 'wy', 'cel', 'ser'];

/**
 * The vocabulary: 2,000 distinct words of 1 to 4 syllables, drawn once from a fixed xorshift32 stream (seed 0x2545f491)
 * so it is the same table in every process and is no draw of a case's rng.
 */
export const WORDS = (() => {
  let s = 0x2545f491;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const seen = new Set();
  const out = [];
  while (out.length < 2000) {
    const n = 1 + (next() % 4);
    let w = '';
    for (let i = 0; i < n; i++) w += SYLLABLES[next() % SYLLABLES.length];
    if (!seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  }
  return Object.freeze(out);
})();

/** Lines that repeat all through a text: each is one of these about one line in four. */
export const REPEATED = Object.freeze(['', '', '', '}', '  }', '    }', '};', 'end', '---', '    return;', '  break;', '#', '  ]', '    pass', '</div>']);

/** How a line ends a statement. */
const ENDINGS = ['', ';', ';', ',', '.', ' {', ':', ')', ' =>'];

/** One fresh line of text: a repeated line about one time in four, else 2 to 9 words, indented 0 to 4 levels. */
function freshLine(rng) {
  if (rng.chance(0.25)) return rng.pick(REPEATED);
  const n = rng.int(2, 9);
  let s = '  '.repeat(rng.int(0, 4)) + rng.pick(WORDS);
  for (let i = 1; i < n; i++) s += (rng.chance(0.15) ? '_' : ' ') + rng.pick(WORDS);
  return s + rng.pick(ENDINGS);
}

/** A run of repeated lines: one short pattern (one to three repeated lines) said 4 to 12 times. */
function repeatedRun(rng) {
  const pattern = Array.from({ length: rng.int(1, 3) }, () => rng.pick(REPEATED));
  const times = rng.int(4, 12);
  return { pattern, times };
}

/** Whether case `index` is a CRLF pair, and whether its old and its new text end with no final newline (the header). */
export function endingsOf(index) {
  return { crlf: index % 5 === 0, oldBare: index % 4 === 1 || index % 4 === 3, newBare: index % 4 === 2 || index % 4 === 3 };
}

/** One case: { old, new } (the header), case `index` of its set, every draw from its own stream `rng`. */
export function generate(rng, index) {
  const total = rng.int(LINES_MIN, LINES_MAX);
  const target = rng.int(CHANGED_MIN, CHANGED_MAX);

  // The old text, with a run of repeated lines every 250 to 1,500 lines that the new text grows or shrinks.
  const old = [];
  const runs = [];
  while (old.length < total) {
    if (old.length > 0 && rng.chance(1 / 800)) {
      const r = repeatedRun(rng);
      runs.push({ at: old.length, ...r });
      for (let t = 0; t < r.times; t++) old.push(...r.pattern);
    } else old.push(freshLine(rng));
  }
  old.length = total;

  // About a sixth of the changed lines go to moved blocks, a tenth to the repeated runs, the rest to single edits.
  const moveBudget = Math.round(target / 6);
  const runBudget = Math.round(target / 10);
  const pointBudget = Math.max(1, target - moveBudget - runBudget);
  const pointRate = pointBudget / total / 0.85;

  const runAt = new Map(runs.map((r) => [r.at, r]));
  let runSpent = 0;
  const neu = [];
  for (let i = 0; i < old.length; i++) {
    const run = runAt.get(i);
    if (run !== undefined && runSpent < runBudget) {
      // The run said a few times more or fewer: equally short scripts keep different copies of its pattern.
      const delta = rng.int(1, 3) * (rng.chance(0.5) ? 1 : -1);
      const times = Math.max(1, run.times + delta);
      for (let t = 0; t < times; t++) neu.push(...run.pattern);
      i += run.times * run.pattern.length - 1;
      runSpent += Math.abs(times - run.times) * run.pattern.length;
      continue;
    }
    if (!rng.chance(pointRate)) {
      neu.push(old[i]);
      continue;
    }
    const op = rng.int(0, 9);
    if (op <= 3) {
      // Replaced by 1 or 2 fresh lines.
      neu.push(freshLine(rng));
      if (rng.chance(0.3)) neu.push(freshLine(rng));
    } else if (op <= 5) {
      // Deleted, with up to 2 lines after it.
      i += rng.int(0, 2);
    } else if (op <= 7) {
      // 1 to 3 lines inserted before it.
      const n = rng.int(1, 3);
      for (let t = 0; t < n; t++) neu.push(freshLine(rng));
      neu.push(old[i]);
    } else if (op === 8) {
      // Doubled.
      neu.push(old[i], old[i]);
    } else if (i + 1 < old.length) {
      // Swapped with the next line.
      neu.push(old[i + 1], old[i]);
      i += 1;
    } else neu.push(old[i]);
  }

  // Blocks of 4 to 30 lines moved, each to a place 50 to 2,000 lines away.
  let moved = 0;
  while (moved < moveBudget && neu.length > 100) {
    const len = Math.min(rng.int(4, 30), moveBudget - moved + 4);
    const from = rng.int(0, neu.length - len - 1);
    const block = neu.splice(from, len);
    const span = rng.int(50, 2000) * (rng.chance(0.5) ? 1 : -1);
    const to = Math.max(0, Math.min(neu.length, from + span));
    neu.splice(to, 0, ...block);
    moved += len;
  }

  // The endings the index names: a CRLF pair's lines end "\r\n", but for 0.2% of the old text's lines and 0.4% of
  // the new text's; a bare text has no final newline, its last line never empty (an empty one is written as "end"),
  // since a text ending in an empty line with no newline is a text whose last line has one.
  const { crlf, oldBare, newBare } = endingsOf(index);
  const ending = (lines, flipRate) => (crlf ? lines.map((l) => (rng.chance(flipRate) ? l : `${l}\r`)) : lines);
  const text = (lines, bare) => {
    if (!bare) return `${lines.join('\n')}\n`;
    if (lines[lines.length - 1] === '') lines[lines.length - 1] = 'end';
    return lines.join('\n');
  };
  return { old: text(ending(old, 0.002), oldBare), new: text(ending(neu, 0.004), newBare) };
}
