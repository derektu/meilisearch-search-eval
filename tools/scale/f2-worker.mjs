import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import { parentPort, workerData } from 'node:worker_threads';
import { F2Backend } from '../../src/f2-backend.mjs';

const { appRoot, file } = workerData;
const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { loadSearchLexicon } = await appImport('src/domain/search/search-lexicon.ts');
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const { planFragmentQuery } = await appImport('src/domain/search/fragment-query.ts');
const { originalSnippet } = await appImport('src/domain/search/meilisearch-backend.ts');
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));
const started = performance.now();
const backend = new F2Backend({ file, normalize: normalizeSearchText, lexicon, planFragmentQuery, originalSnippet, latinRules: process.env.F2_LATIN_RULES ?? 'baseline' });
await backend.initialize();
const openMs = performance.now() - started;

parentPort.on('message', async ({ id, type, payload }) => {
  try {
    let result;
    if (type === 'search') result = await backend.search(payload.query, payload.excludeIds ?? []);
    else if (type === 'searchAll') {
      result = backend.matchIds(payload.query);
    } else if (type === 'eligible') result = backend.fragments.eligibleIds(payload.groups, {}, new Set());
    else if (type === 'upsert') { const t = performance.now(); await backend.upsert(payload.document); result = performance.now() - t; }
    else if (type === 'insertBatch') { backend.insertBatch(payload.documents); result = true; }
    else if (type === 'checkpoint') { backend.db.exec('pragma wal_checkpoint(truncate)'); result = true; }
    else if (type === 'memory') { global.gc(); result = Math.round(getHeapStatistics().used_heap_size / 1048576); }
    else if (type === 'close') { backend.close(); result = true; }
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: error.stack ?? String(error) });
  }
});
parentPort.postMessage({ ready: true, openMs });
