import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface CatalogSuggestion {
  provider: string;
  workKey: string;
  editionKey: string | null;
  title: string;
  authors: string[];
}

interface CatalogSearchResponse {
  works: { id: string; title: string }[];
  suggestions: CatalogSuggestion[];
  providerError: boolean;
}

interface AcceptResponse {
  work: {
    id: string;
    title: string;
    firstPublicationDate: string | null;
    contributions: { contributor: { name: string } }[];
  };
  edition: {
    id: string;
    identifiers: { namespace: string; value: string; provenance: string | null }[];
  };
}

describe('Open Library catalog suggestions', () => {
  let reader: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('openlibrary-reader');
  });

  afterAll(() => {
    deleteFixtures([reader]);
  });

  it('keeps local search working when the provider is down', async () => {
    const localTitle = `provider-outage ${crypto.randomUUID()}`;
    const created = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title: localTitle },
    });
    expect(created.status).toBe(201);

    const search = await request(
      `/api/works?q=${encodeURIComponent('provider-outage')}`,
      { cookie: reader.cookie }
    );
    expect(search.status).toBe(200);
    const found = (await search.json()) as CatalogSearchResponse;
    expect(found.providerError).toBe(true);
    expect(found.suggestions).toEqual([]);
    expect(found.works.map((work) => work.title)).toContain(localTitle);

    const page = await request(
      `/works?q=${encodeURIComponent('provider-outage')}`,
      { cookie: reader.cookie }
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Open Library is unavailable');
    expect(html).toMatch(/Catalog suggestions include\s+<a [^>]*>Open Library<\/a>\s+data,/);
  });

  it('keeps local search working when the provider returns a malformed payload', async () => {
    const localTitle = `provider-malformed ${crypto.randomUUID()}`;
    const created = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title: localTitle },
    });
    expect(created.status).toBe(201);

    const search = await request(
      `/api/works?q=${encodeURIComponent('provider-malformed')}`,
      { cookie: reader.cookie }
    );
    expect(search.status).toBe(200);
    const found = (await search.json()) as CatalogSearchResponse;
    expect(found.providerError).toBe(true);
    expect(found.suggestions).toEqual([]);
    expect(found.works.map((work) => work.title)).toContain(localTitle);
  });

  it('returns provider suggestions without mutating the local catalog', async () => {
    const before = await request('/api/works?q=Dispossessed', {
      cookie: reader.cookie,
    });
    expect(before.status).toBe(200);
    const found = (await before.json()) as CatalogSearchResponse;
    expect(found.providerError).toBe(false);
    expect(found.suggestions.map((suggestion) => suggestion.workKey)).toContain(
      '/works/OL82586W'
    );
    expect(found.works.map((work) => work.title)).not.toContain('The Dispossessed');

    const page = await request('/works?q=Dispossessed', { cookie: reader.cookie });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('The Dispossessed');
    expect(html).toContain('Accept into catalog');
    expect(html).toContain('Ursula K. Le Guin');
  });

  it('stores accepted Work and Edition metadata locally with provenance', async () => {
    const search = await request('/api/works?q=Dispossessed', {
      cookie: reader.cookie,
    });
    const found = (await search.json()) as CatalogSearchResponse;
    const suggestion = found.suggestions.find(
      (item) => item.workKey === '/works/OL82586W'
    );
    expect(suggestion).toBeTruthy();

    const accepted = await request('/api/catalog/accept', {
      method: 'POST',
      cookie: reader.cookie,
      body: { suggestion },
    });
    expect(accepted.status).toBe(201);
    const body = (await accepted.json()) as AcceptResponse;
    expect(body.work.title).toBe('The Dispossessed');
    const correction = await request(`/api/works/${body.work.id}`, {
      method: 'PATCH', cookie: reader.cookie, body: { title: 'Proposed import correction' },
    });
    expect(correction.status).toBe(202);
    // Open Library gives the first-publication year only; it is kept as a year.
    expect(body.work.firstPublicationDate).toBe('1974');

    const impossibleYear = await request('/api/catalog/accept', {
      method: 'POST',
      cookie: reader.cookie,
      body: {
        suggestion: {
          ...suggestion,
          workKey: `/works/OL${Date.now()}W`,
          editionKey: null,
          isbn13: null,
          firstPublishYear: 0,
        },
      },
    });
    expect(impossibleYear.status).toBe(201);
    expect(((await impossibleYear.json()) as AcceptResponse).work.firstPublicationDate).toBeNull();
    expect(body.work.contributions.map((credit) => credit.contributor.name)).toContain(
      'Ursula K. Le Guin'
    );
    expect(
      body.edition.identifiers.some(
        (identifier) =>
          identifier.namespace === 'open_library' &&
          identifier.value === '/works/OL82586W' &&
          identifier.provenance === 'open_library'
      )
    ).toBe(true);
    expect(body.edition.identifiers).toEqual(expect.arrayContaining([
      { namespace: 'isbn_13', value: '9780061054884', provenance: 'open_library' },
      { namespace: 'isbn_10', value: '0061054887', provenance: 'open_library' },
      { namespace: 'open_library', value: '/books/OL1M', provenance: 'open_library' },
    ]));
    const byIsbn = await request('/api/works?q=978-0-06-105488-4', { cookie: reader.cookie });
    expect(((await byIsbn.json()) as CatalogSearchResponse).works.map((work) => work.id)).toEqual([body.work.id]);

    const after = await request('/api/works?q=Dispossessed', {
      cookie: reader.cookie,
    });
    const afterFound = (await after.json()) as CatalogSearchResponse;
    expect(afterFound.works.map((work) => work.id)).toContain(body.work.id);
    expect(afterFound.suggestions.map((item) => item.workKey)).not.toContain(
      '/works/OL82586W'
    );
  });

  async function accept(suggestion: Partial<CatalogSuggestion>) {
    const response = await request('/api/catalog/accept', {
      method: 'POST',
      cookie: reader.cookie,
      body: { suggestion: { provider: 'open_library', authors: [], ...suggestion } },
    });
    expect(response.status).toBe(201);
    return (await response.json()) as AcceptResponse;
  }
  const identifiersOf = ({ edition }: AcceptResponse) =>
    edition.identifiers.map(({ namespace, value }) => `${namespace} ${value}`).sort();

  it('saves the ISBN the Reader searched for, not the one on the cover', async () => {
    const search = async (isbn: string) =>
      (await (await request(`/api/works?q=${isbn}`, { cookie: reader.cookie })).json()) as CatalogSearchResponse;
    const { suggestions } = await search('978-0-441-47812-5');
    const accepted = await accept(suggestions[0]);
    // The edition's record lists only its ISBN-10.
    expect(identifiersOf(accepted)).toEqual([
      'isbn_10 0441478123', 'isbn_13 9780441478125', 'open_library /books/OL2M', 'open_library /works/OL2W',
    ]);
    expect((await search('0441478123')).works.map((work) => work.id)).toEqual([accepted.work.id]);
  });

  it('returns the stored Edition when PageTurn already has the ISBN', async () => {
    const title = `Already stored ${crypto.randomUUID()}`;
    const post = async (path: string, body: unknown) => {
      const response = await request(path, { method: 'POST', cookie: reader.cookie, body });
      expect(response.status).toBe(201);
      return (await response.json()) as { id: string };
    };
    const work = await post('/api/works', { title });
    const edition = await post('/api/editions', { workId: work.id, format: 'print', progressUnit: 'page' });
    await post(`/api/editions/${edition.id}/identifiers`, { namespace: 'isbn_13', value: '978-0-06-012563-9' });

    // The record lists this ISBN second, and only in its older form.
    const duplicate = `Duplicate ${crypto.randomUUID()}`;
    const accepted = await accept({ workKey: '/works/OL4W', editionKey: '/books/OL4M', title: duplicate });
    expect(accepted.work.id).toBe(work.id);
    expect(accepted.edition.id).toBe(edition.id);
    const search = await request(`/api/works?q=${encodeURIComponent(duplicate)}`, { cookie: reader.cookie });
    expect(((await search.json()) as CatalogSearchResponse).works).toEqual([]);
  });

  it('saves both forms of an ISBN when the record lists only the older one', async () => {
    expect(identifiersOf(await accept({ workKey: '/works/OL5W', editionKey: '/books/OL5M', title: 'Older book' })))
      .toEqual(['isbn_10 0261102362', 'isbn_13 9780261102361', 'open_library /books/OL5M', 'open_library /works/OL5W']);
  });

  it.each([
    ['cannot be found', '/works/OL6W', '/books/OL6M', ['open_library /books/OL6M', 'open_library /works/OL6W']],
    ['belongs to another Work', '/works/OL7W', '/books/OL5M', ['open_library /works/OL7W']],
    ['holds several Works', '/works/OL9W', '/books/OL9M', ['open_library /works/OL9W']],
    ['is not an Open Library edition', '/works/OL8W', '/../search', ['open_library /works/OL8W']],
  ])('still accepts the Work when the edition %s', async (_, workKey, editionKey, identifiers) => {
    expect(identifiersOf(await accept({ workKey, editionKey, title: `No edition ${workKey}` }))).toEqual(identifiers);
  });
});
