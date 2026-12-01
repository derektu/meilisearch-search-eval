import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { ManagedMeilisearch } from '../src/meili.mjs';
import { loadDataset } from '../src/dataset.mjs';
import { summarizeThreshold } from '../src/ranking-thresholds.mjs';
import { Fts5FragmentIndex } from '../src/fts5-fragments.mjs';
import { F2Backend } from '../src/f2-backend.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--port', '--out'].includes(args[i]) || !args[i + 1] || args[i] in options) {
    throw new Error('Usage: node tools/fts5-correctness.mjs --app-root PATH --port RESERVED --out NEW_DIR');
  }
  options[args[i]] = args[i + 1];
}
const appRoot = path.resolve(options['--app-root']);
const output = path.resolve(options['--out']);
await mkdir(output);
const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { MeilisearchBackend } = await appImport('src/domain/search/meilisearch-backend.ts');
const { loadSearchLexicon } = await appImport('src/domain/search/search-lexicon.ts');
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const { planFragmentQuery } = await appImport('src/domain/search/fragment-query.ts');
const { originalSnippet } = await appImport('src/domain/search/meilisearch-backend.ts');
const { PRODUCT_SOURCES } = await appImport('tests/support/product-sources.ts');
const binary = path.join(appRoot, `resources/bin/${process.platform === 'win32' ? 'win' : 'mac'}/meilisearch${process.platform === 'win32' ? '.exe' : ''}`);
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));
const digest = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

const manifest = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  appCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appRoot, encoding: 'utf8' }).trim(),
  appSourceStatus: execFileSync('git', ['status', '--porcelain', '--', 'src/domain/search'], { cwd: appRoot, encoding: 'utf8' }).trim(),
  evalCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  evalSourceStatus: execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(),
  binarySha256: await digest(binary),
  lexicon: lexicon.identity,
  modes: {
    B4: 'Product MeilisearchBackend unchanged (in-memory ContiguousFragmentIndex)',
    F1: 'Product MeilisearchBackend with its fragment index replaced by the SQLite FTS5 bigram index',
    F2: 'F2Backend: SQLite FTS5 only, bigram Han membership, word index with bm25, Latin prefix and typo expansion',
  },
  datasets: [],
};
const rows = [];
for (const name of ['zh-semantics-v1', 'real-34', 'zh-contiguous-holdout-v1']) {
  const datasetPath = path.join(root, `datasets/${name}/dataset.json`);
  const dataset = await loadDataset(datasetPath);
  manifest.datasets.push({ id: dataset.id, sha256: await digest(datasetPath), documents: dataset.documents.length, queries: dataset.queries.length });
  const engine = new ManagedMeilisearch({ binary, port: Number(options['--port']) });
  try {
    const client = await engine.start();
    const backend = new MeilisearchBackend({ baseUrl: client.baseUrl, apiKey: 'isolated-evaluation', sources: PRODUCT_SOURCES, lexicon });
    await backend.initialize();
    await backend.replaceAll(dataset.documents);
    const runs = {};
    runs.B4 = await runQueries(backend, dataset);
    const fts = new Fts5FragmentIndex({ normalize: normalizeSearchText });
    fts.insertMany(dataset.documents);
    backend.fragments = fts;
    runs.F1 = await runQueries(backend, dataset);
    fts.close();
    const f2 = new F2Backend({ normalize: normalizeSearchText, lexicon, planFragmentQuery, originalSnippet, latinRules: process.env.F2_LATIN_RULES ?? 'baseline' });
    await f2.initialize();
    await f2.replaceAll(dataset.documents);
    runs.F2 = await runQueries(f2, dataset);
    f2.close();
    const differences = dataset.queries.flatMap((query, index) => {
      const b4 = runs.B4[index];
      const f1 = runs.F1[index];
      return JSON.stringify(b4.response) === JSON.stringify(f1.response) ? []
        : [{ id: query.id, query: query.query, b4: b4.ids, f1: f1.ids }];
    });
    for (const mode of ['B4', 'F1', 'F2']) {
      const metrics = summarizeThreshold(dataset, runs[mode], runs.B4);
      const row = { dataset: dataset.id, mode, found: `${metrics.expectedFound}/${metrics.expectedTotal}`,
        forbidden: metrics.forbiddenReturned, zeroViolations: metrics.zeroViolations,
        ranking: metrics.ranking.map((entry) => entry.pass), differentResponsesFromB4: mode === 'F1' ? differences.length : null,
        differentIdsFromB4: runs[mode].filter((entry, index) => JSON.stringify(entry.ids) !== JSON.stringify(runs.B4[index].ids)).length };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
    await save(`${name}.json`, { datasetId: dataset.id, differences,
      queries: dataset.queries.map((query, index) => ({ id: query.id, query: query.query, B4: runs.B4[index].ids, F1: runs.F1[index].ids, F2: runs.F2[index].ids })) });
  } finally {
    await engine.stop();
  }
}
await save('summary.json', rows);
await save('manifest.json', { ...manifest, completedAt: new Date().toISOString() });

async function runQueries(backend, dataset) {
  const results = [];
  for (const query of dataset.queries) {
    const response = await backend.search({ query: query.query, limit: 1000 });
    if (response.hits.length !== response.total) throw new Error('Dataset must fit in one product page');
    results.push({ id: query.id, query: query.query, ids: response.hits.map((hit) => hit.id), response });
  }
  return results;
}

async function save(name, value) {
  await writeFile(path.join(output, name), `${JSON.stringify(value, null, 2)}\n`);
}
