import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const USAGE = 'Usage: node tools/scale/build-queries.mjs --corpus DIR --wiki DIR --related FILE';
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--corpus', '--wiki', '--related'].includes(args[i]) || !args[i + 1]) throw new Error(USAGE);
  options[args[i]] = args[i + 1];
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const corpusDir = path.resolve(options['--corpus']);
const random = seeded(4071);
const queries = [];
const add = (kind, query) => {
  const text = query.trim();
  if (text && !queries.some((entry) => entry.query === text)) queries.push({ id: `${kind}-${queries.length}`, kind, query: text });
};

for (const name of ['zh-semantics-v1', 'real-34', 'zh-contiguous-holdout-v1']) {
  const dataset = JSON.parse(await readFile(path.join(root, `datasets/${name}/dataset.json`), 'utf8'));
  for (const query of dataset.queries) add('gold', query.query);
}

const wikiNames = [];
for (const file of ['X0500000.csv', 'X0800000.csv', 'X0900000.csv', 'X1000000.csv', 'X1200000.csv', 'X1300000.csv',
  'X1400000.csv', 'X1500000.csv', 'X1600000.csv', 'X1900000.csv', 'X2000000.csv']) {
  const text = await readFile(path.join(options['--wiki'], file), 'utf8');
  for (const match of text.matchAll(/^[^,\n]+,\d{4}-\d{2}-\d{2} [\d:.]+,("(?:[^"]|"")*"|[^,\n]*),/gmu)) {
    wikiNames.push(match[1].replace(/^"|"$/gu, '').replaceAll('""', '"'));
  }
}
for (const name of sample(wikiNames, 300)) add('wiki', name);

const related = (await readFile(options['--related'], 'utf8')).replace(/^﻿/u, '').split(/\r?\n/u)
  .map((line) => line.split(',').slice(1).join(',').trim()).filter(Boolean);
for (const name of sample(related, 100)) add('company', name);

const titles = [];
const bodies = [];
const lines = readline.createInterface({ input: createReadStream(path.join(corpusDir, 'short.jsonl'), 'utf8') });
let index = 0;
for await (const line of lines) {
  if (index++ % 500 !== 0) continue;
  const document = JSON.parse(line);
  titles.push(document.title);
  bodies.push(document.bodyMarkdown);
}
for (let i = 0; i < 200; i += 1) {
  const runs = [...pick(titles).matchAll(/\p{Script=Han}+/gu)].map((match) => match[0]);
  if (runs.length === 0) continue;
  const run = pick(runs);
  const length = 1 + Math.floor(random() * Math.min(6, run.length));
  const start = Math.floor(random() * (run.length - length + 1));
  add('fragment', run.slice(start, start + length));
}
for (let i = 0; i < 60; i += 1) {
  const runs = [...pick(bodies).matchAll(/\p{Script=Han}{2,}/gu)].map((match) => match[0]);
  if (runs.length < 2) continue;
  add('multi', `${pick(runs).slice(0, 3)} ${pick(runs).slice(0, 2)}`);
}
for (const query of ['的', '公司', '台灣', '營收', '股價', '記者', '新聞中心', '"記者 新聞中心"', '台積電 營收',
  '半導體', '導體', '電', 'AI', 'ETF', 'AI伺服器', 'EPS', '美元', '"每股盈餘"', 'nvidia', 'tsmc']) add('worst', query);

await writeFile(path.join(corpusDir, 'queries.json'), `${JSON.stringify({ schemaVersion: 1, seed: 4071, queries }, null, 2)}\n`);
console.log(JSON.stringify(Object.fromEntries(['gold', 'wiki', 'company', 'fragment', 'multi', 'worst']
  .map((kind) => [kind, queries.filter((query) => query.kind === kind).length]))));

function sample(items, count) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

function pick(items) {
  return items[Math.floor(random() * items.length)];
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
