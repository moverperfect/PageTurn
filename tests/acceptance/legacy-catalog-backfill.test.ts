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

interface Outcome {
  bookId: string;
  status: 'linked' | 'review';
  reviewReason: string | null;
  workId: string | null;
  editionId: string | null;
  matchedBy: string | null;
  workCreated: boolean;
  editionCreated: boolean;
  warnings: string[];
  legacyFacts: Record<string, unknown>;
}

interface Report {
  legacyRows: number;
  linked: number;
  review: number;
  remaining: number;
  attentionTotal: number;
  attention: Outcome[];
  warningCounts: Record<string, number>;
  remainingFormats: { format: string; rows: number; editionFormat: string | null }[];
}

/** A valid ISBN-13 ending in random digits, unique per run. */
function isbn13(): string {
  const body = `978${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

/** A valid ISBN-13 with the 979 prefix (it has no ISBN-10 form). */
function isbn13of979(): string {
  const body = `979${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

/** A valid ISBN-10 whose check digit is X. */
function isbn10EndingX(): string {
  for (;;) {
    const body = String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
    const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (10 - index), 0);
    if ((11 - (sum % 11)) % 11 === 10) {
      return `${body}X`;
    }
  }
}

function check13(twelve: string): string {
  const sum = [...twelve].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return String((10 - (sum % 10)) % 10);
}

/** The ISBN-13 form of an ISBN-10. */
function toIsbn13(isbn10Value: string): string {
  const twelve = `978${isbn10Value.slice(0, 9)}`;
  return `${twelve}${check13(twelve)}`;
}

/** A valid ISBN-10, unique per run. */
function isbn10(): string {
  for (;;) {
    const body = String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
    const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (10 - index), 0);
    const check = (11 - (sum % 11)) % 11;
    if (check < 10) {
      return `${body}${check}`;
    }
  }
}

