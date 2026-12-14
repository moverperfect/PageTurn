import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseURL, deleteFixtures, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('Catalog Merge of duplicate Editions', () => {
  const api = '/api/admin/edition-merges';
  const page = '/admin/edition-merges';
  const print = { format: 'print', progressUnit: 'page' };
  let admin: Fixture;
  let reader: Fixture;
  beforeAll(async () => {
    reader = await signUpFixture('edition-merge-reader');
    admin = await signUpFixture('edition-merge-admin');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
  });

  afterAll(() => deleteFixtures([reader, admin]));

  async function read(path: string, actor = reader) {
    const result = await request(path, { cookie: actor.cookie });
    expect(result.status, path).toBe(200);
    return result.json();
  }

  async function create(path: string, body: object, actor = reader) {
    const result = await request(path, { cookie: actor.cookie, method: 'POST', body });
    expect(result.status, path).toBe(201);
    return await result.json() as { id: string };
  }

  const work = async (title: string) =>
    (await create('/api/works', { title })).id;
  const post = (body: object, actor = admin) => request(api, { method: 'POST', cookie: actor.cookie, body });
  async function preview(canonicalId: string, duplicateId: string) {
    const response = await post({ action: 'preview', canonicalId, duplicateId });
    expect(response.status).toBe(200);
    const data = await response.json() as { token: string };
    expect(data.token).toEqual(expect.any(String));
    return { action: 'merge', canonicalId, duplicateId, token: data.token };
  }

  const edition = async (workId: string, metadata: object = {}) =>
    (await create('/api/editions', { ...print, workId, ...metadata })).id;

  it('requires an administrator and a preview of the current shared facts', async () => {
    const id = await work('New Shores');
    const keep = await edition(id);
    const retire = await edition(id);
    expect((await request(api)).status).toBe(401);
    expect((await request(api, { cookie: reader.cookie })).status).toBe(403);
    const commit = await preview(keep, retire);
    expect((await post(commit, reader)).status).toBe(403);
    await create('/api/editions/' + retire + '/identifiers', { namespace: 'oclc', value: '9928201' });
    expect((await post(commit)).status).toBe(409);
    expect(await read('/api/editions/' + retire)).toMatchObject({ id: retire });
  });

  it('merges from the admin form, retains alternative facts, moves ordered Edition Contents and redirects chains', async () => {
    const first = await work('Part one');
    const second = await work('Part two');
    const canonicalId = await edition(first, { displayedTitle: 'Collection', publisher: 'New Press' });
    const duplicateId = (await create('/api/editions', { ...print, displayedTitle: 'Sampler', publisher: 'Early Press',
      editionLength: 120, contents: [{ workId: first }, { workId: second, startPosition: 51, endPosition: 120 }],
    })).id;
    const path = '/api/editions/';
    await create(path + canonicalId + '/identifiers', { namespace: 'oclc', value: '9928202' });
    await create(path + duplicateId + '/identifiers', { namespace: 'oclc', value: '9928203', provenance: 'Index' });
    await create(path + duplicateId + '/contributions', { name: 'Example Editor', role: 'editor' });
    const selection = await request(page + '?keep=' + canonicalId + '&retire=Sampler', { cookie: admin.cookie });
    expect(await selection.text()).toContain(duplicateId);
    const form = (action: string, token = '') => request(page, {
      cookie: admin.cookie, method: 'POST', form: new URLSearchParams({ action, canonicalId, duplicateId, token }),
    });
    const html = await (await form('preview')).text();
    expect(html).toContain('Early Press');
    const token = html.match(/name="token" value="([^"]+)"/)?.[1];
    expect(token).toBeTruthy();
    expect((await form('merge', token)).status).toBe(303);
    expect(await read(path + canonicalId)).toMatchObject({
      publisher: 'New Press', editionLength: 120,
      contents: [{ workId: first }, { workId: second, startPosition: 51 }],
      identifiers: expect.arrayContaining([expect.objectContaining({ value: '9928202' }),
        expect.objectContaining({ value: '9928203', provenance: 'Index' })]),
      contributions: [{ role: 'editor' }],
    });
    const history = JSON.stringify(await read(api, admin));
    for (const value of ['Early Press', 'Sampler', '9928203']) expect(history).toContain(value);
    const latest = await edition(first);
    expect((await post(await preview(latest, canonicalId))).status).toBe(200);
    for (const prefix of [path, '/editions/']) {
      const redirect = await request(prefix + duplicateId + '?keep=1', { cookie: reader.cookie });
      expect(redirect.status).toBe(308);
      expect(new URL(redirect.headers.get('location')!, baseURL).href).toBe(baseURL + prefix + latest + '?keep=1');
    }
    expect((await request(path + duplicateId + '/identifiers', { cookie: reader.cookie, method: 'POST',
      body: { namespace: 'oclc', value: '9928204' } })).status).toBe(202);
    expect(await create('/api/library-entries', { editionId: duplicateId })).toMatchObject({ edition: { id: latest } });
  });

  it('rejects different formats, lengths, units or conflicting ranges and serializes competing confirmations', async () => {
    const id = await work('Safe duplicates');
    const keep = await edition(id, { editionLength: 80 });
    for (const other of [await edition(id, { format: 'ebook' }),
      await edition(id, { format: 'audiobook', progressUnit: 'time_position' }),
      await edition(id, { editionLength: 90 }),
      (await create('/api/editions', { ...print, contents: [{ workId: id, endPosition: 60 }] })).id]) {
      expect((await post(await preview(keep, other))).status).toBe(409);
      expect(await read('/api/editions/' + other)).toMatchObject({ id: other });
    }
    const commit = await preview(keep, await edition(id));
    const results = await Promise.all([post(commit), post(commit)]);
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    expect([404, 409]).toContain(results.find(r => r.status !== 200)?.status);
  });

  it('keeps an unpositioned Work before its neighbour when merging ordered Edition Contents', async () => {
    const a = await work('Last');
    const b = await work('Preface');
    const c = await work('First');
    const keep = await create('/api/editions', { ...print, contents: [{ workId: a, startPosition: 51, endPosition: 80 }] });
    const retire = await create('/api/editions', { ...print, contents: [{ workId: b }, { workId: c, startPosition: 1, endPosition: 50 }] });
    expect((await post(await preview(keep.id, retire.id))).status).toBe(200);
    expect(await read('/api/editions/' + keep.id)).toMatchObject({
      contents: [{ workId: b }, { workId: c }, { workId: a }],
    });
  });
});
