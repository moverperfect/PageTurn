/**
 * Fixture and HTTP helpers for the acceptance suite.
 *
 * All assertions in the suite go through the deployed HTTP boundary. Direct
 * database access is confined to this file and used only for fixture setup
 * (promoting a fixture to administrator) and cleanup (removing fixture
 * Readers), never for assertions.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const baseURL = requiredEnv('ACCEPTANCE_BASE_URL');
const persistDir = requiredEnv('ACCEPTANCE_PERSIST_DIR');

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Run the suite via \`pnpm run test:acceptance\`.`
    );
  }
  return value;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  cookie?: string;
  body?: unknown;
  /** When set, sent as application/x-www-form-urlencoded instead of JSON. */
  form?: URLSearchParams;
  /** When set, sent verbatim as an application/json body, e.g. to send malformed JSON. */
  rawJson?: string;
}

/**
 * Sends a request to the running worker. Redirects are never followed so the
 * suite can assert on the authentication boundary itself.
 */
export async function request(
  pathname: string,
  options: RequestOptions = {}
): Promise<Response> {
  const headers: Record<string, string> = { Origin: baseURL, ...options.headers };
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  let body: string | undefined;
  if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = options.form.toString();
  } else if (options.rawJson !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = options.rawJson;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return fetch(`${baseURL}${pathname}`, {
    method: options.method ?? 'GET',
    headers,
    body,
    redirect: 'manual',
    credentials: 'omit',
  });
}

export interface Fixture {
  name: string;
  email: string;
  password: string;
  /** Cookie header value carrying the real better-auth session. */
  cookie: string;
}

/**
 * Registers a fixture through the application's real authentication contract
 * (better-auth's credential endpoint, enabled only under ACCEPTANCE_TEST_AUTH)
 * and returns the session cookie issued by the application.
 */
export async function signUpFixture(prefix: string): Promise<Fixture> {
  const name = `${prefix} fixture`;
  const email = `${prefix}-${crypto.randomUUID()}@acceptance.invalid`;
  const password = `pw-${crypto.randomUUID()}`;
  const cookie = await credentialRequest('/api/auth/sign-up/email', {
    name,
    email,
    password,
  });
  return { name, email, password, cookie };
}

/**
 * Signs an existing fixture in through the real credential endpoint and
 * returns a fresh session cookie.
 */
export async function signInFixture(fixture: Fixture): Promise<string> {
  return credentialRequest('/api/auth/sign-in/email', {
    email: fixture.email,
    password: fixture.password,
  });
}

async function credentialRequest(
  pathname: string,
  body: Record<string, string>
): Promise<string> {
  const response = await request(pathname, { method: 'POST', body });
  if (!response.ok) {
    throw new Error(
      `${pathname} failed with ${response.status}: ${await response.text()}`
    );
  }
  return sessionCookie(response);
}

export function sessionCookie(response: Response): string {
  const pairs = response.headers
    .getSetCookie()
    .map((header) => header.split(';')[0].trim())
    // Keep only cookies that carry a value; a bare `name=` is a deletion.
    .filter((pair) => /=.+/.test(pair));
  if (pairs.length === 0) {
    throw new Error('Response did not set a session cookie');
  }
  return pairs.join('; ');
}

