import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const USAGE = 'Usage: node tools/scale/build-oracle.mjs --app-root PATH --corpus DIR';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--app-root', '--corpus'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
const appRoot = path.resolve(options['--app-root']);
const corpusDir = path.resolve(options['--corpus']);
const requireApp = createRequire(path.join(appRoot, 'package.json'));
const { tsImport } = await import(pathToFileURL(requireApp.resolve('tsx/esm/api')));
const appImport = (relative) => tsImport(pathToFileURL(path.join(appRoot, relative)).href, import.meta.url);
const { loadSearchLexicon } = await appImport('src/domain/search/search-lexicon.ts');
const { normalizeSearchText } = await appImport('src/domain/search/search-normalization.ts');
const { planFragmentQuery } = await appImport('src/domain/search/fragment-query.ts');
const lexicon = await loadSearchLexicon(path.join(appRoot, 'resources/search/coct-main.txt'));
const { queries } = JSON.parse(await readFile(path.join(corpusDir, 'queries.json'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(corpusDir, 'manifest.json'), 'utf8'));
const plans = queries.map((query) => ({ ...query, plan: planFragmentQuery(query.query, lexicon) }))
  .filter((query) => query.plan.hasHan);

const oracle = { schemaVersion: 1, rule: 'every Han group is a substring of one normalized field (title, publisher, body)', corpora: {} };
for (const [corpus, tiers] of [['short', manifest.short.tiers], ['long', [Math.ceil(manifest.long.documents / 2), manifest.long.documents]]]) {
  const started = performance.now();
  const documents = [];
  const lines = readline.createInterface({ input: createReadStream(path.join(corpusDir, `${corpus}.jsonl`), 'utf8') });
  for await (const line of lines) {
    const document = JSON.parse(line);
    documents.push({ id: document.id, fields: [normalizeSearchText(document.title),
      normalizeSearchText(document.publisher?.name ?? ''), normalizeSearchText(document.bodyMarkdown)] });
  }
  const normalizeMs = performance.now() - started;
  const perTier = Object.fromEntries(tiers.map((tier) => [tier, {}]));
  for (const query of plans) {
    const matches = [];
    for (let i = 0; i < documents.length; i += 1) {
      const { fields } = documents[i];
      if (query.plan.groups.every((group) => fields.some((field) => field.includes(group)))) matches.push(i);
    }
    for (const tier of tiers) {
      const ids = matches.filter((i) => i < tier).map((i) => documents[i].id).sort();
      perTier[tier][query.id] = { count: ids.length, sha256: createHash('sha256').update(ids.join('\n')).digest('hex') };
    }
  }
  oracle.corpora[corpus] = { tiers: perTier, normalizeMs: Math.round(normalizeMs), scanMs: Math.round(performance.now() - started - normalizeMs) };
  console.log(JSON.stringify({ corpus, documents: documents.length, queries: plans.length, ...oracle.corpora[corpus], tiers: undefined }));
}
await writeFile(path.join(corpusDir, 'oracle.json'), `${JSON.stringify(oracle, null, 2)}\n`);
