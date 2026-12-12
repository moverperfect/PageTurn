import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Work and Edition corrections', () => {
  let owner: Fixture;
  let reader: Fixture;
  let workPath: string;
  let editionPath: string;
  const title = `Morning walk ${crypto.randomUUID()}`;

  beforeAll(async () => {
    owner = await signUpFixture('corrections-owner');
    reader = await signUpFixture('corrections-reader');
    const cookie = owner.cookie;
    const work = await request('/api/works', { method: 'POST', cookie, body: { title } });
    const { id: workId } = await work.json() as { id: string };
    workPath = `/works/${workId}`;
    const edition = await request('/api/editions', {
      method: 'POST', cookie, body: { workId, format: 'ebook', progressUnit: 'page', language: 'French' },
    });
    const { id } = await edition.json() as { id: string };
    editionPath = `/editions/${id}`;
  });

  afterAll(() => deleteFixtures([owner, reader]));

  it('edits sparse catalog facts without clearing omitted fields or changing progress units', async () => {
    const cookie = owner.cookie;
    const patch = (path: string, body: unknown) => request(`/api${path}`, { method: 'PATCH', cookie, body });
    expect((await patch(workPath, { firstPublicationDate: '2040-13' })).status).toBe(400);
    expect((await patch(editionPath, { format: 'audiobook', progressUnit: 'time_position' })).status).toBe(400);
    for (const path of [workPath, editionPath]) {
      expect((await request(`/api${path}`, { method: 'PATCH', body: {} })).status).toBe(401);
      expect((await patch(path, {})).status).toBe(400);
    }
    const work = await patch(workPath, { firstPublicationDate: '1983' });
    expect(work.status).toBe(200);
    expect(await work.json()).toMatchObject({ title, firstPublicationDate: '1983' });
    const edition = await patch(editionPath, { editionLength: 320 });
    expect(edition.status).toBe(200);
    expect(await edition.json()).toMatchObject({ editionLength: 320, language: 'French', format: 'ebook' });
  });

  it('keeps unrelated fields out of corrections when a detail page was opened before another edit', async () => {
    const cookie = owner.cookie;
    const updated = await request(`/api${editionPath}`, { cookie, method: 'PATCH', body: { language: 'English' } });
    expect(updated.status).toBe(200);
    const form = new URLSearchParams({
      intent: 'edit', language: 'French', 'original-language': 'French',
      publisher: 'Evening Press', 'original-publisher': '',
    });
    const response = await request(editionPath, { cookie, method: 'POST', form });
    expect(response.status).toBe(303);
    const after = await request(`/api${editionPath}`, { cookie });
    expect(await after.json()).toMatchObject({ language: 'English', publisher: 'Evening Press' });
  });

  it('queues changes from another Reader on both detail pages and via PATCH', async () => {
    const cookie = reader.cookie;
    for (const [path, field] of [[workPath, 'title'], [editionPath, 'publisher']]) {
      const page = await request(path, { cookie });
      expect(await page.text()).toContain(`name="${field}"`);
      const form = new URLSearchParams({ intent: 'edit', [field]: 'Suggested correction' });
      const submitted = await request(path, { cookie, method: 'POST', form });
      expect(submitted.status).toBe(303);
      expect(submitted.headers.get('location')).toMatch(/^\/catalog-proposals#.+/);
      const patched = await request(`/api${path}`, {
        method: 'PATCH', cookie, body: { [field]: 'Suggested correction via API' },
      });
      expect(patched.status).toBe(202);
      expect(await patched.json()).toMatchObject({ status: 'pending' });
      const current = await request(`/api${path}`, { cookie });
      expect(await current.text()).not.toContain('Suggested correction');
    }
  });

  it('routes existing Subject, Contribution and Abridged forms through the same review', async () => {
    const cookie = reader.cookie;
    const workId = workPath.slice('/works/'.length);
    const credit = { intent: 'contribution', name: 'New Contributor', role: 'author' };
    const forms: [string, Record<string, string>][] = [
      [workPath, { intent: 'subject', name: 'New Subject' }],
      [workPath, credit],
      [editionPath, credit],
      [editionPath, { intent: 'abridged', workId, abridged: 'true' }],
    ];
    for (const [path, fields] of forms) {
      const response = await request(path, { method: 'POST', cookie, form: new URLSearchParams(fields) });
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toMatch(/^\/catalog-proposals#.+/);
    }
    const work = await request(`/api${workPath}`, { cookie });
    expect(await work.json()).toMatchObject({ subjects: [], contributions: [] });
    const edition = await request(`/api${editionPath}`, { cookie });
    expect(await edition.json()).toMatchObject({ contributions: [], contents: [{ workId, abridged: false }] });
  });
});
