import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Fts5FragmentIndex } from '../../src/fts5-fragments.mjs';

const USAGE = 'Usage: node tools/scale/fragment-layer.mjs --app-root PATH --corpus DIR --set short|long --tier N --work DIR --out FILE';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--corpus', '--set', '--tier', '--work', '--out'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
const appRoot = path.resolve(options['--app-root']);
const corpusDir = path.resolve(options['--corpus']);
const set = options['--set'];
const tier = Number(options['--tier']);
const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { ContiguousFragmentIndex } = await appImport('src/domain/search/contiguous-fragment-index.ts');
const { loadSearchLexicon } = await appImport('src/domain/search/search-lexicon.ts');
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const { planFragmentQuery } = await appImport('src/domain/search/fragment-query.ts');
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));
const { queries } = JSON.parse(await readFile(path.join(corpusDir, 'queries.json'), 'utf8'));
const plans = queries.map((query) => ({ ...query, plan: planFragmentQuery(query.query, lexicon) })).filter((query) => query.plan.hasHan);

const documents = [];
const lines = readline.createInterface({ input: createReadStream(path.join(corpusDir, `${set}.jsonl`), 'utf8') });
for await (const line of lines) {
  if (documents.length >= tier) break;
  documents.push(JSON.parse(line));
}
const memoryIndex = ContiguousFragmentIndex.fromDocuments(documents);
documents.length = 0;
const fts = new Fts5FragmentIndex({ file: path.resolve(options['--work'], `${set}-${tier}`, 'f1.sqlite'), normalize: normalizeSearchText });

const rows = [];
for (const query of plans) {
  const row = { id: query.id, kind: query.kind };
  for (const [name, index] of [['B4', memoryIndex], ['F1', fts]]) {
    const timings = [];
    let count = 0;
    for (let round = 0; round < 4; round += 1) {
      const started = performance.now();
      count = index.eligibleIds(query.plan.groups, {}, new Set()).length;
      timings.push(performance.now() - started);
    }
    row[name] = { count, firstMs: timings[0], warmMs: Math.max(...timings.slice(1)) };
  }
  rows.push(row);
}
const percentiles = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] * 10) / 10;
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
};
const summary = Object.fromEntries(['B4', 'F1'].map((name) => [name, {
  firstMs: percentiles(rows.map((row) => row[name].firstMs)), warmMs: percentiles(rows.map((row) => row[name].warmMs)),
}]));
summary.countMismatches = rows.filter((row) => row.B4.count !== row.F1.count).length;
summary.slowest = rows.sort((a, b) => b.F1.warmMs - a.F1.warmMs).slice(0, 5)
  .map((row) => ({ id: row.id, count: row.F1.count, b4Ms: Math.round(row.B4.warmMs), f1Ms: Math.round(row.F1.warmMs) }));
await writeFile(path.resolve(options['--out']), `${JSON.stringify({ set, tier, summary, rows }, null, 2)}\n`);
console.log(JSON.stringify({ set, tier, ...summary }));
