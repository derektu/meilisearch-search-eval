import { createHash } from 'node:crypto';
import { Fts5FragmentIndex } from './fts5-fragments.mjs';

const MAX_TOTAL_HITS = 10_000;
const NO_PUBLISHER_ID = 'none';
const SNIPPET_CHUNK = 2000;
const SNIPPET_OVERLAP = 64;
const MAX_TYPO_VARIANTS = 100;
const MAX_CONCAT_WORDS = 8;
const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];

/**
 * F2: the product's SearchBackend contract on SQLite FTS5 alone. Han fragments use the bigram index; words
 * (COCT segmentation for Han, letters and digits for Latin) use a second FTS5 table ranked by bm25, with
 * prefix matching on the last Latin term and typo expansion from a table of the Latin terms seen.
 */
export class F2Backend {
  constructor({ file = ':memory:', normalize, lexicon, planFragmentQuery, originalSnippet, latinRules = 'baseline' }) {
    this.latinRules = latinRules;
    this.normalize = normalize;
    this.lexicon = lexicon;
    this.planFragmentQuery = planFragmentQuery;
    this.originalSnippet = originalSnippet;
    this.fragments = new Fts5FragmentIndex({ file, normalize });
    this.db = this.fragments.db;
  }

  async initialize() {
    this.db.exec(`
      create table if not exists meta (rowid integer primary key, metadata text not null, raw text not null, hash text not null);
      create virtual table if not exists words using fts5(
        t, p, b, content='', contentless_delete=1, detail=full, tokenize='unicode61 remove_diacritics 0', prefix='2 3 4');
      create table if not exists latin_terms (term text primary key, len integer not null, docs integer not null) without rowid;
      create index if not exists latin_terms_len on latin_terms(len);
      create virtual table if not exists temp.words_vocab using fts5vocab(main, words, row);
    `);
    this.statements = {
      rowOf: this.db.prepare('select rowid from docs where id = ?'),
      insertMeta: this.db.prepare('insert into meta(rowid, metadata, raw, hash) values (?, ?, ?, ?)'),
      insertWords: this.db.prepare('insert into words(rowid, t, p, b) values (?, ?, ?, ?)'),
      addTerm: this.db.prepare('insert into latin_terms(term, len, docs) values (?, ?, 1) on conflict(term) do update set docs = docs + 1'),
      dropTerm: this.db.prepare('update latin_terms set docs = docs - 1 where term = ?'),
      deleteUnusedTerm: this.db.prepare('delete from latin_terms where term = ? and docs = 0'),
      metaByRow: this.db.prepare('select metadata, raw from meta where rowid = ?'),
      deleteMeta: this.db.prepare('delete from meta where rowid = ?'),
      deleteWords: this.db.prepare('delete from words where rowid = ?'),
      termsByLength: this.db.prepare('select term from latin_terms where len between ? and ?'),
      termsInRange: this.db.prepare('select term, docs from latin_terms where term >= ? and term < ?'),
      termExact: this.db.prepare('select term, docs from latin_terms where term = ?'),
      vocabDocs: this.db.prepare('select doc from temp.words_vocab where term = ?'),
      hashes: this.db.prepare('select d.id, m.hash from docs d join meta m on m.rowid = d.rowid'),
      count: this.db.prepare('select count(*) n from docs'),
      metaOf: this.db.prepare('select m.metadata, m.raw from docs d join meta m on m.rowid = d.rowid where d.id = ?'),
    };
  }

  async count() {
    return this.statements.count.get().n;
  }

  async isCurrent(documents) {
    const stored = new Map(this.statements.hashes.all().map((row) => [row.id, row.hash]));
    return stored.size === documents.length && documents.every((document) => stored.get(document.id) === contentHash(document));
  }

  async replaceAll(documents) {
    this.db.exec('delete from docs; delete from meta; delete from latin_terms; delete from grams; delete from words;');
    this.fragments.nextOrder = 0;
    for (let start = 0; start < documents.length; start += 1000) this.insertBatch(documents.slice(start, start + 1000));
  }

