import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Reading Attempt outcomes', () => {
  let reader: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    reader = await signUpFixture('outcomes');
    other = await signUpFixture('other-outcomes');
  });
  afterAll(() => deleteFixtures([reader, other]));

  const api = '/api/reading-attempts';
  function send(path: string, method = 'GET', body?: unknown, actor = reader) {
    return request(path, { method, body, cookie: actor.cookie });
  }
  async function create(path: string, body: unknown) {
    const response = await send(path, 'POST', body);
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }
  async function setup(title: string) {
    const { id: workId } = await create('/api/works', { title });
    const { id: editionId } = await create('/api/editions', {
      workId, format: 'print', progressUnit: 'page', editionLength: 50,
    });
    const { id } = await create(api, { workId });
    const attempt = api + '/' + id;
    const sessions = attempt + '/reading-sessions';
    const log = { editionId, readingDate: '2025-02-10', readingTimeSeconds: 600, startPosition: 1, endPosition: 50 };
    const first = await create(sessions, log);
    return { id, workId, attempt, sessions, log, first };
  }

  it('keeps reaching the final page distinct from an explicit, private, irreversible decision', async () => {
    const { attempt, workId, first, log } = await setup('The final page');
    expect(await (await send(attempt)).json()).toMatchObject({ status: 'currently_reading' });
    const outcome = { status: 'finished', startedOn: log.readingDate, endedOn: log.readingDate, finishingSessionId: first.id };
    expect((await request(attempt, { method: 'PATCH', body: outcome })).status).toBe(401);
    expect((await send(attempt, 'PATCH', outcome, other)).status).toBe(404);
    const response = await send(attempt, 'PATCH', outcome);
    expect(response.status).toBe(200);
    const finished = await response.json();
    expect(finished).toMatchObject(outcome);
    expect((await send(attempt, 'PATCH', { status: 'abandoned', startedOn: log.readingDate, endedOn: log.readingDate })).status).toBe(409);
    const reread = await create(api, { workId });
    expect(reread).toMatchObject({ status: 'not_started' });
    const history = api + '/' + reread.id + '/reading-sessions';
    expect(await (await send(history)).json()).toEqual([]);
    expect(await create(history, { ...log, readingDate: '2025-03-01', endPosition: 4 }))
      .toMatchObject({ readingPosition: 4 });
    expect(await (await send(attempt)).json()).toEqual(finished);
  });

  it('allows only one concurrent decision and keeps the original outcome on return', async () => {
    const { attempt, workId, log } = await setup('One decision');
    const dates = { startedOn: log.readingDate, endedOn: log.readingDate };
    const responses = await Promise.all(['finished', 'abandoned'].map(status =>
      send(attempt, 'PATCH', { ...dates, status })));
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const saved = await responses.find(response => response.ok)!.json() as { id: string };
    expect((await create(api, { workId })).id).not.toBe(saved.id);
    expect(await (await send(attempt)).json()).toEqual(saved);
  });

  it('rejects another attempt’s Finishing Session and outcomes that exclude existing activity', async () => {
    const { attempt, log } = await setup('Original');
    const unrelated = await setup('Another');
    const dates = { startedOn: '2025-02-01', endedOn: log.readingDate };
    for (const changes of [
      { finishingSessionId: unrelated.first.id }, { finishingSessionId: 'missing' },
      { startedOn: '2025-02-11', endedOn: '2025-02-12' }, { endedOn: '2025-02-09' },
      { startedOn: '2025-02-30' }, { endedOn: '9999-01-01' }, { status: 'not_started' },
      { userId: 'another' }, { status: 'abandoned', finishingSessionId: unrelated.first.id },
    ]) {
      const response = await send(attempt, 'PATCH', { status: 'finished', ...dates, ...changes });
      expect(response.status, JSON.stringify(changes)).toBe(400);
    }
    expect(await (await send(attempt)).json()).toMatchObject({ status: 'currently_reading' });
  });

  it.each(['finished', 'abandoned'])('accepts corrections only inside the inclusive %s interval', async status => {
    const { attempt, workId, sessions, log, first } = await setup('Corrections ' + status);
    const dates = { startedOn: '2025-02-01', endedOn: '2025-02-12' };
    expect((await send(attempt, 'PATCH', { ...dates, status, finishingSessionId: first.id })).status).toBe(400);
    const response = await send(attempt, 'PATCH', { ...dates, status });
    expect(response.status).toBe(200);
    const outcome = await response.json() as { progressRevision: number };
    expect(outcome).toMatchObject({ ...dates, status, finishingSessionId: null });
    const next = await create(api, { workId });
    const { id: editionId } = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page' });
    const before = await (await send('/api/library-entries')).json();
    for (const readingDate of ['2025-01-31', '2025-02-13']) {
      expect((await send(sessions, 'POST', { ...log, editionId, readingDate })).status).toBe(409);
    }
    expect(await (await send('/api/library-entries')).json()).toEqual(before);
    for (const readingDate of [dates.startedOn, dates.endedOn]) {
      await create(sessions, { ...log, readingDate });
    }
    expect(await (await send(sessions)).json()).toHaveLength(3);
    expect(await (await send(attempt)).json()).toEqual({ ...outcome, progressRevision: outcome.progressRevision + 2 });
    expect(await (await send(api + '/' + next.id)).json()).toMatchObject({ status: 'not_started' });
    expect(await (await send(api + '/' + next.id + '/reading-sessions')).json()).toEqual([]);
  });

  it('defaults to the earliest Reading Date across Editions even if logged out of order', async () => {
    const { workId, attempt, sessions, log, first } = await setup('Out of order');
    const edition = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page' });
    await create(sessions, { ...log, editionId: edition.id, readingDate: '2024-12-15' });
    const outcome = { status: 'finished', endedOn: log.readingDate, finishingSessionId: first.id };
    expect((await send(attempt, 'PATCH', { ...outcome, startedOn: '2025-02-01' })).status).toBe(400);
    expect(await (await send(attempt, 'PATCH', outcome)).json()).toMatchObject({ ...outcome, startedOn: '2024-12-15' });
  });

  it.each(['finished', 'abandoned'])('records %s without inventing activity when both dates are explicit', async status => {
    const { id: workId } = await create('/api/works', { title: 'No activity ' + status });
    const { id } = await create(api, { workId });
    const outcome = { status, endedOn: '2025-02-12' };
    const path = api + '/' + id;
    expect((await send(path, 'PATCH', outcome)).status).toBe(400);
    const explicit = { ...outcome, startedOn: outcome.endedOn };
    expect(await (await send(path, 'PATCH', explicit)).json()).toMatchObject({ ...explicit, finishingSessionId: null });
    expect(await (await send(path + '/reading-sessions')).json()).toEqual([]);
  });

  it('never lets a racing later log land outside a terminal interval', async () => {
    const { attempt, sessions, log } = await setup('Concurrent logging');
    const [end, later] = await Promise.all([
      send(attempt, 'PATCH', { status: 'abandoned', endedOn: log.readingDate }),
      send(sessions, 'POST', { ...log, readingDate: '2025-02-11' }),
    ]);
    expect([end.status, later.status]).toEqual(end.ok ? [200, 409] : [400, 201]);
    expect(await (await send(sessions)).json()).toHaveLength(end.ok ? 1 : 2);
  });

  it('suggests finishing on the Work page and keeps history available alongside a reread', async () => {
    const { workId, id, first, log } = await setup('From the Work');
    const path = '/works/' + workId;
    const page = async (url: string, actor = reader) => (await request(url, { cookie: actor.cookie })).text();
    expect(await page(path)).toContain('Reached the last page');
    const response = await request(path, { cookie: reader.cookie, method: 'POST', form: new URLSearchParams({
      intent: 'end-attempt', attemptId: id, status: 'finished', endedOn: log.readingDate, finishingSessionId: first.id,
    }) });
    expect(response.status).toBe(303);
    const detail = path + '?attempt=' + id;
    expect(await page(path)).toContain(detail);
    expect(await page(path, other)).not.toContain(id);
    await create(api, { workId });
    const html = await page(detail);
    expect(html).toContain('Finishing Session');
    expect(html).toContain('Add a forgotten Reading Session');
    expect(await page('/reading-sessions/new')).toMatch(/From the Work<\/a>\s+· Finished/);
    expect(html).not.toContain('value="end-attempt"');
    expect(await page(detail, other)).not.toContain(log.readingDate);
    const correction = await request(detail, { cookie: reader.cookie, method: 'POST', form: new URLSearchParams({
      intent: 'manual-reading', attemptId: id, editionId: log.editionId, readingDate: log.readingDate, minutes: '10',
    }) });
    expect(correction.status).toBe(303);
    expect(await (await send(api + '/' + id + '/reading-sessions')).json()).toHaveLength(2);
  });

  it('never transfers stale form data from an ended attempt to its successor', async () => {
    const { id, attempt, workId, log } = await setup('Stale tab');
    expect((await send(attempt, 'PATCH', { status: 'abandoned', endedOn: log.readingDate })).status).toBe(200);
    const next = await create(api, { workId });
    for (const form of [
      new URLSearchParams({ intent: 'end-attempt', attemptId: id, status: 'finished', startedOn: '2024-11-01', endedOn: '2024-11-02' }),
      new URLSearchParams({ intent: 'manual-reading', attemptId: id, editionId: log.editionId, readingDate: '2024-11-01', minutes: '141' }),
    ]) {
      const response = await request('/works/' + workId, { cookie: reader.cookie, method: 'POST', form });
      const html = await response.text();
      expect(html).toContain('Reload this Work');
      expect(html).not.toContain('2024-11-01');
      expect(html).not.toContain('value="141"');
    }
    expect(await (await send(api + '/' + next.id)).json()).toMatchObject({ status: 'not_started' });
  });

  it('distinguishes possible Finishing Sessions by Edition and both page positions', async () => {
    const { workId, log, sessions } = await setup('Same date');
    const ebook = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page' });
    await create(sessions, { ...log, startPosition: 41 });
    await create(sessions, { ...log, startPosition: 41, editionId: ebook.id });
    const html = await (await request('/works/' + workId, { cookie: reader.cookie })).text();
    const choices = html.split('name="finishingSessionId"')[1].split('</select>')[0];
    expect(choices).toContain('1–50');
    expect(choices).toContain('41–50');
    expect(choices).toContain('Print');
    expect(choices).toContain('E-book');
  });

  it('preserves the finish date and outcome across historical edits and deletion', async () => {
    const { id, workId, attempt, sessions, first, log } = await setup('Finishing Session corrections');
    const outcome = { status: 'finished', startedOn: '2025-02-01', endedOn: log.readingDate };
    expect((await send(attempt, 'PATCH', { ...outcome, finishingSessionId: first.id })).status).toBe(200);
    const next = await create(api, { workId });
    const path = sessions + '/' + first.id;
    for (const readingDate of ['2025-01-31', '2025-02-09', '2025-02-11']) {
      expect((await send(path, 'PUT', { ...log, readingDate })).status).toBe(409);
    }
    expect((await send(path, 'PUT', { ...log, endPosition: 40 })).status).toBe(200);
    expect(await (await send(attempt)).json()).toMatchObject({
      ...outcome, finishingSessionId: first.id, workProgress: 100, progressReview: 'correction', suggestedProgress: 80,
    });
    expect(await (await send('/works/' + workId + '?attempt=' + id)).text()).toContain('Suggested progress is 80%');
    expect((await send(path, 'DELETE')).status).toBe(204);
    expect(await (await send(attempt)).json()).toMatchObject({
      ...outcome, finishingSessionId: null, workProgress: 100, progressReview: 'correction', suggestedProgress: null,
    });
    expect(await (await send(api + '/' + next.id)).json()).toMatchObject({ status: 'not_started', workProgress: null });
  });
});
