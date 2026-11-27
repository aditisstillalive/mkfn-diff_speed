// The driver the harness runs (`node /bot/main.ts`), the house baseline's: it reads every case from /input/cases.json
// (a JSON array of {id, input}), answers each one alone with run() from solve.js, and writes /output/answers.json: a
// JSON array of the answers, one per case and in the cases' order. Outside a container MAKEFUN_INPUT_DIR and
// MAKEFUN_OUTPUT_DIR stand in for /input and /output.

import { readFileSync, writeFileSync } from 'node:fs';
import { isAscii } from 'node:buffer';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's flags, set before solve.js is imported so all of its work runs under them (the rules: the house baseline runs
// with --no-incremental-marking, and an entry may tune V8's flags too). Turbofan off on node 26 and later (the
// harness's runtime): there its compiles cost more CPU (every compiler thread counts) than its faster code saves over
// Maglev's in this short run. On node 22 it is the other way round, so there it stays on.
setFlagsFromString('--no-incremental-marking');
if (Number(process.versions.node.split('.')[0]) >= 26) setFlagsFromString('--no-turbofan');

/** solve.js, imported by its URL (a .js module carries no types) and typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// An all-ASCII file decodes as latin1 (a plain copy, the same string UTF-8 decoding gives); anything else as UTF-8.
const raw = readFileSync(join(INPUT_DIR, 'cases.json'));
const text = isAscii(raw) ? raw.toString('latin1') : raw.toString('utf8');
const cases = JSON.parse(text) as { id: string; input: unknown }[];
const answers: unknown[] = [];
for (const c of cases) answers.push(run(c.input));
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
