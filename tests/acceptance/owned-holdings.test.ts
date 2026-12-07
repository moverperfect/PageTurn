import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface HoldingPeriod {
  id: string;
  type: string;
  startedOn: string;
  endedOn: string | null;
  endReason: string | null;
}

interface LibraryEntry {
  id: string;
  edition: { id: string };
  holdingPeriods: HoldingPeriod[];
}

describe('Owned Holdings', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  const suffix = crypto.randomUUID();
  let workId: string;

  async function json<T>(response: Response, status: number): Promise<T> {
    expect(response.status).toBe(status);
    return (await response.json()) as T;
  }

  function send(method: string, pathname: string, body?: unknown, fixture = reader) {
    return request(pathname, { method, cookie: fixture.cookie, body });
  }

  async function newEntry(fixture = reader): Promise<LibraryEntry> {
    const edition = await json<{ id: string }>(
      await send('POST', '/api/editions', { workId, format: 'print', progressUnit: 'page' }),
      201
    );
    return json<LibraryEntry>(
      await send('POST', '/api/library-entries', { editionId: edition.id }, fixture),
      201
    );
  }

  async function getEntry(id: string, fixture = reader): Promise<LibraryEntry> {
    return json<LibraryEntry>(await send('GET', `/api/library-entries/${id}`, undefined, fixture), 200);
  }

  async function own(entryId: string, startedOn: string): Promise<HoldingPeriod> {
    return json<HoldingPeriod>(
      await send('POST', `/api/library-entries/${entryId}/holding-periods`, {
        type: 'owned',
        startedOn,
      }),
      201
    );
  }

  async function page(pathname: string, fixture = reader, status = 200): Promise<string> {
    const response = await request(pathname, { cookie: fixture.cookie });
    expect(response.status).toBe(status);
    return response.text();
  }

  function form(pathname: string, fields: Record<string, string>) {
    return request(pathname, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams(fields),
    });
  }

  beforeAll(async () => {
    reader = await signUpFixture('holding-reader');
    otherReader = await signUpFixture('holding-other-reader');
    workId = (
      await json<{ id: string }>(await send('POST', '/api/works', { title: `Held ${suffix}` }), 201)
    ).id;
  });

  afterAll(() => {
    deleteFixtures([reader, otherReader]);
  });

  it('records an active Owned Holding on a Library Entry', async () => {
    const entry = await newEntry();
    const holding = await own(entry.id, '2024-03-01');
    expect(holding).toMatchObject({
      type: 'owned',
      startedOn: '2024-03-01',
      endedOn: null,
      endReason: null,
    });
    expect((await getEntry(entry.id)).holdingPeriods).toEqual([holding]);
    expect(await page(`/library/${entry.id}`)).toMatch(
      /data-field="holding-status"[^>]*>\s*Owned since 2024-03-01\s*</
    );
    expect(await page('/library')).toContain('Owned since 2024-03-01');
  });

  it('removes a copy with each reason, keeping the entry and the ended Holding', async () => {
    const reasons = ['sold', 'gifted', 'lost', 'destroyed', 'other'];
    const labels = ['Sold', 'Gifted', 'Lost', 'Destroyed', 'Other'];
    for (const [index, endReason] of reasons.entries()) {
      const entry = await newEntry();
      const holding = await own(entry.id, '2023-06-10');
      const endedOn = index === 0 ? '2023-06-10' : '2025-01-02';
      const ended = await json<HoldingPeriod>(
        await send('PATCH', `/api/holding-periods/${holding.id}`, { endedOn, endReason }),
        200
      );
      expect(ended).toEqual({ ...holding, endedOn, endReason });
      expect((await getEntry(entry.id)).holdingPeriods).toEqual([ended]);
      const detail = await page(`/library/${entry.id}`);
      expect(detail).toContain(`Removed on ${endedOn} (${labels[index]})`);
      expect(detail).not.toMatch(/Deleted/);
    }
  });

  it('removes a copy without a reason', async () => {
    const entry = await newEntry();
    const holding = await own(entry.id, '2022-01-01');
    const ended = await json<HoldingPeriod>(
      await send('PATCH', `/api/holding-periods/${holding.id}`, { endedOn: '2022-12-31' }),
      200
    );
    expect(ended.endReason).toBeNull();
    expect(await page(`/library/${entry.id}`)).toMatch(
      /data-field="holding-status"[^>]*>\s*Removed on 2022-12-31\s*</
    );
  });

  it('keeps a removed Holding as it ended', async () => {
    const entry = await newEntry();
    const holding = await own(entry.id, '2021-05-05');
    await send('PATCH', `/api/holding-periods/${holding.id}`, {
      endedOn: '2021-09-09',
      endReason: 'sold',
    });
    const again = await send('PATCH', `/api/holding-periods/${holding.id}`, {
      endedOn: '2022-01-01',
      endReason: 'gifted',
    });
    expect(await json(again, 409)).toEqual({ error: 'That Holding Period has already ended' });
    expect((await getEntry(entry.id)).holdingPeriods[0]).toMatchObject({
      endedOn: '2021-09-09',
      endReason: 'sold',
    });
  });

  it('rejects incomplete or impossible Holdings and changes nothing', async () => {
    const entry = await newEntry();
    const begin = (body: unknown) =>
      send('POST', `/api/library-entries/${entry.id}/holding-periods`, body);
    expect(await json(await begin({ type: 'owned' }), 400)).toEqual({
      error: 'Start date is required',
    });
    expect(await json(await begin({ type: 'owned', startedOn: '  ' }), 400)).toEqual({
      error: 'Start date is required',
    });
    expect(await json(await begin({ type: 'owned', startedOn: '2025-02-29' }), 400)).toEqual({
      error: 'Start date must be a date (YYYY-MM-DD)',
    });
    expect(await json(await begin({ type: 'rented', startedOn: '2025-01-01' }), 400)).toEqual({
      error: 'Holding type must be owned, borrowed, or subscription_access',
    });
    expect((await getEntry(entry.id)).holdingPeriods).toEqual([]);

    const holding = await own(entry.id, '2025-03-01');
    const end = (body: unknown) => send('PATCH', `/api/holding-periods/${holding.id}`, body);
    expect(await json(await end({ endedOn: '2025-02-28' }), 400)).toEqual({
      error: 'End date cannot come before the start date',
    });
    expect(await json(await end({ endedOn: '2025-04-01', endReason: 'returned' }), 400)).toEqual({
      error: 'End reason must be sold, gifted, lost, destroyed, or other',
    });
    expect(await json(await end({}), 400)).toEqual({ error: 'End date is required' });
    expect((await getEntry(entry.id)).holdingPeriods).toEqual([holding]);
  });

  it('records and removes copies from the entry page', async () => {
    const entry = await newEntry();
    const recorded = await form(`/library/${entry.id}`, {
      intent: 'begin-holding',
      startedOn: '2020-02-02',
    });
    expect(recorded.status).toBe(303);
    expect(recorded.headers.get('location')).toBe(`/library/${entry.id}#holding-periods`);
    await form(`/library/${entry.id}`, { intent: 'begin-holding', startedOn: '2020-03-03' });
    const twoCopies = await page(`/library/${entry.id}`);
    expect(twoCopies).toContain('2 copies owned since 2020-02-02');
    expect(twoCopies).toContain('aria-label="Remove this copy (1 of 2), owned since 2020-03-03"');
    expect(twoCopies).toContain('aria-label="Remove this copy (2 of 2), owned since 2020-02-02"');

    const [later] = (await getEntry(entry.id)).holdingPeriods;
    const removed = await form(`/library/${entry.id}`, {
      intent: 'end-holding',
      holdingId: later.id,
      endedOn: '2021-01-01',
      endReason: 'gifted',
    });
    expect(removed.status).toBe(303);
    const detail = await page(`/library/${entry.id}`);
    expect(detail).toContain('Owned since 2020-02-02');
    expect(detail).toMatch(/2020-03-03 – 2021-01-01[\s\S]*?Removed[\s\S]*?\(Gifted\)/);

    const invalid = await form(`/library/${entry.id}`, {
      intent: 'begin-holding',
      startedOn: '',
    });
    expect(invalid.status).toBe(200);
    expect(await invalid.text()).toMatch(/role="alert"[\s\S]*Start date is required/);
  });

  it('ends only a Holding of the entry whose page is used', async () => {
    const first = await newEntry();
    const second = await newEntry();
    const firstHolding = await own(first.id, '2017-07-07');
    const secondHolding = await own(second.id, '2017-08-08');
    const attempts: Record<string, string>[] = [
      { intent: 'end-holding', endedOn: '2018-01-01' },
      { intent: 'end-holding', holdingId: secondHolding.id, endedOn: '2018-01-01' },
      { intent: 'end_holding', startedOn: '2018-01-01' },
    ];
    for (const fields of attempts) {
      const response = await form(`/library/${first.id}`, fields);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('role="alert"');
    }
    expect((await getEntry(first.id)).holdingPeriods).toEqual([firstHolding]);
    expect((await getEntry(second.id)).holdingPeriods).toEqual([secondHolding]);
  });

  it('keeps reading history when a copy is removed', async () => {
    const book = await json<{ id: string }>(
      await send('POST', '/api/books', {
        title: `Legacy ${suffix}`,
        author: 'Legacy Author',
        format: 'Physical',
        pageCount: 200,
        isbn: '',
        authorSex: 'Unknown',
        recommended: false,
        genre: 'Fiction',
        publishedYear: 2001,
        publisher: 'Legacy Press',
        dateAcquired: '2020-01-01',
        dateRemoved: null,
        cost: 5,
        startingPage: 0,
        finished: false,
      }),
      201
    );
    const session = await json<{ id: string }>(
      await send('POST', '/api/reading-sessions', {
        bookId: book.id,
        date: '2020-01-05',
        pagesRead: 30,
        duration: 1800,
        finished: false,
      }),
      201
    );
    const before = await Promise.all([
      json(await send('GET', `/api/books/${book.id}`), 200),
      json(await send('GET', `/api/reading-sessions/${session.id}`), 200),
    ]);

    const entry = await newEntry();
    const holding = await own(entry.id, '2020-01-01');
    await form(`/library/${entry.id}`, {
      intent: 'end-holding',
      holdingId: holding.id,
      endedOn: '2024-01-01',
      endReason: 'sold',
    });

    const after = await Promise.all([
      json(await send('GET', `/api/books/${book.id}`), 200),
      json(await send('GET', `/api/reading-sessions/${session.id}`), 200),
    ]);
    expect(after).toEqual(before);
    expect((await getEntry(entry.id)).holdingPeriods[0].endReason).toBe('sold');
  });

  it('keeps Holdings private to their Reader', async () => {
    const entry = await newEntry();
    const holding = await own(entry.id, '2019-09-09');
    const foreign = [
      await send('POST', `/api/library-entries/${entry.id}/holding-periods`, { type: 'owned', startedOn: '2020-01-01' }, otherReader),
      await send('PATCH', `/api/holding-periods/${holding.id}`, { endedOn: '2020-01-01' }, otherReader),
      await send('DELETE', `/api/library-entries/${entry.id}`, undefined, otherReader),
      await send('GET', `/api/library-entries/${entry.id}`, undefined, otherReader),
    ];
    expect(foreign.map((response) => response.status)).toEqual([404, 404, 404, 404]);
    const anonymous = [
      await request(`/api/library-entries/${entry.id}/holding-periods`, { method: 'POST', body: { type: 'owned', startedOn: '2020-01-01' } }),
      await request(`/api/holding-periods/${holding.id}`, { method: 'PATCH', body: { endedOn: '2020-01-01' } }),
      await request(`/api/library-entries/${entry.id}`, { method: 'DELETE' }),
    ];
    expect(anonymous.map((response) => response.status)).toEqual([401, 401, 401]);
    expect((await getEntry(entry.id)).holdingPeriods).toEqual([holding]);
  });

  it('deletes a mistaken entry only when explicitly confirmed', async () => {
    const entry = await newEntry();
    const holding = await own(entry.id, '2018-08-08');
    const unconfirmed = await form(`/library/${entry.id}`, { intent: 'delete-entry' });
    expect(unconfirmed.status).toBe(200);
    expect(await unconfirmed.text()).toMatch(
      /role="alert"[\s\S]*Tick the box to confirm the permanent deletion/
    );
    expect((await getEntry(entry.id)).holdingPeriods).toEqual([holding]);

    // The delete form posts to the bare entry URL, so the redirect gains no fragment.
    expect(await page(`/library/${entry.id}`)).toContain(`<form method="POST" action="/library/${entry.id}"`);
    const confirmed = await form(`/library/${entry.id}`, { intent: 'delete-entry', confirm: 'yes' });
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get('location')).toBe('/library');
    expect((await send('GET', `/api/library-entries/${entry.id}`)).status).toBe(404);
    expect((await send('PATCH', `/api/holding-periods/${holding.id}`, { endedOn: '2019-01-01' })).status).toBe(404);
    expect((await send('GET', `/api/editions/${entry.edition.id}`)).status).toBe(200);

    const viaApi = await newEntry();
    expect((await send('DELETE', `/api/library-entries/${viaApi.id}`)).status).toBe(204);
    expect((await send('DELETE', `/api/library-entries/${viaApi.id}`)).status).toBe(404);
  });
});
