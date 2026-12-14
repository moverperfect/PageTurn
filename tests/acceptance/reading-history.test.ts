import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('private reading history after the reading cutover', () => {
  let reader: Fixture;
  let other: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('history');
    other = await signUpFixture('history-other');
  });
  afterAll(() => deleteFixtures([reader, other]));

  async function page(path: string, who = reader) {
    const result = await request(path, { cookie: who.cookie });
    expect(result.status, path).toBe(200);
    return result.text();
  }

  async function create(path: string, body: object) {
    const result = await request(path, { cookie: reader.cookie, method: 'POST', body });
    expect(result.status, path).toBe(201);
    return await result.json() as { id: string };
  }

  it('links the Reader’s manual log, history and correction pages to the same Reading Attempt', async () => {
    const title = 'A journey between Editions';
    const { id: workId } = await create('/api/works', { title });
    const { id: editionId } = await create('/api/editions', {
      workId, format: 'print', progressUnit: 'page', editionLength: 100,
    });
    const { id } = await create('/api/reading-attempts', { workId });
    const chooser = await page('/reading-sessions/new');
    expect(chooser).toContain(title);
    expect(chooser).toContain('/works/' + workId + '?attempt=' + id + '#manual-reading');
    const saved = await create('/api/reading-attempts/' + id + '/reading-sessions', {
      editionId, readingDate: '2023-03-31', readingTimeSeconds: 125, startPosition: 1, endPosition: 10,
    });
    const history = await page('/reading-sessions');
    expect(history).toContain(title);
    expect(history).toContain('00:02:05');
    expect(history).toContain('2023-03-31');
    expect(history).toContain('Pages 1–10');
    expect(history).toContain('/reading-sessions/' + saved.id + '/edit?attemptId=' + id);
    expect(history).toContain('/editions/' + editionId);
    for (const path of ['/reading-sessions', '/reading-sessions/new', '/stats']) {
      expect(await page(path, other)).not.toContain(title);
      expect(await page(path)).toContain(title);
    }
    expect(await page('/stats')).toContain('00:02:05');
  });

  it('shows one Currently Reading Work with the Editions used or held', async () => {
    const { id: workId } = await create('/api/works', { title: 'The crossing' });
    const { id: print } = await create('/api/editions', { workId, format: 'print', progressUnit: 'page' });
    const { id: audio } = await create('/api/editions', { workId, format: 'audiobook', progressUnit: 'time_position' });
    const { id: held } = await create('/api/editions', { workId, format: 'print', progressUnit: 'page' });
    const entry = await create('/api/library-entries', { editionId: held });
    const holdings = '/api/library-entries/' + entry.id + '/holding-periods';
    await create(holdings, { type: 'owned', startedOn: '2024-01-01' });
    await create(holdings, { type: 'owned', startedOn: '2024-01-01' });
    const { id: attempt } = await create('/api/reading-attempts', { workId });
    const history = '/api/reading-attempts/' + attempt + '/reading-sessions';
    const log = (editionId: string) => create(history, { editionId, readingDate: '2025-01-01', readingTimeSeconds: 60 });
    await log(print);
    await log(print);
    const listening = await log(audio);
    const home = await page('/');
    // Both print Editions have the same metadata. Their links need distinct labels.
    const labels = [...home.matchAll(/href="\/editions\/[^"]+"[^>]*>\s*(\d+\. Print)\s*<\/a>/g)];
    expect(new Set(labels.map(match => match[1])).size).toBe(2);
    const privateHome = await page('/', other);
    for (const link of ['/works/' + workId, '/editions/' + print, '/editions/' + audio, '/editions/' + held]) {
      expect(home.split(link)).toHaveLength(2);
      expect(privateHome).not.toContain(link);
    }
    expect((await request(history + '/' + listening.id, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    const after = await page('/');
    expect(after).not.toContain('/editions/' + audio);
    expect(after).toContain('/editions/' + print);
  });
});
