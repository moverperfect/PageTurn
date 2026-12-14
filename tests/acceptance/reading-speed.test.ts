import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Reading Speed within a Reading Attempt', () => {
  let reader: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    reader = await signUpFixture('speed');
    other = await signUpFixture('other-speed');
  });
  afterAll(() => deleteFixtures([reader, other]));

  async function create(path: string, body: object) {
    const result = await request(path, { method: 'POST', cookie: reader.cookie, body });
    expect(result.status, path).toBe(201);
    return await result.json() as { id: string };
  }

  async function setup(title: string) {
    const { id: workId } = await create('/api/works', { title });
    const { id } = await create('/api/reading-attempts', { workId });
    const edition = (format: string, editionLength?: number) => create('/api/editions', {
      workId, format, editionLength, progressUnit: format === 'audiobook' ? 'time_position' : 'page',
    });
    const log = (editionId: string, readingTimeSeconds: number, positions = {}) =>
      create('/api/reading-attempts/' + id + '/reading-sessions', {
        editionId, readingDate: '2025-01-03', readingTimeSeconds, ...positions,
      });
    async function page(who = reader) {
      const result = await request('/works/' + workId, { cookie: who.cookie });
      expect(result.status).toBe(200);
      return (await result.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    }
    return { edition, log, page };
  }

  it('matches effort with its own time per Edition and includes time-only Sessions in the total', async () => {
    const { edition, log, page } = await setup('Several ways to read');
    const print = await edition('print', 100);
    const ebook = await edition('ebook', 200);
    const audio = await edition('audiobook', 7200);

    // Twelve readable pages plus eight reread pages in one measured hour.
    await log(print.id, 900, { contentStartPosition: 11, startPosition: 1, endPosition: 22 });
    await log(print.id, 2700, { startPosition: 11, endPosition: 18 });
    await log(print.id, 600);
    await log(ebook.id, 1800, { startPosition: 1, endPosition: 30 });
    await log(audio.id, 1800, { contentStartPosition: 120, startPosition: 0, endPosition: 3720 });

    const text = await page();
    expect(text).toMatch(/Total Reading Time\s*:?\s*02:10:00/);
    expect(text).toMatch(/\b20 pages\/hour/);
    expect(text).toMatch(/\b60 pages\/hour/);
    expect(text).toMatch(/\b7200 media seconds\/hour/);
    expect(await page(other)).not.toMatch(/Total Reading Time|pages\/hour|media seconds\/hour/);
  });

  it('does not round a positive rate down to zero', async () => {
    const { edition, log, page } = await setup('A slow page');
    await log((await edition('print', 10)).id, 80000, { startPosition: 1, endPosition: 1 });
    expect(await page()).toContain('less than 0.1 pages/hour');
  });

  it('keeps Reading Time without a speed for unknown length or incomplete positions', async () => {
    const { edition, log, page } = await setup('No measured rate');
    await log((await edition('print')).id, 600, { startPosition: 1, endPosition: 20 });
    await log((await edition('audiobook', 1800)).id, 300, { endPosition: 900 });
    const text = await page();
    expect(text).toMatch(/Total Reading Time\s*:?\s*00:15:00/);
    expect(text).not.toMatch(/pages\/hour|media seconds\/hour|NaN|Infinity/);
  });
});
