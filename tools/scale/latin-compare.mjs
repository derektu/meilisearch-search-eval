import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const USAGE = 'Usage: node tools/scale/latin-compare.mjs --app-root PATH --corpus DIR --set short|long --tier N --port RESERVED --work DIR --out DIR';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--corpus', '--set', '--tier', '--port', '--work', '--out'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
const appRoot = path.resolve(options['--app-root']);
const corpusDir = path.resolve(options['--corpus']);
const set = options['--set'];
const tier = Number(options['--tier']);
const outDir = path.resolve(options['--out']);
const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const binary = path.join(appRoot, `resources/bin/${process.platform === 'win32' ? 'win' : 'mac'}/meilisearch${process.platform === 'win32' ? '.exe' : ''}`);
const { queries } = JSON.parse(await readFile(path.join(corpusDir, 'queries.json'), 'utf8'));
const f2Ids = JSON.parse(await readFile(path.join(outDir, `${set}-${tier}-F2W-latin-ids.json`), 'utf8'));

const documents = new Map();
const lines = readline.createInterface({ input: createReadStream(path.join(corpusDir, `${set}.jsonl`), 'utf8') });
for await (const line of lines) {
  if (documents.size >= tier) break;
  const document = JSON.parse(line);
  documents.set(document.id, { title: normalizeSearchText(document.title), body: normalizeSearchText(document.bodyMarkdown) });
}

const port = Number(options['--port']);
const child = spawn(binary, ['--http-addr', `127.0.0.1:${port}`, '--db-path', path.resolve(options['--work'], `${set}-${tier}`, 'meili-db'),
  '--no-analytics', '--env', 'development'], { stdio: 'ignore' });
const url = `http://127.0.0.1:${port}`;
for (let i = 0; i < 600; i += 1) {
  const health = await fetch(`${url}/health`).catch(() => null);
  if (health?.ok) break;
  await new Promise((resolve) => setTimeout(resolve, 100));
}
const report = [];
try {
  for (const query of queries) {
    if (!(query.id in f2Ids)) continue;
    const b4 = [];
    for (let page = 1; b4.length < 10_000; page += 1) {
      const response = await fetch(`${url}/indexes/documents/search`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: normalizeSearchText(query.query), hitsPerPage: 1000, page, attributesToRetrieve: ['id'], matchingStrategy: 'all' }) });
      const result = await response.json();
      b4.push(...result.hits.map((hit) => hit.id));
      if (result.hits.length < 1000 || b4.length >= (result.totalHits ?? 0)) break;
    }
    const f2 = f2Ids[query.id];
    const b4Set = new Set(b4);
    const f2Set = new Set(f2);
    const onlyB4 = b4.filter((id) => !f2Set.has(id));
    const onlyF2 = f2.filter((id) => !b4Set.has(id));
    report.push({
      id: query.id, kind: query.kind, query: query.query, b4: b4.length, f2: f2.length, onlyB4: onlyB4.length, onlyF2: onlyF2.length,
      samples: [...onlyB4.slice(0, 3).map((id) => sample(id, 'B4', query.query)), ...onlyF2.slice(0, 3).map((id) => sample(id, 'F2', query.query))],
    });
  }
} finally {
  child.kill('SIGTERM');
}
const differing = report.filter((row) => row.onlyB4 || row.onlyF2);
await writeFile(path.join(outDir, `${set}-${tier}-latin-compare.json`), `${JSON.stringify({ set, tier, queries: report.length, differing: differing.length, report }, null, 2)}\n`);
console.log(JSON.stringify({ set, tier, queries: report.length, identical: report.length - differing.length, differing: differing.length,
  onlyB4Docs: differing.reduce((sum, row) => sum + row.onlyB4, 0), onlyF2Docs: differing.reduce((sum, row) => sum + row.onlyF2, 0) }));

function sample(id, side, query) {
  const document = documents.get(id);
  const words = normalizeSearchText(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const text = `${document.title}\n${document.body}`;
  const fuzzy = words.map((word) => word.slice(0, Math.max(3, word.length - 2)));
  let index = -1;
  for (const probe of [...words, ...fuzzy]) { index = text.indexOf(probe); if (index >= 0) break; }
  return { side, id, bodyLength: document.body.length, at: index, context: index < 0 ? text.slice(0, 80) : text.slice(Math.max(0, index - 40), index + 60) };
}
