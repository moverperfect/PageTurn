import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageCsv, importToken, commitCsv } from './import-fixture';
import { deleteFixtures, importedEffort, insertArchiveFixture, withoutScripts, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('Private Data Export', () => {
  const endpoint = '/api/data-export';
  let reader: Fixture;
  let other: Fixture;

  beforeEach(async () => {
    reader = await signUpFixture('export');
    other = await signUpFixture('other-export');
  });
  afterEach(() => deleteFixtures([reader, other]));

  async function download(who = reader) {
    const response = await request(endpoint, { cookie: who.cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;.*\.json/i);
    expect(response.headers.get('cache-control')).toContain('private');
    expect(response.headers.get('cache-control')).toContain('no-store');
    return await response.json() as { reader: { id: string } };
  }

  it('offers an authenticated download from My Profile and refuses cross-Reader requests', async () => {
    expect((await request(endpoint)).status).toBe(401);
    const profile = await request('/profile', { cookie: reader.cookie });
    expect(await profile.text()).toContain('href="/api/data-export"');
    const data = await download();
    expect(data).toMatchObject({
      version: 1, exportedAt: expect.any(String),
      reader: { id: expect.any(String), name: reader.name, email: reader.email },
      libraryEntries: [], readingAttempts: [], importBatches: [],
    });
    expect(JSON.stringify(data)).not.toContain(reader.password);
    expect(JSON.stringify(data)).not.toContain(other.email);
    expect(JSON.stringify(await download(other))).not.toContain(data.reader.id);
    expect((await request(endpoint + '?userId=' + data.reader.id, { cookie: other.cookie })).status).toBe(403);
  });

  async function create(path: string, body: unknown, who = reader) {
    const response = await request('/api/' + path, { method: 'POST', cookie: who.cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }

  it('connects receipts, retained Attempts, Sessions, costs and Recommendations to portable Catalog IDs', async () => {
    const cookie = reader.cookie;
    const title = 'Exported Work ' + crypto.randomUUID();
    const author = 'Exported Author ' + crypto.randomUUID();
    const path = await stageCsv('title,authors,format,length,asin,status,started_on,ended_on,content_start,reading_date,seconds,start,end\n' +
      title + ',' + author + ',print,150,EXPORT287,finished,2023-04-01,2023-05-01,5,2023-04-02,120,5,14', cookie);
    expect((await commitCsv(path, await importToken(path, cookie), cookie)).status).toBe(303);
    const entries = await (await request('/api/library-entries', { cookie })).json() as
      { id: string; edition: { id: string; works: { id: string }[] } }[];
    const { id: entryId, edition: { id: editionId, works: [{ id: workId }] } } = entries[0];
    const work = await (await request('/api/works/' + workId, { cookie })).json() as
      { contributions: { contributor: { id: string } }[] };
    const contributorId = work.contributions[0].contributor.id;
    const holding = await create('library-entries/' + entryId + '/holding-periods', {
      type: 'owned', startedOn: '2023-03-01', acquisitionCost: { amount: '8.00', currency: 'USD' },
    });
    const rate = { currency: 'USD', rate: '0.75', valuationDate: '2023-03-01' };
    const conversion = await create('library/cost-conversions', { targetCurrency: 'GBP', rates: [rate] });
    const recommendation = { workId, date: '2023-02-01', source: 'Private reading group' };
    await create('recommendations', recommendation);
    const { id: attemptId } = await create('reading-attempts', { workId });
    await create('live-reading-session', { action: 'start', attemptId, editionId, timeZone: 'UTC' });
    const stage = await stageCsv('title,format\nUnpublished preview,ebook', cookie);
    const source = 'Another Reader’s private note';
    await create('recommendations', { workId, source }, other);
    const otherEntry = await create('library-entries', { editionId }, other);
    const proposed = await request('/api/works/' + workId, {
      method: 'PATCH', cookie, body: { title: 'Pending title' },
    });
    expect(proposed.status).toBe(202);

    const data = await download();
    expect(data).toMatchObject({
      libraryEntries: [{ id: entryId, editionId }],
      holdingPeriods: [{ id: holding.id, libraryEntryId: entryId, startedOn: '2023-03-01',
        acquisitionCostMinor: 800, acquisitionCurrency: 'USD' }],
      costConversions: [{ id: conversion.id, targetCurrency: 'GBP', totalMinor: 600,
        lines: [{ ...rate, originalMinor: 800, convertedMinor: 600 }] }],
      recommendations: [recommendation],
      liveCaptures: [{ segments: [{ attemptId, editionId }] }],
      catalogProposals: [{ status: 'pending', change: { targetId: workId, input: { title: 'Pending title' } } }],
      catalog: {
        works: [{ id: workId, title }], editions: [{ id: editionId, editionLength: 150, progressUnit: 'page' }],
        editionContents: [{ workId, editionId }], editionIdentifiers: [{ editionId, namespace: 'asin', value: 'EXPORT287' }],
        contributors: [{ id: contributorId, name: author }], contributions: [{ contributorId, workId, role: 'author' }],
      },
    });
    const { readingAttempts, attemptEditions, readingSessions, importBatches } = data as typeof data & {
      readingAttempts: { id: string; status: string }[]; attemptEditions: { id: string }[]; readingSessions: { id: string }[];
      importBatches: { id: string }[];
    };
    const finished = readingAttempts.find(a => a.status === 'finished')!;
    expect(finished).toMatchObject({ workId, startedOn: '2023-04-01', endedOn: '2023-05-01', finishingSessionId: null });
    expect(readingAttempts).toContainEqual(expect.objectContaining({ id: attemptId, workId }));
    expect(attemptEditions).toMatchObject([{ attemptId: finished.id, editionId, contentStartPosition: 5 }]);
    expect(readingSessions).toMatchObject([{ attemptEditionId: attemptEditions[0].id, readingDate: '2023-04-02',
      readingTimeSeconds: 120, startPosition: 5, endPosition: 14 }]);
    expect(importBatches.find(b => stage.endsWith(b.id))).toMatchObject({
      rows: [{ title: 'Unpublished preview', format: 'ebook' }], receipt: null,
    });
    expect(importBatches.find(b => path.endsWith(b.id))).toMatchObject({
      rows: [], receipt: { rows: [{ workId, editionId, entryId, attemptId: finished.id, sessionIds: [readingSessions[0].id] }] },
    });
    expect(JSON.stringify(data)).not.toContain(source);
    expect(JSON.stringify(data)).not.toContain(otherEntry.id);
    expect(await download(other)).toMatchObject({
      libraryEntries: [{ id: otherEntry.id }], recommendations: [{ source }], holdingPeriods: [], costConversions: [],
      readingAttempts: [], readingSessions: [], importBatches: [], liveCaptures: [], catalogProposals: [], catalogDrafts: [],
    });
  });

  async function mergeWorks(canonicalId: string, duplicateId: string) {
    const merge = (action: string, token?: string) => request('/api/admin/work-merges', {
      method: 'POST', cookie: other.cookie, body: { action, canonicalId, duplicateId, token },
    });
    const { token } = await (await merge('preview')).json() as { token: string };
    expect((await merge('merge', token)).status).toBe(200);
  }

  it('keeps a saved match portable after a Catalog Merge without exporting the administrator’s drafts', async () => {
    const title = 'Original ' + crypto.randomUUID();
    const { id: duplicateId } = await create('works', { title }, other);
    const { id: canonicalId } = await create('works', { title: 'Canonical title' }, other);
    const unrelated = await create('works', { title: 'Unrelated' }, other);
    const path = await stageCsv('title,format\n' + title + ',ebook', reader.cookie);
    const form = new URLSearchParams({ action: 'resolve', revision: '0', row: '2', choice: duplicateId });
    expect((await request(path, { method: 'POST', cookie: reader.cookie, form })).status).toBe(303);
    promoteToAdmin(other);
    other.cookie = await signInFixture(other);
    await mergeWorks(canonicalId, duplicateId);
    const data = await download();
    expect(data).toMatchObject({
      catalogDrafts: [], importBatches: [{ choices: { 2: duplicateId } }],
      catalog: { works: [{ id: canonicalId }], workRedirects: [{ duplicateId, canonicalId }] },
    });
    expect(JSON.stringify(data)).not.toContain(unrelated.id);
  });

  async function importedAttempt(title: string) {
    const { id: workId } = await create('works', { title });
    const { id: editionId } = await create('editions', { workId, format: 'print', progressUnit: 'page', editionLength: 100 });
    const { id } = await create('reading-attempts', { workId });
    return { workId, editionId, id };
  }

  it('keeps imported effort on time corrections and withdraws stale suggestions after deletion', async () => {
    const { cookie } = reader;
    const { workId, editionId, id } = await importedAttempt('Imported history');
    const session = importedEffort(id, editionId, 10, 20);
    const path = '/api/reading-attempts/' + id + '/reading-sessions/' + session;
    expect(await download()).toMatchObject({
      readingAttempts: [{ workProgress: 10, suggestedProgress: 30, progressReview: 'legacy' }],
      attemptEditions: [{ priorPage: 10 }], readingSessions: [{ legacyPagesRead: 20, startPosition: null, endPosition: null }],
    });
    expect(await (await request('/works/' + workId, { cookie })).text()).toContain('79.9 pages/hour');
    const body = { editionId, readingDate: '2023-05-01', readingTimeSeconds: 95 };
    expect((await request(path, { cookie, method: 'PUT', body })).status).toBe(200);
    expect(await download()).toMatchObject({ readingSessions: [{ legacyPagesRead: 20, readingTimeSeconds: 95 }] });
    expect((await request(path, { cookie, method: 'DELETE' })).status).toBe(204);
    expect(await download()).toMatchObject({ readingAttempts: [{ suggestedProgress: null }], readingSessions: [] });
  });

  it('does not count rereading up to an imported offset as fresh progress', async () => {
    const { workId, editionId, id } = await importedAttempt('Already halfway');
    importedEffort(id, editionId, 50);
    for (const [days, startPosition, endPosition] of [[2, 1, 20], [1, 21, 50]]) {
      const readingDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      await create('reading-attempts/' + id + '/reading-sessions',
        { editionId, readingDate, startPosition, endPosition, readingTimeSeconds: 300 });
    }
    const html = await (await request('/works/' + workId, { cookie: reader.cookie })).text();
    expect(html).toContain('50% confirmed');
    expect(withoutScripts(html)).not.toMatch(/Estimated Finish|Observed Work Progress change/);
  });

  it('keeps unresolved history private, portable through merges and separate from current activity', async () => {
    const { id } = await create('works', { title: 'Original Work' }, other);
    const { id: canonicalId } = await create('works', { title: 'Canonical Work' }, other);
    const { book, session } = insertArchiveFixture((await download()).reader.id, (await download(other)).reader.id, id);
    promoteToAdmin(other);
    other.cookie = await signInFixture(other);
    await mergeWorks(canonicalId, id);
    const data = await download();
    expect(data).toMatchObject({
      version: 1, readingSessions: [], readingAttempts: [],
      legacy: { books: [book], readingSessions: [session], libraryLinks: [],
        readingLinks: [{ bookId: book.id, sourceFacts: { work: id } }] },
      catalog: { workRedirects: [{ duplicateId: id, canonicalId }], works: [{ id: canonicalId }] },
    });
    const history = await request('/reading-sessions', { cookie: reader.cookie });
    expect(history.headers.get('cache-control')).toContain('no-store');
    const html = await history.text();
    expect(html).toContain(book.title);
    expect(html).toContain(session.date);
    expect(html).toContain('Reading facts changed');
    const admin = async () => (await request('/admin', { cookie: other.cookie })).text();
    const report = await admin();
    expect(report).toContain('Conflicting ownership');
    for (const text of [report, JSON.stringify(await download(other)),
      await (await request('/reading-sessions', { cookie: other.cookie })).text()]) {
      expect(text).not.toContain(book.title);
      expect(text).not.toContain(book.id);
      expect(text).not.toContain('Confidential conflict');
    }
    expect((await request('/api/user/account', {
      method: 'DELETE', cookie: reader.cookie, body: { confirmation: 'DELETE' },
    })).status).toBe(204);
    expect(await admin()).not.toContain('Conflicting ownership');
    expect(JSON.stringify(await download(other))).not.toContain(book.id);
  });
});
