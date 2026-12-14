import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface EntryResponse {
  id: string;
  edition: { id: string; works: { title: string }[] };
}

describe('library workflow', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  const title = `Acceptance Novel ${crypto.randomUUID()}`;
  let editionId: string;

  beforeAll(async () => {
    reader = await signUpFixture('reader');
    otherReader = await signUpFixture('other-reader');
    const work = await request('/api/works', { method: 'POST', cookie: reader.cookie, body: { title } });
    expect(work.status).toBe(201);
    const workId = ((await work.json()) as { id: string }).id;
    const edition = await request('/api/editions', {
      method: 'POST',
      cookie: reader.cookie,
      body: { workId, format: 'print', progressUnit: 'page' },
    });
    expect(edition.status).toBe(201);
    editionId = ((await edition.json()) as { id: string }).id;
  });

  afterAll(() => {
    deleteFixtures([reader, otherReader]);
  });

  it('lets a Reader add an Edition to their Library', async () => {
    const response = await request('/api/library-entries', {
      method: 'POST',
      cookie: reader.cookie,
      body: { editionId },
    });
    expect(response.status).toBe(201);
    const created = (await response.json()) as EntryResponse;
    expect(created.edition.id).toBe(editionId);
  });

  it('lists the entry through the API for its owning Reader', async () => {
    const response = await request('/api/library-entries', { cookie: reader.cookie });
    expect(response.status).toBe(200);
    const entries = (await response.json()) as EntryResponse[];
    expect(entries.flatMap((entry) => entry.edition.works.map((work) => work.title))).toContain(title);
  });

  it('renders the entry on the Library page', async () => {
    const response = await request('/library', { cookie: reader.cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(title);
  });

  it('keeps spaces around links in the Library introduction and shared footer', async () => {
    const response = await request('/library', { cookie: reader.cookie });
    const html = await response.text();
    expect.soft(html).toMatch(/Find Editions to add in the\s+<a [^>]*>Catalog<\/a>\./);
    expect.soft(html).toMatch(/Catalog suggestions from\s+<a [^>]*>Open Library<\/a>/);
  });

  it("keeps the entry out of another Reader's Library", async () => {
    const response = await request('/api/library-entries', { cookie: otherReader.cookie });
    expect(response.status).toBe(200);
    const entries = (await response.json()) as EntryResponse[];
    expect(entries.flatMap((entry) => entry.edition.works.map((work) => work.title))).not.toContain(title);
  });
});
