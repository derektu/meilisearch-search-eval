import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createSymSpellCorrector } from '../src/symspell-corrector.mjs';

const { values } = parseArgs({
  options: {
    index: { type: 'string' },
    queries: { type: 'string', default: 'results/407-ab/queries-latin.json' },
    out: { type: 'string', default: 'results/407-ab' },
    rounds: { type: 'string', default: '4' },
    dominance: { type: 'string', default: '50' },
  },
});
if (!values.index) throw new Error('usage: node --expose-gc tools/symspell-bench.mjs --index .cache/scale/<set>-<tier>/f2-backend.sqlite');
if (typeof globalThis.gc !== 'function') throw new Error('run with node --expose-gc');

const [set, tier] = basename(dirname(values.index)).split('-');
const queries = JSON.parse(readFileSync(values.queries, 'utf8')).queries;
const rounds = Number(values.rounds);
const dominanceRatio = Number(values.dominance);

const before = settledMemory();
const corrector = await createSymSpellCorrector({ file: values.index });
const after = settledMemory();
const wasmBytes = corrector.wasmMemoryBytes();

const plain = timeCorrections((query) => corrector.correct(query, { dominanceRatio: 0 }));
const dominant = timeCorrections((query) => corrector.correct(query, { dominanceRatio }));

const result = {
  index: values.index,
  set,
  tier,
  node: process.version,
  implementation: 'symspell 0.5.2 (Rust) -> wasm32-unknown-unknown via wasm-bindgen 0.2.130, lookup_compound',
  stats: corrector.stats,
  memoryMb: {
    before: before,
    after: after,
    added: {
      rss: round(after.rss - before.rss),
      heapUsed: round(after.heapUsed - before.heapUsed),
      external: round(after.external - before.external),
      arrayBuffers: round(after.arrayBuffers - before.arrayBuffers),
    },
    wasmLinearMemory: round(wasmBytes / 2 ** 20),
  },
  latencyMs: { rounds, plain: plain.latency, [`dominance${dominanceRatio}`]: dominant.latency },
  corrections: queries.map(({ id, kind, query }, index) => ({
    id,
    kind,
    query,
    corrected: plain.outputs[index],
    [`dominance${dominanceRatio}`]: dominant.outputs[index],
  })),
};
const file = `${values.out}/B-${set}-${tier}.json`;
writeFileSync(file, `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify({ file, stats: result.stats, memoryMb: result.memoryMb.added, wasmMb: result.memoryMb.wasmLinearMemory, latencyMs: result.latencyMs }, null, 1));

function timeCorrections(correct) {
  const timings = [];
  let outputs = [];
  for (let roundIndex = 0; roundIndex < rounds; roundIndex += 1) {
    outputs = queries.map(({ query }) => {
      const startedAt = performance.now();
      const corrected = correct(query);
      timings.push(performance.now() - startedAt);
      return corrected;
    });
  }
  timings.sort((a, b) => a - b);
  const at = (fraction) => round(timings[Math.min(timings.length - 1, Math.floor(fraction * timings.length))], 3);
  return { outputs, latency: { samples: timings.length, p50: at(0.5), p95: at(0.95), max: round(timings.at(-1), 3) } };
}

function settledMemory() {
  for (let pass = 0; pass < 3; pass += 1) globalThis.gc();
  const usage = process.memoryUsage();
  return Object.fromEntries(['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers'].map((key) => [key, round(usage[key] / 2 ** 20)]));
}

function round(value, digits = 1) {
  return Number(value.toFixed(digits));
}
