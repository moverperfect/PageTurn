import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withoutScripts, deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

describe('Estimated Finish on a Reading Attempt', () => {
  let reader: Fixture;
  beforeAll(async () => { reader = await signUpFixture('forecast'); });
  afterAll(() => deleteFixtures([reader]));

  async function send(path: string, body: object, method = 'POST') {
    const response = await request(path, { method, cookie: reader.cookie, body });
    expect(response.status, path).toBe(method === 'POST' ? 201 : 200);
    return await response.json() as { id: string; progressRevision: number };
  }

  async function setup(title: string, editionLength: number | null = 100) {
    const { id: workId } = await send('/api/works', { title });
    const { id: editionId } = await send('/api/editions', { workId, format: 'print', progressUnit: 'page', editionLength });
    const { id } = await send('/api/reading-attempts', { workId });
    const path = '/api/reading-attempts/' + id;
    const log = (days: number, startPosition?: number, endPosition?: number, edition = editionId) =>
      send(path + '/reading-sessions', { readingDate: ago(days), readingTimeSeconds: 600, startPosition, endPosition, editionId: edition });
    const page = async () => {
      const response = await request('/works/' + workId + '?attempt=' + id, { cookie: reader.cookie });
      expect(response.status).toBe(200);
      return withoutScripts(await response.text());
    };
    return { workId, path, log, page };
  }

  it('uses advancing dates in the last 30 days, includes days off and stops at 100%', async () => {
    const { log, page } = await setup('Changing pace');
    await log(30, 1, 5);
    await log(4, 6, 10);
    await log(4, 11, 20);
    await log(3, 1, 10);
    await log(2);
    expect(await page()).not.toContain('Estimated Finish');
    await log(1, 21, 40);
    // 20 points in four calendar days, including today without reading.
    expect(await page()).toContain('About 12 days remaining');
    await log(0, 41, 60);
    expect(await page()).toContain('About 4 days remaining');
    await log(0, 61, 100);
    expect(await page()).not.toContain('Estimated Finish');
  });

  it('compares formats by observed Work Progress and waits for confirmation', async () => {
    const { workId, path, log, page } = await setup('Switching');
    const audio = await send('/api/editions', { workId, format: 'audiobook', progressUnit: 'time_position', editionLength: 1000 });
    await log(29, 1, 20);
    await log(0, 200, 600, audio.id);
    expect(await page()).not.toContain('Estimated Finish');
    const current = await (await request(path, { cookie: reader.cookie })).json() as { progressRevision: number };
    const accepted = await send(path + '/work-progress', { action: 'accept', revision: current.progressRevision }, 'PATCH');
    const html = await page();
    expect(html).toContain('40 percentage points');
    expect(html).toContain('About 29 days remaining');
    await send(path + '/work-progress', { action: 'correct', workProgress: 50, revision: accepted.progressRevision }, 'PATCH');
    expect(await page()).not.toContain('Estimated Finish');
  });

  for (const status of ['finished', 'abandoned']) {
    it('omits the forecast after an Attempt is ' + status, async () => {
      const { log, page, path } = await setup(status);
      await log(2, 1, 10);
      await log(0, 11, 20);
      expect(await page()).toContain('Estimated Finish');
      await send(path, { status, endedOn: ago(0) }, 'PATCH');
      expect(await page()).not.toContain('Estimated Finish');
    });
  }

  it('uses the individual Work range but requires a known Edition Length to forecast', async () => {
    for (const editionLength of [undefined, 300]) {
      const { workId, log, page } = await setup('Middle volume ' + editionLength);
      const opening = await send('/api/works', { title: 'Opening volume' });
      const omnibus = await send('/api/editions', {
        format: 'print', progressUnit: 'page', editionLength,
        contents: [{ workId: opening.id, endPosition: 100 }, { workId, startPosition: 101, endPosition: 200 }],
      });
      await log(2, 101, 120, omnibus.id);
      await log(0, 121, 140, omnibus.id);
      const html = await page();
      expect(html).toContain('40% confirmed');
      if (editionLength) expect(html).toContain('About 6 days remaining');
      else expect(html).not.toMatch(/Reading Speed|Estimated Finish/);
    }
  });

  it('omits a forecast without Edition Length or when evidence is stale', async () => {
    for (const length of [null, 100]) {
      const { log, page } = await setup('Insufficient ' + length, length);
      await log(length ? 32 : 2, 1, 10);
      await log(length ? 31 : 1, 11, 20);
      expect(await page()).not.toContain('Estimated Finish');
    }
  });
});