  insertBatch(documents) {
    const fresh = [];
    for (const document of documents) {
      const existing = this.statements.rowOf.get(document.id);
      if (!existing) { fresh.push(document); continue; }
      this.forgetTerms(existing.rowid);
      this.statements.deleteMeta.run(existing.rowid);
      this.statements.deleteWords.run(existing.rowid);
      this.fragments.upsert(document);
    }
    if (fresh.length) this.fragments.insertMany(fresh);
    this.db.exec('begin');
    try {
      for (const document of documents) this.insertExtras(document);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  async upsert(document) {
    this.insertBatch([document]);
  }

  async remove(ids) {
    for (const id of ids) this.removeOne(id);
  }

  async search(query, excludeIds = []) {
    const { plan, latinVariants, ordered, statusCounts } = this.match(query, excludeIds);
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const hits = ordered.slice(offset, offset + limit).map((row) => this.hit(row.id, plan, latinVariants));
    return { hits, total: ordered.length, statusCounts, offset, limit };
  }

  matchIds(query) {
    return this.match(query, []).ordered.map((row) => row.id);
  }

  match(query, excludeIds) {
    const plan = this.planFragmentQuery(query.query, this.lexicon);
    const excluded = new Set(excludeIds);
    const filters = filterClause(query, { withStatus: false });
    let candidates;
    let latinVariants = [];
    if (!plan.normalized) {
      candidates = this.db.prepare(`select d.id, d.status from docs d where ${filters.sql} order by d.ord`).all(...filters.params);
    } else if (plan.hasHan) {
      const eligibleRows = this.db.prepare(`select d.id, d.status, d.ord from grams join docs d on d.rowid = grams.rowid
        where grams match ? and ${filters.sql} order by d.ord`).all(plan.groups.map(groupExpression).join(' AND '), ...filters.params);
      const eligible = new Map(eligibleRows.map((row) => [row.id, row]));
      const primaryTerms = this.queryTerms(plan.normalized);
      const primary = this.rankedWords(primaryTerms, { prefixLast: true, filters }).rows.map((row) => row.id).filter((id) => eligible.has(id));
      const primarySet = new Set(primary);
      let fallback;
      if (plan.latinQuery) {
        const latin = this.rankedWords(this.queryTerms(plan.latinQuery), { prefixLast: true, filters });
        latinVariants = latin.variants;
        fallback = latin.rows.map((row) => row.id).filter((id) => eligible.has(id) && !primarySet.has(id));
      } else {
        fallback = eligibleRows.map((row) => row.id).filter((id) => !primarySet.has(id));
      }
      candidates = [...primary, ...fallback].map((id) => eligible.get(id));
    } else {
      const latin = this.rankedWords(this.queryTerms(plan.normalized), { prefixLast: true, filters });
      latinVariants = latin.variants;
      candidates = latin.rows;
    }
    const matched = candidates.filter((row) => !excluded.has(row.id)).slice(0, MAX_TOTAL_HITS);
    const statusCounts = { draft: 0, published: 0 };
    for (const row of matched) statusCounts[row.status] += 1;
    const ordered = query.status ? matched.filter((row) => row.status === query.status) : matched;
    return { plan, latinVariants, ordered, statusCounts };
  }

  close() {
    this.fragments.close();
  }

  hit(id, plan, latinVariants) {
    const { metadata, raw } = this.statements.metaOf.get(id);
    return { ...JSON.parse(metadata), snippet: this.snippet(id, raw, plan.groups, latinVariants) };
  }

  snippet(id, raw, groups, variants) {
    const normalizedBody = this.fragments.bodyOf.get(id)?.body ?? '';
    if (positionsIn(normalizedBody, groups, variants, 1).length > 0) {
      for (let start = 0; start < raw.length; start += SNIPPET_CHUNK) {
        const chunk = raw.slice(start, start + SNIPPET_CHUNK + SNIPPET_OVERLAP);
        const positions = positionsIn(this.normalize(chunk), groups, variants, 20);
        if (positions.length === 0) continue;
        const snippet = this.originalSnippet(chunk, positions);
        const lead = start > 0 && !snippet.startsWith('…') ? '…' : '';
        const tail = start + chunk.length < raw.length && !snippet.endsWith('…') ? '…' : '';
        return `${lead}${snippet}${tail}`;
      }
    }
    return this.originalSnippet(raw.slice(0, SNIPPET_CHUNK), []);
  }

  insertExtras(document) {
    const { rowid } = this.statements.rowOf.get(document.id);
    const title = this.words(document.title);
    const publisher = this.words(document.publisher?.name ?? '');
    const body = this.words(document.bodyMarkdown);
    this.statements.insertMeta.run(rowid, JSON.stringify(hitMetadata(document)), document.bodyMarkdown, contentHash(document));
    this.statements.insertWords.run(rowid, title, publisher, body);
    for (const term of typoCandidateTerms([title, publisher, body])) this.statements.addTerm.run(term, term.length);
  }

  forgetTerms(rowid) {
    const { metadata, raw } = this.statements.metaByRow.get(rowid);
    const { title, publisher } = JSON.parse(metadata);
    for (const term of typoCandidateTerms([this.words(title), this.words(publisher?.name ?? ''), this.words(raw)])) {
      this.statements.dropTerm.run(term);
      this.statements.deleteUnusedTerm.run(term);
    }
  }

  removeOne(id) {
    const row = this.statements.rowOf.get(id);
    if (!row) return;
    this.forgetTerms(row.rowid);
    this.statements.deleteMeta.run(row.rowid);
    this.statements.deleteWords.run(row.rowid);
    this.fragments.remove([id]);
  }

  wordTokens(text) {
    return this.lexicon.cut(this.normalize(text)).map((token) => token.word)
      .filter((word) => /[\p{L}\p{N}]/u.test(word)).map(splitLettersFromDigits);
  }

  words(text) {
    return this.wordTokens(text).join(' ');
  }

  queryTerms(normalized) {
    const terms = [];
    for (const match of normalized.matchAll(/"([^"]*)"|([^"\s]+)/gu)) {
      if (match[1] !== undefined) {
        const words = this.words(match[1]);
        if (words) terms.push({ text: words, phrase: true });
      } else {
        for (const token of this.wordTokens(match[2])) {
          if (this.latinRules === 'A' && /^[a-z0-9]+( [a-z0-9]+)+$/u.test(token)) { terms.push({ text: token, phrase: true }); continue; }
          for (const part of token.split(/[^\p{L}\p{N}]+/u).filter(Boolean)) terms.push({ text: part, phrase: false });
        }
      }
    }
    return terms;
  }

  rankedWords(terms, { prefixLast, filters }) {
    if (terms.length === 0) return { rows: [], variants: [] };
    if (this.latinRules === 'A') return this.rankedWordsA(terms, filters);
    const last = terms.length - 1;
    const expansions = terms.map((term, index) => {
      const latin = !term.phrase && /^[a-z0-9]+$/u.test(term.text);
      const prefix = prefixLast && index === last && latin;
      return { term, latin, prefix, typos: /^[a-z]+$/u.test(term.text) ? this.typoVariants(term.text) : [] };
    });
    const tiers = [
      expansions.map((entry) => quote(entry.term)),
      expansions.map((entry) => (entry.prefix ? `${quote(entry.term)}*` : quote(entry.term))),
      expansions.map((entry) => {
        const options = [entry.prefix ? `${quote(entry.term)}*` : quote(entry.term), ...entry.typos.map((typo) => quote({ text: typo }))];
        return options.length === 1 ? options[0] : `(${options.join(' OR ')})`;
      }),
    ];
    const rows = this.rowsByTier(tiers.map((tier) => tier.join(' AND ')), filters);
    const variants = expansions.filter((entry) => entry.latin).flatMap((entry) => [
      { term: entry.term.text, prefix: entry.prefix }, ...entry.typos.map((typo) => ({ term: typo, prefix: false })),
    ]);
    return { rows, variants };
  }

  rowsByTier(expressions, filters) {
    const seen = new Set();
    const rows = [];
    const statement = this.db.prepare(`select d.id, d.status from words join docs d on d.rowid = words.rowid
      where words match ? and ${filters.sql} order by bm25(words, 3.0, 2.0, 1.0), d.ord`);
    for (const expression of expressions) {
      for (const row of statement.all(expression, ...filters.params)) {
        if (!seen.has(row.id)) { seen.add(row.id); rows.push(row); }
      }
    }
    return rows;
  }

  rankedWordsA(terms, filters) {
    const last = terms.length - 1;
    const entries = terms.map((term, index) => {
      const word = !term.phrase && /^[a-z0-9]+$/u.test(term.text);
      const letters = !term.phrase && /^[a-z]+$/u.test(term.text);
      const prefix = word && index === last;
      return { term, word, prefix, typos: letters ? this.typoVariantsA(term.text, prefix) : [], splits: letters ? this.splitsOf(term.text) : [] };
    });
    const exact = (entry) => (entry.prefix ? `${quote(entry.term)}*` : quote(entry.term));
    const relaxed = (entry) => anyOf([exact(entry), ...entry.typos.map((typo) => quote({ text: typo })), ...entry.splits.map((split) => quote({ text: split }))]);
    const concatenations = [];
    const joined = (index) => {
      const [left, right] = [entries[index], entries[index + 1]];
      if (!left.word || !right.word || entries.length > MAX_CONCAT_WORDS) return null;
      const text = left.term.text + right.term.text;
      if (splitLettersFromDigits(text) !== text) return null;
      concatenations.push(text);
      return right.prefix ? `${quote({ text })}*` : quote({ text });
    };
    const from = (index) => {
      if (index > last) return null;
      const single = allOf(relaxed(entries[index]), from(index + 1));
      const pair = index < last ? joined(index) : null;
      return pair ? `(${single} OR ${allOf(pair, from(index + 2))})` : single;
    };
    const tiers = [entries.map((entry) => quote(entry.term)).join(' AND '), entries.map(exact).join(' AND '), from(0)];
    const variants = [
      ...entries.filter((entry) => entry.word).flatMap((entry) => [
        { term: entry.term.text, prefix: entry.prefix }, ...entry.typos.map((typo) => ({ term: typo, prefix: false })),
      ]),
      ...[...new Set(concatenations)].map((term) => ({ term, prefix: false })),
    ];
    return { rows: this.rowsByTier(tiers, filters), variants };
  }

  typoVariantsA(term, prefix) {
    const allowed = term.length >= 9 ? 2 : term.length >= 5 ? 1 : 0;
    if (allowed === 0) return [];
    const found = new Map();
    const rest = term.slice(1);
    const fits = prefix ? prefixWithinDistance : withinDistance;
    for (const { term: candidate, docs } of this.statements.termsInRange.all(term[0], `${term[0]}\x7f`)) {
      if (prefix ? candidate.startsWith(term) : candidate === term) continue;
      if (fits(rest, candidate.slice(1), allowed)) found.set(candidate, docs);
    }
    if (allowed === 2) {
      const guesses = new Set([rest, ...LETTERS.flatMap((letter) => [letter + rest, letter + term])]);
      guesses.delete(term);
      for (const guess of guesses) {
        const rows = prefix ? this.statements.termsInRange.all(guess, `${guess}\x7f`) : this.statements.termExact.all(guess);
        for (const { term: candidate, docs } of rows) found.set(candidate, docs);
      }
    }
    return [...found].sort((left, right) => right[1] - left[1]).slice(0, MAX_TYPO_VARIANTS).map(([candidate]) => candidate);
  }

  splitsOf(word) {
    const splits = [];
    for (let at = 1; at < word.length; at += 1) {
      const [left, right] = [word.slice(0, at), word.slice(at)];
      if (this.statements.vocabDocs.get(left) && this.statements.vocabDocs.get(right)) splits.push(`${left} ${right}`);
    }
    return splits;
  }

  typoVariants(term) {
    const length = [...term].length;
    const allowed = length >= 9 ? 2 : length >= 5 ? 1 : 0;
    if (allowed === 0) return [];
    return this.statements.termsByLength.all(length - allowed, length + allowed)
      .map((row) => row.term)
      .filter((candidate) => candidate !== term && withinDistance(term, candidate, allowed));
  }
}

