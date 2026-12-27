import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface LibraryEntryResource {
  id: string;
  createdAt: string;
  edition: {
    id: string;
    displayedTitle: string | null;
    format: string;
    progressUnit: string;
    works: { id: string; title: string }[];
  };
}

describe('Library Entries', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  const suffix = crypto.randomUUID();
  const workTitle = `Library Work ${suffix}`;
  let workId: string;
  let paperbackId: string;
  let audiobookId: string;
  let paperbackEntry: LibraryEntryResource;

  async function createEdition(body: Record<string, unknown>): Promise<string> {
    const response = await request('/api/editions', {
      method: 'POST',
      cookie: reader.cookie,
      body: { workId, ...body },
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  function addToLibrary(fixture: Fixture, editionId: unknown): Promise<Response> {
    return request('/api/library-entries', {
      method: 'POST',
      cookie: fixture.cookie,
      body: { editionId },
    });
  }

  async function listEntries(fixture: Fixture): Promise<LibraryEntryResource[]> {
    const response = await request('/api/library-entries', { cookie: fixture.cookie });
    expect(response.status).toBe(200);
    return (await response.json()) as LibraryEntryResource[];
  }

  async function page(fixture: Fixture, pathname: string, status = 200): Promise<string> {
    const response = await request(pathname, { cookie: fixture.cookie });
    expect(response.status).toBe(status);
    return response.text();
  }

  beforeAll(async () => {
    reader = await signUpFixture('library-reader');
    otherReader = await signUpFixture('library-other-reader');
    const work = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title: workTitle },
    });
    expect(work.status).toBe(201);
    workId = ((await work.json()) as { id: string }).id;
    paperbackId = await createEdition({
      displayedTitle: `Library Paperback ${suffix}`,
      format: 'print',
      progressUnit: 'page',
    });
    audiobookId = await createEdition({ format: 'audiobook', progressUnit: 'time_position' });
  });

  afterAll(() => {
    deleteFixtures([reader, otherReader]);
  });

  it('requires a session for every Library route', async () => {
    expect((await request('/api/library-entries')).status).toBe(401);
    expect(
      (await request('/api/library-entries', { method: 'POST', body: { editionId: paperbackId } }))
        .status
    ).toBe(401);
    expect((await request(`/api/library-entries/${crypto.randomUUID()}`)).status).toBe(401);
    for (const pathname of ['/library', `/library/${crypto.randomUUID()}`]) {
      const response = await request(pathname);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/login');
    }
  });

  it('adds an Edition only when the Reader asks', async () => {
    const editionPage = await page(reader, `/editions/${paperbackId}`);
    expect(editionPage).toContain('Add to my Library');
    expect(await listEntries(reader)).toEqual([]);
    expect(await page(reader, '/library')).toContain('data-field="library-empty"');

    const added = await addToLibrary(reader, paperbackId);
    expect(added.status).toBe(201);
    paperbackEntry = (await added.json()) as LibraryEntryResource;
    expect(paperbackEntry).toMatchObject({
      edition: {
        id: paperbackId,
        displayedTitle: `Library Paperback ${suffix}`,
        format: 'print',
        works: [{ id: workId, title: workTitle }],
      },
    });

    const fetched = await request(`/api/library-entries/${paperbackEntry.id}`, {
      cookie: reader.cookie,
    });
    expect(fetched.status).toBe(200);
    expect(await fetched.json()).toEqual(paperbackEntry);
  });

  it('names each author once, in order, on every Edition of a Work', async () => {
    const collector = await signUpFixture('library-authors');
    try {
      const created = await request('/api/works', {
        method: 'POST', cookie: collector.cookie, body: { title: `Shared Work ${suffix}` },
      });
      const { id: sharedId } = (await created.json()) as { id: string };
      const credits = [`Zed ${suffix}`, `Ann ${suffix}`].map((name) => ({ name, role: 'author' }));
      for (const body of [...credits, { name: `Ed ${suffix}`, role: 'editor' }]) {
        const credited = await request(`/api/works/${sharedId}/contributions`, {
          method: 'POST', cookie: collector.cookie, body,
        });
        expect(credited.status).toBe(201);
      }
      for (const edition of [
        { format: 'print', progressUnit: 'page' },
        { format: 'audiobook', progressUnit: 'time_position' },
      ]) {
        const { id } = (await (await request('/api/editions', {
          method: 'POST', cookie: collector.cookie, body: { workId: sharedId, ...edition },
        })).json()) as { id: string };
        expect((await addToLibrary(collector, id)).status).toBe(201);
      }
      const entries = await listEntries(collector);
      expect(entries).toHaveLength(2);
      for (const { edition } of entries) {
        expect(edition.works).toEqual([{
          id: sharedId, title: `Shared Work ${suffix}`, authors: [`Ann ${suffix}`, `Zed ${suffix}`],
        }]);
      }
    } finally {
      deleteFixtures([collector]);
    }
  });

  it('resolves repeated adds to the one enduring Library Entry', async () => {
    const again = await addToLibrary(reader, paperbackId);
    expect(again.status).toBe(200);
    expect(((await again.json()) as LibraryEntryResource).id).toBe(paperbackEntry.id);

    const concurrent = await Promise.all([
      addToLibrary(reader, audiobookId),
      addToLibrary(reader, audiobookId),
    ]);
    expect(concurrent.map((response) => response.status).sort()).toEqual([200, 201]);
    const ids = await Promise.all(
      concurrent.map(async (response) => ((await response.json()) as LibraryEntryResource).id)
    );
    expect(ids[0]).toBe(ids[1]);

    const entries = await listEntries(reader);
    expect(entries.filter((entry) => entry.edition.id === paperbackId)).toHaveLength(1);
    expect(entries.filter((entry) => entry.edition.id === audiobookId)).toHaveLength(1);
  });

  it('shows Library Entries that have no Holding Period', async () => {
    const library = await page(reader, '/library');
    expect(library).toContain(`href="/library/${paperbackEntry.id}"`);
    expect(library).toContain('No Holding Period recorded');

    const detail = await page(reader, `/library/${paperbackEntry.id}`);
    expect(detail).toContain(`Library Paperback ${suffix}`);
    // The title and format read as separate words, not "PaperbackPrint".
    expect(detail).toMatch(/<\/a> <span[^>]*data-field="edition-format"[^>]*>\s*Print\s*</);
    expect(detail).toContain(`href="/editions/${paperbackId}"`);
    expect(detail).toContain(`href="/works/${workId}"`);
    expect(detail).toMatch(/data-field="holding-status"[^>]*>\s*No Holding Period recorded\s*</);

    const editionPage = await page(reader, `/editions/${paperbackId}`);
    expect(editionPage).toContain(`href="/library/${paperbackEntry.id}"`);
    expect(editionPage).not.toContain('Add to my Library');
  });

  it('starts no reading activity when an Edition is added', async () => {
    const attempts = await request('/api/reading-attempts', {
      cookie: reader.cookie,
    });
    expect(attempts.status).toBe(200);
    expect(await attempts.json()).toEqual([]);
    const data = await request('/api/data-export', { cookie: reader.cookie });
    expect(data.status).toBe(200);
    expect(await data.json()).toMatchObject({ readingSessions: [], legacy: { books: [], readingSessions: [] } });
  });

  it('keeps each Reader’s Library private', async () => {
    expect(await listEntries(otherReader)).toEqual([]);
    const foreign = await request(`/api/library-entries/${paperbackEntry.id}`, {
      cookie: otherReader.cookie,
    });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: 'Library Entry not found' });

    const foreignPage = await page(otherReader, `/library/${paperbackEntry.id}`, 404);
    expect(foreignPage).not.toContain(`Library Paperback ${suffix}`);
    expect(await page(otherReader, '/library')).not.toContain(paperbackEntry.id);
    expect(await page(otherReader, `/editions/${paperbackId}`)).toContain('Add to my Library');

    const ownCopy = await addToLibrary(otherReader, paperbackId);
    expect(ownCopy.status).toBe(201);
    const otherEntry = (await ownCopy.json()) as LibraryEntryResource;
    expect(otherEntry.id).not.toBe(paperbackEntry.id);
    expect((await listEntries(otherReader)).map((entry) => entry.id)).toEqual([otherEntry.id]);
    expect(await page(otherReader, `/editions/${paperbackId}`)).toContain(
      `href="/library/${otherEntry.id}"`
    );
    expect(await page(reader, `/editions/${paperbackId}`)).toContain(
      `href="/library/${paperbackEntry.id}"`
    );
  });

  it('rejects a missing or unknown Edition', async () => {
    const before = await listEntries(reader);
    const missing = await addToLibrary(reader, undefined);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'Edition is required' });
    const unknown = await addToLibrary(reader, crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Edition not found' });
    expect(await listEntries(reader)).toEqual(before);
  });

  it('reports a missing Edition on the Library page instead of failing', async () => {
    const response = await request('/library', {
      method: 'POST',
      cookie: reader.cookie,
      body: { editionId: paperbackId },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/role="alert"[\s\S]*Edition is required/);
  });

  it('adds an Edition from its catalog page', async () => {
    const editionId = await createEdition({ format: 'ebook', progressUnit: 'page' });
    const added = await request('/library', {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ editionId }),
    });
    expect(added.status).toBe(302);
    const location = added.headers.get('location') ?? '';
    expect(location).toMatch(/^\/library\/[0-9a-f-]{36}$/);
    expect(await page(reader, `/editions/${editionId}`)).toContain(`href="${location}"`);
  });
});
