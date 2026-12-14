import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  withoutScripts, deleteFixtures, insertLegacyBook, insertLegacySession, moveLegacySession, promoteToAdmin, request,
  signInFixture, signUpFixture, updateLegacyBook, type Fixture,
} from './helpers';

interface Report {
  remaining: number;
  untouched: number;
  readers: number;
  attempts: number;
  sessions: number;
  conflicts: number;
  review: number;
  changedSinceMigration: number;
  attention: { bookId: string; undoToken: string | null; reviewReason: string | null; changed: boolean }[];
}

interface Attempt {
  id: string;
  progressRevision: number;
  finishingSessionId: string | null;
}

describe('legacy Reading Attempt and Session backfill', () => {
  let admin: Fixture;
  let reader: Fixture;
  const reading = '/api/admin/backfills/reading';
  const attempts = '/api/reading-attempts';
  const author = crypto.randomUUID();

  beforeAll(async () => {
    admin = await signUpFixture('reading-backfill-admin');
    reader = await signUpFixture('reading-backfill-reader');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
    // Settle any rows left by other specs before measuring changes in totals.
    await prepare();
    await drain('reading');
  });
  afterAll(() => deleteFixtures([reader, admin]));

  async function json<T>(response: Response, status = 200) {
    expect(response.status, response.url).toBe(status);
    return await response.json() as T;
  }

  async function report() {
    return json<Report>(await request(reading, { cookie: admin.cookie }));
  }

  async function undo(bookId: string, token?: string) {
    const undoToken = token ?? (await report()).attention.find(row => row.bookId === bookId)?.undoToken;
    return request(reading + '/undo', { method: 'POST', cookie: admin.cookie, body: { bookId, undoToken } });
  }

  async function run(stage: string, limit = 1) {
    const result = await json<{ outcomes: { bookId: string; status: string; workId: string; editionId: string }[] }>(
      await request('/api/admin/backfills/' + stage + '/run', { cookie: admin.cookie, method: 'POST', body: { limit } })
    );
    return result.outcomes;
  }

  async function drain(stage: string) {
    const results = [];
    for (;;) {
      const batch = await run(stage, 5);
      if (!batch.length) return results;
      results.push(...batch);
    }
  }

  async function prepare() {
    const catalog = await drain('catalog');
    await drain('library');
    return (bookId: string) => catalog.find(row => row.bookId === bookId)!;
  }

  function book(title: string, fields = {}) {
    return insertLegacyBook(reader, { title, author, pageCount: 100, ...fields });
  }

  function session(bookId: string, fields = {}) {
    return { id: insertLegacySession(reader, { bookId, date: '2023-05-01', pagesRead: 20, duration: 901, ...fields }) };
  }

  async function forWork(workId: string) {
    return json<Attempt[]>(await request(attempts + '?workId=' + workId, { cookie: reader.cookie }));
  }

  async function history(id: string) {
    return json<{ id: string }[]>(await request(attempts + '/' + id + '/reading-sessions', { cookie: reader.cookie }));
  }

  it('restricts the report and every backfill operation to administrators', async () => {
    for (const path of ['', '/run', '/recheck', '/undo']) {
      const method = path ? 'POST' : 'GET';
      expect((await request(reading + path, { method })).status).toBe(401);
      expect((await request(reading + path, { method, cookie: reader.cookie })).status).toBe(403);
    }
    const page = await request('/admin/backfills/reading', { cookie: admin.cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Reading backfill');
  });

  it('preserves prior progress and effort without inventing positions or confirming rereads', async () => {
    const before = await report();
    const id = book('Active', { startingPage: 10 });
    session(id);
    const catalog = await prepare();
    const { workId, editionId } = catalog(id);
    await drain('reading');
    const [attempt] = await forWork(workId);
    const page = await request('/works/' + workId, { cookie: reader.cookie });
    expect(await page.text()).toContain('79.9 pages/hour');
    expect(attempt).toMatchObject({ workId, status: 'currently_reading', workProgress: 10, suggestedProgress: 30, progressReview: 'legacy' });
    expect(await history(attempt.id)).toMatchObject([{
      editionId, readingDate: '2023-05-01', pagesRead: 20, readingTimeSeconds: 901,
      startPosition: null, endPosition: null, contentStartPosition: 1, readingPosition: 10,
    }]);
    const after = await report();
    expect(after.readers - before.readers).toBe(1);
    const path = attempts + '/' + attempt.id;
    expect((await request(path + '/reading-sessions', { cookie: admin.cookie })).status).toBe(404);
    const accepted = await json(await request(path + '/work-progress', {
      method: 'PATCH', cookie: reader.cookie, body: { action: 'accept', revision: attempt.progressRevision },
    }));
    expect(accepted).toMatchObject({ workProgress: 30, progressReview: null });
    expect((await undo(id)).status).toBe(409);
    expect(await forWork(workId)).toEqual([accepted]);
  });

  it('does not count rereading up to an imported offset as fresh progress', async () => {
    const id = book('Already halfway', { startingPage: 50 });
    const { workId, editionId } = (await prepare())(id);
    await drain('reading');
    const [attempt] = await forWork(workId);
    for (const [days, startPosition, endPosition] of [[2, 1, 20], [1, 21, 50]]) {
      const readingDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const saved = await request(attempts + '/' + attempt.id + '/reading-sessions', {
        method: 'POST', cookie: reader.cookie, body: { editionId, readingDate, startPosition, endPosition, readingTimeSeconds: 300 },
      });
      expect(saved.status).toBe(201);
    }
    const page = await request('/works/' + workId, { cookie: reader.cookie });
    const html = await page.text();
    expect(html).toContain('50% confirmed');
    expect(withoutScripts(html)).not.toMatch(/Estimated Finish|Observed Work Progress change/);
  });

  it('previews, resumes and reconciles untouched, offset-only, removed and Finished books exactly once', async () => {
    const before = await report();
    const untouched = book('Untouched');
    const offset = book('Offset only', { startingPage: 15 });
    const removed = book('Removed', { dateRemoved: '2023-06-02' });
    session(removed, { pagesRead: 100 });
    const finished = book('Finished');
    session(finished, { finished: true });
    session(finished, { date: '2022-01-01T00:00:00.000Z', pagesRead: 40 });
    const catalog = await prepare();
    const preview = await report();
    expect(preview.remaining - before.remaining).toBe(4);
    expect(preview.attempts).toBe(before.attempts);
    expect(await forWork(catalog(finished).workId)).toEqual([]);
    expect(await run('reading')).toHaveLength(1);
    expect((await report()).remaining).toBe(preview.remaining - 1);
    expect(await drain('reading')).toHaveLength(3);
    const after = await report();
    expect(after.attempts - before.attempts).toBe(3);
    expect(after.sessions - before.sessions).toBe(3);
    expect(after.untouched - before.untouched).toBe(1);
    expect(await run('reading')).toEqual([]);
    expect(await report()).toEqual(after);
    expect(await forWork(catalog(untouched).workId)).toEqual([]);
    const [prior] = await forWork(catalog(offset).workId);
    expect(prior).toMatchObject({ status: 'currently_reading', workProgress: 15 });
    expect(await history(prior.id)).toEqual([]);
    const home = await request('/', { cookie: reader.cookie });
    expect(await home.text()).toContain('/editions/' + catalog(offset).editionId);
    expect(await forWork(catalog(removed).workId)).toMatchObject([{ status: 'currently_reading' }]);
    const { workId } = catalog(finished);
    const [attempt] = await forWork(workId);
    expect(attempt).toMatchObject({ status: 'finished', startedOn: '2022-01-01', endedOn: '2023-05-01' });
    expect(await history(attempt.id)).toMatchObject([
      { readingDate: '2023-05-01', id: attempt.finishingSessionId, pagesRead: 20 },
      { readingDate: '2022-01-01', pagesRead: 40 },
    ]);
    const page = await request('/works/' + workId + '?attempt=' + attempt.id, { cookie: reader.cookie });
    expect(await page.text()).toContain('Your old page counts may include rereads.');
  });

  it('holds conflicting flags, invalid ownership and out-of-range progress without partially importing history', async () => {
    const before = await report();
    const undated = book('Undated', { finished: true });
    const automatic = book('Imported flag', { finished: true });
    session(automatic, { pagesRead: 100 });
    const stale = book('Stale flag');
    session(stale, { finished: true });
    updateLegacyBook(stale, { finished: false });
    const twice = book('Repeated flag');
    session(twice, { finished: true });
    session(twice, { finished: true });
    const later = book('Later activity');
    session(later, { finished: true });
    session(later, { date: '2023-06-02' });
    const midnight = book('Local day');
    session(midnight, { finished: true });
    session(midnight, { date: '2023-05-02T00:30:00+02:00' });
    const mismatch = book('Other owner');
    session(mismatch);
    insertLegacySession(admin, { bookId: mismatch, date: '2023-05-01', pagesRead: 20, duration: 901 });
    const overflow = book('Overflow', { startingPage: 81 });
    session(overflow);
    const catalog = await prepare();
    const held = [undated, automatic, stale, twice, later, midnight, mismatch, overflow];
    const outcomes = await drain('reading');
    const after = await report();
    expect(after.conflicts - before.conflicts).toBe(held.length);
    expect(after.review - before.review).toBe(held.length);
    expect(after.attempts).toBe(before.attempts);
    expect(after.sessions).toBe(before.sessions);
    for (const bookId of held) {
      expect(outcomes).toContainEqual(expect.objectContaining({ bookId, status: 'review', reviewReason: expect.any(String) }));
      expect(await forWork(catalog(bookId).workId)).toEqual([]);
    }
    expect(await json(await request(attempts, { cookie: admin.cookie }))).toEqual([]);

    updateLegacyBook(stale, { finished: true });
    await json(await request(reading + '/recheck', { method: 'POST', cookie: admin.cookie }));
    await drain('reading');
    expect(await forWork(catalog(stale).workId)).toMatchObject([{ status: 'finished' }]);
    expect((await report()).review).toBe(after.review - 1);
  });

  it('holds both competing copies and never appends to a Reader’s existing unfinished Attempt', async () => {
    const a = book('Shared work');
    const b = book('Shared work', { format: 'Ebook', startingPage: 7 });
    const existing = book('Already reading');
    session(a);
    session(existing);
    const catalog = await prepare();
    expect(catalog(a).workId).toBe(catalog(b).workId);
    const workId = catalog(existing).workId;
    const original = await json<Attempt>(await request(attempts, {
      method: 'POST', cookie: reader.cookie, body: { workId },
    }), 201);
    const outcomes = await drain('reading');
    for (const bookId of [a, b, existing]) {
      expect(outcomes).toContainEqual(expect.objectContaining({ bookId, status: 'review' }));
    }
    expect(await forWork(catalog(a).workId)).toEqual([]);
    expect(await forWork(workId)).toEqual([original]);
    expect(await history(original.id)).toEqual([]);
  });

  it('reports later legacy writes and lets an admin undo an unchanged import before resuming', async () => {
    const id = book('Late activity');
    const original = session(id);
    const { workId, editionId } = (await prepare())(id);
    const batches = await Promise.all([run('reading'), run('reading')]);
    expect(batches.flat()).toHaveLength(1);
    const [attempt] = await forWork(workId);
    const before = await report();
    session(id, { date: '2023-05-02', duration: 120 });
    const archive = (actor: Fixture) => request('/reading-sessions', { cookie: actor.cookie }).then(r => r.text());
    expect(await archive(reader)).toContain('/books/' + id);
    expect(await archive(admin)).not.toContain('/books/' + id);
    const changed = await report();
    expect(changed.changedSinceMigration).toBe(before.changedSinceMigration + 1);
    expect(changed.attention).toContainEqual(expect.objectContaining({ bookId: id, changed: true }));
    expect(await run('reading')).toEqual([]);
    expect(await history(attempt.id)).toHaveLength(1);
    const live = (body: object) => request('/api/live-reading-session', { method: 'POST', cookie: reader.cookie, body });
    const capture = await json<{ id: string; version: number }>(
      await live({ action: 'start', attemptId: attempt.id, editionId, timeZone: 'UTC' }), 201
    );
    expect((await undo(id)).status).toBe(409);
    expect((await live({ action: 'cancel', id: capture.id, version: capture.version })).status).toBe(200);
    const token = changed.attention.find(row => row.bookId === id)!.undoToken;
    if (!token) throw new Error('Missing undo token');
    expect((await undo(id, token)).status).toBe(200);
    expect(await forWork(workId)).toEqual([]);
    expect((await request('/api/reading-sessions/' + original.id, { cookie: reader.cookie })).status).toBe(200);
    await drain('reading');
    expect((await undo(id, token)).status).toBe(409);
    const [replacement] = await forWork(workId);
    expect(await history(replacement.id)).toMatchObject([{ readingTimeSeconds: 120 }, { readingTimeSeconds: 901 }]);
    expect((await report()).changedSinceMigration).toBe(before.changedSinceMigration);
    const reconciled = await archive(reader);
    expect(reconciled).not.toContain('/books/' + id);
    expect(reconciled).toContain('00:15:01');
    expect(reconciled).toContain('00:02:00');
    const continued = await json(await request(attempts + '/' + replacement.id + '/reading-sessions', {
      method: 'POST', cookie: reader.cookie,
      body: { editionId, readingDate: '2023-05-03', readingTimeSeconds: 90, startPosition: 41, endPosition: 45 },
    }), 201);
    expect(continued).toMatchObject({ pagesRead: 5, readingPosition: 45 });
    expect(await history(replacement.id)).toHaveLength(3);
  });

  it('keeps effort on a time correction and withdraws stale suggestions after deletion', async () => {
    const id = book('Corrected import');
    session(id, { duration: 0 });
    const { workId, editionId } = (await prepare())(id);
    await drain('reading');
    const [attempt] = await forWork(workId);
    const [saved] = await history(attempt.id);
    const path = attempts + '/' + attempt.id + '/reading-sessions/' + saved.id;
    const zero = { editionId, readingDate: '2023-05-02', readingTimeSeconds: 0 };
    expect((await request(path, { method: 'PUT', cookie: reader.cookie, body: zero })).status).toBe(200);
    expect(await history(attempt.id)).toMatchObject([{ ...zero, pagesRead: 20 }]);
    const page = await request('/works/' + workId, { cookie: reader.cookie });
    expect(withoutScripts(await page.text())).not.toMatch(/Reading Speed|Estimated Finish|Infinity|NaN/);
    const body = { editionId, readingDate: '2023-05-01', readingTimeSeconds: 95 };
    expect((await request(path, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    expect((await request(path, { method: 'PUT', cookie: reader.cookie, body: zero })).status).toBe(400);
    expect(await history(attempt.id)).toMatchObject([{ pagesRead: 20, readingTimeSeconds: 95 }]);
    expect((await undo(id)).status).toBe(409);
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await forWork(workId)).toMatchObject([{ suggestedProgress: null }]);
    expect((await undo(id)).status).toBe(409);
  });

  it('does not copy the same Session twice when it moves between legacy books', async () => {
    const first = book('Before move');
    const saved = session(first);
    await prepare();
    await drain('reading');
    const second = book('After move');
    const { workId } = (await prepare())(second);
    moveLegacySession(saved.id, second);
    expect(await drain('reading')).toMatchObject([{ bookId: second, status: 'review' }]);
    expect(await forWork(workId)).toEqual([]);
  });

  it('retains an exact starting page even without a denominator', async () => {
    const id = book('Unknown length', { pageCount: 0, startingPage: 37 });
    const { workId, editionId } = (await prepare())(id);
    await drain('reading');
    const [attempt] = await forWork(workId);
    expect(attempt).toMatchObject({ priorPage: 37, workProgress: null, suggestedProgress: null });
    const path = attempts + '/' + attempt.id;
    const reread = await json(await request(path + '/reading-sessions', { method: 'POST', cookie: reader.cookie,
      body: { editionId, readingDate: '2023-05-01', readingTimeSeconds: 180, startPosition: 1, endPosition: 10 } }), 201);
    expect(reread).toMatchObject({ startPosition: 1, endPosition: 10, readingPosition: 37 });
    const ended = await json(await request(path, { method: 'PATCH', cookie: reader.cookie,
      body: { status: 'abandoned', startedOn: '2023-01-01', endedOn: '2023-05-01' } }));
    expect(ended).toMatchObject({ priorPage: 37 });
    expect(await json(await request(path, { cookie: reader.cookie }))).toEqual(ended);
  });

  it('compares original snapshots through Work and Edition merges without overlooking later Reader changes', async () => {
    for (const edited of [false, true]) {
      const id = book('Duplicate for merge ' + edited);
      session(id);
      const { workId: duplicateId, editionId } = (await prepare())(id);
      await drain('reading');
      const before = await report();
      const { id: canonicalId } = await json<{ id: string }>(await request('/api/works', {
        method: 'POST', cookie: admin.cookie, body: { title: 'Canonical ' + edited },
      }), 201);
      const merge = (action: string, token?: string) => request('/api/admin/work-merges', {
        method: 'POST', cookie: admin.cookie, body: { canonicalId, duplicateId, action, token },
      });
      const { token } = await json<{ token: string }>(await merge('preview'));
      expect((await merge('merge', token)).status).toBe(200);
      expect((await report()).changedSinceMigration).toBe(before.changedSinceMigration);

      // The Reader already has an Entry for the canonical Edition. Both
      // the Edition and the migrated Entry change identity during this merge.
      const canonical = await json<{ id: string }>(await request('/api/editions', {
        method: 'POST', cookie: admin.cookie,
        body: { workId: canonicalId, format: 'print', progressUnit: 'page', editionLength: 100 },
      }), 201);
      await json(await request('/api/library-entries', {
        method: 'POST', cookie: reader.cookie, body: { editionId: canonical.id },
      }), 201);
      const mergeEdition = (action: string, token?: string) => request('/api/admin/edition-merges', {
        method: 'POST', cookie: admin.cookie, body: { canonicalId: canonical.id, duplicateId: editionId, action, token },
      });
      const preview = await json<{ token: string }>(await mergeEdition('preview'));
      expect((await mergeEdition('merge', preview.token)).status).toBe(200);
      expect((await report()).changedSinceMigration).toBe(before.changedSinceMigration);
      const archive = await request('/reading-sessions', { cookie: reader.cookie });
      expect(await archive.text()).not.toContain('/books/' + id);
      const [attempt] = await forWork(duplicateId);
      expect(attempt).toMatchObject({ workId: canonicalId });
      expect(await history(attempt.id)).toMatchObject([{ editionId: canonical.id, pagesRead: 20 }]);
      if (edited) {
        await json(await request(attempts + '/' + attempt.id + '/reading-sessions', {
          method: 'POST', cookie: reader.cookie, body: { editionId: canonical.id, readingDate: '2024-01-01', readingTimeSeconds: 90 },
        }), 201);
        updateLegacyBook(id, { startingPage: 1 });
        expect((await report()).changedSinceMigration).toBe(before.changedSinceMigration + 1);
      }
      expect((await undo(id)).status).toBe(edited ? 409 : 200);
    }
  });
});
