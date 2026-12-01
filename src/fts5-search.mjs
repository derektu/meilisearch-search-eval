import { Fts5FragmentIndex } from './fts5-fragments.mjs';

/**
 * F2: search with SQLite FTS5 only. Han fragments use the bigram index for membership; a word index of the
 * lexicon's segmentation plays the role of the engine's primary results and ranks them by bm25.
 */
export class Fts5OnlySearch {
  constructor({ file = ':memory:', normalize, lexicon, planFragmentQuery }) {
    this.normalize = normalize;
    this.lexicon = lexicon;
    this.planFragmentQuery = planFragmentQuery;
    this.fragments = new Fts5FragmentIndex({ file, normalize });
    this.db = this.fragments.db;
    this.db.exec(`create virtual table if not exists words using fts5(
      t, p, b, content='', contentless_delete=1, detail=full, tokenize='unicode61 remove_diacritics 0', prefix='1 2 3');`);
    this.insertWords = this.db.prepare('insert into words(rowid, t, p, b) values (?, ?, ?, ?)');
    this.rowOf = this.db.prepare('select rowid from docs where id = ?');
  }

  insertMany(documents) {
    this.fragments.insertMany(documents);
    this.db.exec('begin');
    for (const document of documents) {
      const { rowid } = this.rowOf.get(document.id);
      this.insertWords.run(rowid, this.words(document.title), this.words(document.publisher?.name ?? ''), this.words(document.bodyMarkdown));
    }
    this.db.exec('commit');
  }

  search(query) {
    const plan = this.planFragmentQuery(query.query, this.lexicon);
    const terms = this.queryTerms(plan.normalized);
    if (!plan.hasHan) return this.wordMatch(terms, { prefixLast: true });
    const eligible = this.fragments.eligibleIds(plan.groups, query, new Set());
    const eligibleSet = new Set(eligible);
    const primary = this.wordMatch(terms, { prefixLast: false }).filter((id) => eligibleSet.has(id));
    const primarySet = new Set(primary);
    const latin = plan.latinQuery ? this.wordMatch(this.queryTerms(plan.latinQuery), { prefixLast: true }) : null;
    const fallback = (latin ?? eligible).filter((id) => eligibleSet.has(id) && !primarySet.has(id));
    return [...primary, ...fallback];
  }

  close() {
    this.fragments.close();
  }

  words(text) {
    return this.lexicon.cut(this.normalize(text)).map((token) => token.word)
      .filter((word) => /[\p{L}\p{N}]/u.test(word)).join(' ');
  }

  queryTerms(normalized) {
    const phrases = [];
    for (const match of normalized.matchAll(/"([^"]*)"|([^"\s]+)/gu)) {
      if (match[1] !== undefined) {
        const words = this.words(match[1]);
        if (words) phrases.push({ text: words, phrase: true });
      } else {
        for (const word of this.words(match[2]).split(' ').filter(Boolean)) phrases.push({ text: word, phrase: false });
      }
    }
    return phrases;
  }

  wordMatch(terms, { prefixLast }) {
    if (terms.length === 0) return [];
    const expression = terms.map((term, index) => {
      const quoted = `"${term.text.replaceAll('"', '""')}"`;
      return prefixLast && !term.phrase && index === terms.length - 1 ? `${quoted}*` : quoted;
    }).join(' AND ');
    return this.db.prepare(`select d.id from words join docs d on d.rowid = words.rowid
      where words match ? order by bm25(words, 3.0, 2.0, 1.0), d.ord`).all(expression).map((row) => row.id);
  }
}
