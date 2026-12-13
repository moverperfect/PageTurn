import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Reading Session corrections', () => {
  let reader: Fixture;
  let other: Fixture;
  const time = { readingDate: '2025-03-01', readingTimeSeconds: 600 };
  beforeAll(async () => {
    reader = await signUpFixture('session-corrections');
    other = await signUpFixture('private-corrections');
  });
  afterAll(() => deleteFixtures([reader, other]));

  async function read(path: string) {
    const response = await request(path, { cookie: reader.cookie });
    expect(response.status, path).toBe(200);
    return response.json();
  }
  async function post(path: string, body: object, status = 201) {
    const response = await request(path, { method: 'POST', cookie: reader.cookie, body });
    expect(response.status, path).toBe(status);
    return response.json() as Promise<{ id: string; version: number }>;
  }
  async function setup(title: string, audio = false) {
    const { id: workId } = await post('/api/works', { title });
    const { id: editionId } = await post('/api/editions', {
      workId, format: audio ? 'audiobook' : 'print', progressUnit: audio ? 'time_position' : 'page', editionLength: 100,
    });
    const { id: attemptId } = await post('/api/reading-attempts', { workId });
    const attempt = '/api/reading-attempts/' + attemptId;
    return { attempt, workId, attemptId, editionId, history: attempt + '/reading-sessions' };
  }

  it('edits from the Work, protects the detail page and requires confirmation to delete', async () => {
    const { history, editionId, workId, attemptId, attempt } = await setup('Corrections');
    const { id } = await post(history, { ...time, editionId, startPosition: 1, endPosition: 25 });
    const path = history + '/' + id;
    const edit = '/reading-sessions/' + id + '/edit?attemptId=' + attemptId;
    async function revisionOfPage() {
      const page = await request(edit, { cookie: reader.cookie });
      expect(page.status).toBe(200);
      const html = await page.text();
      const revision = html.match(/name="revision" value="([^"]+)"/)?.[1];
      if (!revision) throw new Error('Missing Reading Session revision');
      return revision;
    }
    let revision = await revisionOfPage();
    const form = (fields: Record<string, string>, actor = reader) => request(edit, {
      method: 'POST', cookie: actor.cookie, form: new URLSearchParams({ revision, ...fields }),
    });
    expect(await (await request('/works/' + workId, { cookie: reader.cookie })).text()).toContain(edit);
    for (const url of [path, edit]) expect((await request(url, { cookie: other.cookie })).status).toBe(404);
    expect((await form({ intent: 'delete', confirm: 'yes' }, other)).status).toBe(404);
    const changes = { intent: 'save', readingDate: '2025-03-02', readingTimeSeconds: '180', startPosition: '3', endPosition: '12' };
    expect((await form({ ...changes, endPosition: '101' })).status).toBe(400);
    expect((await form(changes)).status).toBe(303);
    const stale = await form({ ...changes, readingTimeSeconds: '500', endPosition: '1' });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('value="180"');
    expect((await form({ ...changes, endPosition: '44' })).status).toBe(409);
    expect((await form({ intent: 'delete', confirm: 'yes' })).status).toBe(409);
    revision = await revisionOfPage();
    expect(await read(path)).toMatchObject({ readingDate: '2025-03-02', readingTimeSeconds: 180, pagesRead: 10, readingPosition: 12 });
    expect(await read(attempt)).toMatchObject({ workProgress: 25, progressReview: 'correction', suggestedProgress: 12 });
    expect((await form({ intent: 'delete' })).status).toBe(400);
    expect((await form({ intent: 'delete', confirm: 'yes' })).status).toBe(303);
    expect(await read(history)).toEqual([]);
    expect(await read(attempt)).toMatchObject({ status: 'currently_reading', workProgress: 25 });
  });

  it('returns to Not Started only when the last activity disappears without prior progress', async () => {
    const { attempt, history, editionId } = await setup('Effort only');
    const first = await post(history, { ...time, editionId });
    const last = await post(history, { ...time, editionId });
    const remove = (id: string) => request(history + '/' + id, { method: 'DELETE', cookie: reader.cookie });
    expect((await remove(first.id)).status).toBe(204);
    expect(await read(attempt)).toMatchObject({ status: 'currently_reading' });
    expect((await remove(last.id)).status).toBe(204);
    expect(await read(attempt)).toMatchObject({ status: 'not_started', progressReview: null, workProgress: null });
  });

  it('keeps a Finished outcome when deleting the only Finishing Session', async () => {
    const { attempt, history, editionId } = await setup('Terminal history');
    const { id } = await post(history, { ...time, editionId });
    const body = { status: 'finished', endedOn: time.readingDate, finishingSessionId: id };
    expect((await request(attempt, { method: 'PATCH', cookie: reader.cookie, body })).status).toBe(200);
    expect((await request(history + '/' + id, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await read(attempt)).toMatchObject({ status: 'finished', finishingSessionId: null, endedOn: time.readingDate });
  });

  it('corrects live audio positions while preserving the exact timer and all pauses', async () => {
    const { attemptId, editionId, history, attempt } = await setup('Live audio corrections', true);
    const timer = '/api/live-reading-session';
    const { id, version } = await post(timer, { action: 'start', attemptId, editionId, timeZone: 'UTC' });
    await delay(1050);
    const paused = await post(timer, { action: 'pause', id, version }, 200);
    await post(timer, { action: 'complete', id, version: paused.version }, 200);
    const [saved] = await read(history) as { id: string; readingDate: string; readingTimeSeconds: number; liveTiming: { pauses: object[] } }[];
    const path = history + '/' + saved.id;
    const fields = { editionId, readingDate: saved.readingDate, readingTimeSeconds: saved.readingTimeSeconds,
      startPosition: 0, endPosition: 50 };
    const correct = (body: object) => request(path, { method: 'PUT', cookie: reader.cookie, body });
    expect(saved.liveTiming.pauses).toHaveLength(1);
    expect((await correct({ ...fields, readingTimeSeconds: fields.readingTimeSeconds + 1 })).status).toBe(409);
    expect((await correct({ ...fields, readingDate: '2020-01-01' })).status).toBe(409);
    expect((await correct({ ...fields, liveTiming: null })).status).toBe(400);
    const response = await correct(fields);
    expect(response.status).toBe(200);
    const updated = await response.json();
    expect(updated).toMatchObject({ ...fields, pagesRead: null, readingPosition: 50, liveTiming: saved.liveTiming });
    expect(await read(path)).toEqual(updated);
    expect(await read(attempt)).toMatchObject({ progressReview: 'correction', suggestedProgress: 50, workProgress: null });
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await read(attempt)).toMatchObject({ status: 'not_started', progressReview: null });
  });
});
