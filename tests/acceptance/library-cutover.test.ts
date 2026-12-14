import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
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
  holdingPeriods: Holding[];
}

describe('Library cutover to the normalized Library', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  const s = crypto.randomUUID().slice(0, 8);
  let editionId: string;
  let entryId: string;
  let holdingId: string;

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

  beforeAll(async () => {
    reader = await signUpFixture('cutover-reader');
    otherReader = await signUpFixture('cutover-other');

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
    deleteFixtures([reader, otherReader]);
  });

  it('links to the Library and no longer serves the retired pages and APIs', async () => {
    const home = await page(reader, '/');
    expect(home).toContain('href="/library"');
    expect(home).not.toMatch(/href="\/books(\/new)?"/);
    for (const path of ['/books', '/books/new', '/api/books', '/api/books/currently-reading',
      '/api/reading-sessions', '/api/admin/backfills/catalog']) {
      expect((await send(reader, 'GET', path)).status, path).toBe(404);
    }
    for (const path of ['/api/books', '/api/reading-sessions', '/api/import-sheets']) {
      expect((await send(reader, 'POST', path, {})).status, path).toBe(404);
    }
  });

  it('lists a new Reader’s Library by Work, author, format and Holding, without adding archive records', async () => {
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
    expect(await json(await send(reader, 'GET', '/api/data-export'))).toMatchObject({
      libraryEntries: [{ id: entryId, editionId }], legacy: { books: [], readingSessions: [] },
    });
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

  it('offers the CSV template and Import Batch preview', async () => {
    const html = await page(reader, '/import');
    expect(html).toContain('Preview Import Batch');
    expect(html).toContain('CSV template');
    expect(html).not.toContain('sheetUrl-sessions');
  });

  it('starts logging through Reading Attempts', async () => {
    const logging = await page(reader, '/reading-sessions/new');
    expect(logging).toContain('Reading Attempt');
    expect(logging).not.toContain('href="/books/new"');
  });
});
