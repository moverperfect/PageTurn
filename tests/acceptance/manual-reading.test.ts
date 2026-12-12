import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Manual page-based Reading Sessions', () => {
  let reader: Fixture;
  let other: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('manual-page');
    other = await signUpFixture('other-page');
  });
  afterAll(() => deleteFixtures([reader, other]));

  function send(path: string, body?: unknown, actor = reader) {
    return request(path, { method: body === undefined ? 'GET' : 'POST', cookie: actor.cookie, body });
  }
  async function create(path: string, body: unknown) {
    const response = await send(path, body);
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }
  async function read(path: string, actor = reader) {
    const response = await send(path, undefined, actor);
    expect(response.status, path).toBe(200);
    return response.json();
  }
  async function setup(title: string) {
    const { id: workId } = await create('/api/works', { title });
    const { id: editionId } = await create('/api/editions', {
      workId, format: 'print', progressUnit: 'page', editionLength: 200,
    });
    const { id: attemptId } = await create('/api/reading-attempts', { workId });
    const attempt = '/api/reading-attempts/' + attemptId;
    return { workId, editionId, attemptId, attempt, sessions: attempt + '/reading-sessions' };
  }

  it('records active Reading Time on a local date without positions and starts the attempt without ownership', async () => {
    const { editionId, attemptId, attempt, sessions } = await setup('Time alone');
    const input = { editionId, readingDate: '2024-02-29', readingTimeSeconds: 845 };
    const saved = await create(sessions, input);
    expect(saved).toMatchObject({ ...input, attemptId, startPosition: null, endPosition: null });
    expect(await read(sessions)).toEqual([saved]);
    expect(await read(attempt)).toMatchObject({ status: 'currently_reading' });
    expect(await read('/api/library-entries')).toMatchObject([{ edition: { id: editionId }, holdingPeriods: [] }]);
    expect((await send(sessions, undefined, other)).status).toBe(404);
    expect((await send(sessions, input, other)).status).toBe(404);
    expect(await read('/api/library-entries', other)).toEqual([]);
  });

  const time = { readingDate: '2025-03-30', readingTimeSeconds: 1200 };

  it('rejects invalid activity without starting the attempt or creating any Library Entry', async () => {
    const { workId, editionId, sessions, attempt } = await setup('Validation');
    const unrelated = await setup('Different Work');
    const audio = await create('/api/editions', { workId, format: 'audiobook', progressUnit: 'time_position' });
    const input = { ...time, editionId };
    expect((await request(sessions)).status).toBe(401);
    expect((await request(sessions, { method: 'POST', body: input })).status).toBe(401);
    expect((await send(sessions, input, other)).status).toBe(404);
    const before = await read('/api/library-entries');
    for (const changes of [
      { editionId: unrelated.editionId }, { editionId: audio.id }, { editionId: 'missing' },
      { readingDate: '9999-12-31' }, { readingDate: '2025-02-29' }, { readingDate: null }, { readingTimeSeconds: 0 },
      { readingTimeSeconds: 1.5 }, { endPosition: 201 }, { startPosition: 0 },
      { contentStartPosition: 201 }, { startPosition: 12, endPosition: 11 }, { pagesRead: 20 },
      { attemptId: unrelated.attemptId }, { userId: 'someone' },
    ]) {
      expect((await send(sessions, { ...input, ...changes })).status, JSON.stringify(changes)).toBe(400);
    }
    expect(await read(sessions)).toEqual([]);
    expect(await read(attempt)).toMatchObject({ status: 'not_started' });
    expect(await read('/api/library-entries')).toEqual(before);
  });

  it('counts inclusive ranges after front matter, keeps the furthest page and separates Editions', async () => {
    const { workId, editionId, sessions, attempt } = await setup('Two Editions');
    const entry = await create('/api/library-entries', { editionId });
    const log = (positions: object) => create(sessions, { ...time, editionId, ...positions });
    expect(await log({ startPosition: 1, endPosition: 4, contentStartPosition: 6 }))
      .toMatchObject({ pagesRead: 0, readingPosition: 4 });
    expect(await log({ startPosition: 5, endPosition: 200 })).toMatchObject({ pagesRead: 195, readingPosition: 200 });
    expect(await log({ startPosition: 7, endPosition: 7 })).toMatchObject({ pagesRead: 1, readingPosition: 200 });
    expect(await log({ endPosition: 15 })).toMatchObject({ pagesRead: null, contentStartPosition: 6 });
    expect((await send(sessions, { ...time, editionId, contentStartPosition: 9 })).status).toBe(400);
    const ebook = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page' });
    expect(await log({ editionId: ebook.id, startPosition: 3 })).toMatchObject({
      contentStartPosition: 1, readingPosition: 3, pagesRead: null,
    });
    expect(await read(attempt)).toMatchObject({ status: 'currently_reading' });
    expect(await read(sessions)).toHaveLength(5);
    const path = '/api/library-entries/' + entry.id;
    expect((await request(path, { method: 'DELETE', cookie: other.cookie })).status).toBe(404);
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(409);
    expect(await read(path)).toMatchObject({ id: entry.id, holdingPeriods: [] });
  });

  it('keeps a Reading Session within the selected Work in an omnibus', async () => {
    const { workId, sessions } = await setup('Second in the omnibus');
    const first = await create('/api/works', { title: 'First in the omnibus' });
    const { id: editionId } = await create('/api/editions', {
      format: 'print', progressUnit: 'page', editionLength: 80,
      contents: [{ workId: first.id, startPosition: 1, endPosition: 20 }, { workId, startPosition: 21, endPosition: 80 }],
    });
    expect((await send(sessions, { ...time, editionId, startPosition: 19, endPosition: 23 })).status).toBe(400);
    expect(await create(sessions, { ...time, editionId, startPosition: 21, endPosition: 23 }))
      .toMatchObject({ pagesRead: 3 });
  });

  it('uses neighbouring Work bounds and refuses a first Content Start beyond the Work', async () => {
    const { workId, sessions } = await setup('Middle Work');
    const first = await create('/api/works', { title: 'Earlier' });
    const last = await create('/api/works', { title: 'Later' });
    const { id: editionId } = await create('/api/editions', {
      format: 'print', progressUnit: 'page', editionLength: 80,
      contents: [{ workId: first.id, endPosition: 10 }, { workId }, { workId: last.id, startPosition: 20 }],
    });
    for (const positions of [{ startPosition: 5, endPosition: 15 }, { endPosition: 25 }, { contentStartPosition: 21 }]) {
      expect((await send(sessions, { ...time, editionId, ...positions })).status).toBe(400);
    }
    expect(await read(sessions)).toEqual([]);
    expect(await create(sessions, { ...time, editionId, startPosition: 10, endPosition: 20, contentStartPosition: 20 }))
      .toMatchObject({ pagesRead: 1 });
  });

  it('keeps history but checks a remembered Content Start against a corrected length', async () => {
    const { editionId, sessions, workId } = await setup('Corrected length');
    await create(sessions, { ...time, editionId, contentStartPosition: 120, endPosition: 150 });
    const correction = await request('/api/editions/' + editionId, {
      method: 'PATCH', cookie: reader.cookie, body: { editionLength: 100 },
    });
    expect(correction.status).toBe(200);
    expect((await send(sessions, { ...time, editionId, endPosition: 80 })).status).toBe(400);
    const page = await request('/works/' + workId, { cookie: reader.cookie });
    expect(await page.text()).toContain('exceed the current Edition Length');
    expect(await read(sessions)).toMatchObject([{ contentStartPosition: 120, endPosition: 150 }]);
  });

  it('keeps a single Content Start Position when first saves race', async () => {
    const { editionId, sessions } = await setup('Concurrent');
    const responses = await Promise.all([3, 5].map(contentStartPosition =>
      send(sessions, { ...time, editionId, contentStartPosition, startPosition: 1, endPosition: 10 })));
    expect(responses.map(r => r.status).sort()).toEqual([201, 400]);
    expect(await read(sessions)).toHaveLength(1);
  });

  it('logs privately from the Work page and shows the Reader their effort', async () => {
    const { workId, editionId, attemptId, sessions } = await setup('Through the form');
    const path = '/works/' + workId;
    const page = async (actor = reader) => (await request(path, { cookie: actor.cookie })).text();
    expect(await page()).toContain('name="readingTimeSeconds"');
    const response = await request(path, {
      cookie: reader.cookie, method: 'POST', form: new URLSearchParams({
        intent: 'manual-reading', attemptId, editionId, readingDate: '2024-01-20',
        minutes: '15', readingTimeSeconds: '0', startPosition: '3', endPosition: '8', contentStartPosition: '5',
      }),
    });
    expect(response.status).toBe(303);
    expect(await read(sessions)).toMatchObject([{ pagesRead: 4, readingPosition: 8 }]);
    const html = await page();
    expect(html).toContain('Currently Reading');
    expect(html).toContain('2024-01-20');
    expect(html).toContain('Pages Read</dt>');
    expect(await page(other)).not.toContain('2024-01-20');
    const home = await (await request('/', { cookie: reader.cookie })).text();
    expect(home.split('Currently Reading</h2>')[1].split('</section>')[0]).toContain(path + '#your-reading-attempt');
    expect(home.split('Not Started</h2>')[1].split('</section>')[0]).not.toContain(path);
    expect(await (await request('/', { cookie: other.cookie })).text()).not.toContain(path);
  });
});
