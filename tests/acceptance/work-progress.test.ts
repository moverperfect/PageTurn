import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, request, signUpFixture, type Fixture } from './helpers';

describe('Work Progress on a Reading Attempt', () => {
  let reader: Fixture;
  let other: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('progress');
    other = await signUpFixture('other-progress');
  });
  afterAll(() => deleteFixtures([reader, other]));

  async function create(path: string, body: unknown) {
    const response = await request(path, { method: 'POST', cookie: reader.cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }

  async function read<T = { progressRevision: number }>(path: string) {
    const response = await request(path, { cookie: reader.cookie });
    expect(response.status, path).toBe(200);
    return response.json() as Promise<T>;
  }

  const time = { readingDate: '2025-01-01', readingTimeSeconds: 600 };
  const print = { format: 'print', progressUnit: 'page', editionLength: 100 };

  async function setup(title: string) {
    const { id: workId } = await create('/api/works', { title });
    const { id: editionId } = await create('/api/editions', { ...print, workId });
    const { id } = await create('/api/reading-attempts', { workId });
    const attempt = '/api/reading-attempts/' + id;
    const sessions = attempt + '/reading-sessions';
    const progress = attempt + '/work-progress';
    const log = (startPosition: number, endPosition: number, changes = {}) =>
      create(sessions, { ...time, editionId, startPosition, endPosition, ...changes });
    const patch = (body: unknown) => request(progress, { method: 'PATCH', cookie: reader.cookie, body });
    return { workId, editionId, attempt, sessions, progress, log, patch };
  }

  it('measures inclusive readable pages, advances continuously and never subtracts rereads', async () => {
    const { attempt, sessions, log, editionId } = await setup('Front matter');
    await create(sessions, { ...time, editionId, contentStartPosition: 11 });
    expect(await read(attempt)).toMatchObject({ workProgress: null, progressReview: null });
    await log(1, 19);
    expect(await read(attempt)).toMatchObject({ workProgress: 10, progressReview: null });
    await log(20, 55);
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
    await log(11, 20);
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
    await log(56, 100);
    expect(await read(attempt)).toMatchObject({ workProgress: 100, status: 'currently_reading' });
  });

  it('uses the selected Work’s own range and skips an omnibus with unspecified boundaries', async () => {
    const { workId, attempt, log } = await setup('Middle volume');
    const first = await create('/api/works', { title: 'Volume one' });
    const last = await create('/api/works', { title: 'Volume three' });
    const omnibus = (range: object) => create('/api/editions', {
      ...print, contents: [
        { workId: first.id, endPosition: 20 }, { workId, ...range }, { workId: last.id, startPosition: 61 },
      ],
    });
    const unknown = await omnibus({});
    await log(21, 30, { editionId: unknown.id });
    expect(await read(attempt)).toMatchObject({ workProgress: null, suggestedProgress: null, progressReview: null });
    const known = await omnibus({ startPosition: 21, endPosition: 60 });
    await log(21, 30, { editionId: known.id });
    expect(await read(attempt)).toMatchObject({ workProgress: null, progressReview: 'switch', suggestedProgress: 25 });
  });

  it('compares the gap before the first page, including exactly ten percentage points', async () => {
    const { attempt, log, patch } = await setup('Skipped pages');
    await log(1, 10);
    await log(20, 30); // Pages 11–19 skipped.
    expect(await read(attempt)).toMatchObject({ workProgress: 30, progressReview: null });
    await log(41, 55); // Pages 31–40 skipped.
    const pending = await read(attempt);
    expect(pending).toMatchObject({ workProgress: 30, progressReview: 'gap', suggestedProgress: 55 });
    expect(Number.isInteger(pending.progressRevision)).toBe(true);
    const decision = { action: 'keep', revision: pending.progressRevision };
    expect((await patch(decision)).status).toBe(200);
    expect((await patch({ ...decision, action: 'accept' })).status).toBe(409);
    expect(await read(attempt)).toMatchObject({ workProgress: 30, progressReview: null, suggestedProgress: null });
  });

  it('asks before switching Editions even at matching positions and accepts the new percentage', async () => {
    const { attempt, workId, log, patch } = await setup('Changing Editions');
    const ebook = await create('/api/editions', { ...print, format: 'ebook', workId, editionLength: 200 });
    await log(1, 25);
    await log(51, 80, { editionId: ebook.id });
    const pending = await read(attempt);
    expect(pending).toMatchObject({ workProgress: 25, progressReview: 'switch', suggestedProgress: 40 });
    expect((await patch({ action: 'accept', revision: pending.progressRevision })).status).toBe(200);
    expect(await read(attempt)).toMatchObject({ workProgress: 40, progressReview: null, suggestedProgress: null });
    await log(81, 100, { editionId: ebook.id });
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
  });

  it('lets the Reader lower progress explicitly without rewriting native positions', async () => {
    const { attempt, sessions, log, patch } = await setup('Correction');
    await log(1, 60);
    const revision = (await read(attempt)).progressRevision;
    for (const workProgress of [-1, 101, null]) {
      expect((await patch({ action: 'correct', revision, workProgress })).status).toBe(400);
    }
    expect((await patch({ action: 'correct', revision, workProgress: 35 })).status).toBe(200);
    expect(await read(attempt)).toMatchObject({ workProgress: 35, progressReview: null });
    expect(await read<unknown[]>(sessions)).toMatchObject([{ pagesRead: 60, readingPosition: 60 }]);
  });

  it('recalculates native metrics after edits and deletions and flags conflicts without silently reducing progress', async () => {
    const { attempt, sessions, editionId, log, patch } = await setup('Revised history');
    await log(1, 20);
    const latest = await log(21, 60);
    const path = sessions + '/' + latest.id;
    const body = { ...time, editionId, startPosition: 21, endPosition: 40 };
    expect((await request(path, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    expect(await read<unknown[]>(sessions)).toContainEqual(expect.objectContaining({ id: latest.id, pagesRead: 20, readingPosition: 40 }));
    const edited = await read(attempt);
    expect(edited).toMatchObject({ workProgress: 60, progressReview: 'correction', suggestedProgress: 40 });
    expect((await patch({ action: 'correct', workProgress: 40, revision: edited.progressRevision })).status).toBe(200);
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await read<unknown[]>(sessions)).toMatchObject([{ pagesRead: 20, readingPosition: 20 }]);
    expect(await read(attempt)).toMatchObject({ workProgress: 40, progressReview: 'correction', suggestedProgress: 20 });
  });

  it('keeps progress decisions and session changes private to the Reader', async () => {
    const { attempt, sessions, progress, editionId, log } = await setup('Private progress');
    const session = await log(1, 20);
    const path = sessions + '/' + session.id;
    const revision = (await read(attempt)).progressRevision;
    for (const [url, method, body] of [
      [attempt, 'GET'],
      [progress, 'PATCH', { action: 'correct', revision, workProgress: 70 }],
      [path, 'PUT', { ...time, editionId, startPosition: 1, endPosition: 40 }],
      [path, 'DELETE'],
    ] as const) {
      expect((await request(url, { method, body })).status).toBe(401);
      expect((await request(url, { method, body, cookie: other.cookie })).status).toBe(404);
    }
    expect(await read(attempt)).toMatchObject({ workProgress: 20, progressRevision: revision });
    expect(await read<unknown[]>(sessions)).toMatchObject([{ id: session.id, readingPosition: 20 }]);
  });

  it('keeps review on the private Work page and rejects stale decisions after a further save', async () => {
    const { attempt, workId, log } = await setup('Review from the Work');
    await log(1, 10);
    await log(31, 40);
    const path = '/works/' + workId;
    const form = async (revision: number) => request(path, {
      method: 'POST', cookie: reader.cookie, form: new URLSearchParams({
        intent: 'work-progress', attemptId: attempt.split('/').at(-1)!, revision: String(revision), action: 'accept',
      }),
    });
    const original = await read(attempt);
    expect(await (await request(path, { cookie: reader.cookie })).text()).toContain('Suggested progress is 40%');
    expect(await (await request(path, { cookie: other.cookie })).text()).not.toContain('Suggested progress');
    await log(41, 50);
    expect((await form(original.progressRevision)).status).toBe(409);
    expect((await form((await read(attempt)).progressRevision)).status).toBe(303);
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
  });

  it('keeps the first Content Start Position after deletion and rejects invalid replacements', async () => {
    const { attempt, sessions, editionId, log } = await setup('Removing the last evidence');
    const session = await log(11, 55, { contentStartPosition: 11 });
    const path = sessions + '/' + session.id;
    for (const changes of [{ endPosition: 101 }, { contentStartPosition: 1 }, { editionId: 'other' }]) {
      const body = { ...time, editionId, endPosition: 55, ...changes };
      expect((await request(path, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(400);
    }
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: null });
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await read(attempt)).toMatchObject({ workProgress: 50, progressReview: 'correction', suggestedProgress: null });
    expect((await request(path, { method: 'DELETE', cookie: reader.cookie })).status).toBe(404);
    expect(await log(1, 20)).toMatchObject({ pagesRead: 10, contentStartPosition: 11 });
  });

  it('asks before changing Edition even without a percentage to suggest', async () => {
    const { workId, attempt, log } = await setup('Unknown length');
    await log(1, 10);
    const ebook = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page' });
    await log(1, 30, { editionId: ebook.id });
    expect(await read(attempt)).toMatchObject({ workProgress: 10, progressReview: 'switch', suggestedProgress: null });
  });

  it('replaces a stale gap decision when switching Editions before review', async () => {
    const { attempt, workId, log, patch } = await setup('Another Edition during review');
    const b = await create('/api/editions', { ...print, workId, format: 'ebook' });
    await log(1, 10);
    await log(31, 40);
    const gap = await read(attempt);
    await log(41, 60, { editionId: b.id });
    expect((await patch({ action: 'accept', revision: gap.progressRevision })).status).toBe(409);
    expect(await read(attempt)).toMatchObject({ progressReview: 'switch', workProgress: 10, suggestedProgress: 60 });
  });

  it('invalidates a pending switch after deleting its original evidence', async () => {
    const { attempt, sessions, workId, log, patch } = await setup('Switch then delete');
    const b = await create('/api/editions', { ...print, workId, format: 'ebook' });
    const original = await log(1, 20);
    await log(21, 40, { editionId: b.id });
    const pending = await read(attempt);
    expect((await request(sessions + '/' + original.id, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect((await patch({ action: 'accept', revision: pending.progressRevision })).status).toBe(409);
    expect(await read(attempt)).toMatchObject({ workProgress: 20, progressReview: 'correction', suggestedProgress: null });
  });

  it('keeps the confirmed Edition when reviewing a historical deletion', async () => {
    const { attempt, sessions, workId, log, patch } = await setup('Historical deletion');
    const b = await create('/api/editions', { ...print, workId, format: 'ebook' });
    const original = await log(1, 20);
    await log(21, 40, { editionId: b.id });
    expect((await patch({ action: 'accept', revision: (await read(attempt)).progressRevision })).status).toBe(200);
    expect((await request(sessions + '/' + original.id, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect((await patch({ action: 'keep', revision: (await read(attempt)).progressRevision })).status).toBe(200);
    await log(41, 50);
    expect(await read(attempt)).toMatchObject({ workProgress: 40, progressReview: 'switch', suggestedProgress: 50 });
  });

  it.each(['start edit', 'deletion'])('flags a material gap after a %s even when the furthest page survives', async kind => {
    const { attempt, sessions, editionId, log } = await setup('Gap after ' + kind);
    await log(1, 20);
    const middle = await log(21, kind === 'deletion' ? 40 : 60);
    if (kind === 'deletion') await log(41, 60);
    const change = kind === 'deletion' ? { method: 'DELETE' } : {
      method: 'PUT', body: { ...time, editionId, startPosition: 41, endPosition: 60 },
    };
    expect((await request(sessions + '/' + middle.id, { cookie: reader.cookie, ...change })).ok).toBe(true);
    expect(await read(attempt)).toMatchObject({ workProgress: 60, progressReview: 'correction' });
  });

  it('records manual prior progress without inventing a Reading Session', async () => {
    const { attempt, sessions, patch } = await setup('Prior progress');
    expect((await patch({ action: 'correct', revision: 0, workProgress: 35 })).status).toBe(200);
    expect(await read(attempt)).toMatchObject({ workProgress: 35, status: 'currently_reading' });
    expect(await read<unknown[]>(sessions)).toEqual([]);
  });

  it('advances across an overlap and asks about a large jump with no known start', async () => {
    const { attempt, editionId, sessions, log } = await setup('Partly reread');
    await log(1, 50);
    await log(1, 60);
    expect(await read(attempt)).toMatchObject({ workProgress: 60, progressReview: null });
    await create(sessions, { ...time, editionId, endPosition: 90 });
    expect(await read(attempt)).toMatchObject({ workProgress: 60, progressReview: 'gap', suggestedProgress: 90 });
  });

  it('does not revive a dismissed high point when an unrelated earlier page changes', async () => {
    const { attempt, editionId, sessions, log, patch } = await setup('Unrelated edit');
    const early = await log(1, 20);
    await log(21, 60);
    expect((await patch({ action: 'correct', revision: (await read(attempt)).progressRevision, workProgress: 35 })).status).toBe(200);
    const body = { ...time, editionId, startPosition: 1, endPosition: 19 };
    expect((await request(sessions + '/' + early.id, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    expect(await read(attempt)).toMatchObject({ workProgress: 35, progressReview: null });
  });

  it('invalidates a pending suggestion when its Session is deleted below an older high point', async () => {
    const { attempt, sessions, log, patch } = await setup('Reread and revise');
    await log(1, 90);
    await patch({ action: 'correct', revision: (await read(attempt)).progressRevision, workProgress: 20 });
    const later = await log(31, 50);
    const pending = await read(attempt);
    expect(pending).toMatchObject({ progressReview: 'gap', suggestedProgress: 50 });
    expect((await request(sessions + '/' + later.id, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect((await patch({ action: 'accept', revision: pending.progressRevision })).status).toBe(409);
    expect(await read(attempt)).not.toMatchObject({ suggestedProgress: 50 });
  });

  it('does not reopen a confirmed gap on an unrelated reread edit', async () => {
    const { attempt, sessions, editionId, log, patch } = await setup('Accepted gap');
    await log(1, 20);
    await log(41, 60);
    await patch({ action: 'accept', revision: (await read(attempt)).progressRevision });
    const reread = await log(1, 5);
    const body = { ...time, editionId, startPosition: 1, endPosition: 4 };
    expect((await request(sessions + '/' + reread.id, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    expect(await read(attempt)).toMatchObject({ workProgress: 60, progressReview: null });
  });

  it('does not infer a conflict from deleting positions of unknown relative length', async () => {
    const { attempt, sessions, workId, log, patch } = await setup('No denominator');
    const ebook = await create('/api/editions', { workId, format: 'ebook', progressUnit: 'page' });
    const session = await log(1, 12, { editionId: ebook.id });
    await patch({ action: 'correct', revision: (await read(attempt)).progressRevision, workProgress: 35 });
    expect((await request(sessions + '/' + session.id, { method: 'DELETE', cookie: reader.cookie })).status).toBe(204);
    expect(await read(attempt)).toMatchObject({ workProgress: 35, progressReview: null });
  });

  it('accepts a corrected switch once and continues on the new Edition', async () => {
    const { attempt, sessions, workId, log, patch } = await setup('Correct before confirming');
    const { id: editionId } = await create('/api/editions', { ...print, workId, format: 'ebook' });
    await log(1, 20);
    const session = await log(21, 40, { editionId });
    const body = { ...time, editionId, startPosition: 21, endPosition: 45 };
    expect((await request(sessions + '/' + session.id, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    const pending = await read(attempt);
    expect(pending).toMatchObject({ progressReview: 'switch', suggestedProgress: 45 });
    expect((await patch({ action: 'accept', revision: pending.progressRevision })).status).toBe(200);
    await log(46, 50, { editionId });
    expect(await read(attempt)).toMatchObject({ progressReview: null, workProgress: 50 });
  });

  it('keeps a pending switch suggestion when an unrelated reread is edited', async () => {
    const { attempt, workId, sessions, editionId, log, patch } = await setup('Switching back');
    await log(1, 90);
    const reread = await log(1, 5);
    const ebook = await create('/api/editions', { ...print, workId, format: 'ebook' });
    await log(1, 20, { editionId: ebook.id });
    await patch({ action: 'correct', revision: (await read(attempt)).progressRevision, workProgress: 20 });
    await log(21, 40);
    const body = { ...time, editionId, startPosition: 1, endPosition: 4 };
    expect((await request(sessions + '/' + reread.id, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    const pending = await read(attempt);
    expect(pending).toMatchObject({ progressReview: 'switch', suggestedProgress: 40 });
    expect((await patch({ action: 'accept', revision: pending.progressRevision })).status).toBe(200);
    expect(await read(attempt)).toMatchObject({ workProgress: 40 });
  });

  it('keeps a switch pending through a correction to an omnibus with unknown bounds', async () => {
    const { attempt, workId, sessions, log, patch } = await setup('Unmapped omnibus');
    await log(1, 10);
    const second = await create('/api/works', { title: 'Another volume' });
    const { id: editionId } = await create('/api/editions', {
      ...print, contents: [{ workId }, { workId: second.id }],
    });
    const session = await log(1, 20, { editionId });
    const body = { ...time, editionId, startPosition: 1, endPosition: 19 };
    expect((await request(sessions + '/' + session.id, { method: 'PUT', cookie: reader.cookie, body })).status).toBe(200);
    const pending = await read(attempt);
    expect(pending).toMatchObject({ progressReview: 'switch', suggestedProgress: null });
    expect((await patch({ action: 'keep', revision: pending.progressRevision })).status).toBe(200);
    await log(20, 25, { editionId });
    expect(await read(attempt)).toMatchObject({ workProgress: 10, progressReview: null });
  });
});
