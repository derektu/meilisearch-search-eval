import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { F2Backend } from '../../src/f2-backend.mjs';

const USAGE = 'Usage: node --expose-gc tools/scale/ab-compare.mjs --app-root PATH --corpus DIR --set short|long --tier N --port RESERVED --work DIR --queries FILE --out DIR --modes baseline,A[,B]';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--corpus', '--set', '--tier', '--port', '--work', '--queries', '--out', '--modes'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
if (!global.gc) throw new Error('Run with --expose-gc');
const appRoot = path.resolve(options['--app-root']);
const corpusDir = path.resolve(options['--corpus']);
const set = options['--set'];
const tier = Number(options['--tier']);
const work = path.resolve(options['--work'], `${set}-${tier}`);
const outDir = path.resolve(options['--out']);
const modes = options['--modes'].split(',');
await mkdir(outDir, { recursive: true });

const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const { loadSearchLexicon } = await appImport('src/domain/search/search-lexicon.ts');
const { planFragmentQuery } = await appImport('src/domain/search/fragment-query.ts');
const { originalSnippet } = await appImport('src/domain/search/meilisearch-backend.ts');
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));
const { queries } = JSON.parse(await readFile(path.resolve(options['--queries']), 'utf8'));

const b4File = path.join(outDir, `${set}-${tier}-B4-ids.json`);
if (!existsSync(b4File)) await writeFile(b4File, `${JSON.stringify(await meilisearchIds())}\n`);
const b4Ids = JSON.parse(await readFile(b4File, 'utf8'));
const documents = await loadDocuments();

for (const mode of modes) {
  global.gc();
  const before = process.memoryUsage();
  const backend = new F2Backend({
    file: path.join(work, 'f2-backend.sqlite'), normalize: normalizeSearchText, lexicon, planFragmentQuery, originalSnippet,
    latinRules: mode === 'A' ? 'A' : 'baseline',
  });
  await backend.initialize();
  const corrector = mode === 'B'
    ? await (await import('../../src/symspell-corrector.mjs')).createSymSpellCorrector({ file: path.join(work, 'f2-backend.sqlite') })
    : null;
  global.gc();
  const afterOpen = process.memoryUsage();
  const rows = [];
  for (const query of queries) {
    const text = corrector ? corrector.correct(query.query) : query.query;
    const timings = [];
    for (let round = 0; round < 4; round += 1) {
      const started = performance.now();
      if (corrector) corrector.correct(query.query);
      await backend.search({ query: text, limit: 50 });
      timings.push(performance.now() - started);
    }
    const f2 = backend.matchIds({ query: text });
    const b4 = b4Ids[query.id];
    const b4Set = new Set(b4);
    const f2Set = new Set(f2);
    const onlyB4 = b4.filter((id) => !f2Set.has(id));
    const onlyF2 = f2.filter((id) => !b4Set.has(id));
    rows.push({
      id: query.id, query: query.query, ...(corrector ? { corrected: text } : {}), b4: b4.length, f2: f2.length,
      onlyB4: onlyB4.length, onlyF2: onlyF2.length, timings: timings.map(round1),
      samples: [...onlyB4.slice(0, 3).map((id) => sample(id, 'B4', query.query)), ...onlyF2.slice(0, 3).map((id) => sample(id, 'F2', text))],
    });
  }
  global.gc();
  const afterQueries = process.memoryUsage();
  backend.close();
  const summary = {
    queries: rows.length, identical: rows.filter((row) => !row.onlyB4 && !row.onlyF2).length,
    onlyB4Docs: rows.reduce((sum, row) => sum + row.onlyB4, 0), onlyF2Docs: rows.reduce((sum, row) => sum + row.onlyF2, 0),
    warmMs: percentiles(rows.flatMap((row) => row.timings.slice(1))),
    memoryMB: { before: mb(before), afterOpen: mb(afterOpen), afterQueries: mb(afterQueries) },
  };
  await writeFile(path.join(outDir, `${set}-${tier}-${mode}.json`), `${JSON.stringify({ set, tier, mode, summary, rows }, null, 2)}\n`);
  console.log(JSON.stringify({ set, tier, mode, ...summary }));
}

async function meilisearchIds() {
  const binary = path.join(appRoot, `resources/bin/${process.platform === 'win32' ? 'win' : 'mac'}/meilisearch${process.platform === 'win32' ? '.exe' : ''}`);
  const port = Number(options['--port']);
  const child = spawn(binary, ['--http-addr', `127.0.0.1:${port}`, '--db-path', path.join(work, 'meili-db'), '--no-analytics', '--env', 'development'],
    { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 600; i += 1) {
    const health = await fetch(`${url}/health`).catch(() => null);
    if (health?.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const result = {};
  try {
    for (const query of queries) {
      const ids = [];
      for (let page = 1; ids.length < 10_000; page += 1) {
        const response = await fetch(`${url}/indexes/documents/search`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ q: normalizeSearchText(query.query), hitsPerPage: 1000, page, attributesToRetrieve: ['id'], matchingStrategy: 'all' }) });
        const page_ = await response.json();
        ids.push(...page_.hits.map((hit) => hit.id));
        if (page_.hits.length < 1000 || ids.length >= (page_.totalHits ?? 0)) break;
      }
      result[query.id] = ids;
    }
  } finally {
    child.kill('SIGTERM');
  }
  return result;
}

async function loadDocuments() {
  const loaded = new Map();
  const lines = readline.createInterface({ input: createReadStream(path.join(corpusDir, `${set}.jsonl`), 'utf8') });
  let count = 0;
  for await (const line of lines) {
    if (count++ >= tier) break;
    const document = JSON.parse(line);
    loaded.set(document.id, { title: document.title, body: document.bodyMarkdown });
  }
  return loaded;
}

function sample(id, side, query) {
  const document = documents.get(id);
  const words = normalizeSearchText(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const text = normalizeSearchText(`${document.title}\n${document.body}`);
  const fuzzy = words.map((word) => word.slice(0, Math.max(3, word.length - 2)));
  let index = -1;
  for (const probe of [...words, ...fuzzy]) { index = text.indexOf(probe); if (index >= 0) break; }
  return { side, id, at: index, context: index < 0 ? text.slice(0, 80) : text.slice(Math.max(0, index - 40), index + 60) };
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => round1(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);
  return { p50: at(0.5), p95: at(0.95), max: round1(sorted.at(-1) ?? 0) };
}

function mb(usage) {
  return { rss: Math.round(usage.rss / 1048576), heapUsed: Math.round(usage.heapUsed / 1048576), external: Math.round(usage.external / 1048576) };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}
