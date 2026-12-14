import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteFixtures, promoteToAdmin, request, signInFixture, signUpFixture, withRetirementFailure, type Fixture,
} from './helpers';

describe('Private history across an Edition Catalog Merge', () => {
  const api = '/api/admin/edition-merges';
  const library = '/api/library-entries';
  const live = '/api/live-reading-session';
  let admin: Fixture;
  let reader: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    other = await signUpFixture('edition-other');
    admin = await signUpFixture('edition-admin');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
  });
  afterAll(() => deleteFixtures([other, admin]));
  beforeEach(async () => {
    reader = await signUpFixture('edition-reader');
  });
  afterEach(() => deleteFixtures([reader]));

  async function read(path: string, actor = reader) {
    const result = await request(path, { cookie: actor.cookie });
    expect(result.status, path).toBe(200);
    return result.json();
  }

  async function create<T = { id: string }>(path: string, body: object, actor = reader) {
    const result = await request(path, { cookie: actor.cookie, method: 'POST', body });
    expect(result.status, path).toBe(201);
    return await result.json() as T;
  }

  async function setup(title: string, unknown?: 'keep' | 'retire') {
    const { id: workId } = await create('/api/works', { title });
    const edition = { workId, format: 'print', progressUnit: 'page', editionLength: 100 };
    const { id: canonicalId } = await create('/api/editions', unknown === 'keep' ? { ...edition, editionLength: null } : edition);
    const { id: duplicateId } = await create('/api/editions', unknown === 'retire' ? { ...edition, editionLength: null } : edition);
    const { id: attemptId } = await create('/api/reading-attempts', { workId });
    const attempt = '/api/reading-attempts/' + attemptId;
    const sessions = attempt + '/reading-sessions';
    const log = (editionId: string, contentStartPosition: number, day: 1 | 2) => create(sessions, {
      editionId, contentStartPosition, readingDate: '2025-01-0' + day, readingTimeSeconds: day * 300,
      startPosition: day === 1 ? 1 : 11, endPosition: day * 10,
    });
    const post = (body: object) => request(api, { method: 'POST', cookie: admin.cookie, body });
    async function preview() {
      const response = await post({ action: 'preview', canonicalId, duplicateId });
      expect(response.status).toBe(200);
      const data = await response.json() as { token: string };
      const commit = () => post({ action: 'merge', canonicalId, duplicateId, token: data.token });
      return { data, commit };
    }
    return { workId, canonicalId, duplicateId, attemptId, attempt, sessions, log, preview };
  }

  it('keeps both copies and both Reading Sessions on one Entry and Attempt, separately from another Reader', async () => {
    const { workId, canonicalId, duplicateId, attempt, sessions, log, preview } = await setup('Two copies');
    const old = await create<{ id: string; createdAt: string }>(library, { editionId: duplicateId });
    const kept = await create(library, { editionId: canonicalId });
    const cost = { amount: '13.57', currency: 'GBP' };
    const owned = { type: 'owned', startedOn: '2024-12-01' };
    const paid = await create(library + '/' + old.id + '/holding-periods', { ...owned, acquisitionCost: cost });
    const gift = await create(library + '/' + kept.id + '/holding-periods', owned);
    const first = await log(canonicalId, 3, 1);
    const last = await log(duplicateId, 3, 2);
    const outcome = { status: 'finished', endedOn: '2025-01-02', finishingSessionId: last.id };
    expect((await request(attempt, { method: 'PATCH', body: outcome, cookie: reader.cookie })).status).toBe(200);

    const separate = await create(library, { editionId: duplicateId }, other);
    const second = await create('/api/reading-attempts', { workId }, other);
    const history = '/api/reading-attempts/' + second.id + '/reading-sessions';
    const alone = await create(history, {
      editionId: duplicateId, readingDate: '2025-02-01', readingTimeSeconds: 90, contentStartPosition: 7,
    }, other);
    const { data, commit } = await preview();
    const merged = await commit();
    expect(merged.status).toBe(200);
    const publicData = JSON.stringify(data) + await merged.text() + JSON.stringify(await read(api, admin));
    for (const value of [reader.name, reader.email, other.email, paid.id, cost.amount, kept.id, old.id, separate.id,
      first.id, last.id, alone.id, second.id]) expect(publicData).not.toContain(value);

    expect(await read(library)).toMatchObject([{
      id: kept.id, createdAt: old.createdAt, edition: { id: canonicalId },
      holdingPeriods: expect.arrayContaining([
        expect.objectContaining({ id: paid.id, acquisitionCost: cost }),
        expect.objectContaining({ id: gift.id, acquisitionCost: null }),
      ]),
    }]);
    expect(await read(sessions)).toMatchObject([
      { id: last.id, editionId: canonicalId, readingTimeSeconds: 600, pagesRead: 10, readingPosition: 20 },
      { id: first.id, editionId: canonicalId, readingTimeSeconds: 300, pagesRead: 8, readingPosition: 20 },
    ]);
    expect(await read(attempt)).toMatchObject(outcome);
    expect(await read(library, other)).toMatchObject([{ id: separate.id, edition: { id: canonicalId }, holdingPeriods: [] }]);
    expect(await read(history, other)).toMatchObject([{ id: alone.id, editionId: canonicalId, contentStartPosition: 7 }]);
    expect((await request(sessions, { cookie: other.cookie })).status).toBe(404);
    expect((await request(history, { cookie: admin.cookie })).status).toBe(404);
  });

  it('refuses incompatible Content Start Positions without disclosing the Reader or changing effort', async () => {
    const { canonicalId, duplicateId, attemptId, sessions, log, preview } = await setup('Different starts');
    const first = await log(canonicalId, 3, 1);
    const second = await log(duplicateId, 7, 2);
    const before = await read(sessions);
    const { data, commit } = await preview();
    const result = await commit();
    expect(result.status).toBe(409);
    const report = JSON.stringify(data) + await result.text();
    for (const value of [reader.email, reader.name, attemptId, first.id, second.id]) expect(report).not.toContain(value);
    expect(await read(sessions)).toEqual(before);
    expect(await read('/api/editions/' + duplicateId)).toMatchObject({ id: duplicateId });
  });

  it('checks live timing at commit and allows a retry after the Reader cancels', async () => {
    const { duplicateId, attemptId, preview } = await setup('Reading now');
    const { commit } = await preview();
    const capture = await create<{ id: string; version: number }>(live, {
      action: 'start', attemptId, editionId: duplicateId, timeZone: 'UTC',
    });
    const result = await commit();
    expect(result.status).toBe(409);
    const report = await result.text();
    for (const value of [reader.email, reader.name, attemptId, capture.id]) expect(report).not.toContain(value);
    expect(await read(live)).toEqual(capture);
    const cancel = await request(live, {
      cookie: reader.cookie, method: 'POST', body: { action: 'cancel', id: capture.id, version: capture.version },
    });
    expect(cancel.status).toBe(200);
    expect((await commit()).status).toBe(200);
  });

  it('rolls back the redirect, both Library Entries, Holdings and Reading Sessions if retirement fails', async () => {
    const { canonicalId, duplicateId, attempt, sessions, log, preview } = await setup('Interrupted merge');
    const old = await create(library, { editionId: duplicateId });
    await create(library + '/' + old.id + '/holding-periods', { type: 'owned', startedOn: '2024-01-01' });
    await log(canonicalId, 1, 1);
    await log(duplicateId, 1, 2);
    const entries = await read(library);
    const history = await read(sessions);
    const progress = await read(attempt);
    const { commit } = await preview();
    const response = await withRetirementFailure('editions', commit);
    expect(response.status).toBe(500);
    expect(await read('/api/editions/' + duplicateId)).toMatchObject({ id: duplicateId });
    expect(JSON.stringify(await read(api, admin))).not.toContain(duplicateId);
    expect(await read(library)).toEqual(entries);
    expect(await read(sessions)).toEqual(history);
    expect(await read(attempt)).toEqual(progress);
  });

  it.each(['keep', 'retire'] as const)('protects positions from a newly known length on the %s side', async side => {
    const { canonicalId, duplicateId, sessions, preview } = await setup('Longer than expected', side);
    const { commit } = await preview();
    const editionId = side === 'keep' ? canonicalId : duplicateId;
    await create(sessions, {
      editionId, readingDate: '2025-01-01', readingTimeSeconds: 100, startPosition: 110, endPosition: 120,
    });
    const before = await read(sessions);
    expect((await commit()).status).toBe(409);
    expect(await read(sessions)).toEqual(before);
  });

  it('keeps a Live Reading Session usable when the proposed Edition Length excludes its Content Start Position', async () => {
    const { canonicalId, attemptId, preview } = await setup('Unknown until merge', 'keep');
    const { commit } = await preview();
    const { id, version } = await create<{ id: string; version: number }>(live, {
      action: 'start', attemptId, editionId: canonicalId, contentStartPosition: 120, timeZone: 'UTC',
    });
    expect((await commit()).status).toBe(409);
    await delay(1050);
    expect((await request(live, { cookie: reader.cookie, method: 'POST',
      body: { action: 'complete', id, version } })).status).toBe(200);
  });
});
