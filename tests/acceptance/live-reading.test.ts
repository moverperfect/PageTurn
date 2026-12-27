import type { LiveCapture, LiveTiming } from '../../src/lib/schema';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

const live = '/api/live-reading-session';
const attempts = '/api/reading-attempts/';
const revision = ({ id, version }: { id: string; version: number }) => ({ id, version });

describe('Live Reading Sessions', () => {
  let reader: Fixture;
  let other: Fixture;

  // Each case needs empty Libraries and no capture, including after a failed race.
  beforeEach(async () => {
    reader = await signUpFixture('live');
    other = await signUpFixture('other-live');
  });
  afterEach(() => deleteFixtures([reader, other]));

  async function read(path = live, actor = reader) {
    const response = await request(path, { cookie: actor.cookie });
    expect(response.status, path).toBe(200);
    return response.json();
  }
  async function create(path: string, body: unknown, actor = reader) {
    const response = await request(path, { method: 'POST', cookie: actor.cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }
  async function setup(title: string, actor = reader) {
    const { id: workId } = await create('/api/works', { title }, actor);
    const { id: editionId } = await create('/api/editions', { workId, format: 'print', progressUnit: 'page' }, actor);
    const { id: attemptId } = await create('/api/reading-attempts', { workId }, actor);
    return { workId, target: { attemptId, editionId, timeZone: 'UTC' }, history: attempts + attemptId + '/reading-sessions' };
  }
  const post = (body: unknown, actor = reader) => request(live, { method: 'POST', cookie: actor.cookie, body });
  function act(action: 'complete' | 'cancel', fields: object, actor?: Fixture): Promise<null>;
  function act(action: 'start' | 'pause' | 'resume' | 'switch', fields: object, actor?: Fixture): Promise<LiveCapture>;
  async function act(action: string, fields: object, actor = reader) {
    const response = await post({ action, ...fields }, actor);
    expect(response.status, action).toBe(action === 'start' ? 201 : 200);
    return response.json();
  }

  it('requires a private Attempt and matching Edition and rejects client-supplied timing', async () => {
    const { target, history } = await setup('Clock validation');
    const unrelated = await setup('Another Work');
    const start = { action: 'start', ...target };
    expect((await request(live)).status).toBe(401);
    expect((await request(live, { method: 'POST', body: start })).status).toBe(401);
    expect((await post(start, other)).status).toBe(404);
    for (const changes of [{ attemptId: 'missing' }, { editionId: 'missing' },
      { editionId: unrelated.target.editionId }]) {
      expect((await post({ ...start, ...changes })).status).toBe(404);
    }
    for (const body of [{}, { ...start, timeZone: 'Unknown/Zone' }, { ...start, startedAt: 0 },
      { action: 'pause' }, { action: 'cancel', id: 'missing', version: 1.5 }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(await read()).toBeNull();
    expect(await read(undefined, other)).toBeNull();
    await create(history, { editionId: target.editionId, readingDate: '2025-01-01', readingTimeSeconds: 10 });
    expect(await read(history)).toMatchObject([{ liveTiming: null }]);
  });

  it('records only active Reading Time for live audio and leaves media positions unknown', async () => {
    const { workId, target, history } = await setup('Timed listening');
    const { id: editionId } = await create('/api/editions', {
      workId, format: 'audiobook', progressUnit: 'time_position', editionLength: 3600,
    });
    const start = { ...target, editionId };
    const timer = await request('/reading-sessions/live', { cookie: reader.cookie });
    const html = await timer.text();
    expect(html).toContain('id="live-start-position"');
    expect(html).toContain('id="live-end-position"');
    expect(html).not.toContain('id="bookId"');
    for (const fields of [{ startPosition: 0 }, { endPosition: 10 }, { contentStartPosition: 1 }]) {
      expect((await post({ action: 'start', ...start, ...fields })).status).toBe(400);
    }
    const running = await act('start', start);
    expect(running.segments).toMatchObject([{ editionId, contentStartPosition: 0 }]);
    expect(await read(live, other)).toBeNull();
    await delay(1050);
    expect((await post({ action: 'complete', ...revision(running), endPosition: 3601 })).status).toBe(400);
    await act('complete', revision(running));
    const saved = await read(history) as { readingTimeSeconds: number }[];
    expect(saved).toMatchObject([{
      editionId, progressUnit: 'time_position', contentStartPosition: 0, startPosition: null,
      endPosition: null, readingPosition: null, pagesRead: null, liveTiming: { startedAt: running.segments[0].startedAt },
    }]);
    expect(saved[0].readingTimeSeconds).toBeGreaterThan(0);
    expect(await read(attempts + target.attemptId)).toMatchObject({ workProgress: null, suggestedProgress: null });
  });

  it('saves positions for each segment atomically and advances in capture order across repeated Works', async () => {
    const first = await setup('Print chapters');
    const second = await setup('Audio chapters');
    const print = await create('/api/editions', {
      workId: first.workId, format: 'print', progressUnit: 'page', editionLength: 100,
    });
    const audio = await create('/api/editions', {
      workId: second.workId, format: 'audiobook', progressUnit: 'time_position', editionLength: 3600,
    });
    const pages = { ...first.target, editionId: print.id };
    const listening = { ...second.target, editionId: audio.id };
    const running = await act('start', pages);
    await delay(1050);
    for (const range of [{ startPosition: 0 }, { endPosition: 101 }, { startPosition: 4, endPosition: 3 },
      { startPosition: 2.5 }, { endPosition: -1 }]) {
      expect((await post({ action: 'switch', ...revision(running), ...listening, ...range })).status).toBe(400);
    }
    expect(await read()).toEqual(running);
    const switched = await act('switch', { ...revision(running), ...listening, startPosition: 1, endPosition: 20 });
    expect(switched.segments[0]).toMatchObject({ startPosition: 1, endPosition: 20 });
    await delay(1050);
    const back = await act('switch', { ...revision(switched), ...pages, startPosition: 0, endPosition: 900 });
    expect(await read(first.history)).toEqual([]);
    expect(await read(second.history)).toEqual([]);
    await delay(1050);
    await act('complete', { ...revision(back), startPosition: 31, endPosition: 50 });
    expect(await read(first.history)).toEqual(expect.arrayContaining([
      expect.objectContaining({ editionId: print.id, startPosition: 1, endPosition: 20, pagesRead: 20 }),
      expect.objectContaining({ editionId: print.id, startPosition: 31, endPosition: 50, pagesRead: 20 }),
    ]));
    expect(await read(attempts + pages.attemptId)).toMatchObject({ workProgress: 20, progressReview: 'gap', suggestedProgress: 50 });
    expect(await read(second.history)).toMatchObject([{ editionId: audio.id, startPosition: 0, endPosition: 900, pagesRead: null }]);
    expect(await read(attempts + listening.attemptId)).toMatchObject({ workProgress: 25 });
  });

  it('checks omnibus bounds on live positions and asks before switching Editions', async () => {
    const first = await setup('Opening');
    const next = await setup('Middle');
    const { id: editionId } = await create('/api/editions', {
      format: 'print', progressUnit: 'page', editionLength: 150,
      contents: [{ workId: first.workId, endPosition: 50 }, { workId: next.workId, startPosition: 51, endPosition: 100 }],
    });
    await create(next.history, { editionId: next.target.editionId, readingDate: '2025-01-01', readingTimeSeconds: 10 });
    const running = await act('start', { ...next.target, editionId });
    await delay(1050);
    for (const range of [{ startPosition: 50 }, { endPosition: 101 }]) {
      expect((await post({ action: 'complete', ...revision(running), ...range })).status).toBe(400);
    }
    await act('complete', { ...revision(running), startPosition: 51, endPosition: 60 });
    expect(await read(attempts + next.target.attemptId)).toMatchObject({
      progressReview: 'switch', workProgress: null, suggestedProgress: 20,
    });
  });

  it('allows one capture per Reader across Works and protects replacement captures from stale tabs', async () => {
    const first = await setup('Race one');
    const second = await setup('Race two');
    const theirs = await setup('Separate Reader', other);
    const race = await Promise.all([first, second].map(({ target }) => post({ action: 'start', ...target })));
    expect(race.map(r => r.status).sort()).toEqual([201, 409]);
    const winner = await race.find(r => r.status === 201)!.json() as LiveCapture;
    expect(await read()).toEqual(winner);
    expect(await read(live, other)).toBeNull();
    const independent = await act('start', theirs.target, other);
    expect((await post({ action: 'cancel', ...revision(winner) }, other)).status).toBe(409);
    expect(await read(live, other)).toEqual(independent);
    expect(await read()).toEqual(winner);
    expect(await act('cancel', revision(winner))).toBeNull();
    const replacement = await act('start', first.target);
    expect((await post({ action: 'pause', ...revision(winner) })).status).toBe(409);
    expect(await read()).toEqual(replacement);
    expect(await act('cancel', revision(replacement))).toBeNull();
    expect(await read()).toBeNull();
    expect(await read(first.history)).toEqual([]);
    expect(await read(second.history)).toEqual([]);
    expect(await read(live, other)).toEqual(independent);
  });

  it('excludes pauses, preserves local start date and saves once when completion races while paused', async () => {
    const { target, history } = await setup('A pause between chapters');
    // Pick a zone on a different calendar day from UTC.
    const timeZone = new Date().getUTCHours() < 10 ? 'Pacific/Honolulu' : 'Pacific/Kiritimati';
    const before = Date.now();
    const running = await act('start', { ...target, timeZone });
    const { startedAt } = running.segments[0];
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
    const readingDate = new Intl.DateTimeFormat('sv-SE', { timeZone }).format(startedAt);
    const fields = { attemptId: target.attemptId, editionId: target.editionId, readingDate };
    expect(running).toMatchObject({
      id: expect.any(String), version: expect.any(Number), pausedAt: null,
      segments: [{ ...fields, startedAt, endedAt: null, pauses: [] }],
    });
    const paused = await act('pause', revision(running));
    expect(paused.pausedAt).toBeGreaterThanOrEqual(startedAt);
    expect(await read()).toEqual(paused);
    expect((await post({ action: 'cancel', ...revision(running) })).status).toBe(409);
    expect((await post({ action: 'pause', ...revision(paused) })).status).toBe(409);
    await delay(1050);
    if (paused.pausedAt! - startedAt < 1000) {
      expect((await post({ action: 'complete', ...revision(paused) })).status).toBe(409);
    }
    const resumed = await act('resume', revision(paused));
    expect(resumed.pausedAt).toBeNull();
    const [pause] = resumed.segments[0].pauses;
    expect(pause.startedAt).toBe(paused.pausedAt);
    expect(pause.endedAt - pause.startedAt).toBeGreaterThanOrEqual(1000);
    expect((await post({ action: 'resume', ...revision(resumed) })).status).toBe(409);
    await delay(1050);
    const stopped = await act('pause', revision(resumed));
    expect(await read(history)).toEqual([]);
    const complete = { action: 'complete', ...revision(stopped) };
    const race = await Promise.all([post(complete), post(complete)]);
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await race.find(r => r.status === 200)!.json()).toBeNull();
    expect((await post(complete)).status).toBe(409);
    expect(await read()).toBeNull();
    const sessions = await read(history) as { liveTiming: LiveTiming }[];
    const { endedAt } = sessions[0].liveTiming;
    expect(endedAt).toBeGreaterThanOrEqual(stopped.pausedAt!);
    const active = paused.pausedAt! - startedAt + (stopped.pausedAt! - pause.endedAt);
    expect(sessions).toMatchObject([{
      ...fields, readingTimeSeconds: Math.floor(active / 1000),
      liveTiming: { startedAt, endedAt, pauses: [pause, { startedAt: stopped.pausedAt, endedAt }] },
    }]);
    expect(await read(attempts + target.attemptId)).toMatchObject({ status: 'currently_reading' });
    expect((await request(history, { cookie: other.cookie })).status).toBe(404);
  });

  it('allocates adjacent intervals to separate Works and discards all intervals on cancellation', async () => {
    const first = await setup('Morning reading');
    const second = await setup('Afternoon reading');
    const discarded = await setup('Discard first', other);
    const discardedNext = await setup('Discard second', other);
    const theirs = await act('start', discarded.target, other);
    const running = await act('start', first.target);
    const change = { action: 'switch', ...revision(running), ...second.target };
    await delay(1050);
    expect((await post({ ...change, ...first.target })).status).toBe(409);
    const paused = await act('pause', revision(running));
    expect((await post({ ...change, ...revision(paused) })).status).toBe(409);
    const resumed = await act('resume', revision(paused));
    const switched = await act('switch', { ...revision(resumed), ...second.target });
    const [a, b] = switched.segments;
    expect(a).toEqual({ ...resumed.segments[0], endedAt: b.startedAt });
    expect(b).toMatchObject({ attemptId: second.target.attemptId, editionId: second.target.editionId, endedAt: null, pauses: [] });
    expect(await read()).toEqual(switched);
    expect(await read(first.history)).toEqual([]);
    expect(await read(second.history)).toEqual([]);
    expect(await read('/api/library-entries')).toEqual([]);
    const cancelled = await act('switch', { ...revision(theirs), ...discardedNext.target }, other);
    expect(await act('cancel', revision(cancelled), other)).toBeNull();
    expect(await read(discarded.history, other)).toEqual([]);
    expect(await read(discardedNext.history, other)).toEqual([]);
    await delay(1050);
    expect(await act('complete', revision(switched))).toBeNull();
    expect(await read()).toBeNull();
    expect(await read('/api/library-entries')).toMatchObject([{ holdingPeriods: [] }, { holdingPeriods: [] }]);
    expect(await read('/api/library-entries', other)).toEqual([]);
    const [pause] = a.pauses;
    expect(await read(first.history)).toMatchObject([{
      liveTiming: { startedAt: a.startedAt, endedAt: b.startedAt, pauses: [pause] },
      readingTimeSeconds: Math.floor((b.startedAt - a.startedAt - (pause.endedAt - pause.startedAt)) / 1000),
    }]);
    const sessions = await read(second.history) as { liveTiming: LiveTiming }[];
    const { endedAt } = sessions[0].liveTiming;
    expect(sessions).toMatchObject([{
      liveTiming: { startedAt: b.startedAt, endedAt, pauses: [] },
      readingTimeSeconds: Math.floor((endedAt - b.startedAt) / 1000),
    }]);
  });

  it('offers only the Reader’s eligible attempts and explains saved timing in Work history', async () => {
    const { workId, target } = await setup('Visible live choice');
    const path = '/reading-sessions/live?attemptId=' + target.attemptId;
    const page = async (url: string, actor = reader) => (await request(url, { cookie: actor.cookie })).text();
    expect(await page('/works/' + workId)).toContain(path);
    const form = await page(path);
    expect(form).toContain('id="live-switch"');
    expect(form).toContain('data-attempt-id="' + target.attemptId + '"');
    expect(form).toContain('data-edition-id="' + target.editionId + '"');
    expect(await page(path, other)).not.toContain(target.attemptId);
    const started = await act('start', target);
    await delay(1050);
    const paused = await act('pause', revision(started));
    await act('complete', revision(paused));
    const work = await page('/works/' + workId);
    expect(work).toContain('Live timing');
    expect(work).toContain(new Date(started.segments[0].startedAt).toISOString());
    expect(work).toContain(new Date(paused.pausedAt!).toISOString());
    expect(await page('/works/' + workId, other)).not.toContain('Live timing');
  });

  it('sends only the Reader’s own capture with the page', async () => {
    const { target } = await setup('Capture in the page');
    const initial = async (actor = reader) => {
      const page = await request('/reading-sessions/live', { cookie: actor.cookie });
      const [, sent] = (await page.text()).match(/data-initial="([^"]*)"/)!;
      return JSON.parse(sent.replace(/&(#34|quot);/g, '"')) as { capture: LiveCapture | null; serverTime: number };
    };
    expect((await initial()).capture).toBeNull();
    const started = await act('start', target);
    const sent = await initial();
    expect(sent.capture).toEqual(started);
    expect(sent.serverTime).toBeGreaterThanOrEqual(started.segments[0].startedAt);
    expect((await initial(other)).capture).toBeNull();
  });

  it('remembers a first live Content Start Position for later manual Reading Sessions', async () => {
    const { workId, target, history } = await setup('After the preface');
    const edition = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page', editionLength: 90 });
    const start = { ...target, editionId: edition.id };
    expect((await post({ action: 'start', ...start, contentStartPosition: 91 })).status).toBe(400);
    const running = await act('start', { ...start, contentStartPosition: 11 });
    await delay(1050);
    await act('complete', revision(running));
    expect(await create(history, {
      editionId: edition.id, readingDate: '2025-01-01', readingTimeSeconds: 120, startPosition: 1, endPosition: 15,
    })).toMatchObject({ contentStartPosition: 11, pagesRead: 5 });
    expect((await post({ action: 'start', ...start, contentStartPosition: 1 })).status).toBe(400);
  });

  it('checks the Work boundary and rechecks the Edition Length when completing', async () => {
    const { workId, target, history } = await setup('Earlier Work');
    const later = await setup('Later Work');
    const { id: editionId } = await create('/api/editions', {
      format: 'print', progressUnit: 'page', editionLength: 80,
      contents: [{ workId }, { workId: later.workId, startPosition: 20 }],
    });
    expect((await post({ action: 'start', ...target, editionId, contentStartPosition: 21 })).status).toBe(400);
    const boundary = await act('start', { ...target, editionId, contentStartPosition: 20 });
    await act('cancel', revision(boundary));
    const capture = await act('start', { ...target, contentStartPosition: 120 });
    const correct = (editionLength: number) => request('/api/editions/' + target.editionId, {
      method: 'PATCH', cookie: reader.cookie, body: { editionLength },
    });
    expect((await correct(100)).status).toBe(200);
    await delay(1050);
    expect((await post({ action: 'complete', ...revision(capture) })).status).toBe(409);
    expect(await read()).toEqual(capture);
    expect(await read(history)).toEqual([]);
    expect(await read('/api/library-entries')).toEqual([]);
    expect((await correct(140)).status).toBe(200);
    await act('complete', revision(capture));
    expect(await read(history)).toMatchObject([{ contentStartPosition: 120 }]);
  });

  it('allows explicit recovery of earlier timing after a catalog edit invalidates positions', async () => {
    const a = await setup('Shortened during a switch');
    const b = await setup('Reading next');
    const running = await act('start', a.target);
    await delay(1050);
    const switched = await act('switch', { ...revision(running), ...b.target, startPosition: 3, endPosition: 22 });
    expect((await request('/api/editions/' + a.target.editionId, {
      method: 'PATCH', cookie: reader.cookie, body: { editionLength: 18 },
    })).status).toBe(200);
    await delay(1050);
    const paused = await act('pause', revision(switched));
    const complete = { ...revision(paused), startPosition: 1, endPosition: 8 };
    expect((await post({ action: 'complete', ...complete })).status).toBe(409);
    expect(await read(a.history)).toEqual([]);
    expect(await read(b.history)).toEqual([]);
    expect(await read()).toEqual(paused);
    expect((await post({ action: 'complete', ...complete, omitPositions: [1] })).status).toBe(400);
    await act('complete', { ...complete, omitPositions: [0] });
    expect(await read(a.history)).toMatchObject([{
      startPosition: null, endPosition: null,
      liveTiming: { startedAt: running.segments[0].startedAt, endedAt: switched.segments[1].startedAt },
    }]);
    expect(await read(b.history)).toMatchObject([{ startPosition: 1, endPosition: 8 }]);
  });

  it('uses the first saved Content Start Position when an Edition changes during capture', async () => {
    const { target, history } = await setup('Concurrent manual save');
    const capture = await act('start', { ...target, contentStartPosition: 120 });
    await create(history, {
      editionId: target.editionId, readingDate: '2025-01-01', readingTimeSeconds: 120,
      contentStartPosition: 11, startPosition: 11, endPosition: 15,
    });
    expect((await request('/api/editions/' + target.editionId, {
      method: 'PATCH', cookie: reader.cookie, body: { editionLength: 100 },
    })).status).toBe(200);
    await delay(1050);
    await act('complete', revision(capture));
    expect(await read(history)).toMatchObject([{ contentStartPosition: 11 }, { contentStartPosition: 11 }]);
  });

  it('keeps the capture when the first saved position exceeds the corrected length', async () => {
    const { target, history } = await setup('Shortened Edition');
    const capture = await act('start', { ...target, contentStartPosition: 11 });
    await create(history, {
      editionId: target.editionId, readingDate: '2025-01-01', readingTimeSeconds: 120,
      contentStartPosition: 120,
    });
    expect((await request('/api/editions/' + target.editionId, {
      method: 'PATCH', cookie: reader.cookie, body: { editionLength: 100 },
    })).status).toBe(200);
    await delay(1050);
    expect((await post({ action: 'complete', ...revision(capture) })).status).toBe(409);
    expect(await read()).toEqual(capture);
    expect(await read(history)).toMatchObject([{ contentStartPosition: 120 }]);
  });

  it('keeps earlier and current timed attempts open until capture is resolved', async () => {
    const a = await setup('Timed first');
    const b = await setup('Timed second');
    const first = await act('start', a.target);
    await delay(1050);
    const next = await act('switch', { ...revision(first), ...b.target });
    const end = (attemptId: string, status: string) => request(attempts + attemptId, {
      method: 'PATCH', cookie: reader.cookie, body: { status, startedOn: '2025-01-01', endedOn: '2025-01-02' },
    });
    for (const [id, status] of [[a.target.attemptId, 'finished'], [b.target.attemptId, 'abandoned']]) {
      const response = await end(id, status);
      expect(response.status).toBe(409);
      expect(await response.text()).toContain('Complete or cancel');
    }
    expect(await read()).toEqual(next);
    await act('cancel', revision(next));
    expect((await end(a.target.attemptId, 'finished')).status).toBe(200);
    expect((await post({ action: 'start', ...a.target })).status).toBe(404);
  });

  it('protects saved live timing from manual Reading Session corrections', async () => {
    const { target, history } = await setup('Keep timing evidence');
    const capture = await act('start', target);
    await delay(1050);
    await act('complete', revision(capture));
    const saved = await read(history) as { id: string; liveTiming: LiveTiming }[];
    expect(saved[0].liveTiming.startedAt).toBe(capture.segments[0].startedAt);
    const path = history + '/' + saved[0].id;
    const body = { editionId: target.editionId, readingDate: '2025-01-01', readingTimeSeconds: 120 };
    expect((await request(path, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(409);
    expect((await request(path, { method: 'DELETE', cookie: other.cookie })).status).toBe(404);
    expect(await read(history)).toEqual(saved);
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await read(history)).toEqual([]);
  });
});
