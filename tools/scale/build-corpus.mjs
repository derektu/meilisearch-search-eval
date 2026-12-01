import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const USAGE = 'Usage: node tools/scale/build-corpus.mjs --news DIR --out NEW_DIR';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--news', '--out'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
if (!options['--news'] || !options['--out']) throw new Error(USAGE);
const newsDir = path.resolve(options['--news']);
const outDir = path.resolve(options['--out']);
await mkdir(outDir);

const SHORT_COUNT = 200_000;
const SHORT_SOURCES = ['za901vip_after_2020.csv', 'za901000_2023.csv'];
const LONG_SOURCES = ['za901vip_btw_2010_2020.csv', 'za901000_2019.csv', 'za901000_2020.csv'];
const TRANSCRIPT_LENGTHS = [1883, 3110, 3136, 3185, 3296, 3303, 3410, 3433, 3491, 3724, 3828, 3879, 3922, 4069, 4074,
  4281, 4379, 4666, 4686, 5267, 14981, 19204, 28091, 32175, 40157, 45772, 46853, 51062, 64997, 82613, 85875, 90825, 93929];

const random = seeded(407);
const short = [];
for (const file of SHORT_SOURCES) {
  for await (const item of newsItems(path.join(newsDir, file))) short.push({ ...item, file });
}
shuffle(short, random);
short.length = Math.min(short.length, SHORT_COUNT);
const shortChars = await writeDocuments('short.jsonl', short.map((item, index) => toDocument(item, `short-${index}`, item.file)));

const longTarget = shortChars * 2;
const lengths = shuffle([...TRANSCRIPT_LENGTHS], random);
const long = [];
let longChars = 0;
let current = null;
outer: for (const file of LONG_SOURCES) {
  for await (const item of newsItems(path.join(newsDir, file))) {
    const day = item.publishedAt.slice(0, 10);
    if (current && current.day !== day) current = null;
    if (!current) {
      current = { day, publishedAt: item.publishedAt, title: item.title, parts: [], chars: 0,
        target: lengths[long.length % lengths.length], file };
    }
    current.parts.push(`${item.title}\n\n${item.body}`);
    current.chars += item.title.length + item.body.length + 2;
    if (current.chars >= current.target) {
      long.push(current);
      longChars += current.chars;
      current = null;
      if (longChars >= longTarget) break outer;
    }
  }
}
const writtenLongChars = await writeDocuments('long.jsonl', long.map((item, index) => toDocument(
  { title: item.title, body: item.parts.join('\n\n'), publishedAt: item.publishedAt }, `long-${index}`, item.file)));

const sources = {};
for (const file of [...SHORT_SOURCES, ...LONG_SOURCES]) {
  const info = await stat(path.join(newsDir, file));
  sources[file] = { bytes: info.size, modified: info.mtime.toISOString() };
}
await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify({
  schemaVersion: 1, createdAt: new Date().toISOString(), newsDir, sources, seed: 407,
  short: { documents: short.length, characters: shortChars, tiers: [10_000, 50_000, 100_000, 200_000] },
  long: { documents: long.length, characters: writtenLongChars, targetCharacters: longTarget, transcriptLengths: TRANSCRIPT_LENGTHS },
}, null, 2)}\n`);
console.log(JSON.stringify({ short: short.length, shortChars, long: long.length, longChars: writtenLongChars }));

function toDocument(item, key, file) {
  const sourceId = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return {
    id: `rss:${sourceId}`, type: 'Article', sourceType: 'rss', sourceId, sourceUrl: null,
    title: item.title, publisher: { id: file.replace(/\.csv$/u, ''), name: file.startsWith('za901vip') ? '新聞部' : '公告新聞' },
    publishedAt: item.publishedAt, collectedAt: item.publishedAt, status: 'published', contentExtent: 'full',
    bodyMarkdown: item.body,
  };
}

async function writeDocuments(name, documents) {
  const stream = createWriteStream(path.join(outDir, name));
  let characters = 0;
  for (const document of documents) {
    characters += document.title.length + document.bodyMarkdown.length;
    if (!stream.write(`${JSON.stringify(document)}\n`)) await new Promise((resolve) => stream.once('drain', resolve));
  }
  await new Promise((resolve, reject) => stream.end((error) => (error ? reject(error) : resolve())));
  return characters;
}

async function* newsItems(file) {
  for await (const row of pipeRows(file)) {
    const shifted = /^[0-9A-F]{8}-[0-9A-F]{4}-/u.test(row[1] ?? '');
    const title = (shifted ? row[2] : row[1])?.trim();
    const html = shifted ? row[3] : row[2];
    const date = row[0]?.trim();
    if (!title || !html || !/^\d{4}-\d{2}-\d{2} /u.test(date)) continue;
    const body = htmlToText(html);
    if (!body) continue;
    yield { title, body, publishedAt: `${date.slice(0, 10)}T${date.slice(11, 19)}.000Z` };
  }
}

async function* pipeRows(file) {
  let field = '';
  let row = [];
  let quoted = false;
  let pendingQuote = false;
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    for (const character of chunk) {
      if (pendingQuote) {
        pendingQuote = false;
        if (character === '"') { field += '"'; continue; }
        quoted = false;
      }
      if (quoted) {
        if (character === '"') pendingQuote = true;
        else field += character;
        continue;
      }
      if (character === '"' && field === '') quoted = true;
      else if (character === '|') { row.push(field); field = ''; }
      else if (character === '\n') { row.push(field.replace(/\r$/u, '')); yield row; row = []; field = ''; }
      else field += character;
    }
  }
  if (field || row.length) { row.push(field); yield row; }
}

function htmlToText(html) {
  return html
    .replace(/<\s*(br|\/p|\/div|\/li|\/tr|\/h\d)[^>]*>/giu, '\n')
    .replace(/<[^>]+>/gu, '')
    .replace(/&nbsp;/gu, ' ').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&quot;/gu, '"')
    .replace(/&#(\d+);/gu, (_, code) => String.fromCodePoint(Number(code))).replace(/&amp;/gu, '&')
    .replace(/\r/gu, '')
    .split('\n').map((line) => line.trim()).filter(Boolean).join('\n\n');
}

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(items, next) {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
