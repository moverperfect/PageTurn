import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface LinkedWork {
  id: string;
  title: string;
}

interface WorkResource extends LinkedWork {
  adaptedFrom: LinkedWork[];
  adaptations: LinkedWork[];
  subjects: { name: string }[];
  contributions: { contributor: { name: string } }[];
}

interface EditionResource {
  id: string;
  contents: { workId: string; abridged: boolean }[];
}

describe('Abridged Edition Contents and Adaptations', () => {
  let reader: Fixture;
  const suffix = crypto.randomUUID();
  let novel: WorkResource;
  let abridgedEdition: EditionResource;
  let fullEdition: EditionResource;
  let musical: WorkResource;
  let castRecordingId: string;

  async function json<T>(response: Response, status: number): Promise<T> {
    expect(response.status).toBe(status);
    return (await response.json()) as T;
  }

  function post(pathname: string, body: unknown): Promise<Response> {
    return request(pathname, { method: 'POST', cookie: reader.cookie, body });
  }

  async function createWork(title: string): Promise<WorkResource> {
    return json<WorkResource>(await post('/api/works', { title }), 201);
  }

  async function getWork(id: string): Promise<WorkResource> {
    return json<WorkResource>(await request(`/api/works/${id}`, { cookie: reader.cookie }), 200);
  }

  async function getEdition(id: string): Promise<EditionResource> {
    return json<EditionResource>(
      await request(`/api/editions/${id}`, { cookie: reader.cookie }),
      200
    );
  }

  async function page(pathname: string): Promise<string> {
    const response = await request(pathname, { cookie: reader.cookie });
    expect(response.status).toBe(200);
    return response.text();
  }

  function setAbridged(editionId: string, workId: string, body: unknown, cookie = reader.cookie) {
    return request(`/api/editions/${editionId}/contents/${workId}`, {
      method: 'PATCH',
      cookie,
      body,
    });
  }

  beforeAll(async () => {
    reader = await signUpFixture('adaptation-reader');
    novel = await createWork(`The Whale ${suffix}`);
  });

  afterAll(() => {
    deleteFixtures([reader]);
  });

  it('classifies an Edition Content as Abridged without changing its Work', async () => {
    abridgedEdition = await json<EditionResource>(
      await post('/api/editions', {
        displayedTitle: `The Whale, abridged ${suffix}`,
        format: 'print',
        progressUnit: 'page',
        contents: [{ workId: novel.id, abridged: true }],
      }),
      201
    );
    fullEdition = await json<EditionResource>(
      await post('/api/editions', {
        workId: novel.id,
        displayedTitle: `The Whale, complete ${suffix}`,
        format: 'print',
        progressUnit: 'page',
      }),
      201
    );
    const shorthand = await json<EditionResource>(
      await post('/api/editions', {
        workId: novel.id,
        abridged: true,
        format: 'audiobook',
        progressUnit: 'time_position',
      }),
      201
    );
    expect(shorthand.contents).toMatchObject([{ workId: novel.id, abridged: true }]);

    expect((await getEdition(abridgedEdition.id)).contents).toMatchObject([
      { workId: novel.id, abridged: true },
    ]);
    expect((await getEdition(fullEdition.id)).contents).toMatchObject([
      { workId: novel.id, abridged: false },
    ]);

    const editionPage = await page(`/editions/${abridgedEdition.id}`);
    expect(editionPage).toMatch(/data-field="content-abridged"[^>]*>\s*Abridged\s*</);
    expect(editionPage).toContain(`href="/works/${novel.id}"`);
    expect(await page(`/editions/${fullEdition.id}`)).not.toContain('data-field="content-abridged"');

    const workPage = await page(`/works/${novel.id}`);
    const abridgedItem = workPage.slice(workPage.indexOf(`href="/editions/${abridgedEdition.id}"`));
    expect(abridgedItem.slice(0, abridgedItem.indexOf('</li>'))).toContain(
      'data-field="edition-abridged"'
    );
    const fullItem = workPage.slice(workPage.indexOf(`href="/editions/${fullEdition.id}"`));
    expect(fullItem.slice(0, fullItem.indexOf('</li>'))).not.toContain(
      'data-field="edition-abridged"'
    );
  });

  it('changes the Abridged classification later, by API and from the Edition view', async () => {
    const marked = await json<EditionResource>(
      await setAbridged(fullEdition.id, novel.id, { abridged: true }),
      200
    );
    expect(marked.contents).toMatchObject([{ workId: novel.id, abridged: true }]);
    const cleared = await json<EditionResource>(
      await setAbridged(fullEdition.id, novel.id, { abridged: false }),
      200
    );
    expect(cleared.contents).toMatchObject([{ workId: novel.id, abridged: false }]);

    const toggled = await request(`/editions/${fullEdition.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'abridged', workId: novel.id, abridged: 'true' }),
    });
    expect(toggled.status).toBe(200);
    expect(await toggled.text()).toContain('data-field="content-abridged"');
    expect((await getEdition(fullEdition.id)).contents[0].abridged).toBe(true);
    await setAbridged(fullEdition.id, novel.id, { abridged: false });
  });

  it('guards the Abridged classification', async () => {
    const other = await createWork(`Not included ${suffix}`);
    const notIncluded = await setAbridged(fullEdition.id, other.id, { abridged: true });
    expect(await json(notIncluded, 404)).toEqual({ error: 'That Work is not in this Edition' });
    const invalid = await setAbridged(fullEdition.id, novel.id, { abridged: 'sometimes' });
    expect(await json(invalid, 400)).toEqual({ error: 'Abridged must be true or false' });
    for (const body of [{}, { abridged: null }, { abridged: 'true' }, { abridged: 1 }]) {
      const rejected = await setAbridged(fullEdition.id, novel.id, body);
      expect(await json(rejected, 400)).toEqual({ error: 'Abridged must be true or false' });
    }
    const unknownEdition = await setAbridged(crypto.randomUUID(), novel.id, { abridged: true });
    expect(await json(unknownEdition, 404)).toEqual({ error: 'Edition not found' });
    const anonymous = await request(`/api/editions/${fullEdition.id}/contents/${novel.id}`, {
      method: 'PATCH',
      body: { abridged: true },
    });
    expect(anonymous.status).toBe(401);

    const appended = await json<EditionResource>(
      await post(`/api/editions/${fullEdition.id}/contents`, { workId: other.id, abridged: true }),
      201
    );
    expect(appended.contents).toMatchObject([
      { workId: novel.id, abridged: false },
      { workId: other.id, abridged: true },
    ]);
  });

  it('links an Adaptation to its source as a separate Work', async () => {
    musical = await createWork(`The Whale: A Musical ${suffix}`);
    const linked = await post(`/api/works/${musical.id}/sources`, { sourceWorkId: novel.id });
    expect((await json<WorkResource>(linked, 201)).adaptedFrom).toEqual([
      { id: novel.id, title: novel.title },
    ]);
    const again = await post(`/api/works/${musical.id}/sources`, { sourceWorkId: novel.id });
    expect((await json<WorkResource>(again, 200)).adaptedFrom).toHaveLength(1);

    expect((await getWork(novel.id)).adaptations).toEqual([
      { id: musical.id, title: musical.title },
    ]);
    expect((await getWork(novel.id)).adaptedFrom).toEqual([]);

    const musicalPage = await page(`/works/${musical.id}`);
    expect(musicalPage).toMatch(/data-field="adapted-from"[\s\S]*?href="\/works\/[^"]+"/);
    expect(musicalPage).toContain(`href="/works/${novel.id}"`);
    const novelPage = await page(`/works/${novel.id}`);
    expect(novelPage).toMatch(new RegExp(`data-field="adaptations"[\\s\\S]*?href="/works/${musical.id}"`));
  });

  it('gives an Adaptation its own Editions, Contributors and Subjects', async () => {
    const edition = await json<EditionResource>(
      await post('/api/editions', {
        workId: musical.id,
        displayedTitle: `Cast recording ${suffix}`,
        format: 'audiobook',
        progressUnit: 'time_position',
      }),
      201
    );
    await json(await post(`/api/works/${musical.id}/contributions`, { name: 'A Composer', role: 'author' }), 201);
    await json(await post(`/api/works/${musical.id}/subjects`, { name: 'Musicals' }), 201);

    const adapted = await getWork(musical.id);
    expect(adapted.subjects.map((subject) => subject.name)).toEqual(['Musicals']);
    expect(adapted.contributions.map((credit) => credit.contributor.name)).toEqual(['A Composer']);
    const source = await getWork(novel.id);
    expect(source.subjects).toEqual([]);
    expect(source.contributions).toEqual([]);

    castRecordingId = edition.id;
    expect(await page(`/works/${musical.id}`)).toContain(`href="/editions/${edition.id}"`);
    expect(await page(`/works/${novel.id}`)).not.toContain(`href="/editions/${edition.id}"`);
  });

  it('rejects self, reversed, cyclic and unknown Adaptation links', async () => {
    const cycleError = {
      error: 'That source is already an Adaptation of this Work, so the link would make a cycle',
    };
    const self = await post(`/api/works/${novel.id}/sources`, { sourceWorkId: novel.id });
    expect(await json(self, 400)).toEqual({ error: 'A Work cannot be an Adaptation of itself' });
    const reversed = await post(`/api/works/${novel.id}/sources`, { sourceWorkId: musical.id });
    expect(await json(reversed, 409)).toEqual(cycleError);

    // The musical adapts the novel; a film adapts the musical; the novel cannot adapt the film.
    const film = await createWork(`The Whale, filmed ${suffix}`);
    await json(await post(`/api/works/${film.id}/sources`, { sourceWorkId: musical.id }), 201);
    const longCycle = await post(`/api/works/${novel.id}/sources`, { sourceWorkId: film.id });
    expect(await json(longCycle, 409)).toEqual(cycleError);
    expect((await getWork(novel.id)).adaptedFrom).toEqual([]);

    // Two Works linked to each other at the same moment: only one link survives.
    const [left, right] = await Promise.all([createWork(`Left ${suffix}`), createWork(`Right ${suffix}`)]);
    const raced = await Promise.all([
      post(`/api/works/${left.id}/sources`, { sourceWorkId: right.id }),
      post(`/api/works/${right.id}/sources`, { sourceWorkId: left.id }),
    ]);
    expect(raced.map((response) => response.status).sort()).toEqual([201, 409]);
    const unknownSource = await post(`/api/works/${musical.id}/sources`, {
      sourceWorkId: crypto.randomUUID(),
    });
    expect(await json(unknownSource, 404)).toEqual({ error: 'Work not found' });
    const missing = await post(`/api/works/${musical.id}/sources`, {});
    expect(await json(missing, 400)).toEqual({ error: 'Work is required' });
    const anonymous = await request(`/api/works/${musical.id}/sources`, {
      method: 'POST',
      body: { sourceWorkId: novel.id },
    });
    expect(anonymous.status).toBe(401);
  });

  it('removes only the link, keeping both Works and their Editions', async () => {
    const removed = await request(`/api/works/${musical.id}/sources/${novel.id}`, {
      method: 'DELETE',
      cookie: reader.cookie,
    });
    expect((await json<WorkResource>(removed, 200)).adaptedFrom).toEqual([]);
    expect((await getWork(novel.id)).adaptations).toEqual([]);
    expect((await getWork(musical.id)).title).toBe(musical.title);
    expect((await getEdition(abridgedEdition.id)).contents[0].workId).toBe(novel.id);
    expect((await getEdition(castRecordingId)).contents[0].workId).toBe(musical.id);

    const again = await request(`/api/works/${musical.id}/sources/${novel.id}`, {
      method: 'DELETE',
      cookie: reader.cookie,
    });
    expect(await json(again, 404)).toEqual({
      error: 'That Work is not a source of this Adaptation',
    });
  });

  it('explains an unknown source on the Create Adaptation page', async () => {
    const html = await page(`/works/new?adaptationOf=${crypto.randomUUID()}`);
    expect(html).toMatch(/role="alert"[\s\S]*The source Work for this Adaptation was not found/);
  });

  it('creates an Adaptation from its source Work and unlinks it from the Work view', async () => {
    const form = await page(`/works/new?adaptationOf=${novel.id}`);
    expect(form).toContain('data-field="adaptation-of"');
    expect(form).toContain(`an Adaptation of <a href="/works/${novel.id}">`);
    const created = await request(`/works/new?adaptationOf=${novel.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ title: `The Whale, retold ${suffix}`, firstPublicationDate: '' }),
    });
    expect(created.status).toBe(302);
    const adaptationId = (created.headers.get('location') ?? '').replace('/works/', '');
    expect((await getWork(adaptationId)).adaptedFrom).toEqual([
      { id: novel.id, title: novel.title },
    ]);

    const unlinked = await request(`/works/${adaptationId}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'remove-source', sourceWorkId: novel.id }),
    });
    expect(unlinked.status).toBe(303);
    expect(unlinked.headers.get('location')).toBe(`/works/${adaptationId}#adaptations`);
    expect((await getWork(adaptationId)).adaptedFrom).toEqual([]);
    expect((await getWork(novel.id)).title).toBe(novel.title);
  });
});
