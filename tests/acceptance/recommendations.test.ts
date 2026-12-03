import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface RecommendationResource {
  id: string;
  workId: string;
  source: string | null;
  date: string | null;
  createdAt: string;
}

describe('Recommendations', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  const suffix = crypto.randomUUID();
  let workId: string;
  let otherWorkId: string;

  async function createWork(title: string): Promise<string> {
    const response = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title },
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  function recommend(fixture: Fixture, body: Record<string, unknown>): Promise<Response> {
    return request('/api/recommendations', { method: 'POST', cookie: fixture.cookie, body });
  }

  async function list(fixture: Fixture, query = ''): Promise<RecommendationResource[]> {
    const response = await request(`/api/recommendations${query}`, { cookie: fixture.cookie });
    expect(response.status).toBe(200);
    return (await response.json()) as RecommendationResource[];
  }

  async function workPage(fixture: Fixture, id: string): Promise<string> {
    const response = await request(`/works/${id}`, { cookie: fixture.cookie });
    expect(response.status).toBe(200);
    return response.text();
  }

  beforeAll(async () => {
    reader = await signUpFixture('recommendation-reader');
    otherReader = await signUpFixture('recommendation-other-reader');
    workId = await createWork(`Recommended Work ${suffix}`);
    otherWorkId = await createWork(`Other Recommended Work ${suffix}`);
  });

  afterAll(() => {
    deleteFixtures([reader, otherReader]);
  });

  it('requires a session', async () => {
    expect((await request('/api/recommendations')).status).toBe(401);
    expect(
      (await request('/api/recommendations', { method: 'POST', body: { workId } })).status
    ).toBe(401);
    expect((await request(`/api/recommendations/${crypto.randomUUID()}`)).status).toBe(401);
  });

  it('keeps repeated Recommendations of one Work as separate records', async () => {
    const body = { workId, source: 'Book club', date: '2026-03-14' };
    const first = await recommend(reader, body);
    const second = await recommend(reader, body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const [a, b] = (await Promise.all([first.json(), second.json()])) as RecommendationResource[];
    expect(a.id).not.toBe(b.id);
    for (const created of [a, b]) {
      expect(created).toMatchObject({ workId, source: 'Book club', date: '2026-03-14' });
      const fetched = await request(`/api/recommendations/${created.id}`, {
        cookie: reader.cookie,
      });
      expect(fetched.status).toBe(200);
      expect(await fetched.json()).toEqual(created);
    }
    expect((await list(reader, `?workId=${workId}`)).map((item) => item.id).sort()).toEqual(
      [a.id, b.id].sort()
    );
  });

  it('keeps an unknown source or date unknown', async () => {
    const created = await Promise.all([
      recommend(reader, { workId, source: 'A colleague' }),
      recommend(reader, { workId, date: '2025-12-01' }),
      recommend(reader, { workId, source: ' \u200B ', date: '\u200B' }),
    ]);
    const resources = (await Promise.all(
      created.map(async (response) => {
        expect(response.status).toBe(201);
        return response.json();
      })
    )) as RecommendationResource[];
    expect(resources.map(({ source, date }) => ({ source, date }))).toEqual([
      { source: 'A colleague', date: null },
      { source: null, date: '2025-12-01' },
      { source: null, date: null },
    ]);

    const html = await workPage(reader, workId);
    expect(html).toContain('A colleague');
    expect(html).toContain('Unknown source');
    expect(html).toContain('Unknown date');
  });

  it('records a Recommendation from the Work page', async () => {
    const response = await request(`/works/${otherWorkId}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({
        intent: 'recommendation',
        source: `Neighbour ${suffix}`,
        date: '2026-01-02',
      }),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`/works/${otherWorkId}#your-recommendations`);
    const recorded = await list(reader, `?workId=${otherWorkId}`);
    expect(recorded.map(({ source, date }) => ({ source, date }))).toEqual([
      { source: `Neighbour ${suffix}`, date: '2026-01-02' },
    ]);
    const html = await workPage(reader, otherWorkId);
    expect(html).toContain(`Neighbour ${suffix}`);
    expect(html).toContain('2026-01-02');
  });

  it('keeps a rejected date visible on the Work page', async () => {
    const response = await request(`/works/${otherWorkId}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({
        intent: 'recommendation',
        source: 'Keep this',
        date: '2025-02-29',
      }),
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/role="alert"[\s\S]*Recommendation date must be an ISO date/);
    expect(html).toContain('You entered “2025-02-29”.');
    expect(html).toContain('value="Keep this"');
  });

  it('filters by Work and lists newest first', async () => {
    const all = await list(reader);
    expect(new Set(all.map((item) => item.workId))).toEqual(new Set([workId, otherWorkId]));
    expect(all[0].workId).toBe(otherWorkId);
    expect((await list(reader, `?workId=${otherWorkId}`)).every((item) => item.workId === otherWorkId)).toBe(true);
    const unrecommended = await createWork(`Unrecommended ${suffix}`);
    expect(await list(reader, `?workId=${unrecommended}`)).toEqual([]);
  });

  it('records no Library or reading activity', async () => {
    for (const pathname of [
      '/api/books',
      '/api/books/currently-reading',
      '/api/reading-sessions',
    ]) {
      const response = await request(pathname, { cookie: reader.cookie });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
    }
  });

  it('records a Recommendation for the signed-in Reader whatever the body claims', async () => {
    const response = await recommend(otherReader, {
      workId,
      source: `Spoofed ${suffix}`,
      userId: 'someone-else',
    });
    expect(response.status).toBe(201);
    const spoofed = (await response.json()) as RecommendationResource;
    expect((await list(otherReader)).map((item) => item.id)).toContain(spoofed.id);
    expect((await list(reader)).map((item) => item.id)).not.toContain(spoofed.id);
  });

  it('keeps each Reader’s Recommendations private', async () => {
    const mine = await list(reader);
    const mineIds = new Set(mine.map((item) => item.id));
    expect((await list(otherReader)).some((item) => mineIds.has(item.id))).toBe(false);
    const foreign = await request(`/api/recommendations/${mine[0].id}`, {
      cookie: otherReader.cookie,
    });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: 'Recommendation not found' });
    const otherPage = await workPage(otherReader, workId);
    expect(otherPage).not.toContain('Book club');
    expect(otherPage).not.toContain('A colleague');

    const theirs = await recommend(otherReader, { workId, source: `Their source ${suffix}` });
    expect(theirs.status).toBe(201);
    expect(await workPage(reader, workId)).not.toContain(`Their source ${suffix}`);
    expect((await list(otherReader)).map((item) => item.source)).toContain(
      `Their source ${suffix}`
    );
    expect((await list(reader)).map((item) => item.source)).not.toContain(
      `Their source ${suffix}`
    );
  });

  it('rejects a missing Work, an invalid date and an unknown Work', async () => {
    const before = await list(reader);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ source: 'Nobody' }, 400, 'Work is required'],
      [
        { workId, date: '14/03/2026' },
        400,
        'Recommendation date must be an ISO date (YYYY-MM-DD) or unknown',
      ],
      [
        { workId, date: '2025-02-29' },
        400,
        'Recommendation date must be an ISO date (YYYY-MM-DD) or unknown',
      ],
      [{ workId: crypto.randomUUID() }, 404, 'Work not found'],
      [{ workId, source: 'x'.repeat(501) }, 400, 'Source must be at most 500 characters'],
    ];
    for (const [body, status, error] of cases) {
      const response = await recommend(reader, body);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
    }
    expect(await list(reader)).toEqual(before);
  });
});
