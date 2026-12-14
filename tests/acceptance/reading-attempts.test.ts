import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

const api = '/api/reading-attempts';

describe('Explicit Reading Attempts', () => {
  let reader: Fixture;
  let other: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('intention');
    other = await signUpFixture('other-intention');
  });
  afterAll(() => deleteFixtures([reader, other]));

  const post = (path: string, body: unknown, actor = reader) =>
    request(path, { method: 'POST', cookie: actor.cookie, body });
  async function create(path: string, body: unknown, actor = reader) {
    const response = await post(path, body, actor);
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }
  async function read(path: string, actor = reader) {
    const response = await request(path, { cookie: actor.cookie });
    expect(response.status, path).toBe(200);
    return response.json();
  }

  it('records intent before an Edition exists and keeps it private, even from the Work creator', async () => {
    const work = await create('/api/works', { title: 'A future Work' }, other);
    const attempt = await create(api, { workId: work.id });
    expect(attempt).toEqual({
      id: expect.any(String), workId: work.id, status: 'not_started', createdAt: expect.any(String),
      workProgress: null, progressReview: null, suggestedProgress: null, progressRevision: 0,
    });
    expect(await read(api + '/' + attempt.id)).toEqual(attempt);
    expect(await read(api + '?workId=' + work.id)).toEqual([attempt]);
    expect(await read(api + '?workId=%20')).toEqual([attempt]);
    expect(await read(api, other)).toEqual([]);
    expect((await request(api + '/' + attempt.id, { cookie: other.cookie })).status).toBe(404);
    expect(await read('/api/library-entries')).toEqual([]);
    const retired = '/api/books/currently-reading';
    expect((await request(retired)).status).toBe(401);
    const response = await request(retired, { cookie: reader.cookie });
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('/api/reading-attempts') });
    expect(JSON.stringify(await read('/api/works/' + work.id))).not.toContain(attempt.id);
    const correction = await request('/api/works/' + work.id, {
      method: 'PATCH', cookie: other.cookie, body: { title: 'New title' },
    });
    expect(correction.status).toBe(202);
    expect((await create(api, { workId: work.id }, other)).id).not.toBe(attempt.id);
  });

  it('requires authentication and accepts only a valid Work ID', async () => {
    expect((await request(api)).status).toBe(401);
    expect((await request(api + '/unknown')).status).toBe(401);
    expect((await request(api, { method: 'POST', body: {} })).status).toBe(401);
    expect((await request(api, { method: 'POST', cookie: reader.cookie, rawJson: '{' })).status).toBe(400);
    const { id: workId } = await create('/api/works', { title: 'Private plans' });
    for (const body of [{}, { workId: ' ' }, { workId: 1 }, { workId, userId: 'another' }, { workId, status: 'finished' }]) {
      expect((await post(api, body)).status).toBe(400);
    }
    expect((await post(api, { workId: 'missing' })).status).toBe(404);
    expect(await read(api + '?workId=' + workId)).toEqual([]);
  });

  it('keeps possession independent and admits only one simultaneous request per Reader and Work', async () => {
    const { id: workId } = await create('/api/works', { title: 'On the shelf' });
    const { id: editionId } = await create('/api/editions', { workId, format: 'print', progressUnit: 'page' });
    const entry = await create('/api/library-entries', { editionId });
    expect(await read(api + '?workId=' + workId)).toEqual([]);
    await create('/api/library-entries/' + entry.id + '/holding-periods', { type: 'owned', startedOn: '2025-01-01' });
    expect(await read(api + '?workId=' + workId)).toEqual([]);
    const results = await Promise.all([post(api, { workId }), post(api, { workId })]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await read(api + '?workId=' + workId)).toHaveLength(1);
  });

  it('shows a private Not Started plan on the Work and dashboard, separate from Currently Reading', async () => {
    const title = 'Planned before publication';
    const { id } = await create('/api/works', { title });
    const path = '/works/' + id;
    const page = async (url: string, actor = reader) => (await request(url, { cookie: actor.cookie })).text();
    expect(await page(path)).toContain('Create Reading Attempt');
    for (let i = 0; i < 2; i++) {
      const response = await request(path, {
        method: 'POST', cookie: reader.cookie, form: new URLSearchParams({ intent: 'reading-attempt' }),
      });
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(path + '#your-reading-attempt');
    }
    expect(await read(api + '?workId=' + id)).toHaveLength(1);
    expect(await page(path)).toContain('data-field="attempt-status">Not Started');
    expect(await page(path, other)).not.toContain('data-field="attempt-status"');
    const home = await page('/');
    expect(home.split('Currently Reading</h2>')[1].split('</section>')[0]).not.toContain(title);
    expect(home.split('Not Started</h2>')[1].split('</section>')[0]).toContain(path + '#your-reading-attempt');
    expect(await page('/', other)).not.toContain(title);
  });
});
