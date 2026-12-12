import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  promoteToAdmin,
  request,
  signInFixture,
  signUpFixture,
  type Fixture,
} from './helpers';

describe('Contributor corrections and catalog review pages', () => {
  let reader: Fixture;
  let admin: Fixture;
  let path: string;
  const queue = '/admin/catalog-proposals';
  const mine = '/catalog-proposals';
  const name = `Alex ${crypto.randomUUID()}`;

  beforeAll(async () => {
    reader = await signUpFixture('reader-review');
    admin = await signUpFixture('admin-review');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
    const { cookie } = reader;
    const work = await request('/api/works', {
      cookie, method: 'POST', body: { title: 'A Story in Three Parts' },
    });
    const { id } = await work.json() as { id: string };
    const credit = await request(`/api/works/${id}/contributions`, {
      cookie, method: 'POST', body: { name, role: 'author' },
    });
    expect(credit.status).toBe(201);
    const { contributions } = await credit.json() as { contributions: { contributor: { id: string } }[] };
    path = `/contributors/${contributions[0].contributor.id}`;
    expect(await page(`/works/${id}`, reader)).toContain(`href="${path}"`);
  });

  afterAll(() => deleteFixtures([reader, admin]));

  async function page(url: string, actor: Fixture) {
    const response = await request(url, { cookie: actor.cookie });
    expect(response.status).toBe(200);
    return response.text();
  }

  function post(url: string, actor: Fixture, fields: Record<string, string>) {
    return request(url, { method: 'POST', cookie: actor.cookie, form: new URLSearchParams(fields) });
  }

  it('gates administration and provides links for Readers and administrators', async () => {
    for (const url of [queue, mine, path]) {
      expect((await request(url)).headers.get('location')).toBe('/login');
    }
    expect((await request(queue, { cookie: reader.cookie })).headers.get('location')).toBe('/');
    expect(await page('/works', reader)).toContain(`href="${mine}"`);
    expect(await page('/admin', admin)).toContain(`href="${queue}"`);
    expect((await request('/contributors/missing', { cookie: reader.cookie })).status).toBe(404);
  });

  it('shows provenance, keeps reports private until review and explains rejections', async () => {
    const original = await page(path, reader);
    expect(original).toContain(name);
    expect(original).toContain('data-field="gender">Unknown');
    const missingSource = await post(path, reader, { gender: 'non_binary', genderProvenance: '' });
    expect(await missingSource.text()).toContain('A known Gender requires a source');
    const correction = { gender: 'non_binary', genderProvenance: 'Signed contributor statement' };
    const report = await post(path, reader, correction);
    expect(report.status).toBe(303);
    const reportUrl = report.headers.get('location')!;
    expect(reportUrl).toMatch(/^\/catalog-proposals#/);
    const id = reportUrl.split('#')[1];
    expect(await page(path, reader)).toContain('data-field="gender">Unknown');
    expect(await page(mine, reader)).toContain('Pending');
    expect(await page(mine, admin)).not.toContain(correction.genderProvenance);

    const review = await page(queue, admin);
    expect(review).toContain(reader.name);
    expect(review).not.toContain(reader.email);
    expect(review).toContain(`href="${path}"`);
    expect(review).toContain(correction.genderProvenance);
    expect(review).toContain('Non-binary');
    const decision = { id, decision: 'reject', note: 'Please include a publication date.' };
    expect((await post(queue, reader, decision)).headers.get('location')).toBe('/');
    expect((await post(queue, admin, decision)).status).toBe(303);
    const rejected = await page(mine, reader);
    expect(rejected).toContain('Rejected');
    expect(rejected).toContain(decision.note);
    expect(await page(queue, admin)).not.toContain(correction.genderProvenance);

    const retry = await post(path, reader, { ...correction, genderProvenance: 'Signed statement, May 2020' });
    const retryId = retry.headers.get('location')!.split('#')[1];
    expect((await post(queue, admin, { id: retryId, decision: 'accept' })).status).toBe(303);
    expect(await page(mine, reader)).toContain('Accepted');
    const updated = await page(path, reader);
    expect(updated).toContain('data-field="gender">Non-binary');
    expect(updated).toContain('Signed statement, May 2020');
    expect((await post(path, admin, { gender: 'unknown', genderProvenance: '' })).status).toBe(303);
    expect(await page(path, reader)).toContain('data-field="gender">Unknown');
  });
});
