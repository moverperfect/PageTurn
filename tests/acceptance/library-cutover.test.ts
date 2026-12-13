import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  insertLegacyBook,
  promoteToAdmin,
  request,
  signInFixture,
  signUpFixture,
  type Fixture,
} from './helpers';

interface Holding {
  id: string;
  type: string;
  startedOn: string;
  endedOn: string | null;
  endReason: string | null;
  acquisitionCost: { amount: string; currency: string } | null;
}

interface Entry {
  id: string;
  edition: { id: string; works: { id: string; title: string }[] };
  holdingPeriods: Holding[];
}

describe('Library cutover to the normalized Library', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  let migrated: Fixture;
  let admin: Fixture;
  const s = crypto.randomUUID().slice(0, 8);
  let editionId: string;
  let entryId: string;
  let holdingId: string;
  let migratedBook: string;
  let migratedEntryId: string;

  async function json<T>(response: Response, status = 200): Promise<T> {
    expect(response.status).toBe(status);
    return (await response.json()) as T;
  }

  function send(fixture: Fixture | null, method: string, pathname: string, body?: unknown) {
    return request(pathname, { method, cookie: fixture?.cookie, body });
  }

  async function page(fixture: Fixture, pathname: string): Promise<string> {
    const response = await request(pathname, { cookie: fixture.cookie });
    expect(response.status, pathname).toBe(200);
    return response.text();
  }

  async function entries(fixture: Fixture): Promise<Entry[]> {
    return json<Entry[]>(await send(fixture, 'GET', '/api/library-entries'));
  }

  async function runBackfill(stage: 'catalog' | 'library'): Promise<void> {
    for (;;) {
      const { outcomes } = await json<{ outcomes: unknown[] }>(
        await send(admin, 'POST', `/api/admin/backfills/${stage}/run`, { limit: 5 })
      );
      if (outcomes.length === 0) {
        return;
      }
    }
  }

  beforeAll(async () => {
    reader = await signUpFixture('cutover-reader');
    otherReader = await signUpFixture('cutover-other');
    migrated = await signUpFixture('cutover-migrated');
    admin = await signUpFixture('cutover-admin');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);

    const work = await json<{ id: string }>(await send(reader, 'POST', '/api/works', { title: `Cutover ${s}` }), 201);
    await json(await send(reader, 'POST', `/api/works/${work.id}/contributions`, { name: `Ada ${s}`, role: 'author' }), 201);
    editionId = (
      await json<{ id: string }>(
        await send(reader, 'POST', '/api/editions', { workId: work.id, format: 'print', progressUnit: 'page' }),
        201
      )
    ).id;
  });

  afterAll(() => {
    deleteFixtures([reader, otherReader, migrated, admin]);
  });

  it('points the Library at the normalized Library and retires the legacy list and add pages', async () => {
    const home = await page(reader, '/');
    expect(home).toContain('href="/library"');
    expect(home).not.toMatch(/href="\/books(\/new)?"/);
    const list = await request('/books', { cookie: reader.cookie });
    expect(list.status).toBe(301);
    expect(list.headers.get('location')).toBe('/library');
    const add = await request('/books/new', { cookie: reader.cookie });
    expect(add.status).toBe(301);
    expect(add.headers.get('location')).toBe('/works');
  });

  it('lists a new Reader’s Library by Work, author, format and Holding, writing no legacy row', async () => {
    entryId = (await json<{ id: string }>(await send(reader, 'POST', '/api/library-entries', { editionId }), 201)).id;
    holdingId = (
      await json<{ id: string }>(
        await send(reader, 'POST', `/api/library-entries/${entryId}/holding-periods`, {
          type: 'owned',
          startedOn: '2024-01-01',
          acquisitionCost: { amount: '9.99', currency: 'GBP' },
        }),
        201
      )
    ).id;
    const library = await page(reader, '/library');
    expect(library).toContain(`Cutover ${s}`);
    expect(library).toContain(`Ada ${s}`);
    expect(library).toContain('Print');
    expect(library).toContain('Owned since 2024-01-01');
    expect(await json<unknown[]>(await send(reader, 'GET', '/api/books'))).toEqual([]);
  });

  it('keeps the Edition’s catalog facts apart from each Reader’s own Library relationship', async () => {
    const mine = await page(reader, `/editions/${editionId}`);
    const yours = mine.slice(mine.indexOf('data-field="your-library"'));
    expect(yours).toContain('Owned since 2024-01-01');
    expect(yours).toContain(`href="/library/${entryId}"`);

    const theirs = await page(otherReader, `/editions/${editionId}`);
    expect(theirs).toContain(`Cutover ${s}`);
    expect(theirs).toContain('data-field="your-library"');
    expect(theirs).not.toContain('Owned since 2024-01-01');
    expect(theirs).not.toContain(entryId);
    expect(theirs).toContain('Add to my Library');
  });

  it('corrects a Holding’s dates, cost and end reason', async () => {
    const corrected = await json<Holding>(
      await send(reader, 'PUT', `/api/holding-periods/${holdingId}`, {
        startedOn: '2023-12-31',
        acquisitionCost: { amount: '8.50', currency: 'GBP' },
      })
    );
    expect(corrected).toMatchObject({ startedOn: '2023-12-31', endedOn: null, acquisitionCost: { amount: '8.50', currency: 'GBP' } });
    const stillActive = await send(reader, 'PUT', `/api/holding-periods/${holdingId}`, {
      startedOn: '2023-12-31',
      endedOn: '2024-02-02',
      acquisitionCost: null,
    });
    expect(stillActive.status).toBe(400);

    await json(await send(reader, 'PATCH', `/api/holding-periods/${holdingId}`, { endedOn: '2024-06-01', endReason: 'sold' }));
    const form = await request(`/library/${entryId}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({
        intent: 'correct-holding',
        holdingId,
        startedOn: '2023-12-31',
        endedOn: '2024-07-01',
        endReason: 'gifted',
        amount: '',
        currency: 'GBP',
      }),
    });
    expect(form.status).toBe(303);
    const [entry] = (await entries(reader)).filter((candidate) => candidate.id === entryId);
    expect(entry.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2023-12-31', endedOn: '2024-07-01', endReason: 'gifted', acquisitionCost: null }),
    ]);
    expect(await page(reader, `/library/${entryId}`)).toContain('Removed on 2024-07-01 (Gifted)');

    for (const body of [
      { startedOn: '2024-08-01', endedOn: '2024-07-01', endReason: null, acquisitionCost: null },
      { startedOn: '2023-12-31', endReason: null, acquisitionCost: null },
      { startedOn: '2023-12-31', endedOn: '2024-07-01', endReason: 'returned', acquisitionCost: null },
      { startedOn: '2023-12-31', endedOn: '2024-07-01', endReason: null },
      { startedOn: '2023-12-31', endedOn: '2024-07-01', acquisitionCost: null },
    ]) {
      expect((await send(reader, 'PUT', `/api/holding-periods/${holdingId}`, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('refuses a correction made from a stale view, and one aimed at another entry', async () => {
    const [entry] = (await entries(reader)).filter((candidate) => candidate.id === entryId);
    const seen = entry.holdingPeriods[0];
    const stale = JSON.stringify([seen.startedOn, seen.endedOn, seen.endReason, seen.acquisitionCost]);
    const body = { startedOn: '2023-12-30', endedOn: '2024-07-01', endReason: 'gifted', acquisitionCost: null };
    await json(await send(reader, 'PUT', `/api/holding-periods/${holdingId}`, { ...body, startedOn: '2023-12-29' }));
    expect((await send(reader, 'PUT', `/api/holding-periods/${holdingId}`, { ...body, expected: stale })).status).toBe(409);
    const fromForm = await request(`/library/${entryId}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'correct-holding', holdingId, expected: stale, startedOn: '2023-12-28', endedOn: '2024-07-01', endReason: 'gifted', amount: '', currency: 'GBP' }),
    });
    expect(fromForm.status).toBe(200);
    const shown = await fromForm.text();
    expect(shown).toMatch(/role="alert"[\s\S]*changed since you opened it/);
    expect(shown).toContain('value="2023-12-28"'); // what the Reader typed, kept

    const retryVersion = shown.match(/name="expected" value="([^"]+)"/)?.[1].replaceAll('&quot;', '"');
    expect(retryVersion).toBe(stale);
    expect(shown).toContain(`href="/library/${entryId}#holding-periods">Reload saved Holdings</a>`);

    // A Holding of another of the Reader's entries can't be corrected from this page.
    const work = await json<{ id: string }>(await send(reader, 'POST', '/api/works', { title: `Elsewhere ${s}` }), 201);
    const otherEdition = await json<{ id: string }>(
      await send(reader, 'POST', '/api/editions', { workId: work.id, format: 'ebook', progressUnit: 'page' }),
      201
    );
    const otherEntry = await json<{ id: string }>(await send(reader, 'POST', '/api/library-entries', { editionId: otherEdition.id }), 201);
    const aimed = await request(`/library/${otherEntry.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'correct-holding', holdingId, startedOn: '2020-01-01', endedOn: '2024-07-01', amount: '', currency: 'GBP' }),
    });
    expect(aimed.status).toBe(200);
    expect(await aimed.text()).toMatch(/role="alert"[\s\S]*Holding Period not found/);
    const [unchanged] = (await entries(reader)).filter((candidate) => candidate.id === entryId);
    expect(unchanged.holdingPeriods[0]).toMatchObject({ startedOn: '2023-12-29' });
  });

  it('names each copy’s correction form distinctly, even for identical copies', async () => {
    const work = await json<{ id: string }>(await send(reader, 'POST', '/api/works', { title: `Twins ${s}` }), 201);
    const edition = await json<{ id: string }>(
      await send(reader, 'POST', '/api/editions', { workId: work.id, format: 'print', progressUnit: 'page' }),
      201
    );
    const entry = await json<{ id: string }>(await send(reader, 'POST', '/api/library-entries', { editionId: edition.id }), 201);
    for (let copy = 0; copy < 2; copy += 1) {
      await json(
        await send(reader, 'POST', `/api/library-entries/${entry.id}/holding-periods`, { type: 'owned', startedOn: '2019-01-01' }),
        201
      );
    }
    const html = await page(reader, `/library/${entry.id}`);
    expect(html).toContain('aria-label="Save corrections, owned since 2019-01-01 (1 of 2)"');
    expect(html).toContain('aria-label="Save corrections, owned since 2019-01-01 (2 of 2)"');
  });

  it('keeps Holdings private to their Reader', async () => {
    const body = { startedOn: '2020-01-01', endedOn: '2024-07-01' };
    expect((await send(null, 'PUT', `/api/holding-periods/${holdingId}`, body)).status).toBe(401);
    expect((await send(otherReader, 'PUT', `/api/holding-periods/${holdingId}`, body)).status).toBe(404);
    const form = await request(`/library/${entryId}`, {
      method: 'POST',
      cookie: otherReader.cookie,
      form: new URLSearchParams({ intent: 'correct-holding', holdingId, startedOn: '2020-01-01', endedOn: '2024-07-01' }),
    });
    expect(form.status).toBe(404);
    const [entry] = (await entries(reader)).filter((candidate) => candidate.id === entryId);
    expect(entry.holdingPeriods[0]).toMatchObject({ startedOn: '2023-12-29' });
  });

  it('shows a migrated Reader their Library, and keeps a read-only reading page for each legacy book', async () => {
    const owned = (migratedBook = insertLegacyBook(migrated, {
      title: `Migrated ${s}`,
      author: `Grace ${s}`,
      pageCount: 320,
      dateAcquired: '2019-05-06',
      cost: 12.34,
    }));
    insertLegacyBook(migrated, { title: `Gone ${s}`, author: `Grace ${s}`, dateAcquired: '2018-01-02', dateRemoved: '2020-03-04' });
    await runBackfill('catalog');
    await runBackfill('library');

    const library = await page(migrated, '/library');
    expect(library).toContain(`Migrated ${s}`);
    expect(library).toContain(`Grace ${s}`);
    expect(library).toContain('Owned since 2019-05-06');
    expect(library).toContain('Removed on 2020-03-04');
    const entry = (await entries(migrated)).find((candidate) =>
      candidate.edition.works.some((work) => work.title === `Migrated ${s}`)
    )!;
    expect(entry.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2019-05-06', acquisitionCost: { amount: '12.34', currency: 'GBP' } }),
    ]);
    migratedEntryId = entry.id;
    expect(await page(migrated, `/library/${entry.id}`)).toContain(`href="/books/${owned}"`);

    const reading = await page(migrated, `/books/${owned}`);
    expect(reading).toContain(`href="/library/${entry.id}"`);
    expect(reading).toContain('href="/reading-sessions/new"');
    expect(reading).not.toContain(`?bookId=${owned}`);
    expect(reading).not.toContain(`/books/${owned}/edit`);
    expect(reading).not.toContain('Delete');
    const edit = await request(`/books/${owned}/edit`, { cookie: migrated.cookie });
    expect(edit.status).toBe(301);
    expect(edit.headers.get('location')).toBe(`/books/${owned}`);
    expect((await request(`/books/${owned}`, { cookie: otherReader.cookie })).status).toBe(404);
  });

  it('lets a migrated Reader correct, end and delete their migrated Library', async () => {
    const [entry] = (await entries(migrated)).filter((candidate) => candidate.id === migratedEntryId);
    const holding = entry.holdingPeriods[0];
    await json(
      await send(migrated, 'PUT', `/api/holding-periods/${holding.id}`, {
        startedOn: '2019-05-07',
        acquisitionCost: { amount: '12.43', currency: 'GBP' },
      })
    );
    await json(await send(migrated, 'PATCH', `/api/holding-periods/${holding.id}`, { endedOn: '2022-02-02', endReason: 'sold' }));
    expect(await page(migrated, `/library/${migratedEntryId}`)).toContain('Removed on 2022-02-02 (Sold)');
    expect((await send(migrated, 'DELETE', `/api/library-entries/${migratedEntryId}`)).status).toBe(204);
    expect((await send(migrated, 'GET', `/api/library-entries/${migratedEntryId}`)).status).toBe(404);
    // The legacy row and its reading page stay, now pointing at the Library.
    const reading = await page(migrated, `/books/${migratedBook}`);
    expect(reading).toContain('href="/library"');
  });

  it('stops legacy Library writes, leaving legacy rows as they are', async () => {
    const legacy = insertLegacyBook(migrated, { title: `Untouched ${s}`, dateAcquired: '2017-07-07', cost: 3 });
    const before = await json<Record<string, unknown>>(await send(migrated, 'GET', `/api/books/${legacy}`));
    expect((await send(migrated, 'POST', '/api/books', { title: `New ${s}`, author: '', format: 'Physical' })).status).toBe(410);
    expect((await send(migrated, 'PUT', `/api/books/${legacy}`, { cost: 99 })).status).toBe(410);
    expect((await send(migrated, 'DELETE', `/api/books/${legacy}`)).status).toBe(410);
    expect((await send(null, 'POST', '/api/books', { title: `New ${s}` })).status).toBe(401);
    expect((await send(null, 'PUT', `/api/books/${legacy}`, { cost: 99 })).status).toBe(401);
    expect((await send(null, 'DELETE', `/api/books/${legacy}`)).status).toBe(401);
    const signedOut = await request(`/books/${legacy}`);
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get('location')).toBe('/login');
    expect(await json(await send(migrated, 'GET', `/api/books/${legacy}`))).toEqual(before);
  });

  it('turns off spreadsheet book import until Import Batches', async () => {
    const imported = await send(reader, 'POST', '/api/import-sheets', { sheetId: 'unused', type: 'books' });
    expect(imported.status).toBe(410);
    expect(await page(reader, '/import')).toContain('Book import is turned off');
  });

  it('starts logging through Reading Attempts', async () => {
    const logging = await page(reader, '/reading-sessions/new');
    expect(logging).toContain('Reading Attempt');
    expect(logging).not.toContain('href="/books/new"');
  });
});
