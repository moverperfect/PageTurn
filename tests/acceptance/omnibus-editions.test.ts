import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface WorkResource {
  id: string;
  title: string;
}

interface EditionContentResource {
  workId: string;
  sortOrder: number;
  startPosition: number | null;
  endPosition: number | null;
  abridged: boolean;
}

interface EditionResource {
  id: string;
  displayedTitle: string | null;
  format: string;
  progressUnit: string;
  editionLength: number | null;
  contents: EditionContentResource[];
}

const ORDER_ERROR =
  "Edition Contents must be in position order: a Work's positions cannot come before those of a Work listed ahead of it";

describe('Editions containing several Works', () => {
  let reader: Fixture;
  let omnibus: EditionResource;
  const suffix = crypto.randomUUID();
  const works: Record<'aspen' | 'birch' | 'cedar' | 'willow', WorkResource> = {} as never;

  async function createWork(title: string): Promise<WorkResource> {
    const response = await request('/api/works', {
      method: 'POST',
      cookie: reader.cookie,
      body: { title },
    });
    expect(response.status).toBe(201);
    return (await response.json()) as WorkResource;
  }

  async function createEdition(body: Record<string, unknown>): Promise<Response> {
    return request('/api/editions', { method: 'POST', cookie: reader.cookie, body });
  }

  async function appendContent(editionId: string, body: Record<string, unknown>): Promise<Response> {
    return request(`/api/editions/${editionId}/contents`, {
      method: 'POST',
      cookie: reader.cookie,
      body,
    });
  }

  async function editionId(response: Response): Promise<string> {
    expect(response.status).toBe(201);
    return ((await response.json()) as EditionResource).id;
  }

  async function page(pathname: string): Promise<string> {
    const response = await request(pathname, { cookie: reader.cookie });
    expect(response.status).toBe(200);
    return response.text();
  }

  /** The list items of the `<ul data-field=...>` on a rendered page, in order. */
  function listItems(html: string, field: string): string[] {
    const start = html.indexOf(`data-field="${field}"`);
    expect(start).toBeGreaterThan(-1);
    const list = html.slice(start, html.indexOf('</ul>', start));
    return list.split('<li').slice(1);
  }

  function linkedIds(items: string[], prefix: string): string[] {
    return items.flatMap((item) => {
      const match = new RegExp(`href="/${prefix}/([^"]+)"`).exec(item);
      return match ? [match[1]] : [];
    });
  }

  async function getEdition(id: string): Promise<EditionResource> {
    const response = await request(`/api/editions/${id}`, { cookie: reader.cookie });
    expect(response.status).toBe(200);
    return (await response.json()) as EditionResource;
  }

  beforeAll(async () => {
    reader = await signUpFixture('omnibus-reader');
    works.aspen = await createWork(`Aspen ${suffix}`);
    works.birch = await createWork(`Birch ${suffix}`);
    works.cedar = await createWork(`Cedar ${suffix}`);
    works.willow = await createWork(`Willow ${suffix}`);
  });

  afterAll(() => {
    deleteFixtures([reader]);
  });

  it('keeps an omnibus Edition’s Works in the configured order with optional ranges', async () => {
    const created = await createEdition({
      displayedTitle: `Field Notes ${suffix}`,
      format: 'print',
      progressUnit: 'page',
      editionLength: 120,
      contents: [
        { workId: works.cedar.id, startPosition: 1, endPosition: 20 },
        { workId: works.aspen.id, startPosition: 21, endPosition: 48 },
        { workId: works.birch.id },
      ],
    });
    expect(created.status).toBe(201);
    omnibus = (await created.json()) as EditionResource;

    const fetched = await getEdition(omnibus.id);
    expect(fetched.displayedTitle).toBe(`Field Notes ${suffix}`);
    expect(fetched.contents).toEqual([
      { workId: works.cedar.id, sortOrder: 0, startPosition: 1, endPosition: 20, abridged: false },
      { workId: works.aspen.id, sortOrder: 1, startPosition: 21, endPosition: 48, abridged: false },
      { workId: works.birch.id, sortOrder: 2, startPosition: null, endPosition: null, abridged: false },
    ]);
  });

  it('lists the omnibus’s Works in the configured order on the Edition view', async () => {
    const items = listItems(await page(`/editions/${omnibus.id}`), 'edition-contents');
    expect(linkedIds(items, 'works')).toEqual([works.cedar.id, works.aspen.id, works.birch.id]);
    expect(items[0]).toContain('Pages 1–20');
    expect(items[1]).toContain('Pages 21–48');
    expect(items[2]).not.toContain('data-field="content-range"');
  });

  it('identifies the omnibus from each included Work’s view, and only theirs', async () => {
    const standalone = await createEdition({
      workId: works.aspen.id,
      displayedTitle: `Aspen alone ${suffix}`,
      format: 'ebook',
      progressUnit: 'page',
    });
    const standaloneId = await editionId(standalone);

    for (const work of [works.cedar, works.birch]) {
      const editions = linkedIds(listItems(await page(`/works/${work.id}`), 'editions'), 'editions');
      expect(editions).toEqual([omnibus.id]);
    }
    const aspenEditions = linkedIds(
      listItems(await page(`/works/${works.aspen.id}`), 'editions'),
      'editions'
    );
    expect(aspenEditions.sort()).toEqual([omnibus.id, standaloneId].sort());

    const willow = await page(`/works/${works.willow.id}`);
    expect(willow).toContain('data-field="editions-empty"');
    expect(willow).not.toContain(omnibus.id);
  });

  it('appends a Work after an Edition’s existing Edition Contents', async () => {
    const appended = await appendContent(omnibus.id, {
      workId: works.willow.id,
      startPosition: 49,
      endPosition: 120,
    });
    expect(appended.status).toBe(201);
    expect((await getEdition(omnibus.id)).contents.map((content) => content.workId)).toEqual([
      works.cedar.id,
      works.aspen.id,
      works.birch.id,
      works.willow.id,
    ]);

    const again = await appendContent(omnibus.id, { workId: works.willow.id });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'That Work is already in this Edition' });
  });

  it('guards appending: authentication, unknown Editions and Works, position order', async () => {
    const anonymous = await request(`/api/editions/${omnibus.id}/contents`, {
      method: 'POST',
      body: { workId: works.willow.id },
    });
    expect(anonymous.status).toBe(401);

    const unknownEdition = await appendContent(crypto.randomUUID(), { workId: works.willow.id });
    expect(unknownEdition.status).toBe(404);
    expect(await unknownEdition.json()).toEqual({ error: 'Edition not found' });

    const singleId = await editionId(
      await createEdition({ workId: works.cedar.id, format: 'print', progressUnit: 'page' })
    );
    const unknownWork = await appendContent(singleId, { workId: crypto.randomUUID() });
    expect(unknownWork.status).toBe(404);
    expect(await unknownWork.json()).toEqual({ error: 'Work not found' });

    // The omnibus's furthest known position is now page 120.
    const backwards = await appendContent(omnibus.id, {
      workId: (await createWork(`Late ${suffix}`)).id,
      endPosition: 119,
    });
    expect(backwards.status).toBe(400);
    expect(await backwards.json()).toEqual({ error: ORDER_ERROR });
  });

  it.each([
    [
      'an end before its start',
      [{ startPosition: 30, endPosition: 20 }],
      'End position cannot come before start position',
    ],
    [
      'a position beyond the Edition Length',
      [{ startPosition: 1, endPosition: 121 }],
      'Positions cannot exceed the Edition Length',
    ],
    [
      'a fractional page',
      [{ startPosition: 1.5 }],
      'Start position must be a whole page number of at least 1',
    ],
    ['page zero', [{ endPosition: 0 }], 'End position must be a whole page number of at least 1'],
    ['Works out of position order', [{ startPosition: 40 }, { startPosition: 10 }], ORDER_ERROR],
    [
      'overlapping ranges',
      [{ startPosition: 1, endPosition: 20 }, { startPosition: 10, endPosition: 30 }],
      ORDER_ERROR,
    ],
    [
      'a Work ending before the one ahead of it starts',
      [{ startPosition: 40 }, { endPosition: 20 }],
      ORDER_ERROR,
    ],
    ['a hexadecimal page', [{ startPosition: '0x10' }], 'Start position must be a whole page number of at least 1'],
    ['an exponent page', [{ endPosition: '1e2' }], 'End position must be a whole page number of at least 1'],
  ])('rejects a print Edition with %s and creates nothing', async (_label, ranges, error) => {
    const title = `Rejected ${crypto.randomUUID()}`;
    const contentWorks = [works.aspen, works.birch];
    const response = await createEdition({
      displayedTitle: title,
      format: 'print',
      progressUnit: 'page',
      editionLength: 120,
      contents: ranges.map((range, index) => ({ workId: contentWorks[index].id, ...range })),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    for (const work of contentWorks) {
      expect(await page(`/works/${work.id}`)).not.toContain(title);
    }
  });

  it('rejects malformed Edition Contents', async () => {
    const base = { format: 'print', progressUnit: 'page' };
    const cases: [Record<string, unknown>, number, string][] = [
      [{ ...base, contents: [] }, 400, 'Edition Contents must list at least one Work'],
      [
        { ...base, workId: works.aspen.id, contents: [{ workId: works.birch.id }] },
        400,
        'Give either a Work or Edition Contents, not both',
      ],
      [
        { ...base, contents: [{ workId: works.aspen.id }, { workId: works.aspen.id }] },
        400,
        'A Work can appear only once in an Edition',
      ],
      [{ ...base, contents: [{ startPosition: 1 }] }, 400, 'Work is required'],
      [
        { ...base, contents: [{ workId: works.aspen.id }, { workId: crypto.randomUUID() }] },
        404,
        'Work not found',
      ],
    ];
    for (const [body, status, error] of cases) {
      const response = await createEdition(body);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
    }
  });

  it('lets neighbouring Works share a boundary page and treats blank positions as unknown', async () => {
    const shared = await getEdition(
      await editionId(
        await createEdition({
          format: 'print',
          progressUnit: 'page',
          contents: [
            { workId: works.aspen.id, startPosition: '1', endPosition: '20' },
            { workId: works.birch.id, startPosition: 20, endPosition: '  ' },
          ],
        })
      )
    );
    expect(shared.contents).toEqual([
      { workId: works.aspen.id, sortOrder: 0, startPosition: 1, endPosition: 20, abridged: false },
      { workId: works.birch.id, sortOrder: 1, startPosition: 20, endPosition: null, abridged: false },
    ]);

    const onePage = await appendContent(shared.id, {
      workId: works.cedar.id,
      startPosition: '21.0',
      endPosition: 21,
    });
    expect(onePage.status).toBe(201);
    const items = listItems(await page(`/editions/${shared.id}`), 'edition-contents');
    expect(items[2]).toContain('Page 21');
    expect(items[2]).not.toContain('Pages');
  });

  it('stores every Work of a large anthology in order', async () => {
    const pieces = await Promise.all(
      Array.from({ length: 20 }, (_, index) => createWork(`Piece ${index} ${suffix}`))
    );
    const anthology = await getEdition(
      await editionId(
        await createEdition({
          format: 'print',
          progressUnit: 'page',
          contents: pieces.map((piece, index) => ({ workId: piece.id, startPosition: index + 1 })),
        })
      )
    );
    expect(anthology.contents.map((content) => content.workId)).toEqual(
      pieces.map((piece) => piece.id)
    );
  });

  it('finds every Work of a 101-Work Edition by its identifier', async () => {
    const pieces: WorkResource[] = [];
    for (let index = 0; index < 101; index += 1) {
      pieces.push(await createWork(`Collected ${index} ${suffix}`));
    }
    const isbn = `97800${String(Date.now()).slice(-8)}`;
    const anthologyId = await editionId(
      await createEdition({
        format: 'print',
        progressUnit: 'page',
        contents: pieces.map((piece) => ({ workId: piece.id })),
      })
    );
    const identified = await request(`/api/editions/${anthologyId}/identifiers`, {
      method: 'POST',
      cookie: reader.cookie,
      body: { namespace: 'isbn_13', value: isbn },
    });
    expect(identified.status).toBe(201);
    // The last Work falls in the second batch of a 100-ID lookup.
    const classified = await request(`/api/works/${pieces[100].id}/subjects`, {
      method: 'POST',
      cookie: reader.cookie,
      body: { name: `Late Subject ${suffix}` },
    });
    expect(classified.status).toBe(201);

    const search = await request(`/api/works?q=${isbn}`, { cookie: reader.cookie });
    expect(search.status).toBe(200);
    const found = (await search.json()) as {
      works: (WorkResource & { subjects: { name: string }[] })[];
    };
    expect(found.works.map((work) => work.id)).toEqual(pieces.map((piece) => piece.id));
    expect(found.works[100].subjects.map((subject) => subject.name)).toEqual([
      `Late Subject ${suffix}`,
    ]);
  });

  it('keeps Time Position ranges in elapsed seconds for a multi-Work audiobook', async () => {
    const created = await createEdition({
      displayedTitle: `Spoken Collection ${suffix}`,
      format: 'audiobook',
      progressUnit: 'time_position',
      editionLength: 36000,
      contents: [
        { workId: works.birch.id, startPosition: 0, endPosition: 19930 },
        { workId: works.willow.id, startPosition: 19930 },
      ],
    });
    const audiobookId = await editionId(created);
    expect((await getEdition(audiobookId)).contents).toEqual([
      { workId: works.birch.id, sortOrder: 0, startPosition: 0, endPosition: 19930, abridged: false },
      { workId: works.willow.id, sortOrder: 1, startPosition: 19930, endPosition: null, abridged: false },
    ]);

    const html = await page(`/editions/${audiobookId}`);
    expect(html).toMatch(/data-field="edition-length"[^>]*>\s*10:00:00\s*</);
    const items = listItems(html, 'edition-contents');
    expect(items[0]).toContain('00:00:00–05:32:10');
    expect(items[1]).toContain('From 05:32:10');

    const fractional = await createEdition({
      format: 'audiobook',
      progressUnit: 'time_position',
      contents: [{ workId: works.birch.id, startPosition: 12.5 }],
    });
    expect(fractional.status).toBe(400);
    expect(await fractional.json()).toEqual({
      error: 'Start position must be a whole number of seconds',
    });
  });

  it('lets a Reader find and add a Work from the Edition view', async () => {
    const handBuiltId = await editionId(
      await createEdition({
        workId: works.cedar.id,
        displayedTitle: `Built by hand ${suffix}`,
        format: 'print',
        progressUnit: 'page',
      })
    );

    const search = await page(
      `/editions/${handBuiltId}?workQuery=${encodeURIComponent(`Birch ${suffix}`)}`
    );
    expect(search).toContain(`value="${works.birch.id}"`);
    expect(search).not.toContain(`<option value="${works.cedar.id}"`);

    const added = await request(
      `/editions/${handBuiltId}?workQuery=${encodeURIComponent(`Birch ${suffix}`)}`,
      {
        method: 'POST',
        cookie: reader.cookie,
        form: new URLSearchParams({
          intent: 'content',
          workId: works.birch.id,
          startPosition: '',
          endPosition: '',
        }),
      }
    );
    expect(added.status).toBe(200);
    const items = listItems(await added.text(), 'edition-contents');
    expect(linkedIds(items, 'works')).toEqual([works.cedar.id, works.birch.id]);
  });
});

