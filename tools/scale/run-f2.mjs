import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const USAGE = 'Usage: node --expose-gc tools/scale/run-f2.mjs --app-root PATH --corpus DIR --set short|long --tier N --mode prepare|measure --work DIR --out DIR';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--corpus', '--set', '--tier', '--mode', '--work', '--out'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
if (!global.gc) throw new Error('Run with --expose-gc');
const appRoot = path.resolve(options['--app-root']);
const corpusDir = path.resolve(options['--corpus']);
const set = options['--set'];
const tier = Number(options['--tier']);
const mode = options['--mode'];
const work = path.resolve(options['--work'], `${set}-${tier}`);
const outDir = path.resolve(options['--out']);
const file = path.join(work, 'f2-backend.sqlite');
await mkdir(work, { recursive: true });
await mkdir(outDir, { recursive: true });
const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const { planFragmentQuery } = await tsImport(pathToFileURL(path.join(appRoot, 'src/domain/search/fragment-query.ts')).href, import.meta.url);
const { loadSearchLexicon } = await tsImport(pathToFileURL(path.join(appRoot, 'src/domain/search/search-lexicon.ts')).href, import.meta.url);
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));

const before = memory();
const started = performance.now();
const worker = new Worker(fileURLToPath(new URL('./f2-worker.mjs', import.meta.url)), { workerData: { appRoot, file } });
const pending = new Map();
let nextId = 0;
const ready = new Promise((resolve, reject) => {
  worker.on('message', (message) => {
    if (message.ready) { resolve(message.openMs); return; }
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error)); else entry.resolve(message.result);
  });
  worker.once('error', reject);
});
const call = (type, payload) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  worker.postMessage({ id, type, payload });
});
const openMs = await ready;
const result = { schemaVersion: 1, set, tier, mode: `F2-worker-${mode}`, latinRules: process.env.F2_LATIN_RULES ?? "baseline", node: process.version, sqlite: process.versions.sqlite, platform: `${process.platform}-${process.arch}`, startedAt: new Date().toISOString() };

if (mode === 'prepare') {
  const buildStarted = performance.now();
  for await (const batch of batches(set === 'long' ? 100 : 2000)) await call('insertBatch', { documents: batch });
  await call('checkpoint');
  result.build = { ms: Math.round(performance.now() - buildStarted), bytes: (await stat(file)).size };
  console.log(JSON.stringify(result.build));
} else {
  result.startup = { workerReadyMs: Math.round(performance.now() - started), openMs: Math.round(openMs) };
  result.memory = { before, afterOpen: { ...memory(), workerHeapUsedMB: await call('memory') } };
  const oracle = JSON.parse(await readFile(path.join(corpusDir, 'oracle.json'), 'utf8')).corpora[set].tiers[tier];
  const { queries } = JSON.parse(await readFile(path.join(corpusDir, 'queries.json'), 'utf8'));
  const rows = [];
  const latinIds = {};
  for (const query of queries) {
    const plan = planFragmentQuery(query.query, lexicon);
    const timings = [];
    let response;
    for (let round = 0; round < 4; round += 1) {
      const t = performance.now();
      response = await call('search', { query: { query: query.query, limit: 50 } });
      timings.push(performance.now() - t);
    }
    const row = { id: query.id, kind: query.kind, han: plan.hasHan, total: response.total, timings: timings.map(round1) };
    if (plan.hasHan) {
      const ids = (await call('eligible', { groups: plan.groups })).sort();
      const expected = oracle[query.id];
      row.oracleMatch = ids.length === expected.count && createHash('sha256').update(ids.join('\n')).digest('hex') === expected.sha256;
    } else {
      latinIds[query.id] = await call('searchAll', { query: { query: query.query } });
    }
    rows.push(row);
  }
  result.memory.afterQueries = { ...memory(), workerHeapUsedMB: await call('memory') };
  const updates = [];
  let count = 0;
  for await (const batch of batches(20)) {
    for (const document of batch) updates.push(await call('upsert', { document: { ...document, bodyMarkdown: `${document.bodyMarkdown}\n\n更新` } }));
    if (++count >= 1) break;
  }
  result.update = { upserts: updates.length, ms: percentiles(updates) };
  result.queries = rows;
  result.summary = {
    han: group(rows.filter((row) => row.han)), latin: group(rows.filter((row) => !row.han)),
    oracleMismatches: rows.filter((row) => row.han && !row.oracleMatch).map((row) => row.id),
    worst: Object.fromEntries(rows.filter((row) => row.kind === 'worst').map((row) => [row.id, { total: row.total, warmMs: Math.max(...row.timings.slice(1)) }])),
  };
  await writeFile(path.join(outDir, `${set}-${tier}-F2W-latin-ids.json`), `${JSON.stringify(latinIds)}\n`);
  console.log(JSON.stringify({ startup: result.startup, memory: result.memory, summary: { ...result.summary, worst: undefined }, update: result.update }));
}
await call('close');
await worker.terminate();
result.completedAt = new Date().toISOString();
await writeFile(path.join(outDir, `${set}-${tier}-F2W-${mode}.json`), `${JSON.stringify(result, null, 2)}\n`);

function group(selected) {
  return { queries: selected.length, firstMs: percentiles(selected.map((row) => row.timings[0])), warmMs: percentiles(selected.flatMap((row) => row.timings.slice(1))) };
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => round1(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);
  return { p50: at(0.5), p95: at(0.95), max: round1(sorted.at(-1) ?? 0) };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function memory() {
  global.gc();
  const usage = process.memoryUsage();
  return { rssMB: Math.round(usage.rss / 1048576), mainHeapUsedMB: Math.round(usage.heapUsed / 1048576) };
}

async function* batches(size) {
  const lines = readline.createInterface({ input: createReadStream(path.join(corpusDir, `${set}.jsonl`), 'utf8') });
  let batch = [];
  let count = 0;
  for await (const line of lines) {
    if (count++ >= tier) break;
    batch.push(JSON.parse(line));
    if (batch.length === size) { yield batch; batch = []; }
  }
  if (batch.length) yield batch;
}
