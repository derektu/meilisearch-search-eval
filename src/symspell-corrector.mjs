import { DatabaseSync } from 'node:sqlite';
import { Corrector } from '../tools/symspell/pkg/symspell_wasm.js';

const MAX_EDIT_DISTANCE = 2;
const PREFIX_LENGTH = 7;
const LATIN_TERM = /^[a-z0-9]+$/;
const LOAD_BATCH = 20_000;
const DOMINANCE_MIN_LENGTH = 5;
// symspell 0.5.2 fixes the corpus word count at 1_024_908_267_229 and estimates split and join counts as
// count1 / N * count2: https://docs.rs/crate/symspell/0.5.2/source/src/symspell.rs
const SYMSPELL_CORPUS_WORD_COUNT = 1_024_908_267_229;

/**
 * Builds a SymSpell corrector (symspell 0.5.2 compiled to WASM, lookup_compound, max edit distance 2) from the
 * Latin vocabulary of an F2 index's `words` table, with each term's document frequency as its count. Opens
 * `file` read-only and closes it before returning. `correct(query)` lowercases the query, keeps Latin letters and
 * digits only, splits letters from digits the way the index tokenizes them, and returns the corrected terms joined
 * by single spaces ('' when no Latin term remains). With a `dominanceRatio` > 0 (from the call, else from the
 * factory), each corrected term of at least five letters that is in the dictionary is then replaced by its most
 * frequent neighbor at edit distance 1 when that neighbor's document frequency is at least `dominanceRatio` times
 * its own. The WASM instance is shared by the
 * process and its memory never shrinks, so one corrector per process.
 */
export async function createSymSpellCorrector({ file, dominanceRatio = 0 }) {
  const startedAt = performance.now();
  const terms = readLatinVocabulary(file);
  const totalDocFrequency = terms.reduce((sum, [, docs]) => sum + docs, 0);
  const scale = Math.max(1, Math.floor(SYMSPELL_CORPUS_WORD_COUNT / totalDocFrequency));
  const corrector = new Corrector(MAX_EDIT_DISTANCE, PREFIX_LENGTH);
  for (let start = 0; start < terms.length; start += LOAD_BATCH) {
    corrector.load_terms(terms.slice(start, start + LOAD_BATCH).map(([term, docs]) => `${term} ${docs * scale}`).join('\n'));
  }
  const stats = {
    terms: terms.length,
    totalDocFrequency,
    countScale: scale,
    bigrams: 0,
    dominanceRatio,
    buildMs: performance.now() - startedAt,
  };
  return {
    correct(query, { dominanceRatio: ratio = dominanceRatio } = {}) {
      const normalized = latinTerms(query).join(' ');
      if (!normalized) return '';
      const corrected = corrector.lookup_compound(normalized);
      return ratio > 0 ? corrected.split(' ').map((term) => dominantNeighbor(corrector, term, ratio)).join(' ') : corrected;
    },
    stats,
    wasmMemoryBytes: () => Corrector.memory_bytes(),
  };
}

function dominantNeighbor(corrector, term, ratio) {
  if (term.length < DOMINANCE_MIN_LENGTH) return term;
  const candidates = corrector.neighbors(term, 1).split('\n').filter(Boolean).map((line) => {
    const [candidate, distance, count] = line.split(' ');
    return { candidate, distance: Number(distance), count: Number(count) };
  });
  const own = candidates.find(({ distance }) => distance === 0);
  if (!own) return term;
  const best = candidates.reduce((top, next) => (next.count > top.count ? next : top), own);
  return best.count >= own.count * ratio ? best.candidate : term;
}

function readLatinVocabulary(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('create virtual table temp.latin_vocabulary using fts5vocab(main, words, row)');
    const terms = [];
    for (const { term, doc } of db.prepare('select term, doc from temp.latin_vocabulary').iterate()) {
      if (LATIN_TERM.test(term)) terms.push([term, doc]);
    }
    return terms;
  } finally {
    db.close();
  }
}

function latinTerms(query) {
  return query
    .normalize('NFKC')
    .toLowerCase()
    .replace(/([a-z])(?=[0-9])|([0-9])(?=[a-z])/g, '$1$2 ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
