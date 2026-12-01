import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const USAGE = 'Usage: node tools/report-407.mjs --out reports/<dir>';
const [flag, outArg] = process.argv.slice(2);
if (flag !== '--out' || !outArg) throw new Error(USAGE);
const out = path.resolve(outArg);
const results = path.resolve('results');
const read = async (relative) => JSON.parse(await readFile(path.join(results, relative), 'utf8'));
const tiers = [['short', 200000], ['long', 12125]];

const scale = {};
for (const [set, tier] of tiers) {
  const key = `${set}-${tier}`;
  const prepare = await read(`407-scale-1/${key}-prepare.json`);
  const b4 = await read(`407-scale-1/${key}-B4.json`);
  const f1 = await read(`407-scale-1/${key}-F1.json`);
  const f2Build = await read(`407-scale-2/${key}-F2W-prepare.json`);
  const f2 = await read(`407-scale-A/${key}-F2W-measure.json`);
  const query = (summary) => ({ han: summary.han.warmMs, latin: summary.latin.warmMs, hanFirst: summary.han.firstMs, latinFirst: summary.latin.firstMs });
  scale[key] = {
    B4: { indexBytes: prepare.meili.bytes, buildMs: prepare.meili.indexMs, jsHeapMB: b4.memory.afterQueries.heapUsedMB, rssAfterQueriesMB: b4.memory.afterQueries.rssMB, ...query(b4.summary) },
    F1: { indexBytes: prepare.meili.bytes + prepare.f1.bytes, buildMs: prepare.meili.indexMs + prepare.f1.buildMs, jsHeapMB: f1.memory.afterQueries.heapUsedMB, rssAfterQueriesMB: f1.memory.afterQueries.rssMB, ...query(f1.summary), updateMs: f1.update.ms },
    F2A: {
      indexBytes: f2Build.build.bytes, buildMs: f2Build.build.ms, jsHeapMB: f2.memory.afterQueries.workerHeapUsedMB, rssAfterQueriesMB: f2.memory.afterQueries.rssMB,
      ...query(f2.summary), updateMs: f2.update.ms, hanOracleMismatches: f2.summary.oracleMismatches.length, runtime: { node: f2.node, sqlite: f2.sqlite, platform: f2.platform },
    },
  };
}

const windows = {};
for (const [set, tier] of tiers) {
  const key = `${set}-${tier}`;
  const prepareFile = path.join(results, '407-scale-win', `${key}-F2W-prepare.json`);
  if (!existsSync(prepareFile)) continue;
  const build = await read(`407-scale-win/${key}-F2W-prepare.json`);
  const measure = await read(`407-scale-win/${key}-F2W-measure.json`);
  windows[key] = {
    indexBytes: build.build.bytes, buildMs: build.build.ms, jsHeapMB: measure.memory.afterQueries.workerHeapUsedMB, rssAfterQueriesMB: measure.memory.afterQueries.rssMB,
    han: measure.summary.han.warmMs, latin: measure.summary.latin.warmMs, updateMs: measure.update.ms, hanOracleMismatches: measure.summary.oracleMismatches.length,
    runtime: { node: measure.node, sqlite: measure.sqlite, platform: measure.platform },
  };
}

const english = {};
for (const [set, tier] of tiers) {
  for (const mode of ['baseline', 'A', 'B']) {
    const { summary } = await read(`407-ab/${set}-${tier}-${mode}.json`);
    english[`${set}-${tier}`] ??= {};
    english[`${set}-${tier}`][mode] = { identical: summary.identical, queries: summary.queries, onlyMeilisearchDocs: summary.onlyB4Docs, onlyF2Docs: summary.onlyF2Docs, warmMs: summary.warmMs };
  }
  const symspell = await read(`407-ab/B-${set}-${tier}.json`);
  english[`${set}-${tier}`].B.symspell = { implementation: symspell.implementation, terms: symspell.stats.terms, buildMs: symspell.stats.buildMs, memoryMb: symspell.memoryMb };
}

const correctness = JSON.parse(await readFile(path.join(results, '407-correctness-A', 'summary.json'), 'utf8'));
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
await mkdir(out, { recursive: true });
await writeFile(path.join(out, 'summary.json'), `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  evalCommit: git(['rev-parse', 'HEAD'], process.cwd()),
  evalWorkingTreeChanges: git(['status', '--porcelain'], process.cwd()).split('\n').filter(Boolean).length,
  correctness, scale, windows, english,
}, null, 2)}\n`);
console.log(`wrote ${path.join(out, 'summary.json')}`);
