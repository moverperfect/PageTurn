import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageCsv, importToken, commitCsv } from './import-fixture';
import { deleteFixtures, insertLegacyBook, insertLegacySession, mismatchLegacyLibraryOwner, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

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

  it('separates migrated history and excludes incompatible ownership even in backfill snapshots', async () => {
    const bookId = insertLegacyBook(reader, { title: 'Legacy ' + crypto.randomUUID(), author: 'Past Writer', pageCount: 100 });
    const activity = { bookId, date: '2022-05-08', pagesRead: 15, duration: 901 };
    const id = insertLegacySession(reader, activity);
    const mixed = insertLegacyBook(reader, { title: 'Mixed ownership', pageCount: 100, author: 'Mixed Writer' });
    const mismatch = insertLegacySession(other, { ...activity, bookId: mixed, date: '2019-08-11' });
    promoteToAdmin(other);
    other.cookie = await signInFixture(other);
    for (const step of ['catalog', 'library', 'reading']) {
      for (;;) {
        const response = await request('/api/admin/backfills/' + step + '/run', {
          method: 'POST', cookie: other.cookie, body: { limit: 5 },
        });
        expect(response.status, step).toBe(200);
        if (!(await response.json() as { outcomes: unknown[] }).outcomes.length) break;
      }
    }

    const data = await download();
    expect(data).toMatchObject({
      readingSessions: [{ readingDate: activity.date, readingTimeSeconds: 901, legacyPagesRead: 15 }],
      legacy: {
        books: expect.arrayContaining([expect.objectContaining({ id: bookId })]),
        readingSessions: [{ id, ...activity }],
        readingLinks: expect.arrayContaining([expect.objectContaining({ bookId, status: 'migrated' })]),
      },
    });
    const { legacy } = data as typeof data & {
      legacy: { libraryLinks: { bookId: string; workId: string; editionId: string }[] };
    };
    const original = legacy.libraryLinks.find(link => link.bookId === bookId)!;
    const { id: canonicalId } = await create('works', { title: 'Canonical legacy Work' }, other);
    await mergeWorks(canonicalId, original.workId);
    expect(await download()).toMatchObject({
      catalog: { workRedirects: [{ duplicateId: original.workId, canonicalId }] },
    });
    mismatchLegacyLibraryOwner(bookId, other);
    const afterMismatch = await download();
    expect(afterMismatch).toMatchObject({ legacy: {
      books: expect.arrayContaining([expect.objectContaining({ id: bookId })]),
      libraryLinks: expect.not.arrayContaining([expect.objectContaining({ bookId })]),
    } });
    const adminData = await download(other);
    expect(JSON.stringify(adminData)).not.toContain(original.editionId);
    for (const archive of [data, adminData]) {
      const text = JSON.stringify(archive);
      expect(text).not.toContain(mismatch);
      expect(text).not.toContain('2019-08-11');
      expect(text).not.toContain('undoToken');
    }
    expect(JSON.stringify(adminData)).not.toContain(bookId);
    expect(JSON.stringify(data)).not.toContain(adminData.reader.id);
    // Removing the conflicting book must never make its private snapshot visible.
    expect((await request("/api/user/account", {
      method: 'DELETE', cookie: reader.cookie, body: { confirmation: 'DELETE' },
    })).status).toBe(204);
    expect(JSON.stringify(await download(other))).not.toContain(bookId);
  });
});
