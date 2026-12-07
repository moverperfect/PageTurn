import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  deleteLegacyBooks,
  insertOwnerlessLegacyBook,
  promoteToAdmin,
  request,
  signInFixture,
  signUpFixture,
  type Fixture,
} from './helpers';

interface CatalogOutcome {
  bookId: string;
  status: 'linked' | 'review';
  workId: string | null;
  editionId: string | null;
}

interface Outcome {
  bookId: string;
  status: 'migrated' | 'review';
  reviewReason: string | null;
  warnings: string[];
}

interface Report {
  legacyRows: number;
  ownerless: number;
  waitingForCatalog: number;
  remaining: number;
  migrated: number;
  review: number;
  entriesCreated: number;
  ownedHoldings: number;
  removedHoldings: number;
  unowned: number;
  recommendedOnly: number;
  costsRecorded: number;
  recommendations: number;
  changedSinceMigration: number;
  warningCounts: Record<string, number>;
  attentionTotal: number;
  deletedSinceMigration: number;
  attention: {
    bookId: string;
    title: string;
    status: string;
    reviewReason: string | null;
    warnings: string[];
    changed: boolean;
    deleted: boolean;
  }[];
}

interface Holding {
  id: string;
  type: string;
  startedOn: string;
  endedOn: string | null;
  endReason: string | null;
  acquisitionCost: { amount: string; currency: string } | null;
}

interface Entry {
  id: string;
  edition: { id: string };
  holdingPeriods: Holding[];
}

interface Recommendation {
  id: string;
  workId: string;
  source: string | null;
  date: string | null;
}