function splitLettersFromDigits(word) {
  return word.replace(/(?<=[a-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/gu, ' ');
}

function typoCandidateTerms(texts) {
  return new Set(texts.flatMap((text) => text.match(/(?<![a-z])[a-z]{4,}(?![a-z])/gu) ?? []));
}

function hitMetadata(document) {
  return {
    id: document.id, type: document.type, sourceType: document.sourceType, sourceId: document.sourceId,
    sourceUrl: document.sourceUrl, title: document.title,
    publisher: document.publisher ? { id: document.publisher.id ?? null, name: document.publisher.name } : null,
    publishedAt: document.publishedAt, collectedAt: document.collectedAt, status: document.status,
    ...(document[document.sourceType] ? { [document.sourceType]: document[document.sourceType] } : {}),
  };
}

function contentHash(document) {
  return createHash('sha256').update(JSON.stringify([hitMetadata(document), document.bodyMarkdown])).digest('hex');
}

function filterClause(query, { withStatus }) {
  const where = ['1 = 1'];
  const params = [];
  if (query.sourceType) { where.push('d.sourceType = ?'); params.push(query.sourceType); }
  if (withStatus && query.status) { where.push('d.status = ?'); params.push(query.status); }
  if (query.publisherId === NO_PUBLISHER_ID) where.push('d.publisherId is null');
  else if (query.publisherId) { where.push('d.publisherId = ?'); params.push(query.publisherId); }
  if (query.publishedFrom) { where.push('d.publishedAtEpoch >= ?'); params.push(Date.parse(`${query.publishedFrom}T00:00:00.000Z`)); }
  if (query.publishedTo) { where.push('d.publishedAtEpoch <= ?'); params.push(Date.parse(`${query.publishedTo}T23:59:59.999Z`)); }
  return { sql: where.join(' and '), params };
}

function groupExpression(group) {
  const encode = (character) => {
    let value = character.codePointAt(0);
    let code = '';
    for (let i = 0; i < 5; i += 1) { code = String.fromCharCode(97 + (value % 26)) + code; value = Math.floor(value / 26); }
    return code;
  };
  const codes = [...group].map(encode);
  if (codes.length === 1) return `${codes[0]}*`;
  const tokens = [];
  for (let i = 0; i < codes.length - 1; i += 1) tokens.push(codes[i] + codes[i + 1]);
  return `"${tokens.join(' ')}"`;
}

function positionsIn(text, groups, variants, limit) {
  const found = [];
  for (const group of groups) {
    for (let at = text.indexOf(group); at >= 0 && found.length < limit; at = text.indexOf(group, at + Math.max(group.length, 1))) {
      found.push({ at, text: group });
    }
  }
  for (const { term, prefix } of variants) {
    const same = /^[0-9]+$/u.test(term) ? '[0-9]' : /^[a-z]+$/u.test(term) ? '[a-z]' : '[\\p{L}\\p{N}]';
    const pattern = new RegExp(`(?<!${same})${escapeRegExp(term)}${prefix ? `${same}*` : `(?!${same})`}`, 'gu');
    for (const match of text.matchAll(pattern)) {
      found.push({ at: match.index, text: match[0] });
      if (found.length >= limit) break;
    }
  }
  return found.map(({ at, text: matched }) => ({ start: Buffer.byteLength(text.slice(0, at), 'utf8'), length: Buffer.byteLength(matched, 'utf8') }))
    .sort((left, right) => left.start - right.start || left.length - right.length);
}

function anyOf(options) {
  return options.length === 1 ? options[0] : `(${options.join(' OR ')})`;
}

function allOf(first, rest) {
  return rest === null ? first : `${first} AND ${rest}`;
}

function quote(term) {
  return `"${term.text.replaceAll('"', '""')}"`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function prefixWithinDistance(typed, candidate, limit) {
  const a = [...typed];
  const b = [...candidate];
  if (b.length < a.length - limit) return false;
  let previous2 = null;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (previous2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, previous2[j - 2] + 1);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return false;
    previous2 = previous;
    previous = current;
  }
  return Math.min(...previous) <= limit;
}

/** Optimal string alignment distance (a transposition counts as one edit), stopping once it exceeds the limit. */
export function withinDistance(left, right, limit) {
  const a = [...left];
  const b = [...right];
  if (Math.abs(a.length - b.length) > limit) return false;
  let previous2 = null;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (previous2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, previous2[j - 2] + 1);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return false;
    previous2 = previous;
    previous = current;
  }
  return previous[b.length] <= limit;
}
