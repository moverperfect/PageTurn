import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('private Library and completion measures', () => {
  let reader: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    reader = await signUpFixture('measures');
    other = await signUpFixture('measures-other');
  });
  afterAll(() => deleteFixtures([reader, other]));

  async function create(path: string, body: object) {
    const result = await request(path, { method: 'POST', cookie: reader.cookie, body });
    expect(result.status, path).toBe(201);
    return await result.json() as { id: string };
  }

  async function patch(path: string, body: object) {
    const result = await request(path, { method: 'PATCH', cookie: reader.cookie, body });
    expect(result.status, path).toBe(200);
  }

  async function measures(who = reader) {
    const result = await request('/stats', { cookie: who.cookie });
    expect(result.status).toBe(200);
    const rows = (await result.text()).matchAll(/<dt[^>]*>\s*([^<]+)<\/dt>\s*<dd[^>]*>\s*(\d+)\s*<\/dd>/g);
    return Object.fromEntries(Array.from(rows, ([, label, count]) => [label.trim(), Number(count)]));
  }

  it('counts each Work once across Editions and each active copy or entitlement separately', async () => {
    const contents = [];
    for (const title of ['River', 'Mountain', 'Horizon']) {
      contents.push({ workId: (await create('/api/works', { title })).id });
    }
    const print = { format: 'print', progressUnit: 'page' };
    const omnibus = await create('/api/editions', { ...print, displayedTitle: 'Landscapes', contents });
    const single = await create('/api/editions', { ...print, workId: contents[0].workId });
    const entry = await create('/api/library-entries', { editionId: omnibus.id });
    await create('/api/library-entries', { editionId: single.id });

    const hold = (type: string) => create('/api/library-entries/' + entry.id + '/holding-periods', {
      type, startedOn: '2024-01-01',
    });
    const sold = await hold('owned');
    for (const type of ['owned', 'owned', 'borrowed', 'subscription_access']) await hold(type);
    expect(await measures()).toMatchObject({ 'Active Holdings': 5 });
    await patch('/api/holding-periods/' + sold.id, { endedOn: '2024-05-01', endReason: 'sold' });
    expect(await measures()).toMatchObject({ 'Works in Library': 3, 'Editions in Library': 2, 'Active Holdings': 4 });
    const detail = await request('/library/' + entry.id, { cookie: reader.cookie });
    expect(await detail.text()).toContain('2024-01-01 – 2024-05-01');
    expect(await measures(other)).toMatchObject({ 'Works in Library': 0, 'Editions in Library': 0, 'Active Holdings': 0 });
  });

  it('counts rereads as Finished Attempts and excludes Abandoned Reading Attempts from both measures', async () => {
    const work = await create('/api/works', { title: 'Revisited' });
    const abandoned = await create('/api/works', { title: 'Left behind' });
    async function outcome(workId: string, status: string, date: string) {
      const attempt = await create('/api/reading-attempts', { workId });
      await patch('/api/reading-attempts/' + attempt.id, { status, startedOn: date, endedOn: date });
    }
    await outcome(work.id, 'finished', '2024-01-01');
    await outcome(work.id, 'finished', '2024-02-01');
    await outcome(abandoned.id, 'abandoned', '2024-03-01');
    expect(await measures()).toMatchObject({ 'Finished Attempts': 2, 'Unique Works Finished': 1 });
    expect(await measures(other)).toMatchObject({ 'Finished Attempts': 0, 'Unique Works Finished': 0 });
  });
});