describe('legacy Library backfill', () => {
  let admin: Fixture;
  let reader: Fixture;
  let otherReader: Fixture;
  const s = crypto.randomUUID().slice(0, 8);
  const author = `Author ${s}`;
  const books: Record<string, string> = {};
  const catalog = new Map<string, CatalogOutcome>();
  const outcomes = new Map<string, Outcome>();
  const ownerless: string[] = [];
  let existingEntryId: string;
  let before: Report;
  let preview: Report;
  let after: Report;

  async function json<T>(response: Response, status = 200): Promise<T> {
    expect(response.status).toBe(status);
    return (await response.json()) as T;
  }

  /** A legacy row created through the legacy books API, as the Reader made them. */
  async function legacyBook(fixture: Fixture, book: Record<string, unknown>): Promise<string> {
    const created = await json<{ id: string }>(
      await request('/api/books', {
        method: 'POST',
        cookie: fixture.cookie,
        body: {
          author,
          format: 'Physical',
          pageCount: 100,
          isbn: '',
          authorSex: 'Unknown',
          recommended: false,
          genre: '',
          publishedYear: 2001,
          publisher: '',
          dateAcquired: '2011-11-11',
          dateRemoved: null,
          cost: 0,
          startingPage: 0,
          finished: false,
          ...book,
        },
      }),
      201
    );
    return created.id;
  }

  async function report(): Promise<Report> {
    return json<Report>(await request('/api/admin/backfills/library', { cookie: admin.cookie }));
  }

  async function runCatalog(): Promise<void> {
    for (;;) {
      const { outcomes: batch } = await json<{ outcomes: CatalogOutcome[] }>(
        await request('/api/admin/backfills/catalog/run', { method: 'POST', cookie: admin.cookie, body: { limit: 25 } })
      );
      batch.forEach((outcome) => catalog.set(outcome.bookId, outcome));
      if (batch.length === 0) {
        return;
      }
    }
  }

  async function runLibrary(limit = 5): Promise<Outcome[]> {
    const { outcomes: batch } = await json<{ outcomes: Outcome[] }>(
      await request('/api/admin/backfills/library/run', { method: 'POST', cookie: admin.cookie, body: { limit } })
    );
    batch.forEach((outcome) => outcomes.set(outcome.bookId, outcome));
    return batch;
  }

  async function runLibraryToCompletion(): Promise<void> {
    while ((await runLibrary()).length > 0) {
      // keep going until a batch processes nothing
    }
  }

  function editionOf(name: string): string {
    const editionId = catalog.get(books[name])?.editionId;
    expect(editionId, name).toBeTruthy();
    return editionId!;
  }

  async function entryFor(name: string, fixture = reader): Promise<Entry | undefined> {
    const entries = await json<Entry[]>(await request('/api/library-entries', { cookie: fixture.cookie }));
    return entries.find((entry) => entry.edition.id === editionOf(name));
  }

  function outcome(name: string): Outcome {
    const found = outcomes.get(books[name]);
    expect(found, name).toBeDefined();
    return found!;
  }

  beforeAll(async () => {
    admin = await signUpFixture('library-backfill-admin');
    reader = await signUpFixture('library-backfill-reader');
    otherReader = await signUpFixture('library-backfill-other');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);

    // Settle rows other specs left behind, so the totals below move only with these rows.
    await runCatalog();
    await runLibraryToCompletion();
    before = await report();

    books.active = await legacyBook(reader, { title: `Active ${s}`, dateAcquired: '2019-05-06', cost: 12.34 });
    books.removed = await legacyBook(reader, { title: `Removed ${s}`, dateAcquired: '2018-01-02', dateRemoved: '2020-03-04' });
    books.unowned = await legacyBook(reader, { title: `Unowned ${s}`, dateAcquired: '' });
    books.suggested = await legacyBook(reader, { title: `Suggested ${s}`, dateAcquired: '', recommended: true });
    books.suggestedEbook = await legacyBook(reader, {
      title: `Suggested ${s}`,
      format: 'Ebook',
      dateAcquired: '2022-02-02',
      recommended: true,
      cost: 5,
    });
    books.copyA = await legacyBook(reader, { title: `Copies ${s}`, dateAcquired: '2015-05-05', cost: 9.99 });
    books.copyB = await legacyBook(reader, { title: `Copies ${s}`, dateAcquired: '2015-05-05', cost: 9.99 });
    books.copyC = await legacyBook(reader, { title: `Copies ${s}`, dateAcquired: '2021-01-01', cost: 11 });
    books.timed = await legacyBook(reader, { title: `Timed ${s}`, dateAcquired: '2021-03-04T15:16:17.123456Z', cost: 7.125 });
    books.costly = await legacyBook(reader, { title: `Costly ${s}`, dateAcquired: '', cost: 4.5 });
    books.negative = await legacyBook(reader, { title: `Negative ${s}`, dateAcquired: '2017-07-07', cost: -5 });
    books.tiny = await legacyBook(reader, { title: `Tiny ${s}`, dateAcquired: '2013-03-03', cost: 0.004 });
    books.badDate = await legacyBook(reader, { title: `Bad date ${s}`, dateAcquired: '01/02/2020' });
    books.backwards = await legacyBook(reader, { title: `Backwards ${s}`, dateAcquired: '2020-05-05', dateRemoved: '2020-01-01' });
    books.orphanRemoval = await legacyBook(reader, { title: `Orphan ${s}`, dateAcquired: '', dateRemoved: '2020-01-01' });
    books.impossible = await legacyBook(reader, { title: `Impossible ${s}`, dateAcquired: '2021-02-29T10:00:00.000Z' });
    books.shared = await legacyBook(reader, { title: `Shared ${s}`, dateAcquired: '2016-06-06', cost: 3 });
    books.otherShared = await legacyBook(otherReader, { title: `Shared ${s}`, dateAcquired: '2014-04-04', cost: 20, recommended: true });
    books.scroll = await legacyBook(reader, { title: `Scroll ${s}`, format: 'Scroll' });
    ownerless.push(insertOwnerlessLegacyBook({ title: `Ownerless ${s}`, author }));
    await runCatalog();

    // Before the migration, the Reader recorded a Copies copy in the new app, and the
    // other Reader recommended the Shared Work there.
    existingEntryId = (
      await json<{ id: string }>(
        await request('/api/library-entries', { method: 'POST', cookie: reader.cookie, body: { editionId: editionOf('copyA') } }),
        201
      )
    ).id;
    await json(
      await request(`/api/library-entries/${existingEntryId}/holding-periods`, {
        method: 'POST',
        cookie: reader.cookie,
        body: { type: 'owned', startedOn: '2015-05-05' },
      }),
      201
    );
    await json(
      await request('/api/recommendations', {
        method: 'POST',
        cookie: otherReader.cookie,
        body: { workId: catalog.get(books.otherShared)!.workId, source: 'A friend' },
      }),
      201
    );
    // A row added after the catalog stage ran waits for it.
    books.late = await legacyBook(reader, { title: `Late ${s}`, dateAcquired: '2023-03-03' });
    preview = await report();
  });

  afterAll(() => {
    deleteFixtures([admin, reader, otherReader]);
    deleteLegacyBooks(ownerless);
  });

  it('previews which rows are ready, waiting for the catalog or excluded, writing nothing', async () => {
    expect(preview.remaining - before.remaining).toBe(18);
    expect(preview.waitingForCatalog - before.waitingForCatalog).toBe(2); // the Scroll in catalog review, and Late
    expect(preview.ownerless - before.ownerless).toBe(1);
    expect(preview.migrated).toBe(before.migrated);
    expect(preview.legacyRows).toBe(
      preview.ownerless + preview.waitingForCatalog + preview.remaining + preview.migrated + preview.review
    );
    const entries = await json<Entry[]>(await request('/api/library-entries', { cookie: reader.cookie }));
    expect(entries.map((entry) => entry.id)).toEqual([existingEntryId]);
    expect(await json<Recommendation[]>(await request('/api/recommendations', { cookie: reader.cookie }))).toEqual([]);
  });

  it('resumes a stopped run without processing any row twice', async () => {
    expect(await runLibrary(1)).toHaveLength(1);
    await runLibraryToCompletion();
    expect(await runLibrary()).toEqual([]);
    after = await report();
    expect(after.migrated - before.migrated).toBe(14);
    expect(after.review - before.review).toBe(4);
    expect(after.remaining).toBe(0);
    expect(after.legacyRows).toBe(after.ownerless + after.waitingForCatalog + after.remaining + after.migrated + after.review);
  });

  it('migrates an acquisition as an active Owned Holding with its cost in GBP', async () => {
    const entry = await entryFor('active');
    expect(entry?.holdingPeriods).toEqual([
      expect.objectContaining({
        type: 'owned',
        startedOn: '2019-05-06',
        endedOn: null,
        endReason: null,
        acquisitionCost: { amount: '12.34', currency: 'GBP' },
      }),
    ]);
    expect(outcome('active')).toMatchObject({ status: 'migrated', warnings: [] });
  });

  it('migrates a removed copy as a Removed Holding with no reason, keeping its entry', async () => {
    const entry = await entryFor('removed');
    expect(entry?.holdingPeriods).toEqual([
      expect.objectContaining({
        type: 'owned',
        startedOn: '2018-01-02',
        endedOn: '2020-03-04',
        endReason: null,
        acquisitionCost: null, // a legacy cost of 0 was a blank cost
      }),
    ]);
    const page = await request(`/library/${entry!.id}`, { cookie: reader.cookie });
    expect(await page.text()).toContain('Removed on 2020-03-04');
  });

  it('gives an unowned row a Library Entry with no Holding', async () => {
    expect((await entryFor('unowned'))?.holdingPeriods).toEqual([]);
    expect((await entryFor('costly'))?.holdingPeriods).toEqual([]);
    expect(outcome('costly').warnings).toEqual(['cost_without_holding']);
  });

  it('turns "Recommended to me" into one Recommendation per Work with unknown source and date', async () => {
    expect((await entryFor('suggested'))?.holdingPeriods).toEqual([]);
    expect((await entryFor('suggestedEbook'))?.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2022-02-02', acquisitionCost: { amount: '5.00', currency: 'GBP' } }),
    ]);
    const workId = catalog.get(books.suggested)!.workId;
    expect(catalog.get(books.suggestedEbook)!.workId).toBe(workId);
    expect(editionOf('suggestedEbook')).not.toBe(editionOf('suggested'));
    const recommendations = await json<Recommendation[]>(await request('/api/recommendations', { cookie: reader.cookie }));
    expect(recommendations).toEqual([expect.objectContaining({ workId, source: null, date: null })]);
  });

  it('keeps every copy when several rows share an Edition, and flags identical and existing ones', async () => {
    const entry = await entryFor('copyA');
    expect(entry?.id).toBe(existingEntryId);
    const holdings = entry!.holdingPeriods.map((holding) => `${holding.startedOn} ${holding.acquisitionCost?.amount ?? '-'}`);
    expect(holdings.sort()).toEqual(['2015-05-05 -', '2015-05-05 9.99', '2015-05-05 9.99', '2021-01-01 11.00']);
    expect(new Set(entry?.holdingPeriods.map((holding) => holding.id)).size).toBe(4);
    expect(outcome('copyA').warnings).toEqual(['duplicate_holding', 'entry_has_other_holdings']);
    expect(outcome('copyB').warnings).toEqual(['duplicate_holding', 'entry_has_other_holdings']);
    expect(outcome('copyC').warnings).toEqual(['entry_has_other_holdings']);
  });

  it('flags a timestamped acquisition, an uneven cost and an invalid cost', async () => {
    expect((await entryFor('timed'))?.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2021-03-04', acquisitionCost: { amount: '7.13', currency: 'GBP' } }),
    ]);
    expect(outcome('timed').warnings.sort()).toEqual(['acquired_time_of_day', 'uneven_cost']);
    expect((await entryFor('negative'))?.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2017-07-07', acquisitionCost: null }),
    ]);
    expect(outcome('negative').warnings).toEqual(['invalid_cost']);
    expect((await entryFor('tiny'))?.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2013-03-03', acquisitionCost: null }),
    ]);
    expect(outcome('tiny').warnings).toEqual(['invalid_cost']);
  });

  it('reconciles the representative rows in explicit totals', () => {
    const delta = (key: keyof Report) => (after[key] as number) - (before[key] as number);
    expect(delta('entriesCreated')).toBe(11); // 14 rows: the Copies rows reuse the Reader's entry
    expect(delta('ownedHoldings')).toBe(11);
    expect(delta('removedHoldings')).toBe(1);
    expect(delta('unowned')).toBe(3); // Unowned, Suggested and Costly
    expect(delta('recommendedOnly')).toBe(1);
    expect(delta('costsRecorded')).toBe(8);
    expect(delta('recommendations')).toBe(2);
    expect(after.warningCounts.duplicate_holding - (before.warningCounts.duplicate_holding ?? 0)).toBe(2);
  });

  it('holds rows whose dates cannot make a Holding for review, writing nothing for them', async () => {
    expect(outcome('badDate')).toMatchObject({ status: 'review', reviewReason: 'unreadable_acquisition_date' });
    expect(outcome('backwards')).toMatchObject({ status: 'review', reviewReason: 'removed_before_acquired' });
    expect(outcome('orphanRemoval')).toMatchObject({ status: 'review', reviewReason: 'removed_without_acquisition' });
    expect(outcome('impossible')).toMatchObject({ status: 'review', reviewReason: 'unreadable_acquisition_date' });
    for (const name of ['badDate', 'backwards', 'orphanRemoval', 'impossible']) {
      expect(await entryFor(name), name).toBeUndefined();
    }
    const listed = after.attention.find((row) => row.bookId === books.backwards);
    expect(listed).toMatchObject({ title: `Backwards ${s}`, status: 'review' });
  });

  it('migrates a fixed row once it is returned to the queue, and a late row once the catalog links it', async () => {
    await json(await request(`/api/books/${books.backwards}`, { method: 'PUT', cookie: reader.cookie, body: { dateRemoved: '2020-09-09' } }));
    const { requeued } = await json<{ requeued: number }>(
      await request('/api/admin/backfills/library/recheck', { method: 'POST', cookie: admin.cookie })
    );
    expect(requeued).toBeGreaterThanOrEqual(4);
    await runCatalog();
    await runLibraryToCompletion();
    expect(outcome('backwards').status).toBe('migrated');
    expect(outcome('badDate').status).toBe('review');

    // A row in review that the Reader deletes in the legacy app leaves the list at the next run.
    await json(await request(`/api/books/${books.orphanRemoval}`, { method: 'DELETE', cookie: reader.cookie }));
    await runLibrary();
    expect((await report()).attention.some((row) => row.bookId === books.orphanRemoval)).toBe(false);
    expect((await entryFor('backwards'))?.holdingPeriods).toEqual([
      expect.objectContaining({ startedOn: '2020-05-05', endedOn: '2020-09-09' }),
    ]);
    expect((await entryFor('late'))?.holdingPeriods).toEqual([expect.objectContaining({ startedOn: '2023-03-03' })]);
  });

  it('reports a migrated row changed since, without replaying it', async () => {
    await json(await request(`/api/books/${books.active}`, { method: 'PUT', cookie: reader.cookie, body: { cost: 15 } }));
    const changed = await report();
    expect(changed.changedSinceMigration - after.changedSinceMigration).toBe(1);
    expect(changed.attention.find((row) => row.bookId === books.active)).toMatchObject({ changed: true });
    expect(await runLibrary()).toEqual([]);
    expect((await entryFor('active'))?.holdingPeriods).toEqual([
      expect.objectContaining({ acquisitionCost: { amount: '12.34', currency: 'GBP' } }),
    ]);
  });

  it('lets a Reader delete a migrated entry, and never recreates it from later rows', async () => {
    const entry = await entryFor('removed');
    const deleted = await request(`/api/library-entries/${entry!.id}`, { method: 'DELETE', cookie: reader.cookie });
    expect(deleted.status).toBe(204);
    books.removedAgain = await legacyBook(reader, { title: `Removed ${s}`, dateAcquired: '2021-06-06' });
    await runCatalog();
    expect(editionOf('removedAgain')).toBe(editionOf('removed'));
    await runLibraryToCompletion();
    expect(outcome('removedAgain')).toMatchObject({ status: 'review', reviewReason: 'entry_deleted_by_reader' });
    expect(await entryFor('removed')).toBeUndefined();
  });

  it('reports a legacy row deleted after migration, keeping what it became', async () => {
    const earlier = await report();
    const deleted = await request(`/api/books/${books.unowned}`, { method: 'DELETE', cookie: reader.cookie });
    expect(deleted.status).toBe(200);
    const later = await report();
    expect(later.deletedSinceMigration - earlier.deletedSinceMigration).toBe(1);
    expect(later.migrated - earlier.migrated).toBe(-1);
    expect(later.entriesCreated).toBe(earlier.entriesCreated);
    expect(later.attention.find((row) => row.bookId === books.unowned)).toMatchObject({
      title: `Unowned ${s}`,
      deleted: true,
    });
    expect(await entryFor('unowned')).toBeDefined();
  });

  it('keeps each Reader’s migrated Library private', async () => {
    const mine = await entryFor('shared');
    const theirs = await entryFor('otherShared', otherReader);
    expect(mine?.id).not.toBe(theirs?.id);
    expect(mine?.holdingPeriods).toEqual([expect.objectContaining({ acquisitionCost: { amount: '3.00', currency: 'GBP' } })]);
    expect(theirs?.holdingPeriods).toEqual([expect.objectContaining({ acquisitionCost: { amount: '20.00', currency: 'GBP' } })]);
    const theirRecommendations = await json<Recommendation[]>(await request('/api/recommendations', { cookie: otherReader.cookie }));
    const workId = catalog.get(books.otherShared)!.workId;
    expect(theirRecommendations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workId, source: 'A friend' }),
        expect.objectContaining({ workId, source: null, date: null }),
      ])
    );
    expect(theirRecommendations).toHaveLength(2);
    expect(outcome('otherShared').warnings).toEqual(['reader_recommendation_exists']);
    const theirRecommendation = theirRecommendations.find((recommendation) => recommendation.source === null)!;

    expect((await request(`/api/library-entries/${theirs!.id}`, { cookie: reader.cookie })).status).toBe(404);
    expect((await request(`/api/recommendations/${theirRecommendation.id}`, { cookie: reader.cookie })).status).toBe(404);
    const holdingId = theirs!.holdingPeriods[0].id;
    const ended = await request(`/api/holding-periods/${holdingId}`, { method: 'PATCH', cookie: reader.cookie, body: { endedOn: '2024-01-01' } });
    expect(ended.status).toBe(404);
  });

  it('counts a recommended-only row even after another row recommended its Work', async () => {
    books.ownedFirst = await legacyBook(reader, { title: `Later ${s}`, dateAcquired: '2019-09-09', recommended: true });
    await runCatalog();
    await runLibraryToCompletion();
    const earlier = await report();
    books.suggestedLater = await legacyBook(reader, { title: `Later ${s}`, format: 'Ebook', dateAcquired: '', recommended: true });
    await runCatalog();
    await runLibraryToCompletion();
    const later = await report();
    expect(later.recommendedOnly - earlier.recommendedOnly).toBe(1);
    expect(later.recommendations).toBe(earlier.recommendations);
    const workId = catalog.get(books.ownedFirst)!.workId;
    const recommendations = await json<Recommendation[]>(await request(`/api/recommendations?workId=${workId}`, { cookie: reader.cookie }));
    expect(recommendations).toHaveLength(1);
  });

  it('is for administrators only', async () => {
    for (const [method, pathname] of [
      ['GET', '/api/admin/backfills/library'],
      ['POST', '/api/admin/backfills/library/run'],
      ['POST', '/api/admin/backfills/library/recheck'],
    ]) {
      expect((await request(pathname, { method })).status, `${method} ${pathname}`).toBe(401);
      expect((await request(pathname, { method, cookie: reader.cookie })).status, `${method} ${pathname}`).toBe(403);
    }
    expect((await request('/api/admin/backfills/elsewhere', { cookie: admin.cookie })).status).toBe(404);
    const tooMany = await request('/api/admin/backfills/library/run', { method: 'POST', cookie: admin.cookie, body: { limit: 6 } });
    expect(tooMany.status).toBe(400);
    const page = await request('/admin/backfills/library', { cookie: reader.cookie });
    expect(page.status).toBe(302);
    const adminPage = await request('/admin/backfills/library', { cookie: admin.cookie });
    expect(adminPage.status).toBe(200);
    expect(await adminPage.text()).toContain('Library backfill');
  });
});
