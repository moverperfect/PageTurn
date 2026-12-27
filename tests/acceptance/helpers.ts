/**
 * Fixture and HTTP helpers for the acceptance suite.
 *
 * All assertions in the suite go through the deployed HTTP boundary. Direct
 * database access is confined to this file and used only for fixture setup
 * (promoting a fixture to administrator, ageing its sessions) and cleanup (removing fixture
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

/**
 * Simulates elapsed time: moves a fixture's sessions into the past, which is
 * what the server would see after its clock moved forward by the same time.
 */
export function ageSessions(fixture: Fixture, seconds: number): void {
  const db = openDatabase();
  try {
    const result = db
      .prepare(`UPDATE session SET expires_at = expires_at - ?, created_at = created_at - ?,
        updated_at = updated_at - ? WHERE user_id = (SELECT id FROM user WHERE email = ?)`)
      .run(seconds, seconds, seconds, fixture.email);
    if (Number(result.changes) < 1) {
      throw new Error('Expected the fixture to have a session to age');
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

// Install the output of an upgrade. The migration tests exercise the original
// tables directly. No combined Book storage is needed by the built Worker.
export function insertArchiveFixture(owner: string, other: string, workId: string) {
  const db = openDatabase();
  const book = { id: crypto.randomUUID(), userId: owner, title: 'Archived ' + crypto.randomUUID(),
    author: 'Past Writer', startingPage: 10, finished: false };
  const session = { id: crypto.randomUUID(), userId: owner, bookId: book.id,
    date: '2022-05-08', pagesRead: 15, duration: 901, finished: false };
  try {
    const insert = db.prepare('INSERT INTO reader_archive VALUES (?, ?, ?, ?, ?, ?, ?)');
    const reason = 'Reading facts changed';
    insert.run('books', book.id, owner, null, 1, reason, JSON.stringify(book));
    insert.run('readingSessions', session.id, owner, null, 1, reason, JSON.stringify(session));
    insert.run('readingLinks', book.id, owner, null, 1, reason, JSON.stringify({
      bookId: book.id, status: 'migrated', sourceFacts: { work: workId },
    }));
    insert.run('libraryLinks', book.id, other, owner, 0, 'Conflicting ownership',
      JSON.stringify({ bookId: book.id, legacyFacts: { title: 'Confidential conflict' } }));
    return { book, session };
  } finally {
    db.close();
  }
}

// Reproduce a migrated Attempt with a prior page and optional counted effort.
export function importedEffort(attempt: string, edition: string, prior: number, pages?: number) {
  const db = openDatabase();
  const pair = crypto.randomUUID();
  const session = crypto.randomUUID();
  try {
    db.prepare(`UPDATE reading_attempts SET status='currently_reading',work_progress=?,progress_edition_id=?,
      progress_review=?,suggested_progress=?,review_edition_id=? WHERE id=?`)
      .run(prior, edition, pages ? 'legacy' : null, pages ? prior + pages : null, pages ? edition : null, attempt);
    db.prepare('INSERT INTO attempt_editions (id,attempt_id,edition_id,content_start_position,prior_page) VALUES (?,?,?,1,?)')
      .run(pair, attempt, edition, prior);
    if (pages) db.prepare(`INSERT INTO attempt_sessions (id,attempt_edition_id,reading_date,reading_time_seconds,legacy_pages_read)
      VALUES (?,?,'2023-05-01',901,?)`).run(session, pair, pages);
    return session;
  } finally {
    db.close();
  }
}
