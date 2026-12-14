/**
 * Verifies the deletion semantics of the migrated schema itself (issue #291):
 * `books.user_id` and `reading_sessions.user_id` must cascade when a Reader's
 * `user` row is deleted, as `src/lib/schema.ts` declares.
 *
 * The suite applies the real migration files to a scratch database the way
 * D1 does: foreign keys always enforced, each migration file executed as a
 * single transaction.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const migrationsDir = path.resolve(import.meta.dirname, '../../migrations');

function migrationTags(): string[] {
  const journal = JSON.parse(
    readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf8')
  ) as { entries: { tag: string }[] };
  return journal.entries.map((entry) => entry.tag);
}

function applyMigration(db: DatabaseSync, tag: string): void {
  const sql = readFileSync(path.join(migrationsDir, `${tag}.sql`), 'utf8');
  db.exec('BEGIN');
  try {
    for (const statement of sql.split('--> statement-breakpoint')) {
      if (statement.trim()) {
        db.exec(statement);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function openScratchDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function openMigratedDatabase(before?: string): DatabaseSync {
  const db = openScratchDatabase();
  for (const tag of migrationTags()) {
    if (tag === before) break;
    applyMigration(db, tag);
  }
  return db;
}

function insertUser(db: DatabaseSync, id: string): void {
  db.prepare(
    `INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
     VALUES (?, ?, ?, 1, 0, 0)`
  ).run(id, id, `${id}@migrations.invalid`);
}

function insertBook(db: DatabaseSync, id: string, userId: string | null): void {
  db.prepare(
    `INSERT INTO books (
       id, title, author, format, page_count, isbn, author_sex, recommended,
       genre, published_year, publisher, date_acquired, date_removed, cost,
       starting_page, finished, user_id
     ) VALUES (?, 'Title', 'Author', 'physical', 100, '0000000000', 'Unknown',
       0, 'Fiction', 2020, 'Publisher', '2026-01-01', NULL, 9.99, 0, 0, ?)`
  ).run(id, userId);
}

function insertReadingSession(
  db: DatabaseSync,
  id: string,
  bookId: string,
  userId: string | null
): void {
  db.prepare(
    `INSERT INTO reading_sessions (id, date, book_id, pages_read, duration, finished, user_id)
     VALUES (?, '2026-01-02', ?, 10, 600, 0, ?)`
  ).run(id, bookId, userId);
}

function count(db: DatabaseSync, table: string, id: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`)
    .get(id) as { n: number };
  return Number(row.n);
}

describe('the user_id cascade rebuild (0006)', () => {
  const REBUILD_TAG = '0006_user_fk_cascade';

  it('preserves existing rows and indexes', () => {
    const db = openScratchDatabase();
    try {
      const tags = migrationTags();
      const rebuildIndex = tags.indexOf(REBUILD_TAG);
      expect(rebuildIndex).toBeGreaterThan(0);
      for (const tag of tags.slice(0, rebuildIndex)) {
        applyMigration(db, tag);
      }

      insertUser(db, 'reader');
      insertBook(db, 'book', 'reader');
      insertBook(db, 'legacy-book', null);
      insertReadingSession(db, 'session', 'book', 'reader');
      const before = {
        books: db.prepare('SELECT * FROM books ORDER BY id').all(),
        sessions: db.prepare('SELECT * FROM reading_sessions ORDER BY id').all(),
      };

      for (const tag of tags.slice(rebuildIndex, tags.indexOf('0034_private_archive'))) {
        applyMigration(db, tag);
      }

      expect(db.prepare('SELECT * FROM books ORDER BY id').all()).toEqual(before.books);
      expect(db.prepare('SELECT * FROM reading_sessions ORDER BY id').all()).toEqual(
        before.sessions
      );
      const indexes = db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND tbl_name IN ('books', 'reading_sessions')
           AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all()
        .map((row) => (row as { name: string }).name);
      expect(indexes).toEqual([
        'books_finished_idx',
        'books_genre_idx',
        'books_title_author_idx',
        'books_user_date_acquired_id_idx',
        'books_user_id_idx',
        'books_user_title_id_idx',
        'reading_sessions_book_date_idx',
        'reading_sessions_book_id_idx',
        'reading_sessions_user_date_id_idx',
        'reading_sessions_user_id_idx',
      ]);
    } finally {
      db.close();
    }
  });
});

describe('works title_search (0008)', () => {
  const SEARCH_TAG = '0008_known_lila_cheney';

  function insertWork(db: DatabaseSync, id: string, title: string): void {
    db.prepare(
      `INSERT INTO works (id, title, first_publication_date) VALUES (?, ?, NULL)`
    ).run(id, title);
  }

  it('backfills a searchable title and indexes it without dropping existing Works', () => {
    const db = openScratchDatabase();
    try {
      const tags = migrationTags();
      const searchIndex = tags.indexOf(SEARCH_TAG);
      expect(searchIndex).toBeGreaterThan(0);
      for (const tag of tags.slice(0, searchIndex)) {
        applyMigration(db, tag);
      }

      insertWork(db, 'work-ascii', 'Hello World');
      insertWork(db, 'work-kept', 'Kept Title');
      // SQLite lower() folds ASCII only. D1 SQL cannot NFC-normalize.
      insertWork(db, 'work-accent', 'Éclair');

      applyMigration(db, SEARCH_TAG);

      const rows = db
        .prepare('SELECT id, title, title_search FROM works ORDER BY id')
        .all() as { id: string; title: string; title_search: string }[];
      expect(rows).toEqual([
        { id: 'work-accent', title: 'Éclair', title_search: 'Éclair' },
        { id: 'work-ascii', title: 'Hello World', title_search: 'hello world' },
        { id: 'work-kept', title: 'Kept Title', title_search: 'kept title' },
      ]);

      const indexes = db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND tbl_name = 'works'
           AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all()
        .map((row) => (row as { name: string }).name);
      expect(indexes).toEqual(['works_title_idx', 'works_title_search_idx']);

      db.prepare(
        `INSERT INTO works (id, title, title_search, first_publication_date)
         VALUES ('work-new', 'New Title', 'new title', NULL)`
      ).run();
      expect(
        db.prepare('SELECT title_search FROM works WHERE id = ?').get('work-new')
      ).toEqual({ title_search: 'new title' });
    } finally {
      db.close();
    }
  });
});

describe('Reader deletion', () => {
  it('cascades to the `books` and `reading_sessions` rows the Reader owns', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'reader');
      insertBook(db, 'book', 'reader');
      insertReadingSession(db, 'session', 'book', 'reader');

      db.prepare('DELETE FROM user WHERE id = ?').run('reader');

      expect(count(db, 'books', 'book')).toBe(0);
      expect(count(db, 'reading_sessions', 'session')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('removes draft ownership and anonymizes surviving catalog proposals', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'reader');
      db.exec(`
        INSERT INTO works (id, title, title_search) VALUES ('w', 'Title', 'title');
        INSERT INTO catalog_drafts (id, creator_id, work_id) VALUES ('draft', 'reader', 'w');
        INSERT INTO catalog_proposals (id, proposer_id, change, status, created_at)
          VALUES ('proposal', 'reader', '{}', 'accepted', CURRENT_TIMESTAMP);
        DELETE FROM user WHERE id='reader';
      `);
      expect(count(db, 'catalog_drafts', 'draft')).toBe(0);
      expect(count(db, 'works', 'w')).toBe(1);
      expect(db.prepare("SELECT proposer_id FROM catalog_proposals WHERE id='proposal'").get())
        .toEqual({ proposer_id: null });
    } finally {
      db.close();
    }
  });

  it('leaves other Readers and legacy unowned rows intact', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'departing');
      insertBook(db, 'departing-book', 'departing');
      insertUser(db, 'staying');
      insertBook(db, 'staying-book', 'staying');
      insertReadingSession(db, 'staying-session', 'staying-book', 'staying');
      insertBook(db, 'legacy-book', null);
      insertReadingSession(db, 'legacy-session', 'legacy-book', null);

      db.prepare('DELETE FROM user WHERE id = ?').run('departing');

      expect(count(db, 'books', 'staying-book')).toBe(1);
      expect(count(db, 'reading_sessions', 'staying-session')).toBe(1);
      expect(count(db, 'books', 'legacy-book')).toBe(1);
      expect(count(db, 'reading_sessions', 'legacy-session')).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('Library Entry deletion', () => {
  function insertLibraryEntryWithHolding(db: DatabaseSync, id: string, userId: string): void {
    db.prepare(
      "INSERT INTO editions (id, format, progress_unit) VALUES (?, 'print', 'page')"
    ).run(`${id}-edition`);
    db.prepare(
      'INSERT INTO library_entries (id, user_id, edition_id, created_at) VALUES (?, ?, ?, 0)'
    ).run(id, userId, `${id}-edition`);
    db.prepare(
      "INSERT INTO holding_periods (id, library_entry_id, type, started_on, created_at) VALUES (?, ?, 'owned', '2024-01-01', 0)"
    ).run(`${id}-holding`, id);
  }

  it('cascades from a deleted Library Entry to its Holding Periods', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'reader');
      insertLibraryEntryWithHolding(db, 'entry', 'reader');
      db.prepare('DELETE FROM library_entries WHERE id = ?').run('entry');
      expect(count(db, 'holding_periods', 'entry-holding')).toBe(0);
      expect(count(db, 'editions', 'entry-edition')).toBe(1);
    } finally {
      db.close();
    }
  });

  it('cascades from a deleted Reader to their Library Entries and Holding Periods', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'departing');
      insertLibraryEntryWithHolding(db, 'gone', 'departing');
      db.prepare('DELETE FROM user WHERE id = ?').run('departing');
      expect(count(db, 'library_entries', 'gone')).toBe(0);
      expect(count(db, 'holding_periods', 'gone-holding')).toBe(0);
      expect(count(db, 'editions', 'gone-edition')).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('undoing the Library backfill (docs/legacy-backfill.md)', () => {
  /** The undo statements exactly as the operator doc gives them. */
  function undoStatements(): string[] {
    const doc = readFileSync(path.resolve(import.meta.dirname, '../../docs/legacy-backfill.md'), 'utf8');
    const block = /```sql\n([\s\S]*?)```/.exec(doc.slice(doc.indexOf('Stage 2 can also be undone')))?.[1];
    expect(block).toBeTruthy();
    return block!.split(';').map((statement) => statement.trim()).filter(Boolean);
  }

  it('removes only what the backfill created, keeping the Reader’s own additions', () => {
    const db = openMigratedDatabase('0034_private_archive');
    try {
      insertUser(db, 'reader');
      db.prepare("INSERT INTO works (id, title, title_search) VALUES ('work', 'Work', 'work')").run();
      const edition = db.prepare("INSERT INTO editions (id, format, progress_unit) VALUES (?, 'print', 'page')");
      const entry = db.prepare('INSERT INTO library_entries (id, user_id, edition_id, created_at) VALUES (?, ?, ?, 0)');
      const holding = db.prepare(
        "INSERT INTO holding_periods (id, library_entry_id, type, started_on, created_at) VALUES (?, ?, 'owned', '2024-01-01', 0)"
      );
      const recommendation = db.prepare(
        "INSERT INTO recommendations (id, user_id, work_id, created_at) VALUES (?, 'reader', 'work', 0)"
      );
      const link = db.prepare(
        `INSERT INTO legacy_library_links (book_id, user_id, status, edition_id, work_id, library_entry_id,
           entry_created, holding_period_id, recommendation_id, legacy_facts, processed_at)
         VALUES (?, 'reader', 'migrated', ?, 'work', ?, ?, ?, ?, '{}', 0)`
      );
      for (const name of ['created', 'existing', 'added-to', 'read']) {
        edition.run(`${name}-edition`);
        entry.run(name, 'reader', `${name}-edition`);
        holding.run(`${name}-holding`, name);
        insertBook(db, `${name}-book`, 'reader');
      }
      holding.run('readers-own-holding', 'added-to'); // added in the new app after migration
      recommendation.run('migrated-recommendation');
      recommendation.run('readers-own-recommendation');
      link.run('created-book', 'created-edition', 'created', 1, 'created-holding', 'migrated-recommendation');
      link.run('existing-book', 'existing-edition', 'existing', 0, 'existing-holding', null);
      link.run('added-to-book', 'added-to-edition', 'added-to', 1, 'added-to-holding', null);

      link.run('read-book', 'read-edition', 'read', 1, 'read-holding', null);
      db.exec(`
        INSERT INTO reading_attempts (id, user_id, work_id, status, created_at)
          VALUES ('attempt', 'reader', 'work', 'currently_reading', 0);
        INSERT INTO attempt_editions (id, attempt_id, edition_id, content_start_position)
          VALUES ('pair', 'attempt', 'read-edition', 1);
        INSERT INTO attempt_sessions (id, attempt_edition_id, reading_date, reading_time_seconds)
          VALUES ('activity', 'pair', '2025-01-01', 300);
      `);

      for (const statement of undoStatements()) {
        db.exec(statement);
      }

      expect(count(db, 'library_entries', 'read')).toBe(1);
      expect(count(db, 'library_entries', 'created')).toBe(0);
      expect(count(db, 'library_entries', 'existing')).toBe(1);
      expect(count(db, 'library_entries', 'added-to')).toBe(1);
      for (const name of ['created', 'existing', 'added-to', 'read']) {
        expect(count(db, 'holding_periods', `${name}-holding`)).toBe(0);
        expect(count(db, 'books', `${name}-book`)).toBe(1);
      }
      expect(count(db, 'holding_periods', 'readers-own-holding')).toBe(1);
      expect(count(db, 'recommendations', 'migrated-recommendation')).toBe(0);
      expect(count(db, 'recommendations', 'readers-own-recommendation')).toBe(1);
      const links = db.prepare('SELECT COUNT(*) AS n FROM legacy_library_links').get() as { n: number };
      expect(Number(links.n)).toBe(0);
      db.exec("DELETE FROM user WHERE id = 'reader'");
      expect(count(db, 'attempt_editions', 'pair')).toBe(0);
      expect(count(db, 'attempt_sessions', 'activity')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('erases a departing Reader’s link records, which hold their private legacy facts', () => {
    const db = openMigratedDatabase('0034_private_archive');
    try {
      insertUser(db, 'departing');
      insertBook(db, 'departing-book', 'departing');
      db.prepare("INSERT INTO works (id, title, title_search) VALUES ('work', 'Work', 'work')").run();
      db.prepare("INSERT INTO editions (id, format, progress_unit) VALUES ('edition', 'print', 'page')").run();
      db.prepare(
        `INSERT INTO legacy_library_links (book_id, user_id, status, edition_id, work_id, legacy_facts, processed_at)
         VALUES ('departing-book', 'departing', 'review', 'edition', 'work', '{"cost":9.99}', 0)`
      ).run();
      db.prepare('DELETE FROM user WHERE id = ?').run('departing');
      const links = db.prepare('SELECT COUNT(*) AS n FROM legacy_library_links').get() as { n: number };
      expect(Number(links.n)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('Reading Attempts', () => {
  it('allows terminal history alongside one unfinished attempt per Reader and Work', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'reader');
      insertUser(db, 'other');
      db.exec("INSERT INTO works (id, title, title_search) VALUES ('work', 'Work', 'work')");
      const add = db.prepare('INSERT INTO reading_attempts (id, user_id, work_id, status, created_at) VALUES (?, ?, ?, ?, 0)');
      add.run('first', 'reader', 'work', 'abandoned');
      add.run('second', 'reader', 'work', 'finished');
      add.run('active', 'reader', 'work', 'currently_reading');
      expect(() => add.run('again', 'reader', 'work', 'not_started')).toThrow(/UNIQUE/);
      add.run('planned', 'other', 'work', 'not_started');
      expect(() => db.exec("DELETE FROM works WHERE id = 'work'")).toThrow(/FOREIGN KEY/);
      db.exec("DELETE FROM user WHERE id = 'reader'");
      expect(db.prepare('SELECT id FROM reading_attempts').all()).toEqual([{ id: 'planned' }]);
    } finally {
      db.close();
    }
  });
});

describe('Finishing Session references', () => {
  it('keeps the outcome if its Finishing Session is removed and permits account erasure', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'reader');
      db.exec(`
        INSERT INTO works (id, title, title_search) VALUES ('work', 'Work', 'work');
        INSERT INTO editions (id, format, progress_unit) VALUES ('edition', 'print', 'page');
        INSERT INTO reading_attempts (id, user_id, work_id, status, started_on, ended_on, created_at)
          VALUES ('attempt', 'reader', 'work', 'finished', '2025-02-01', '2025-02-02', 0);
        INSERT INTO attempt_editions (id, attempt_id, edition_id, content_start_position)
          VALUES ('pair', 'attempt', 'edition', 1);
        INSERT INTO attempt_sessions (id, attempt_edition_id, reading_date, reading_time_seconds)
          VALUES ('first', 'pair', '2025-02-02', 100), ('second', 'pair', '2025-02-02', 200);
        UPDATE reading_attempts SET finishing_session_id = 'first';
        DELETE FROM attempt_sessions WHERE id = 'first';
      `);
      expect(db.prepare('SELECT status, started_on, ended_on, finishing_session_id FROM reading_attempts').get())
        .toEqual({ status: 'finished', started_on: '2025-02-01', ended_on: '2025-02-02', finishing_session_id: null });
      insertBook(db, 'source', 'reader');
      db.exec(`
        INSERT INTO legacy_reading_links (book_id, status, attempt_id, session_count)
          VALUES ('source', 'migrated', 'attempt', 1);
        INSERT INTO legacy_reading_claims VALUES ('legacy-session', 'source');
        UPDATE reading_attempts SET finishing_session_id = 'second';
        DELETE FROM user WHERE id = 'reader';
      `);
      expect(db.prepare('SELECT * FROM legacy_reading_links').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM legacy_reading_claims').all()).toEqual([]);
      expect(count(db, 'reading_attempts', 'attempt')).toBe(0);
      expect(count(db, 'attempt_sessions', 'second')).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('Live Reading Session captures', () => {
  it('allows one capture per Reader and erases private timing evidence on account deletion', () => {
    const db = openMigratedDatabase();
    try {
      insertUser(db, 'reader');
      insertUser(db, 'other');
      const start = db.prepare("INSERT INTO live_captures (id, user_id, version, segments) VALUES (?, ?, 1, '[]')");
      start.run('first', 'reader');
      expect(() => start.run('second', 'reader')).toThrow(/UNIQUE/);
      start.run('independent', 'other');
      db.exec("DELETE FROM user WHERE id = 'reader'");
      expect(db.prepare('SELECT id FROM live_captures').all()).toEqual([{ id: 'independent' }]);
    } finally {
      db.close();
    }
  });
});

it('keeps every Reading Attempt in an active capture open until completion or cancellation', () => {
  const db = openMigratedDatabase();
  try {
    insertUser(db, 'reader');
    db.exec(`
      INSERT INTO works (id, title, title_search) VALUES ('a','A','a'), ('b','B','b'), ('c','C','c');
      INSERT INTO reading_attempts (id, user_id, work_id, created_at)
        SELECT id, 'reader', id, 0 FROM works;
      INSERT INTO live_captures (id, user_id, version, segments)
        VALUES ('capture','reader',2,'[{"attemptId":"a"},{"attemptId":"b"}]');
      UPDATE reading_attempts SET status = 'finished' WHERE id = 'a';
      UPDATE reading_attempts SET status = 'abandoned' WHERE id = 'b';
      UPDATE reading_attempts SET status = 'finished' WHERE id = 'c';
    `);
    const states = db.prepare('SELECT status FROM reading_attempts ORDER BY id');
    expect(states.all()).toEqual([{ status: 'not_started' }, { status: 'not_started' }, { status: 'finished' }]);
    db.exec("DELETE FROM live_captures; UPDATE reading_attempts SET status = 'finished' WHERE id = 'a'");
    expect(states.all()[0]).toEqual({ status: 'finished' });
  } finally {
    db.close();
  }
});

it('erases only the departing Reader’s Import Batches and receipts', () => {
  const db = openMigratedDatabase();
  try {
    const stage = db.prepare("INSERT INTO import_batches (id,user_id,rows,choices,created_at) VALUES (?,?,'[]','{}',0)");
    for (const id of ['departing', 'remaining']) {
      insertUser(db, id);
      stage.run(id, id);
      db.prepare("UPDATE import_batches SET receipt='{}' WHERE id=?").run(id);
    }
    db.exec("DELETE FROM user WHERE id='departing'");
    expect(count(db, 'import_batches', 'departing')).toBe(0);
    expect(count(db, 'import_batches', 'remaining')).toBe(1);
  } finally {
    db.close();
  }
});

describe('private archive cutover (0034)', () => {
  const cutover = '0034_private_archive';
  function upgradeFixture() {
    const db = openMigratedDatabase(cutover);
    insertUser(db, 'reader');
    insertUser(db, 'other');
    insertBook(db, 'owned', 'reader');
    insertBook(db, 'unknown', null);
    insertReadingSession(db, 'conflict', 'owned', 'other');
    insertReadingSession(db, 'missing', 'unknown', null);
    return db;
  }

  it('blocks missing stages atomically and quarantines incompatible records after processing', () => {
    const db = upgradeFixture();
    try {
      expect(() => applyMigration(db, cutover)).toThrow(/unprocessed/);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='reader_archive'").get()).toBeUndefined();
      db.exec(`INSERT INTO legacy_catalog_links (book_id,status,review_reason,legacy_facts,processed_at)
        SELECT id,'review','Ambiguous match','{}',0 FROM books;`);
      expect(() => applyMigration(db, cutover)).toThrow(/unprocessed/);
      db.exec(`INSERT INTO legacy_reading_links (book_id,status,review_reason,session_count)
        SELECT id,'review','Missing or incompatible Reader',0 FROM books;`);
      applyMigration(db, cutover);
      expect(db.prepare('SELECT count(*) n FROM reader_archive').get()).toEqual({ n: 8 });
      expect(db.prepare('SELECT kind,source_id FROM reader_archive WHERE visible=1 ORDER BY kind').all()).toEqual(
        ['books','catalogLinks','readingLinks'].map(kind => ({ kind, source_id: 'owned' })));
      expect(db.prepare('SELECT count(*) n FROM reader_archive WHERE reason IS NULL').get()).toEqual({ n: 0 });
      db.exec("DELETE FROM user WHERE id='other'");
      expect(db.prepare("SELECT 1 FROM reader_archive WHERE source_id='conflict'").get()).toBeUndefined();
      db.exec("DELETE FROM user WHERE id='reader'");
      expect(db.prepare('SELECT count(*) n FROM reader_archive WHERE owner_id IS NULL').get()).toEqual({ n: 4 });
      expect(db.prepare('SELECT count(*) n FROM reader_archive').get()).toEqual({ n: 4 });
    } finally {
      db.close();
    }
  });

  it.each([
    ['', null],
    [`UPDATE books SET date_acquired='29/02/2020',date_removed='04/03/2021';
      UPDATE legacy_library_links SET legacy_facts=json_set(legacy_facts,'$.dateAcquired','29/02/2020','$.dateRemoved','04/03/2021');
      UPDATE legacy_catalog_links SET warnings='["author_has_comma"]'`, null],
    ["UPDATE books SET cost=1.99", 'Library facts changed'],
    ["UPDATE reading_sessions SET pages_read=22", 'Reading facts changed'],
    ["UPDATE books SET finished=1", 'Reading facts changed'],
    ["UPDATE books SET title='Revision'", 'Catalog facts changed'],
    ["UPDATE editions SET edition_length=90 WHERE id='e'", 'Reading facts changed'],
    ["UPDATE edition_contents SET end_position=90", 'Reading facts changed'],
    [`UPDATE legacy_reading_links SET imported_facts='["other","w"]'`, 'Conflicting ownership'],
    ["DELETE FROM legacy_reading_claims", 'Unmatched Reading Session'],
  ])('preserves processed facts and supports merges and erasure after %s', (change, reason) => {
    const db = upgradeFixture();
    try {
      db.exec("DELETE FROM books");
      insertBook(db, 'owned', 'reader');
      insertReadingSession(db, 'logged', 'owned', 'reader');
      db.exec(`
        INSERT INTO works (id,title,title_search) VALUES ('w','Title','title'),('canonical','Title','title');
        INSERT INTO editions (id,format,progress_unit) VALUES ('e','print','page'),('new','print','page');
        INSERT INTO edition_contents (id,edition_id,work_id,sort_order) VALUES ('content','e','w',0);
        INSERT INTO legacy_catalog_links (book_id,status,work_id,edition_id,legacy_facts,processed_at)
          VALUES ('owned','linked','w','e','{"title":"Title","author":"Author","format":"physical","isbn":"0000000000","publishedYear":2020,"genre":"Fiction","publisher":"Publisher","pageCount":100,"authorSex":"Unknown"}',1000);
        INSERT INTO reading_attempts (id,user_id,work_id,status,created_at)
          VALUES ('a','reader','w','currently_reading',0);
        INSERT INTO legacy_reading_links (book_id,status,attempt_id,session_count,source_facts,imported_facts,undo_token)
          VALUES ('owned','migrated','a',1,'{"owner":"reader","work":"w","edition":"e","entry":null,"offset":0,"finished":0,"unit":"page","length":null,"first":null,"last":null,"omnibus":0,"sessions":[{"id":"logged","owner":"reader","date":"2026-01-02","pages":10,"seconds":600,"finished":0}]}','["reader","w"]','sensitive');
        INSERT INTO legacy_reading_claims VALUES ('logged','owned');
      `);
      expect(() => applyMigration(db, cutover)).toThrow(/unprocessed/);
      db.exec(`INSERT INTO legacy_library_links (book_id,user_id,status,work_id,edition_id,legacy_facts,processed_at)
        VALUES ('owned','reader','migrated','w','e','{"cost":9.99,"recommended":false,"dateAcquired":"2026-01-01","dateRemoved":null}',1000)`);
      if (change) db.exec(change);
      applyMigration(db, cutover);
      const rows = db.prepare('SELECT kind,reason,payload FROM reader_archive WHERE visible=1').all();
      expect(rows).toHaveLength(reason === 'Conflicting ownership' ? 4 : 5);
      expect(rows.find(row => row.kind === 'books')?.reason).toBe(reason);
      if (reason === 'Conflicting ownership') {
        expect(rows.some(row => row.kind === 'readingLinks')).toBe(false);
        db.exec("DELETE FROM user WHERE id='other'");
        expect(db.prepare("SELECT 1 FROM reader_archive WHERE kind='readingLinks'").get()).toBeUndefined();
        expect(db.prepare("SELECT imported_facts,undo_token FROM legacy_reading_links WHERE book_id='owned'").get())
          .toEqual({ imported_facts: null, undo_token: null });
      }
      if (change && !reason) {
        expect(rows.filter(row => row.reason !== null).map(row => row.kind)).toEqual(['catalogLinks']);
        const payload = (kind: string) => JSON.parse(String(rows.find(row => row.kind === kind)?.payload));
        const dates = { dateAcquired: '29/02/2020', dateRemoved: '04/03/2021' };
        expect(payload('books')).toMatchObject(dates);
        expect(payload('libraryLinks').legacyFacts).toMatchObject(dates);
        expect(payload('catalogLinks').warnings).toEqual(['author_has_comma']);
      }
      if (change) return;
      expect(rows.every(row => row.reason === null)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain('sensitive');
      const archive = Object.fromEntries(rows.map(row => [String(row.kind), JSON.parse(String(row.payload))]));
      expect(archive.books).toMatchObject({ recommended: false, finished: false, cost: 9.99 });
      expect(archive.readingSessions).toMatchObject({ pagesRead: 10, duration: 600, finished: false });
      expect(archive.catalogLinks).toMatchObject({ processedAt: '1970-01-01T00:00:01.000Z', warnings: [] });
      expect(archive.readingLinks.sourceFacts.sessions).toHaveLength(1);
      expect(() => db.exec('DELETE FROM legacy_reading_links')).toThrow(/backfill closed/);
      expect(() => db.exec('DELETE FROM legacy_catalog_links')).toThrow(/backfill closed/);
      expect(() => db.exec('INSERT INTO legacy_library_links SELECT * FROM legacy_library_links')).toThrow(/backfill closed/);
      db.exec(`
        INSERT INTO work_merges VALUES ('w','canonical','canonical','op','Title',NULL,'Title',NULL,'[]','now');
        INSERT INTO edition_merges VALUES ('e','new','new','op','Title',NULL,'Title',NULL,'[]','now');
        UPDATE reading_attempts SET work_id='canonical';
        DELETE FROM editions WHERE id='e';
        DELETE FROM works WHERE id='w';
      `);
      expect(db.prepare('SELECT work_id,edition_id FROM legacy_library_links').get())
        .toEqual({ work_id: 'canonical', edition_id: 'new' });
      expect(db.prepare("SELECT payload ->> 'workId' id FROM reader_archive WHERE kind='catalogLinks'").get())
        .toEqual({ id: 'w' });
      db.exec("DELETE FROM reader_archive WHERE owner_id='reader'; DELETE FROM user WHERE id='reader'");
      expect(count(db, 'books', 'owned')).toBe(0);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
