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
});
