import { DatabaseSync } from 'node:sqlite';

const CODE_WIDTH = 5;
const END_OF_FIELD = 'z'.repeat(CODE_WIDTH);
const NO_PUBLISHER_ID = 'none';

/** Encodes one code point as five lowercase letters so FTS5's ascii tokenizer keeps it as part of a token. */
export function encodeCodePoint(character) {
  let value = character.codePointAt(0);
  let code = '';
  for (let i = 0; i < CODE_WIDTH; i += 1) {
    code = String.fromCharCode(97 + (value % 26)) + code;
    value = Math.floor(value / 26);
  }
  return code;
}

/** Every adjacent code-point pair of a field, plus a last-character token, as space-separated FTS5 tokens. */
export function bigramTokens(text) {
  const codes = [...text].map(encodeCodePoint);
  if (codes.length === 0) return '';
  const tokens = [];
  for (let i = 0; i < codes.length - 1; i += 1) tokens.push(codes[i] + codes[i + 1]);
  tokens.push(codes[codes.length - 1] + END_OF_FIELD);
  return tokens.join(' ');
}

/** An FTS5 expression that matches a field containing the group as a contiguous substring. */
export function groupExpression(group) {
  const codes = [...group].map(encodeCodePoint);
  if (codes.length === 1) return `${codes[0]}*`;
  const tokens = [];
  for (let i = 0; i < codes.length - 1; i += 1) tokens.push(codes[i] + codes[i + 1]);
  return `"${tokens.join(' ')}"`;
}

/**
 * Disk-backed replacement for the product's ContiguousFragmentIndex: same eligibleIds/status/bodyPositions
 * contract, with the normalized fields and bigram postings in SQLite instead of Node memory.
 */
export class Fts5FragmentIndex {
  constructor({ file = ':memory:', normalize }) {
    this.normalize = normalize;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma synchronous = normal;
      create table if not exists docs (
        rowid integer primary key, id text unique not null, ord integer not null,
        sourceType text, publisherId text, publishedAtEpoch integer, status text not null, body text not null);
      create index if not exists docs_ord on docs(ord);
      create virtual table if not exists grams using fts5(
        t, p, b, content='', contentless_delete=1, detail=full,
        tokenize='ascii', prefix='${CODE_WIDTH}');
    `);
    this.insertDoc = this.db.prepare(`insert into docs(id, ord, sourceType, publisherId, publishedAtEpoch, status, body)
      values (?, ?, ?, ?, ?, ?, ?) returning rowid`);
    this.insertGrams = this.db.prepare('insert into grams(rowid, t, p, b) values (?, ?, ?, ?)');
    this.findRow = this.db.prepare('select rowid, ord from docs where id = ?');
    this.deleteDoc = this.db.prepare('delete from docs where rowid = ?');
    this.deleteGrams = this.db.prepare('delete from grams where rowid = ?');
    this.statusOf = this.db.prepare('select status from docs where id = ?');
    this.bodyOf = this.db.prepare('select body from docs where id = ?');
    this.nextOrder = (this.db.prepare('select coalesce(max(ord) + 1, 0) n from docs').get()).n;
  }

  insertMany(documents) {
    this.db.exec('begin');
    try {
      for (const document of documents) this.insertOne(document, this.nextOrder++);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  upsert(document) {
    const previous = this.findRow.get(document.id);
    this.db.exec('begin');
    try {
      if (previous) this.removeRow(previous.rowid);
      this.insertOne(document, previous?.ord ?? this.nextOrder++);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  remove(ids) {
    this.db.exec('begin');
    for (const id of ids) {
      const row = this.findRow.get(id);
      if (row) this.removeRow(row.rowid);
    }
    this.db.exec('commit');
  }

  eligibleIds(groups, query, excludeIds) {
    const where = ['grams match ?'];
    const params = [groups.map(groupExpression).join(' AND ')];
    if (query.sourceType) { where.push('d.sourceType = ?'); params.push(query.sourceType); }
    if (query.status) { where.push('d.status = ?'); params.push(query.status); }
    if (query.publisherId === NO_PUBLISHER_ID) where.push('d.publisherId is null');
    else if (query.publisherId) { where.push('d.publisherId = ?'); params.push(query.publisherId); }
    if (query.publishedFrom) {
      where.push('d.publishedAtEpoch >= ?'); params.push(Date.parse(`${query.publishedFrom}T00:00:00.000Z`));
    }
    if (query.publishedTo) {
      where.push('d.publishedAtEpoch <= ?'); params.push(Date.parse(`${query.publishedTo}T23:59:59.999Z`));
    }
    const rows = this.db.prepare(`select d.id from grams join docs d on d.rowid = grams.rowid
      where ${where.join(' and ')} order by d.ord`).all(...params);
    return rows.map((row) => row.id).filter((id) => !excludeIds.has(id));
  }

  status(id) {
    return this.statusOf.get(id)?.status;
  }

  bodyPositions(id, groups) {
    const body = this.bodyOf.get(id)?.body;
    if (body === undefined) return [];
    const positions = [];
    for (const group of groups) {
      for (let start = body.indexOf(group); start >= 0; start = body.indexOf(group, start + Math.max(group.length, 1))) {
        positions.push({ start: Buffer.byteLength(body.slice(0, start), 'utf8'), length: Buffer.byteLength(group, 'utf8') });
      }
    }
    return positions.sort((left, right) => left.start - right.start || left.length - right.length);
  }

  close() {
    this.db.close();
  }

  insertOne(document, order) {
    const title = this.normalize(document.title);
    const publisher = this.normalize(document.publisher?.name ?? '');
    const body = this.normalize(document.bodyMarkdown);
    const { rowid } = this.insertDoc.get(document.id, order, document.sourceType, document.publisher?.id ?? null,
      document.publishedAt ? Date.parse(document.publishedAt) : null, document.status ?? 'published', body);
    this.insertGrams.run(rowid, bigramTokens(title), bigramTokens(publisher), bigramTokens(body));
  }

  removeRow(rowid) {
    this.deleteGrams.run(rowid);
    this.deleteDoc.run(rowid);
  }
}
