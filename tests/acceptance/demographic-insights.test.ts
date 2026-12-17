import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('private Demographic Insights', () => {
  let reader: Fixture;
  let admin: Fixture;
  let adminCookie: string;

  beforeAll(async () => {
    reader = await signUpFixture('insights');
    admin = await signUpFixture('insights-admin');
    promoteToAdmin(admin);
    adminCookie = await signInFixture(admin);
  });
  afterAll(() => deleteFixtures([reader, admin]));

  async function statsHtml(cookie: string, query = '') {
    const response = await request('/stats' + query, { cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const html = await response.text();
    expect(html).toContain('Library Composition');
    expect(html).toContain('Reading Exposure');
    return html;
  }

  async function stats(cookie: string, query = '') {
    const html = await statsHtml(cookie, query);
    return html.slice(html.indexOf('Library Composition')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  }

  it('keeps Unknown visible and leaves rates undefined for empty populations', async () => {
    expect(await stats(adminCookie)).toContain('Unknown 0 — 00:00:00 —');
  });

  async function create(path: string, body: object) {
    const result = await request('/api/' + path, { cookie: reader.cookie, method: 'POST', body });
    expect(result.ok, path).toBe(true);
    return result.json() as Promise<{ id: string; contributions: { contributor: { name: string; id: string } }[] }>;
  }

  async function credit(target: string, gender: string, role = 'author') {
    const name = 'Contributor ' + crypto.randomUUID();
    const { contributions } = await create(target + '/contributions', { name, role });
    const { contributor } = contributions.find(row => row.contributor.name === name)!;
    const change = await request('/api/contributors/' + contributor.id, {
      cookie: adminCookie, method: 'PATCH', body: { gender, genderProvenance: 'Contributor interview' },
    });
    expect(change.status).toBe(200);
  }

  it('counts unique owned Works and weights overlapping categories by inclusive Reading Dates', async () => {
    const { id: shared } = await create('works', { title: 'Two voices' });
    const { id: anonymous } = await create('works', { title: 'No credits' });
    const { id: borrowed } = await create('works', { title: 'On loan' });
    await credit('works/' + shared, 'woman');
    await credit('works/' + shared, 'woman');
    await credit('works/' + shared, 'non_binary');
    await credit('works/' + anonymous, 'man', 'editor');
    const edition = (...ids: string[]) => create('editions', {
      format: 'print', progressUnit: 'page', contents: ids.map(workId => ({ workId })),
    });
    const omnibus = await edition(shared, anonymous);
    await credit('editions/' + omnibus.id, 'man');
    const copy = await edition(shared);
    const loan = await edition(borrowed);
    async function hold(editionId: string, type = 'owned') {
      const entry = await create('library-entries', { editionId });
      return create('library-entries/' + entry.id + '/holding-periods', { type, startedOn: '2022-01-01' });
    }
    await hold(omnibus.id);
    await hold(copy.id);
    const sold = await hold(loan.id);
    expect((await request('/api/holding-periods/' + sold.id, {
      method: 'PATCH', cookie: reader.cookie, body: { endedOn: '2023-01-01', endReason: 'sold' },
    })).status).toBe(200);
    await hold(loan.id, 'borrowed');

    async function log(workId: string, editionId: string, readingDate: string, readingTimeSeconds: number) {
      const attempt = await create('reading-attempts', { workId });
      return create('reading-attempts/' + attempt.id + '/reading-sessions', { editionId, readingDate, readingTimeSeconds });
    }
    await log(shared, copy.id, '2024-05-01', 180);
    await log(anonymous, omnibus.id, '2024-05-02', 60);
    await log(borrowed, loan.id, '2024-05-03', 120);
    const filtered = await stats(reader.cookie, '?from=2024-05-01&to=2024-05-02');
    expect(filtered).toContain('Woman 1 50% 00:03:00 75%');
    expect(filtered).toContain('Non-binary 1 50% 00:03:00 75%');
    expect(filtered).toContain('Man 0 0% 00:00:00 0%');
    expect(filtered).toContain('Unknown 1 50% 00:01:00 25%');
    expect(filtered).toContain('Total 2 00:04:00');
    const padded = await statsHtml(reader.cookie, '?from=%202024-05-03%20');
    expect(padded).toContain('value="2024-05-03"');
    expect(padded).toMatch(/Total<\/th>\s*<td data-label="Works">2<\/td>.*?00:02:00/s);
    expect(await stats(reader.cookie)).toContain('Unknown 1 50% 00:03:00 50%');
    expect(await stats(adminCookie, '?reader=' + encodeURIComponent(reader.email))).toContain('Total 0 00:00:00');
  });

  it('explains invalid dates instead of silently using all history', async () => {
    for (const query of ['from=2024-02-31', 'from=2024-03-01&to=2024-02-29']) {
      const html = await statsHtml(reader.cookie, '?' + query);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain('Representation Rates by Author Gender');
    }
  });
});
