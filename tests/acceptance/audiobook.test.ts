import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Audiobook Time Positions and Reading Time', () => {
  let reader: Fixture;
  let other: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('audio');
    other = await signUpFixture('other-audio');
  });
  afterAll(() => deleteFixtures([reader, other]));

  const audio = { format: 'audiobook', progressUnit: 'time_position' };
  const effort = { readingDate: '2025-03-01', readingTimeSeconds: 300 };
  const unknown = { workProgress: null, suggestedProgress: null, progressReview: null };

  async function create(path: string, body: unknown) {
    const response = await request(path, { method: 'POST', cookie: reader.cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }

  async function read(path: string) {
    const response = await request(path, { cookie: reader.cookie });
    expect(response.status, path).toBe(200);
    return response.json();
  }

  async function setup(title: string, editionLength?: number) {
    const { id: workId } = await create('/api/works', { title });
    const { id: editionId } = await create('/api/editions', { ...audio, workId, editionLength });
    const { id } = await create('/api/reading-attempts', { workId });
    const attempt = '/api/reading-attempts/' + id;
    const sessions = attempt + '/reading-sessions';
    const log = (changes = {}) => create(sessions, { ...effort, editionId, ...changes });
    return { workId, editionId, attempt, sessions, log };
  }

  it('keeps five minutes of effort distinct from ten minutes of playback starting at zero', async () => {
    const { attempt, sessions, log } = await setup('Double speed', 1200);
    const saved = await log({ startPosition: 0, endPosition: 600 });
    expect(saved).toMatchObject({
      progressUnit: 'time_position', readingTimeSeconds: 300, startPosition: 0, endPosition: 600,
      contentStartPosition: 0, readingPosition: 600, pagesRead: null,
    });
    expect(await read(sessions)).toEqual([saved]);
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
    await log({ startPosition: 600, endPosition: 1200 });
    expect(await read(attempt)).toMatchObject({ workProgress: 100, status: 'currently_reading' });
  });

  it('remembers the end of front matter and counts only elapsed content seconds', async () => {
    const { attempt, log } = await setup('With an introduction', 1320);
    await log({ contentStartPosition: 120, startPosition: 0, endPosition: 120 });
    expect(await read(attempt)).toMatchObject({ workProgress: 0, progressReview: null });
    expect(await log({ startPosition: 120, endPosition: 720 }))
      .toMatchObject({ contentStartPosition: 120, readingPosition: 720, pagesRead: null });
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
    await log({ startPosition: 840, endPosition: 1020 }); // A gap of exactly 10% of the readable duration.
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: 'gap', suggestedProgress: 75 });
  });

  it.each([
    { title: 'Unknown Edition Length', length: undefined, positions: { startPosition: 0, endPosition: 3600 }, furthest: 3600 },
    { title: 'Unknown positions', length: 3600, positions: {}, furthest: null },
  ])('keeps effort without unsupported estimates for $title', async ({ title, length, positions, furthest }) => {
    const { attempt, log } = await setup(title, length);
    const saved = await log(positions);
    expect(saved).toMatchObject({ ...effort, ...positions, readingPosition: furthest, pagesRead: null });
    const result = await read(attempt);
    expect(result).toMatchObject({ ...unknown, status: 'currently_reading' });
    for (const record of [saved, result]) {
      for (const metric of ['percentComplete', 'completionSpeed', 'estimatedFinish', 'pagesPerHour']) {
        expect(record).not.toHaveProperty(metric);
      }
    }
  });

  it.each([true, false])('uses only a complete Work range in an unknown-length collection (complete = %s)', async complete => {
    const first = await create('/api/works', { title: 'Opening story' });
    const { id: workId } = await create('/api/works', { title: 'Second story' });
    const { id: editionId } = await create('/api/editions', {
      ...audio, contents: [
        { workId: first.id, startPosition: 0, endPosition: 600 },
        { workId, startPosition: 600, endPosition: complete ? 1800 : undefined },
      ],
    });
    const { id } = await create('/api/reading-attempts', { workId });
    const attempt = '/api/reading-attempts/' + id;
    const saved = await create(attempt + '/reading-sessions', { ...effort, editionId, startPosition: 600, endPosition: 900 });
    expect(saved).not.toHaveProperty('percentComplete');
    expect(await read(attempt)).toMatchObject({ ...unknown, workProgress: complete ? 25 : null });
  });

  it('reviews a switch from pages to audio while preserving separate native positions', async () => {
    const { workId, attempt, sessions, log } = await setup('Read and listen', 1200);
    const print = await create('/api/editions', { workId, format: 'print', progressUnit: 'page', editionLength: 100 });
    await log({ editionId: print.id, startPosition: 1, endPosition: 25 });
    await log({ startPosition: 300, endPosition: 600 });
    expect(await read(attempt)).toMatchObject({ workProgress: 25, suggestedProgress: 50, progressReview: 'switch' });
    const page = await (await request('/works/' + workId, { cookie: reader.cookie })).text();
    expect(page).toContain('different positions across Editions');
    expect(page).toContain('Suggested progress is 50%');
    expect(await read(sessions)).toEqual(expect.arrayContaining([
      expect.objectContaining({ progressUnit: 'page', pagesRead: 25, readingPosition: 25 }),
      expect.objectContaining({ progressUnit: 'time_position', pagesRead: null, readingPosition: 600 }),
    ]));
  });

  it('rejects invalid seconds and forged units before starting the Attempt', async () => {
    const { attempt, sessions, editionId } = await setup('Invalid seconds', 1200);
    for (const fields of [
      { startPosition: -1 }, { endPosition: 0.5 }, { endPosition: 1201 }, { contentStartPosition: -1 },
      { startPosition: 1, endPosition: 0 }, { progressUnit: 'page' }, { pagesRead: 1 },
    ]) {
      const body = { ...effort, editionId, ...fields };
      expect((await request(sessions, { method: 'POST', cookie: reader.cookie, body })).status, JSON.stringify(fields)).toBe(400);
    }
    expect(await read(sessions)).toEqual([]);
    expect(await read(attempt)).toMatchObject({ ...unknown, status: 'not_started' });
  });

  it('limits corrections to the Reader and recomputes elapsed progress after edits and deletion', async () => {
    const { attempt, sessions, editionId, log } = await setup('Listening history', 1200);
    await log({ startPosition: 0, endPosition: 300 });
    const latest = await log({ startPosition: 300, endPosition: 900 });
    const path = sessions + '/' + latest.id;
    const body = { ...effort, editionId, startPosition: 300, endPosition: 600 };
    expect((await request(sessions, { cookie: other.cookie })).status).toBe(404);
    expect((await request(path, { cookie: other.cookie, method: 'PUT', body })).status).toBe(404);
    expect((await request(path, { cookie: other.cookie, method: 'DELETE' })).status).toBe(404);
    const edit = await request(path, { cookie: reader.cookie, method: 'PUT', body });
    expect(edit.status).toBe(200);
    expect(await edit.json()).toMatchObject({ ...body, readingPosition: 600, pagesRead: null });
    expect(await read(attempt)).toMatchObject({ workProgress: 75, progressReview: 'correction', suggestedProgress: 50 });
    expect((await request(path, { cookie: reader.cookie, method: 'DELETE' })).status).toBe(204);
    expect(await read(sessions)).toMatchObject([{ readingPosition: 300, pagesRead: null }]);
    expect(await read(attempt)).toMatchObject({ workProgress: 75, progressReview: 'correction', suggestedProgress: 25 });
  });
});