describe('legacy catalog backfill', () => {
  let admin: Fixture;
  let reader: Fixture;
  let otherReader: Fixture;
  const s = crypto.randomUUID().slice(0, 8);
  const outcomes = new Map<string, Outcome>();
  const ownerless: string[] = [];
  const books: Record<string, string> = {};
  const paperbackIsbn = isbn13();
  const identifiedIsbn = isbn10();
  const creditedIsbn = isbn13();
  const authoredIsbn = isbn13();
  const editedIsbn = isbn13();
  const conflictIsbn10 = isbn10();
  let identifiedEditionId: string;
  let identifiedWorkId: string;
  let creditedWorkId: string;
  let authoredWorkId: string;
  let editedWorkId: string;

  async function json<T>(response: Response, status = 200): Promise<T> {
    expect(response.status).toBe(status);
    return (await response.json()) as T;
  }

  async function legacyBook(fixture: Fixture, book: Record<string, unknown>): Promise<string> {
    const created = await json<{ id: string }>(
      await request('/api/books', {
        method: 'POST',
        cookie: fixture.cookie,
        body: {
          author: '',
          format: 'Physical',
          pageCount: 0,
          isbn: '',
          authorSex: 'Unknown',
          recommended: false,
          genre: '',
          publishedYear: 0,
          publisher: '',
          dateAcquired: '2011-11-11',
          dateRemoved: null,
          cost: 987.65,
          startingPage: 0,
          finished: false,
          ...book,
        },
      }),
      201
    );
    return created.id;
  }

  async function catalog<T>(pathname: string, body: unknown, status = 201): Promise<T> {
    return json<T>(await request(pathname, { method: 'POST', cookie: reader.cookie, body }), status);
  }

  async function report(): Promise<Report> {
    return json<Report>(await request('/api/admin/backfills/catalog', { cookie: admin.cookie }));
  }

  /** Runs batches until no legacy row is left, recording every outcome. */
  async function runToCompletion(): Promise<void> {
    for (;;) {
      const { outcomes: batch } = await json<{ outcomes: Outcome[] }>(
        await request('/api/admin/backfills/catalog/run', {
          method: 'POST',
          cookie: admin.cookie,
          body: { limit: 25 },
        })
      );
      for (const outcome of batch) {
        outcomes.set(outcome.bookId, outcome);
      }
      if (batch.length === 0) {
        return;
      }
    }
  }

  function outcome(name: string): Outcome {
    const found = outcomes.get(books[name]);
    expect(found, name).toBeDefined();
    return found!;
  }

  beforeAll(async () => {
    admin = await signUpFixture('backfill-admin');
    reader = await signUpFixture('backfill-reader');
    otherReader = await signUpFixture('backfill-other-reader');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);

    // Catalog records that legacy rows will meet.
    const identified = await catalog<{ id: string }>('/api/works', { title: `Identified ${s}` });
    identifiedWorkId = identified.id;
    const edition = await catalog<{ id: string }>('/api/editions', {
      workId: identified.id,
      format: 'print',
      progressUnit: 'page',
    });
    identifiedEditionId = edition.id;
    await catalog(`/api/editions/${edition.id}/identifiers`, {
      namespace: 'isbn_10',
      value: identifiedIsbn,
    });
    // An authorless Work and an authored Work, each with an identified Edition.
    for (const [title, isbn, credit] of [
      [`Credited ${s}`, creditedIsbn, null],
      [`Authored ${s}`, authoredIsbn, { name: `Real Author ${s}`, role: 'author' }],
      [`Edited ${s}`, editedIsbn, { name: `Only Editor ${s}`, role: 'editor' }],
    ] as const) {
      const work = await catalog<{ id: string }>('/api/works', { title });
      if (credit) {
        await catalog(`/api/works/${work.id}/contributions`, credit, 201);
      }
      if (title.startsWith('Credited')) creditedWorkId = work.id;
      if (title.startsWith('Authored')) authoredWorkId = work.id;
      if (title.startsWith('Edited')) editedWorkId = work.id;
      const identifiedEdition = await catalog<{ id: string }>('/api/editions', {
        workId: work.id,
        format: 'print',
        progressUnit: 'page',
      });
      await catalog(`/api/editions/${identifiedEdition.id}/identifiers`, { namespace: 'isbn_13', value: isbn });
    }
    // An ISBN-10 on one Edition and its ISBN-13 form on another: conflicting evidence.
    for (const [namespace, value] of [
      ['isbn_10', conflictIsbn10],
      ['isbn_13', toIsbn13(conflictIsbn10)],
    ] as const) {
      const work = await catalog<{ id: string }>('/api/works', { title: `Conflict ${namespace} ${s}` });
      const conflictEdition = await catalog<{ id: string }>('/api/editions', {
        workId: work.id,
        format: 'print',
        progressUnit: 'page',
      });
      await catalog(`/api/editions/${conflictEdition.id}/identifiers`, { namespace, value });
    }
    const decoy = await catalog<{ id: string }>('/api/works', { title: `Incoming ${s}` });
    await catalog(`/api/works/${decoy.id}/contributions`, { name: `Incoming Author ${s}`, role: 'author' }, 201);
    for (let twin = 0; twin < 2; twin += 1) {
      const work = await catalog<{ id: string }>('/api/works', { title: `Twin ${s}` });
      await catalog(`/api/works/${work.id}/contributions`, { name: `Twin Author ${s}`, role: 'author' }, 201);
    }

    books.paperback = await legacyBook(reader, {
      title: `The Left Hand ${s}`,
      author: `Ursula Tester ${s}`,
      format: 'Physical',
      pageCount: 320,
      isbn: paperbackIsbn,
      authorSex: 'F',
      genre: `Speculative ${s}`,
      publishedYear: 1974,
      publisher: `Harper ${s}`,
    });
    const shared = { title: `Shared Copy ${s}`, author: `Shared Author ${s}`, pageCount: 210, publisher: `Shared Press ${s}`, publishedYear: 2001 };
    books.sharedA = await legacyBook(reader, shared);
    books.sharedB = await legacyBook(otherReader, shared);
    books.kindle = await legacyBook(reader, { ...shared, format: 'Kindle' });
    books.audio = await legacyBook(reader, { ...shared, format: 'Audiobook' });
    books.identified = await legacyBook(reader, {
      title: `Incoming ${s}`,
      author: `Incoming Author ${s}`,
      isbn: identifiedIsbn,
      genre: `Withheld Subject ${s}`,
    });
    books.titleAndFormatMismatch = await legacyBook(reader, {
      title: `Elsewhere ${s}`,
      author: `Elsewhere Author ${s}`,
      format: 'Audiobook',
      isbn: identifiedIsbn,
    });
    books.edited = await legacyBook(reader, {
      title: `Edited ${s}`,
      author: `Writer One ${s} & Writer Two ${s}`,
      isbn: editedIsbn,
    });
    books.conflict = await legacyBook(reader, {
      title: `Conflict ${s}`,
      author: `Conflict Author ${s}`,
      isbn: conflictIsbn10,
    });
    books.multiAuthor = await legacyBook(reader, {
      title: `Four Hands ${s}`,
      author: `Lane${s}, Jo & Kim${s}; Pat${s} and Lee${s}`,
    });
    books.reordered = await legacyBook(reader, {
      title: `FOUR HANDS ${s}`,
      author: `Lee${s} & Pat${s} & Kim${s} & Lane${s}, Jo`,
    });
    books.subset = await legacyBook(reader, { title: `Four Hands ${s}`, author: `Kim${s}` });
    books.ambiguous = await legacyBook(reader, { title: `Twin ${s}`, author: `Twin Author ${s}` });
    books.unknownFormat = await legacyBook(reader, { title: `Scroll ${s}`, author: `Scribe ${s}`, format: `Scroll ${s}` });
    books.badIsbn = await legacyBook(reader, { title: `Bad ISBN ${s}`, author: `Typo ${s}`, isbn: '9780000000000' });
    books.credited = await legacyBook(reader, { title: `Credited ${s}`, author: `Credit Author ${s}`, isbn: creditedIsbn, genre: `Credited Subject ${s}` });
    books.authored = await legacyBook(reader, { title: `Authored ${s}`, author: `Other Author ${s}`, isbn: authoredIsbn });
    books.isbn979 = await legacyBook(reader, { title: `New Prefix ${s}`, author: `Prefix Author ${s}`, isbn: isbn13of979() });
    books.isbnX = await legacyBook(reader, { title: `Check X ${s}`, author: `Check Author ${s}`, isbn: isbn10EndingX() });
    books.diaryA = await legacyBook(reader, { title: `Untitled Diary ${s}` });
    books.diaryB = await legacyBook(otherReader, { title: `untitled diary ${s}` });
    books.duplicateAuthor = await legacyBook(reader, {
      title: `Echo ${s}`,
      author: `Echo Author ${s} & echo author ${s}`,
    });
    books.farYear = await legacyBook(reader, { title: `Far Future ${s}`, author: `Seer ${s}`, publishedYear: 12000 });
    const blank = insertOwnerlessLegacyBook({ title: '   ', author: `Nobody ${s}` });
    const unowned = insertOwnerlessLegacyBook({
      title: `Orphan ${s}`,
      author: `Orphan Author ${s}`,
      format: 'E-book',
      pageCount: 150,
    });
    ownerless.push(blank, unowned);
    books.blank = blank;
    books.ownerless = unowned;
  });

  afterAll(() => {
    deleteLegacyBooks(ownerless);
    deleteFixtures([admin, reader, otherReader]);
  });

  it('is for administrators only', async () => {
    for (const [method, pathname] of [
      ['GET', '/api/admin/backfills/catalog'],
      ['POST', '/api/admin/backfills/catalog/run'],
      ['POST', '/api/admin/backfills/catalog/recheck'],
    ]) {
      expect((await request(pathname, { method })).status).toBe(401);
      expect((await request(pathname, { method, cookie: reader.cookie })).status).toBe(403);
    }
    const page = await request('/admin/backfills/catalog', { cookie: reader.cookie });
    expect(page.status).toBe(302);
  });

  it('previews legacy rows without changing anything', async () => {
    const before = await report();
    expect(before.remaining).toBeGreaterThanOrEqual(Object.keys(books).length);
    expect(before.remainingFormats).toContainEqual({ format: `Scroll ${s}`, rows: 1, editionFormat: null });
    expect(await report()).toEqual(before);
    const search = await json<{ works: { title: string }[] }>(
      await request(`/api/works?q=${encodeURIComponent(`Left Hand ${s}`)}`, { cookie: reader.cookie })
    );
    expect(search.works).toEqual([]);
    const page = await request('/admin/backfills/catalog', { cookie: admin.cookie });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Run next batch');
    expect(html).toMatch(/data-field="remaining"[^>]*>\s*\d+\s*</);
  });

  it('resumes after a partial run and balances its totals', async () => {
    const { outcomes: first, report: after } = await json<{ outcomes: Outcome[]; report: Report }>(
      await request('/api/admin/backfills/catalog/run', {
        method: 'POST',
        cookie: admin.cookie,
        body: { limit: 1 },
      })
    );
    expect(first).toHaveLength(1);
    outcomes.set(first[0].bookId, first[0]);
    expect(after.legacyRows).toBe(after.linked + after.review + after.remaining);

    await runToCompletion();
    const done = await report();
    expect(done.remaining).toBe(0);
    expect(done.legacyRows).toBe(done.linked + done.review);
    expect(done.attentionTotal).toBeGreaterThanOrEqual(done.review);
    for (const name of Object.keys(books)) {
      expect(outcomes.has(books[name]), name).toBe(true);
    }

    const again = await json<{ outcomes: Outcome[] }>(
      await request('/api/admin/backfills/catalog/run', { method: 'POST', cookie: admin.cookie })
    );
    expect(again.outcomes).toEqual([]);
    expect(await report()).toEqual(done);
  });

  it('turns a legacy row into a Work, Edition, author Contribution, Subject and identifier', async () => {
    const result = outcome('paperback');
    expect(result).toMatchObject({ status: 'linked', matchedBy: 'new', workCreated: true, editionCreated: true, warnings: [] });
    expect(result.legacyFacts).toMatchObject({ authorSex: 'F', publishedYear: 1974, pageCount: 320, isbn: paperbackIsbn });
    expect(JSON.stringify(result)).not.toMatch(/987\.65|2011-11-11/);

    const work = await json<{
      title: string;
      contributions: { role: string; contributor: { name: string } }[];
      subjects: { name: string; provenance: string | null }[];
    }>(await request(`/api/works/${result.workId}`, { cookie: reader.cookie }));
    expect(work.title).toBe(`The Left Hand ${s}`);
    expect(work.contributions.map((credit) => [credit.role, credit.contributor.name])).toEqual([
      ['author', `Ursula Tester ${s}`],
    ]);
    expect(work.subjects).toMatchObject([{ name: `Speculative ${s}`, provenance: 'legacy' }]);

    const edition = await json<Record<string, unknown>>(
      await request(`/api/editions/${result.editionId}`, { cookie: reader.cookie })
    );
    expect(edition).toMatchObject({
      displayedTitle: `The Left Hand ${s}`,
      format: 'print',
      progressUnit: 'page',
      editionLength: 320,
      publisher: `Harper ${s}`,
      publicationDate: '1974',
      contents: [{ workId: result.workId }],
      identifiers: [{ namespace: 'isbn_13', value: paperbackIsbn, provenance: 'legacy' }],
    });
    const page = await request(`/editions/${result.editionId}`, { cookie: reader.cookie });
    expect(await page.text()).toContain('1974');
  });

  it('shares one Edition between identical rows and separates formats under one Work', async () => {
    const [a, b, kindle, audio] = ['sharedA', 'sharedB', 'kindle', 'audio'].map(outcome);
    expect(a.editionId).toBe(b.editionId);
    expect([a.workCreated, b.workCreated]).toContain(false);
    for (const variant of [b, kindle, audio]) {
      expect(variant.workId).toBe(a.workId);
    }
    expect(new Set([a.editionId, kindle.editionId, audio.editionId]).size).toBe(3);
    const kindleEdition = await json<Record<string, unknown>>(
      await request(`/api/editions/${kindle.editionId}`, { cookie: reader.cookie })
    );
    expect(kindleEdition).toMatchObject({ format: 'ebook', progressUnit: 'page', editionLength: 210 });
    const audioEdition = await json<Record<string, unknown>>(
      await request(`/api/editions/${audio.editionId}`, { cookie: reader.cookie })
    );
    expect(audioEdition).toMatchObject({ format: 'audiobook', progressUnit: 'time_position', editionLength: null });
    expect(audio.warnings).toContain('audiobook_page_count');
  });

  it('lets identifier evidence win over title and author matches', async () => {
    expect(outcome('identified')).toMatchObject({
      status: 'linked',
      matchedBy: 'identifier',
      workId: identifiedWorkId,
      editionId: identifiedEditionId,
      workCreated: false,
      editionCreated: false,
    });
    expect(outcome('identified').warnings).toContain('identifier_title_mismatch');
    // The titles disagree (a likely mistyped identifier), so the shared Work is left as it is.
    const identified = await json<{ contributions: unknown[]; subjects: unknown[] }>(
      await request(`/api/works/${identifiedWorkId}`, { cookie: reader.cookie })
    );
    expect(identified.contributions).toEqual([]);
    expect(identified.subjects).toEqual([]);
    // A different title in another format as well: too uncertain to link.
    expect(outcome('titleAndFormatMismatch')).toMatchObject({
      status: 'review',
      reviewReason: 'identifier_title_and_format_mismatch',
    });
    // The two ISBN forms name different Editions: conflicting evidence goes to review.
    expect(outcome('conflict')).toMatchObject({ status: 'review', reviewReason: 'identifier_conflict' });

    // A Work credited only to an editor keeps that credit alone; the disagreement is reported.
    expect(outcome('edited')).toMatchObject({ matchedBy: 'identifier', workId: editedWorkId });
    expect(outcome('edited').warnings).toContain('identifier_author_mismatch');
    const edited = await json<{ contributions: { role: string; contributor: { name: string } }[] }>(
      await request(`/api/works/${editedWorkId}`, { cookie: reader.cookie })
    );
    expect(edited.contributions.map((credit) => [credit.role, credit.contributor.name])).toEqual([
      ['editor', `Only Editor ${s}`],
    ]);

    // Same title, Work with no authors: the legacy author and Subject are added.
    expect(outcome('credited')).toMatchObject({ matchedBy: 'identifier', workId: creditedWorkId, warnings: [] });
    const credited = await json<{
      contributions: { contributor: { name: string } }[];
      subjects: { name: string; provenance: string | null }[];
    }>(await request(`/api/works/${creditedWorkId}`, { cookie: reader.cookie }));
    expect(credited.contributions.map((credit) => credit.contributor.name)).toEqual([`Credit Author ${s}`]);
    expect(credited.subjects).toMatchObject([{ name: `Credited Subject ${s}`, provenance: 'legacy' }]);

    // Same title, different author: reported, and the Work keeps its own credit.
    expect(outcome('authored')).toMatchObject({ matchedBy: 'identifier', workId: authoredWorkId });
    expect(outcome('authored').warnings).toContain('identifier_author_mismatch');
    const authored = await json<{ contributions: { contributor: { name: string } }[] }>(
      await request(`/api/works/${authoredWorkId}`, { cookie: reader.cookie })
    );
    expect(authored.contributions.map((credit) => credit.contributor.name)).toEqual([`Real Author ${s}`]);

    expect(outcome('badIsbn').warnings).toContain('unusable_isbn');
    for (const [name, namespace] of [['isbn979', 'isbn_13'], ['isbnX', 'isbn_10']] as const) {
      const edition = await json<{ identifiers: { namespace: string; provenance: string | null }[] }>(
        await request(`/api/editions/${outcome(name).editionId}`, { cookie: reader.cookie })
      );
      expect(edition.identifiers).toMatchObject([{ namespace, provenance: 'legacy' }]);
    }
  });

  it('matches later rows by identifier across ISBN forms, separating formats', async () => {
    // Added after the paperback was linked: its ISBN on an audiobook, and the same book's ISBN-10.
    books.audioWithPrintIsbn = await legacyBook(reader, {
      title: `The Left Hand ${s}`,
      author: `Ursula Tester ${s}`,
      format: 'Audiobook',
      isbn: paperbackIsbn,
    });
    await runToCompletion();
    // Another Reader's copy of the same audiobook, with the same print identifier.
    books.audioWithPrintIsbnAgain = await legacyBook(otherReader, {
      title: `The Left Hand ${s}`,
      author: `Ursula Tester ${s}`,
      format: 'Audiobook',
      isbn: paperbackIsbn,
    });
    const nine = paperbackIsbn.slice(3, 12);
    const isbn10Sum = [...nine].reduce((total, digit, index) => total + Number(digit) * (10 - index), 0);
    const isbn10Check = (11 - (isbn10Sum % 11)) % 11;
    books.isbn10 = await legacyBook(otherReader, {
      title: `The Left Hand ${s}`,
      author: `Ursula Tester ${s}`,
      isbn: `${nine}${isbn10Check === 10 ? 'X' : isbn10Check}`,
    });
    await runToCompletion();

    expect(outcome('isbn10')).toMatchObject({
      matchedBy: 'identifier',
      workId: outcome('paperback').workId,
      editionId: outcome('paperback').editionId,
      editionCreated: false,
    });
    // The ISBN-10 form is recorded on the Edition alongside the ISBN-13.
    const paperbackEdition = await json<{ identifiers: { namespace: string; provenance: string | null }[] }>(
      await request(`/api/editions/${outcome('paperback').editionId}`, { cookie: reader.cookie })
    );
    expect(paperbackEdition.identifiers.map((identifier) => identifier.namespace).sort()).toEqual([
      'isbn_10',
      'isbn_13',
    ]);

    const audio = outcome('audioWithPrintIsbn');
    expect(audio).toMatchObject({ matchedBy: 'identifier', workId: outcome('paperback').workId, editionCreated: true });
    expect(audio.editionId).not.toBe(outcome('paperback').editionId);
    expect(audio.warnings).toContain('identifier_format_mismatch');
    const edition = await json<Record<string, unknown>>(
      await request(`/api/editions/${audio.editionId}`, { cookie: reader.cookie })
    );
    expect(edition).toMatchObject({ format: 'audiobook', progressUnit: 'time_position', identifiers: [] });
    expect(outcome('audioWithPrintIsbnAgain')).toMatchObject({ editionId: audio.editionId, editionCreated: false });
  });

  it('lets two simultaneous runs link each row once', async () => {
    const fresh = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((index) =>
        legacyBook(reader, { title: `Concurrent ${index} ${s}`, author: `Concurrent Author ${s}` })
      )
    );
    const runs = await Promise.all(
      [0, 1].map(() =>
        request('/api/admin/backfills/catalog/run', { method: 'POST', cookie: admin.cookie, body: { limit: 25 } })
      )
    );
    const seen: string[] = [];
    for (const run of runs) {
      for (const result of (await json<{ outcomes: Outcome[] }>(run)).outcomes) {
        seen.push(result.bookId);
        outcomes.set(result.bookId, result);
      }
    }
    await runToCompletion();
    expect(new Set(seen).size).toBe(seen.length);
    const works = await json<{ works: { title: string }[] }>(
      await request(`/api/works?q=${encodeURIComponent(`Concurrent`)}`, { cookie: reader.cookie })
    );
    for (const index of [1, 2, 3, 4, 5, 6]) {
      expect(works.works.filter((work) => work.title === `Concurrent ${index} ${s}`)).toHaveLength(1);
    }
    for (const id of fresh) {
      expect(outcomes.get(id)?.status).toBe('linked');
    }
  });

  it('pages the rows needing attention and rejects a malformed run request', async () => {
    const all = await report();
    const past = await json<Report>(
      await request(`/api/admin/backfills/catalog?attentionOffset=${all.attentionTotal + 10}`, { cookie: admin.cookie })
    );
    expect(past.attention).toEqual([]);
    expect(past.attentionTotal).toBe(all.attentionTotal);
    for (const rawJson of ['{not json', '25', '[25]', '"x"']) {
      const malformed = await request('/api/admin/backfills/catalog/run', {
        method: 'POST',
        cookie: admin.cookie,
        rawJson,
      });
      expect(malformed.status, rawJson).toBe(400);
    }
  });

  it('never matches a row with no author on its title alone', async () => {
    const diaries = [outcome('diaryA'), outcome('diaryB')];
    expect(diaries.map((row) => row.status).sort()).toEqual(['linked', 'review']);
    expect(diaries.find((row) => row.status === 'review')?.reviewReason).toBe('no_author_evidence');
    expect(diaries.find((row) => row.status === 'linked')?.warnings).toContain('no_author');
  });

  it('credits a repeated author once and drops an impossible year', async () => {
    const echo = await json<{ contributions: unknown[] }>(
      await request(`/api/works/${outcome('duplicateAuthor').workId}`, { cookie: reader.cookie })
    );
    expect(echo.contributions).toHaveLength(1);
    const far = outcome('farYear');
    expect(far.warnings).toContain('unusable_year');
    const edition = await json<{ publicationDate: string | null }>(
      await request(`/api/editions/${far.editionId}`, { cookie: reader.cookie })
    );
    expect(edition.publicationDate).toBeNull();
  });

  it('splits authors on "&", ";" and "and" but never on commas', async () => {
    const result = outcome('multiAuthor');
    expect(result.warnings).toContain('author_has_comma');
    const work = await json<{ contributions: { contributor: { name: string } }[] }>(
      await request(`/api/works/${result.workId}`, { cookie: reader.cookie })
    );
    expect(work.contributions.map((credit) => credit.contributor.name).sort()).toEqual(
      [`Kim${s}`, `Lane${s}, Jo`, `Lee${s}`, `Pat${s}`].sort()
    );
    // Rows are processed in id order, so either row may be the one that creates the Work.
    const pair = [result, outcome('reordered')];
    expect(outcome('reordered').workId).toBe(result.workId);
    expect(pair.map((row) => row.matchedBy).sort()).toEqual(['new', 'title_and_authors']);
    expect(pair.filter((row) => row.workCreated)).toHaveLength(1);
    expect(outcome('subset').workId).not.toBe(result.workId);
    // Whichever of the two Works came second was flagged as sharing a title.
    expect(
      ['subset', 'multiAuthor', 'reordered'].some((name) =>
        outcome(name).warnings.includes('same_title_other_authors')
      )
    ).toBe(true);
  });

  it('holds uncertain rows for review without writing catalog records', async () => {
    expect(outcome('ambiguous')).toMatchObject({ status: 'review', reviewReason: 'ambiguous_work_match', workId: null, editionId: null });
    expect(outcome('unknownFormat')).toMatchObject({ status: 'review', reviewReason: 'unknown_format' });
    expect(outcome('blank')).toMatchObject({ status: 'review', reviewReason: 'missing_title' });
    const twins = await json<{ works: { id: string }[] }>(
      await request(`/api/works?q=${encodeURIComponent(`Twin ${s}`)}`, { cookie: reader.cookie })
    );
    for (const twin of twins.works) {
      expect(await (await request(`/works/${twin.id}`, { cookie: reader.cookie })).text()).toContain(
        'data-field="editions-empty"'
      );
    }
    const scroll = await json<{ works: unknown[] }>(
      await request(`/api/works?q=${encodeURIComponent(`Scroll ${s}`)}`, { cookie: reader.cookie })
    );
    expect(scroll.works).toEqual([]);
    const attention = (await report()).attention.map((row) => row.bookId);
    expect(attention).toEqual(expect.arrayContaining([books.ambiguous, books.unknownFormat, books.blank]));
    const adminPage = await (await request('/admin/backfills/catalog', { cookie: admin.cookie })).text();
    const blankItem = adminPage.slice(adminPage.indexOf(`data-book-id="${books.blank}"`));
    expect(blankItem.slice(0, blankItem.indexOf('</li>'))).toContain('(no title)');
  });

  it('re-checks held rows after a fix, keeping linked rows as they were', async () => {
    const linkedBefore = outcome('paperback');
    expect(
      (
        await request(`/api/books/${books.unknownFormat}`, {
          method: 'PUT',
          cookie: reader.cookie,
          body: { format: 'Physical' },
        })
      ).status
    ).toBe(200);
    await runToCompletion();
    expect(outcomes.get(books.unknownFormat)?.status).toBe('review');

    const recheck = await json<{ requeued: number }>(
      await request('/api/admin/backfills/catalog/recheck', { method: 'POST', cookie: admin.cookie })
    );
    expect(recheck.requeued).toBeGreaterThanOrEqual(4);
    await runToCompletion();
    expect(outcome('unknownFormat')).toMatchObject({ status: 'linked', workCreated: true });
    expect(outcome('ambiguous').status).toBe('review');
    expect((await report()).attention.find((row) => row.bookId === books.paperback)).toBeUndefined();
    expect(outcomes.get(books.paperback)).toEqual(linkedBefore);
  });

  it('adds catalog facts from rows without an owner but assigns them to no Reader', async () => {
    const result = outcome('ownerless');
    expect(result).toMatchObject({ status: 'linked', workCreated: true });
    expect(result.warnings).toContain('no_owner');
    const edition = await json<Record<string, unknown>>(
      await request(`/api/editions/${result.editionId}`, { cookie: reader.cookie })
    );
    expect(edition).toMatchObject({ format: 'ebook', editionLength: 150 });
    for (const fixture of [reader, otherReader]) {
      const entries = await json<unknown[]>(await request('/api/library-entries', { cookie: fixture.cookie }));
      expect(entries).toEqual([]);
    }
  });

  it('keeps private legacy facts out of the report and the legacy rows unchanged', async () => {
    const body = JSON.stringify(await report());
    expect(body).not.toMatch(/987\.65|2011-11-11/);
    expect(body).not.toContain(reader.email);
    const legacy = await json<{ title: string; cost: number; dateAcquired: string }>(
      await request(`/api/books/${books.paperback}`, { cookie: reader.cookie })
    );
    expect(legacy).toMatchObject({ title: `The Left Hand ${s}`, cost: 987.65, dateAcquired: '2011-11-11' });
  });

  it('accepts year-only and year-month publication dates in the catalog', async () => {
    const work = await catalog<{ id: string; firstPublicationDate: string }>('/api/works', {
      title: `Partial ${s}`,
      firstPublicationDate: '1974',
    });
    expect(work.firstPublicationDate).toBe('1974');
    const edition = await catalog<{ publicationDate: string }>('/api/editions', {
      workId: work.id,
      format: 'print',
      progressUnit: 'page',
      publicationDate: '1974-06',
    });
    expect(edition.publicationDate).toBe('1974-06');
    const invalid = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title: `Bad date ${s}`, firstPublicationDate: '1974-13' },
    });
    expect(await json(invalid, 400)).toEqual({
      error: 'First publication date must be a date (YYYY, YYYY-MM or YYYY-MM-DD) or unknown',
    });
    const yearZero = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title: `Year zero ${s}`, firstPublicationDate: '0000-01-01' },
    });
    expect(yearZero.status).toBe(400);
  });
});
