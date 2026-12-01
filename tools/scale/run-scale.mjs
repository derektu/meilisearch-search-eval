import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Fts5FragmentIndex } from '../../src/fts5-fragments.mjs';
import { Fts5OnlySearch } from '../../src/fts5-search.mjs';

const USAGE = 'Usage: node --expose-gc tools/scale/run-scale.mjs --app-root PATH --corpus DIR --set short|long --tier N '
  + '--mode prepare|B4|F1|F2 --port RESERVED --work DIR --out DIR';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--corpus', '--set', '--tier', '--mode', '--port', '--work', '--out'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
if (!global.gc) throw new Error('Run with --expose-gc');
const root = fileURLToPath(new URL('../../', import.meta.url));
const appRoot = path.resolve(options['--app-root']);
const corpusDir = path.resolve(options['--corpus']);
const set = options['--set'];
const tier = Number(options['--tier']);
const mode = options['--mode'];
const port = Number(options['--port']);
const work = path.resolve(options['--work'], `${set}-${tier}`);
const outDir = path.resolve(options['--out']);
await mkdir(work, { recursive: true });
await mkdir(outDir, { recursive: true });

const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { MeilisearchBackend } = await appImport('src/domain/search/meilisearch-backend.ts');
const { loadSearchLexicon } = await appImport('src/domain/search/search-lexicon.ts');
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const { planFragmentQuery } = await appImport('src/domain/search/fragment-query.ts');
const { PRODUCT_SOURCES } = await appImport('tests/support/product-sources.ts');
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));
const binary = path.join(appRoot, `resources/bin/${process.platform === 'win32' ? 'win' : 'mac'}/meilisearch${process.platform === 'win32' ? '.exe' : ''}`);
const f1File = path.join(work, 'f1.sqlite');
const f2File = path.join(work, 'f2.sqlite');
const meiliDir = path.join(work, 'meili-db');

