import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageCsv } from './import-fixture';
import { deleteFixtures, request, signUpFixture, withImportSessionFailure, type Fixture } from './helpers';

describe('Committing a private Import Batch', () => {
  let reader: Fixture;
  let other: Fixture;
  beforeEach(async () => {
    reader = await signUpFixture('commit');
    other = await signUpFixture('commit-other');
  });
  afterEach(() => deleteFixtures([reader, other]));

  const stage = (csv: string) => stageCsv(csv, reader.cookie);

  async function page(path: string) {
    const response = await request(path, { cookie: reader.cookie });
    expect(response.status).toBe(200);
    return response.text();
  }

  async function tokenFor(path: string) {
    const token = (await page(path)).match(/name="token"\s+value="([^"]+)"/)?.[1];
    expect(token).toBeTruthy();
    return token!;
  }

  function commit(path: string, token: string, cookie = reader.cookie) {
    return request(path, { method: 'POST', cookie, form: new URLSearchParams({ action: 'commit', token }) });
  }

  async function read<T = unknown>(path: string, cookie = reader.cookie) {
    const response = await request('/api/' + path, { cookie });
    expect(response.status, path).toBe(200);
    return response.json() as Promise<T>;
  }

  it('applies the reviewed rows once across simultaneous submits and preserves a private receipt', async () => {
    const title = 'Chronology ' + crypto.randomUUID();
    const path = await stage('title,authors,format,length,asin,holding,held_from,status,reading_date,seconds,start,end\n' +
      title + ',Ada Writer,print,100,COMMIT286,owned,2024-01-01,currently_reading,2024-01-03,75,21,40\n' +
      ',,,,,,,,2024-01-02,65,1,10');
    const token = await tokenFor(path);
    expect((await commit(path, token, other.cookie)).status).toBe(404);
    expect((await commit(path, token, '')).headers.get('location')).toBe('/login');
    expect((await commit(path, 'wrong')).status).toBe(409);
    const responses = await Promise.all([commit(path, token), commit(path, token)]);
    for (const response of responses) {
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(path);
    }
    const receipt = await page(path);
    expect(receipt).toContain('Import receipt');
    expect(receipt).not.toContain('name="token"');
    expect((await request(path, { cookie: other.cookie })).status).toBe(404);
    expect((await commit(path, token)).status).toBe(303);
    const entries = await read<{ edition: { id: string; works: { id: string }[] } }[]>('library-entries');
    expect(entries).toMatchObject([{ edition: { works: [{ title }] },
      holdingPeriods: [{ type: 'owned', startedOn: '2024-01-01', endedOn: null }] }]);
    const { id: editionId, works: [{ id: workId }] } = entries[0].edition;
    expect(receipt).toContain('/works/' + workId);
    expect(await read('works/' + workId)).toMatchObject({
      contributions: [{ role: 'author', contributor: { name: 'Ada Writer' } }],
    });
    expect(await read('editions/' + editionId)).toMatchObject({
      identifiers: [{ namespace: 'asin', value: 'COMMIT286', provenance: expect.stringMatching(/csv/i) }],
    });
    const attempts = await read<{ id: string }[]>('reading-attempts');
    // The earlier Session is last in the file. Chronological processing exposes a ten-point gap.
    expect(attempts).toMatchObject([{ workId, status: 'currently_reading', workProgress: 10,
      progressReview: 'gap', suggestedProgress: 40 }]);
    const sessions = 'reading-attempts/' + attempts[0].id + '/reading-sessions';
    const history = await read(sessions);
    expect(history).toHaveLength(2);
    expect(history).toContainEqual(expect.objectContaining({ editionId, readingDate: '2024-01-03',
      readingTimeSeconds: 75, startPosition: 21, endPosition: 40, pagesRead: 20 }));
    expect(await read('library-entries', other.cookie)).toEqual([]);
    expect((await request('/api/' + sessions, { cookie: other.cookie })).status).toBe(404);
    expect(await page('/reading-sessions')).toContain(title);
    const edit = (path: string, body: unknown) =>
      request('/api/' + path, { method: 'PATCH', cookie: reader.cookie, body });
    expect((await edit('works/' + workId, { title: title + ' revised' })).status).toBe(200);
    expect((await edit('editions/' + editionId, { publisher: 'Draft Press' })).status).toBe(200);
    expect((await request('/api/library-entries', { method: 'POST', cookie: other.cookie, body: { editionId } })).status).toBe(201);
    expect((await edit('works/' + workId, { title })).status).toBe(202);
    expect((await edit('editions/' + editionId, { publisher: 'Shared Press' })).status).toBe(202);
  });

  async function create(path: string, body: unknown) {
    const response = await request('/api/' + path, { method: 'POST', cookie: reader.cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }

  it('refuses invalid and unresolved rows, then commits the chosen Edition and explicit outcomes', async () => {
    const invalid = await stage('title,format\nInvalid,paper');
    expect(await page(invalid)).not.toContain('name="token"');
    expect((await commit(invalid, 'forged')).status).toBe(409);

    const title = 'Narration ' + crypto.randomUUID();
    const { id: workId } = await create('works', { title });
    const alternate = await create('works', { title });
    await create('works/' + alternate.id + '/contributions', { name: 'Other Author', role: 'author' });
    await create('works/' + workId + '/contributions', { name: 'Chosen Author', role: 'author' });
    const add = () => create('editions', { workId, format: 'audiobook', progressUnit: 'time_position' });
    await add();
    const { id: editionId } = await add();
    const path = await stage('title,format,status,started_on,ended_on,reading_date,seconds,start,end\n' +
      title + ',audiobook,finished,2024-03-01,2024-03-10,2024-03-10,55,0,90\n' +
      'Stopped ' + crypto.randomUUID() + ',ebook,abandoned,2024-04-01,2024-04-02,,,,');
    expect(await page(path)).not.toContain('name="token"');
    expect((await commit(path, 'forged')).status).toBe(409);
    expect(await read('library-entries')).toEqual([]);
    const choice = new URLSearchParams({ action: 'resolve', revision: '0', row: '2', choice: workId + '/' + editionId });
    expect((await request(path, { method: 'POST', cookie: reader.cookie, form: choice })).status).toBe(303);
    const resolved = await page(path);
    expect(resolved).not.toContain('name="choice"');
    expect(resolved).toContain('Change choice');
    expect(resolved).toContain('Chosen Author · ' + workId);
    expect(resolved).not.toContain('Other Author');
    const clear = new URLSearchParams({ action: 'clear', revision: '1', row: '2' });
    expect((await request(path, { method: 'POST', cookie: reader.cookie, form: clear })).status).toBe(303);
    expect(await page(path)).not.toContain('name="token"');
    choice.set('revision', '2');
    expect((await request(path, { method: 'POST', cookie: reader.cookie, form: choice })).status).toBe(303);
    expect((await commit(path, await tokenFor(path))).status).toBe(303);
    const attempts = await read<{ id: string; workId: string }[]>('reading-attempts');
    expect(attempts).toHaveLength(2);
    const finished = attempts.find(a => a.workId === workId)!;
    expect(finished).toMatchObject({ status: 'finished', startedOn: '2024-03-01', endedOn: '2024-03-10', finishingSessionId: null });
    expect(attempts.find(a => a.workId !== workId)).toMatchObject({ status: 'abandoned', finishingSessionId: null });
    expect(await read('reading-attempts/' + finished.id + '/reading-sessions')).toMatchObject([
      { editionId, readingTimeSeconds: 55, startPosition: 0, endPosition: 90, pagesRead: null },
    ]);
  });

  it('requires a fresh preview when a new identifier match supersedes the accepted plan', async () => {
    const title = 'Unmatched ' + crypto.randomUUID();
    const path = await stage('title,format,asin,status\n' + title + ',print,REVIEW286,not_started');
    const stale = await tokenFor(path);
    const { id: workId } = await create('works', { title: 'Identifier winner' });
    const { id: editionId } = await create('editions', { workId, format: 'print', progressUnit: 'page' });
    await create('editions/' + editionId + '/identifiers', { namespace: 'asin', value: 'review286' });
    expect((await commit(path, stale)).status).toBe(409);
    expect(await read('library-entries')).toEqual([]);
    expect((await commit(path, await tokenFor(path))).status).toBe(303);
    expect(await read('reading-attempts')).toMatchObject([{ workId, status: 'not_started' }]);
    expect(await read('library-entries')).toMatchObject([{ edition: { id: editionId } }]);
    expect(await read('works?q=' + encodeURIComponent(title))).toMatchObject({ works: [] });
    expect(await page(path)).not.toContain(title);
  });

  it('shares one Library Entry across imported omnibus Works and keeps each Holding Period', async () => {
    const a = await create('works', { title: 'Omnibus A' });
    const b = await create('works', { title: 'Omnibus B' });
    const edition = await create('editions', { format: 'print', progressUnit: 'page',
      contents: [{ workId: a.id }, { workId: b.id }] });
    await create('editions/' + edition.id + '/identifiers', { namespace: 'asin', value: 'BOTH286' });
    const path = await stage('title,format,asin,holding,held_from,status\n' +
      'Omnibus A,print,BOTH286,owned,2023-03-01,not_started\nOmnibus B,print,BOTH286,owned,2023-04-01,not_started');
    for (const [revision, work] of [a, b].entries()) {
      const form = new URLSearchParams({ action: 'resolve', row: String(revision + 2),
        revision: String(revision), choice: work.id + '/' + edition.id });
      expect((await request(path, { method: 'POST', cookie: reader.cookie, form })).status).toBe(303);
    }
    expect((await commit(path, await tokenFor(path))).status).toBe(303);
    const entries = await read<{ holdingPeriods: unknown[] }[]>('library-entries');
    expect(entries).toHaveLength(1);
    expect(entries[0].holdingPeriods).toHaveLength(2);
    expect(await read('reading-attempts')).toHaveLength(2);
    const receipt = await page(path);
    expect(receipt).toContain('Library Entries created · 1');
    for (const action of ['discard', 'clear', 'resolve']) {
      const form = new URLSearchParams({ action, revision: '2', row: '2' });
      expect((await request(path, { method: 'POST', cookie: reader.cookie, form })).status).toBe(409);
    }
    expect(await page(path)).toContain('Import receipt');
  });

  it('rolls back all rows on a late Reading Session failure and leaves the batch retryable', async () => {
    const first = 'First ' + crypto.randomUUID();
    const last = 'Last ' + crypto.randomUUID();
    const path = await stage('title,authors,format,asin,holding,held_from,status,reading_date,seconds\n' +
      first + ',Same Writer,print,ROLLBACK286,owned,2024-02-01,currently_reading,2024-02-01,20\n' +
      last + ',Same Writer,ebook,,borrowed,2024-02-01,currently_reading,2024-02-02,28601');
    const token = await tokenFor(path);
    const failure = await withImportSessionFailure(() => commit(path, token));
    expect([409, 500]).toContain(failure.status);
    for (const title of [first, last]) {
      expect(await read('works?q=' + encodeURIComponent(title))).toMatchObject({ works: [] });
    }
    expect(await read('library-entries')).toEqual([]);
    expect(await read('reading-attempts')).toEqual([]);
    expect(await tokenFor(path)).toBe(token);
    expect((await commit(path, token)).status).toBe(303);
    expect(await read('library-entries')).toHaveLength(2);
    expect(await read('reading-attempts')).toHaveLength(2);
  });
});
