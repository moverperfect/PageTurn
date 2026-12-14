import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseURL, deleteFixtures, promoteToAdmin, repeatWorkCredit, request, signInFixture, signUpFixture, withRetirementFailure, type Fixture } from './helpers';

describe('Catalog Merge of duplicate Contributors', () => {
  const api = '/api/admin/contributor-merges';
  const page = '/admin/contributor-merges';
  const people = '/api/contributors/';
  let admin: Fixture;
  let reader: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('merge-contributor-reader');
    admin = await signUpFixture('merge-contributor-admin');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
  });
  afterAll(() => deleteFixtures([reader, admin]));

  async function read(path: string, actor = reader) {
    const result = await request(path, { cookie: actor.cookie });
    expect(result.status, path).toBe(200);
    return result.json();
  }
  async function create(path: string, body: object) {
    const result = await request(path, { cookie: reader.cookie, method: 'POST', body });
    expect(result.status, path).toBe(201);
    return await result.json() as { id: string };
  }
  const credit = (path: string, name: string, role = 'author') => create(path + '/contributions', { name, role });
  const change = (id: string, body: object, actor = admin) =>
    request(people + id, { cookie: actor.cookie, method: 'PATCH', body });
  const post = (body: object, actor = admin) => request(api, { method: 'POST', cookie: actor.cookie, body });

  async function setup() {
    const { id } = await create('/api/works', { title: 'The Orchard' });
    const path = '/api/works/' + id;
    const first = 'Sam ' + crypto.randomUUID();
    const second = 'S. ' + crypto.randomUUID();
    await credit(path, first);
    await credit(path, second);
    const { contributions } = await read(path) as { contributions: { contributor: { id: string; name: string } }[] };
    const find = (name: string) => contributions.find(row => row.contributor.name === name)!.contributor.id;
    const pair = { canonicalId: find(first), duplicateId: find(second) };
    async function preview() {
      const response = await post({ action: 'preview', ...pair });
      expect(response.status).toBe(200);
      const data = await response.json() as { token: string };
      return { data, commit: { ...pair, token: data.token, action: 'merge' } };
    }
    return { id, path, first, second, pair, preview };
  }

  it('combines exact credits, preserves distinct roles on Works and Editions and keeps both sources', async () => {
    const { id, path, first, second, pair, preview } = await setup();
    const { canonicalId, duplicateId } = pair;
    await credit(path, second, 'translator');
    repeatWorkCredit(id, duplicateId, 'translator');
    const edition = '/api/editions/' + (await create('/api/editions', { workId: id, format: 'print', progressUnit: 'page' })).id;
    await credit(edition, first, 'editor');
    await credit(edition, second, 'editor');
    await credit(edition, second, 'illustrator');
    const original = { gender: 'non_binary', genderProvenance: 'Contributor statement' };
    const alternative = { gender: 'woman', genderProvenance: 'Earlier interview' };
    expect((await change(canonicalId, original)).status).toBe(200);
    expect((await change(duplicateId, alternative)).status).toBe(200);
    const { contributions } = await read(path) as { contributions: { id: string; role: string; contributor: { id: string } }[] };
    const authorCredit = (id: string) => contributions.find(c => c.role === 'author' && c.contributor.id === id)!.id;
    const { data, commit } = await preview();
    expect(data).toMatchObject({ collapsed: 3 });
    expect((await request(api)).status).toBe(401);
    expect((await request(api, { cookie: reader.cookie })).status).toBe(403);
    expect((await request(api, { method: 'POST', body: commit })).status).toBe(401);
    expect((await post({ action: 'preview', ...pair }, reader)).status).toBe(403);
    expect((await post(commit, reader)).status).toBe(403);
    expect((await post(commit)).status).toBe(200);
    expect(await read(people + canonicalId)).toMatchObject(original);
    for (const [target, roles] of [[path, ['author', 'translator']], [edition, ['editor', 'illustrator']]] as const) {
      expect(await read(target)).toMatchObject({
        contributions: roles.map(role => ({ role, contributor: { id: canonicalId, name: first } })),
      });
    }
    expect(await read(path)).toMatchObject({ contributions: [{ id: authorCredit(canonicalId) }, { role: 'translator' }] });
    const history = await read(api, admin);
    expect(history).toContainEqual(expect.objectContaining({
      ...pair, canonical: expect.objectContaining(original), duplicate: expect.objectContaining(alternative),
    }));
    for (const value of [reader.name, reader.email]) expect(JSON.stringify([data, history])).not.toContain(value);
  });

  it('merges from the admin page, adopts sourced Gender for an empty record and follows alias chains', async () => {
    const { first, second, pair } = await setup();
    const { canonicalId, duplicateId } = pair;
    const known = { gender: 'woman', genderProvenance: 'Essay' };
    expect((await change(duplicateId, known)).status).toBe(200);
    expect((await request(page, { cookie: reader.cookie })).headers.get('location')).toBe('/');
    const cookie = admin.cookie;
    const selection = await request(page + '?keep=' + canonicalId + '&retire=' + encodeURIComponent(second), { cookie });
    expect(await selection.text()).toContain(duplicateId);
    const form = (action: string, token = '') => request(page, {
      cookie, method: 'POST', form: new URLSearchParams({ action, token, ...pair }),
    });
    const html = await (await form('preview')).text();
    expect(html).toContain('Essay');
    const token = html.match(/name="token" value="([^"]+)"/)?.[1];
    expect(token).toBeTruthy();
    expect((await form('merge', token)).status).toBe(303);
    expect(await read(people + canonicalId)).toMatchObject(known);
    const latest = await setup();
    const next = { canonicalId: latest.pair.canonicalId, duplicateId: canonicalId };
    const confirmation = await (await post({ ...next, action: 'preview' })).json() as { token: string };
    expect((await post({ ...next, action: 'merge', token: confirmation.token })).status).toBe(200);
    for (const prefix of [people, '/contributors/']) {
      const redirect = await request(prefix + duplicateId + '?from=credit', { cookie: reader.cookie });
      expect(redirect.status).toBe(308);
      expect(new URL(redirect.headers.get('location')!, baseURL).href).toBe(baseURL + prefix + next.canonicalId + '?from=credit');
    }
    const work = '/api/works/' + (await create('/api/works', { title: 'New book' })).id;
    await credit(work, second.toUpperCase());
    await credit(work, first, 'editor');
    expect(await read(work)).toMatchObject({
      contributions: ['author', 'editor'].map(role => ({ role, contributor: { id: next.canonicalId } })),
    });
    const imported = await create('/api/catalog/accept', {
      suggestion: { provider: 'open_library', title: 'Alias import', workKey: `/works/OL${Date.now()}W`, authors: [first, second] },
    });
    expect(imported).toMatchObject({ work: { contributions: [{ role: 'author', contributor: { id: next.canonicalId } }] } });
    const history = await (await request(page, { cookie })).text();
    for (const value of [first, second, 'Essay']) expect(history).toContain(value);
  });

  it('respects an explicit Unknown and redirects corrections and pending proposals', async () => {
    const { pair: { canonicalId, duplicateId }, preview } = await setup();
    const known = { gender: 'woman', genderProvenance: 'Biography' };
    const unknown = { gender: 'unknown', genderProvenance: 'Administrator review' };
    const proposed = { gender: 'another_identity', genderProvenance: 'Public interview' };
    await change(canonicalId, unknown);
    await change(duplicateId, known);
    const pending = await change(duplicateId, proposed, reader);
    expect(pending.status).toBe(202);
    const { id } = await pending.json() as { id: string };
    expect((await post((await preview()).commit)).status).toBe(200);
    expect(await read(people + canonicalId)).toMatchObject(unknown);
    expect((await request('/api/admin/catalog-proposals/' + id, {
      cookie: admin.cookie, method: 'POST', body: { decision: 'accept' },
    })).status).toBe(200);
    expect(await read(people + canonicalId)).toMatchObject(proposed);
    expect((await change(duplicateId, known, reader)).status).toBe(202);
    expect(await read(people + canonicalId)).toMatchObject(proposed);
    expect((await change(duplicateId, known)).status).toBe(200);
    expect(await read(people + canonicalId)).toMatchObject(known);
  });

  it('keeps a pending removal attached to the surviving credit', async () => {
    const { path, pair, preview } = await setup();
    const { contributions } = await read(path) as { contributions: { id: string; contributor: { id: string } }[] };
    const old = contributions.find(c => c.contributor.id === pair.duplicateId)!;
    const other = await signUpFixture('propose-removal');
    try {
      const response = await request('/api/contributions/' + old.id, { method: 'DELETE', cookie: other.cookie });
      expect(response.status).toBe(202);
      const { id } = await response.json() as { id: string };
      expect((await post((await preview()).commit)).status).toBe(200);
      expect((await request('/api/admin/catalog-proposals/' + id, {
        cookie: admin.cookie, method: 'POST', body: { decision: 'accept' },
      })).status).toBe(200);
      expect(await read(path)).toMatchObject({ contributions: [] });
    } finally {
      await deleteFixtures([other]);
    }
  });

  it('refuses stale previews, rolls back late failure and accepts only one concurrent confirmation', async () => {
    const { path, pair, preview } = await setup();
    const stale = await preview();
    await change(pair.duplicateId, { gender: 'man', genderProvenance: 'Memoir' });
    expect((await post(stale.commit)).status).toBe(409);
    const { commit } = await preview();
    const before = await read(path);
    expect((await withRetirementFailure('contributors', () => post(commit))).status).toBe(500);
    expect(await read(path)).toEqual(before);
    expect(await read(people + pair.canonicalId)).toMatchObject({ gender: 'unknown' });
    expect(await read(people + pair.duplicateId)).toMatchObject({ gender: 'man' });
    expect(JSON.stringify(await read(api, admin))).not.toContain(pair.duplicateId);
    const results = await Promise.all([post(commit), post(commit)]);
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    expect([404, 409]).toContain(results.find(r => r.status !== 200)?.status);
  });
});