function openDatabase(): DatabaseSync {
  const d1Dir = path.join(persistDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  const file = readdirSync(d1Dir).find((entry) => entry.endsWith('.sqlite'));
  if (!file) {
    throw new Error(`No D1 database file found under ${d1Dir}`);
  }
  const db = new DatabaseSync(path.join(d1Dir, file));
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

async function withWriteFailure<T>(event: string, run: () => Promise<T>) {
  const db = openDatabase();
  try {
    db.exec(`CREATE TRIGGER fixture_abort_write BEFORE ${event}
      BEGIN SELECT RAISE(ABORT, 'Fixture write failure'); END`);
    try {
      return await run();
    } finally {
      db.exec('DROP TRIGGER fixture_abort_write');
    }
  } finally {
    db.close();
  }
}

/** Reject only the sentinel Reading Session during the rollback fixture. */
export function withImportSessionFailure<T>(run: () => Promise<T>) {
  return withWriteFailure('INSERT ON attempt_sessions WHEN NEW.reading_time_seconds = 28601', run);
}

/** Fail the last step of a Catalog Merge in the isolated fixture database. */
export function withRetirementFailure<T>(table: 'works' | 'editions' | 'contributors', run: () => Promise<T>) {
  return withWriteFailure(`DELETE ON ${table}`, run);
}

// Simulate a Catalog Merge after Edition validation but before its Contents
// are written. Use two fresh, unreferenced Works from the test fixture.
export async function retireOnEditionInsert<T>(duplicate: string, canonical: string, run: () => Promise<T>) {
  const db = openDatabase();
  try {
    db.exec('CREATE TABLE fixture_merge (retire TEXT, keep TEXT)');
    db.prepare('INSERT INTO fixture_merge VALUES (?, ?)').run(duplicate, canonical);
    db.exec(`CREATE TRIGGER fixture_retire_work AFTER INSERT ON editions BEGIN
      INSERT INTO work_merges (duplicate_id, canonical_id, original_canonical_id, operation_id,
        canonical_title, duplicate_title, conflicts, merged_at)
      SELECT retire, keep, keep, 'fixture', 'Canonical', 'Duplicate', '[]', CURRENT_TIMESTAMP FROM fixture_merge;
      DELETE FROM works WHERE id=(SELECT retire FROM fixture_merge);
    END`);
    try {
      return await run();
    } finally {
      db.exec('DROP TRIGGER fixture_retire_work; DROP TABLE fixture_merge');
    }
  } finally {
    db.close();
  }
}

/** Fixture setup only: grants the administrator role to a fixture user. */
export function promoteToAdmin(fixture: Fixture): void {
  const db = openDatabase();
  try {
    const result = db
      .prepare("UPDATE user SET role = 'admin' WHERE email = ?")
      .run(fixture.email);
    if (Number(result.changes) !== 1) {
      throw new Error(`Expected to promote exactly one user, got ${result.changes}`);
    }
  } finally {
    db.close();
  }
}

/** Fixture cleanup only: removes fixture Readers and their dependent records. */
export function deleteFixtures(fixtures: Fixture[]): void {
  if (fixtures.length === 0) {
    return;
  }
  const db = openDatabase();
  try {
    // Every user_id foreign key carries ON DELETE CASCADE (since migration
    // 0006), so deleting the user removes the dependent rows too.
    const statement = db.prepare('DELETE FROM user WHERE email = ?');
    for (const fixture of fixtures) {
      statement.run(fixture.email);
    }
  } finally {
    db.close();
  }
}

export interface LegacyBookFixture {
  title: string;
  author?: string;
  format?: string;
  pageCount?: number;
  isbn?: string;
  authorSex?: string;
  genre?: string;
  publishedYear?: number;
  publisher?: string;
}

const LEGACY_COLUMNS: Record<string, string> = {
  title: 'title',
  author: 'author',
  format: 'format',
  pageCount: 'page_count',
  isbn: 'isbn',
  authorSex: 'author_sex',
  recommended: 'recommended',
  genre: 'genre',
  publishedYear: 'published_year',
  publisher: 'publisher',
  dateAcquired: 'date_acquired',
  dateRemoved: 'date_removed',
  cost: 'cost',
  startingPage: 'starting_page',
  finished: 'finished',
};

/** A legacy field value as SQLite stores it: booleans become 0 or 1, anything else as given. */
function legacyValue(value: unknown): string | number | null {
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  return value as string | number | null;
}

/** Legacy field names, as the legacy API took them, mapped to their columns. */
function legacyColumns(fields: Record<string, unknown>): [string, string | number | null][] {
  return Object.entries(fields).map(([field, value]) => {
    const column = LEGACY_COLUMNS[field];
    if (!column) {
      throw new Error(`Unknown legacy field ${field}`);
    }
    return [column, legacyValue(value)];
  });
}

/**
 * Fixture setup only: inserts a legacy `books` row owned by a fixture Reader,
 * or by no one. The application no longer writes legacy rows since the
 * Library cutover (#269), so specs of the legacy backfill make them here,
 * with the legacy API's field names. Returns the row's id.
 */
export function insertLegacyBook(owner: Fixture | null, book: { title: string; [field: string]: unknown }): string {
  const id = crypto.randomUUID();
  const fields = {
    author: '',
    format: 'Physical',
    pageCount: 0,
    isbn: '',
    authorSex: 'Unknown',
    recommended: false,
    genre: '',
    publishedYear: 0,
    publisher: '',
    dateAcquired: '2020-01-01',
    dateRemoved: null,
    cost: 0,
    startingPage: 0,
    finished: false,
    ...book,
  };
  const columns = legacyColumns(fields);
  const db = openDatabase();
  try {
    let userId: string | null = null;
    if (owner) {
      const row = db.prepare('SELECT id FROM user WHERE email = ?').get(owner.email) as { id: string } | undefined;
      if (!row) {
        throw new Error(`No user for ${owner.email}`);
      }
      userId = row.id;
    }
    db.prepare(
      `INSERT INTO books (id, user_id, ${columns.map(([column]) => column).join(', ')})
       VALUES (?, ?, ${columns.map(() => '?').join(', ')})`
    ).run(id, userId, ...columns.map(([, value]) => value));
    return id;
  } finally {
    db.close();
  }
}

/** Fixture setup only: inserts a legacy `books` row with no owning Reader. Returns its id. */
export function insertOwnerlessLegacyBook(book: LegacyBookFixture): string {
  return insertLegacyBook(null, { ...book });
}

/** Fixture setup only: changes a legacy row's fields, as a Reader could before the cutover. */
export function updateLegacyBook(id: string, fields: Record<string, unknown>): void {
  const columns = legacyColumns(fields);
  const db = openDatabase();
  try {
    db.prepare(`UPDATE books SET ${columns.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`).run(
      ...columns.map(([, value]) => value),
      id
    );
  } finally {
    db.close();
  }
}

/** Fixture cleanup only: removes legacy rows created by a spec, as a Reader could before the cutover. */
export function deleteLegacyBooks(ids: string[]): void {
  const db = openDatabase();
  try {
    const statement = db.prepare('DELETE FROM books WHERE id = ?');
    for (const id of ids) {
      statement.run(id);
    }
  } finally {
    db.close();
  }
}

/** Reproduce activity written before the reading cutover, including its legacy completion side effect. */
export function insertLegacySession(
  owner: Fixture,
  { bookId, date, pagesRead, duration, finished = false }: {
    bookId: string;
    date: string;
    pagesRead: number;
    duration: number;
    finished?: boolean;
  }
): string {
  const db = openDatabase();
  const id = crypto.randomUUID();
  try {
    const result = db.prepare(`INSERT INTO reading_sessions (id, user_id, book_id, date, pages_read, duration, finished)
      SELECT ?, id, ?, ?, ?, ?, ? FROM user WHERE email = ?`)
      .run(id, bookId, date, pagesRead, duration, Number(finished), owner.email);
    if (result.changes !== 1) throw new Error('Missing legacy Reader fixture');
    if (finished) db.prepare('UPDATE books SET finished = 1 WHERE id = ?').run(bookId);
    return id;
  } finally {
    db.close();
  }
}

/** Reproduce a move between books made by the old Reading Session form. */
export function moveLegacySession(id: string, bookId: string): void {
  const db = openDatabase();
  try {
    const result = db.prepare('UPDATE reading_sessions SET book_id = ? WHERE id = ?').run(bookId, id);
    if (result.changes !== 1) throw new Error('Missing legacy Reading Session fixture');
  } finally {
    db.close();
  }
}

// Astro can inline the browser's formatting code, including the labels
// for metrics that are absent from the rendered page.
export function withoutScripts(html: string) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

// The earlier Open Library importer could race between its lookup and insert.
export function repeatWorkCredit(workId: string, contributorId: string, role: string) {
  const db = openDatabase();
  try {
    db.prepare(`INSERT INTO contributions (id,work_id,contributor_id,role)
      SELECT ?,work_id,contributor_id,role FROM contributions WHERE work_id=? AND contributor_id=? AND role=? LIMIT 1`)
      .run(crypto.randomUUID(), workId, contributorId, role);
  } finally {
    db.close();
  }
}

// Introduce an alias after the backfill read its evidence. The catalog
// batch should roll it back. The Gender run should skip the stale decision.
export async function withNewAlias<T>(stage: 'catalog' | 'gender', target: string, run: () => Promise<T>) {
  const db = openDatabase();
  const event = stage === 'catalog' ? 'INSERT ON works' : 'UPDATE OF gender ON contributors';
  try {
    db.exec('CREATE TABLE fixture_alias (target TEXT)');
    db.prepare('INSERT INTO fixture_alias VALUES (?)').run(target);
    db.exec(`CREATE TRIGGER fixture_alias_change AFTER ${event} BEGIN
      INSERT OR IGNORE INTO contributor_merges
        (duplicate_id, duplicate_name_search, canonical_id, operation_id, canonical, duplicate, merged_at)
        SELECT 'fixture-alias','fixture-alias',target,'fixture','{}','{}',CURRENT_TIMESTAMP FROM fixture_alias;
    END`);
    try {
      return await run();
    } finally {
      db.exec("DROP TRIGGER fixture_alias_change; DROP TABLE fixture_alias; DELETE FROM contributor_merges WHERE duplicate_id='fixture-alias'");
    }
  } finally {
    db.close();
  }
}

/** Reproduce a migration link whose recorded owner disagrees with the book. */
export function mismatchLegacyLibraryOwner(bookId: string, owner: Fixture) {
  const db = openDatabase();
  try {
    const result = db.prepare('UPDATE legacy_library_links SET user_id=(SELECT id FROM user WHERE email=?) WHERE book_id=?')
      .run(owner.email, bookId);
    if (result.changes !== 1) throw new Error('Missing legacy Library link');
  } finally {
    db.close();
  }
}