const result = {
  schemaVersion: 1, set, tier, mode, platform: `${process.platform}-${process.arch}`, node: process.versions.node,
  sqlite: process.versions.sqlite, startedAt: new Date().toISOString(),
  appCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appRoot, encoding: 'utf8' }).trim(),
  evalCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
};
const engine = await startEngine();
try {
  const backend = new MeilisearchBackend({ baseUrl: engine.url, apiKey: 'isolated-evaluation', sources: PRODUCT_SOURCES, lexicon });
  if (mode === 'prepare') await prepare(backend);
  else await measure(backend);
} finally {
  engine.child.kill('SIGTERM');
  await new Promise((resolve) => engine.child.once('exit', resolve));
}
result.completedAt = new Date().toISOString();
await writeFile(path.join(outDir, `${set}-${tier}-${mode}.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ set, tier, mode, done: true }));

async function prepare(backend) {
  const batchSize = set === 'long' ? 100 : 2000;
  await backend.initialize();
  let started = performance.now();
  let lastTask = null;
  let first = true;
  const loader = new MeilisearchBackend({
    baseUrl: engine.url, apiKey: 'isolated-evaluation', sources: PRODUCT_SOURCES, lexicon,
    fetch: async (url, init = {}) => {
      if (!first && init.method === 'DELETE' && new URL(url).pathname.endsWith('/documents')) {
        return new Response(JSON.stringify({ taskUid: lastTask }), { status: 202 });
      }
      const response = await fetch(url, init);
      if (init.method === 'PUT') lastTask = (await response.clone().json()).taskUid;
      return response;
    },
  });
  for await (const batch of batches(batchSize)) {
    await loader.replaceAll(batch);
    first = false;
  }
  result.meili = { indexMs: Math.round(performance.now() - started), bytes: await directoryBytes(meiliDir) };
  console.log(JSON.stringify(result.meili));

  started = performance.now();
  const f1 = new Fts5FragmentIndex({ file: f1File, normalize: normalizeSearchText });
  for await (const batch of batches(batchSize)) f1.insertMany(batch);
  f1.db.exec('pragma wal_checkpoint(truncate)');
  f1.close();
  result.f1 = { buildMs: Math.round(performance.now() - started), bytes: (await stat(f1File)).size };
  console.log(JSON.stringify(result.f1));

  started = performance.now();
  const f2 = new Fts5OnlySearch({ file: f2File, normalize: normalizeSearchText, lexicon, planFragmentQuery });
  for await (const batch of batches(batchSize)) f2.insertMany(batch);
  f2.db.exec('pragma wal_checkpoint(truncate)');
  f2.close();
  result.f2 = { buildMs: Math.round(performance.now() - started), bytes: (await stat(f2File)).size };
  console.log(JSON.stringify(result.f2));
}

async function measure(backend) {
  const oracle = JSON.parse(await readFile(path.join(corpusDir, 'oracle.json'), 'utf8')).corpora[set].tiers[tier];
  const { queries } = JSON.parse(await readFile(path.join(corpusDir, 'queries.json'), 'utf8'));
  const before = memory();
  let search;
  let fragments;
  if (mode === 'B4') {
    let started = performance.now();
    let documents = [];
    for await (const batch of batches(5000)) documents.push(...batch);
    const loadMs = performance.now() - started;
    started = performance.now();
    const current = await backend.isCurrent(documents);
    result.startup = { loadDocumentsMs: Math.round(loadMs), isCurrentMs: Math.round(performance.now() - started), current };
    documents = null;
    fragments = backend.fragments;
    search = (query) => backend.search(query);
  } else if (mode === 'F1') {
    const started = performance.now();
    fragments = new Fts5FragmentIndex({ file: f1File, normalize: normalizeSearchText });
    backend.fragments = fragments;
    result.startup = { openMs: Math.round(performance.now() - started) };
    search = (query) => backend.search(query);
  } else if (mode === 'F2') {
    const started = performance.now();
    const only = new Fts5OnlySearch({ file: f2File, normalize: normalizeSearchText, lexicon, planFragmentQuery });
    fragments = only.fragments;
    result.startup = { openMs: Math.round(performance.now() - started) };
    search = async (query) => {
      const ids = only.search(query);
      return { total: ids.length, hits: ids.slice(0, query.limit).map((id) => ({ id })) };
    };
  } else {
    throw new Error(USAGE);
  }
  result.memory = { before, after: memory() };
  console.log(JSON.stringify({ startup: result.startup, memory: result.memory }));

  const rows = [];
  for (const query of queries) {
    const plan = planFragmentQuery(query.query, lexicon);
    const timings = [];
    let response;
    for (let round = 0; round < 4; round += 1) {
      const started = performance.now();
      response = await search({ query: query.query, limit: 50 });
      timings.push(performance.now() - started);
    }
    const row = { id: query.id, kind: query.kind, han: plan.hasHan, total: response.total, timings: timings.map(round1),
      page: createHash('sha256').update(JSON.stringify(response.hits.map((hit) => hit.id))).digest('hex').slice(0, 16) };
    if (plan.hasHan) {
      const ids = fragments.eligibleIds(plan.groups, {}, new Set()).sort();
      const expected = oracle[query.id];
      row.eligible = ids.length;
      row.oracleMatch = ids.length === expected.count
        && createHash('sha256').update(ids.join('\n')).digest('hex') === expected.sha256;
    }
    rows.push(row);
  }
  result.queries = rows;
  result.summary = summarize(rows);
  result.memory.afterQueries = memory();
  if (mode === 'F1') result.update = await measureUpdates(fragments);
  console.log(JSON.stringify(result.summary));
}

async function measureUpdates(fragments) {
  const timings = [];
  let count = 0;
  for await (const batch of batches(20)) {
    for (const document of batch) {
      const started = performance.now();
      fragments.upsert({ ...document, bodyMarkdown: `${document.bodyMarkdown}\n\n更新` });
      timings.push(performance.now() - started);
    }
    if (++count >= 1) break;
  }
  return { upserts: timings.length, ms: percentiles(timings) };
}

function summarize(rows) {
  const group = (filter) => {
    const selected = rows.filter(filter);
    return {
      queries: selected.length,
      firstMs: percentiles(selected.map((row) => row.timings[0])),
      warmMs: percentiles(selected.flatMap((row) => row.timings.slice(1))),
    };
  };
  return {
    han: group((row) => row.han), latin: group((row) => !row.han),
    worst: Object.fromEntries(rows.filter((row) => row.kind === 'worst').map((row) => [row.id, { total: row.total, warmMs: Math.max(...row.timings.slice(1)) }])),
    oracleMismatches: rows.filter((row) => row.han && !row.oracleMatch).map((row) => row.id),
  };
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
  return { rssMB: Math.round(usage.rss / 1048576), heapUsedMB: Math.round(usage.heapUsed / 1048576) };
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

async function directoryBytes(directory) {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += (await stat(path.join(entry.parentPath, entry.name))).size;
  }
  return total;
}

async function startEngine() {
  await mkdir(meiliDir, { recursive: true });
  const child = spawn(binary, ['--http-addr', `127.0.0.1:${port}`, '--db-path', meiliDir, '--no-analytics', '--env', 'development',
    '--max-indexing-memory', '4 GiB'], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 600; i += 1) {
    const health = await fetch(`${url}/health`).catch(() => null);
    if (health?.ok) return { child, url };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGTERM');
  throw new Error('Meilisearch did not become healthy');
}
