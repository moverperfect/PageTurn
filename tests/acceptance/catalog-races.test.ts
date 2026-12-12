import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('Catalog changes under concurrent use', () => {
  let owner: Fixture;
  let reader: Fixture;
  let admin: Fixture;
  const queue = '/api/admin/catalog-proposals';

  beforeAll(async () => {
    owner = await signUpFixture('draft-owner');
    reader = await signUpFixture('draft-reader');
    admin = await signUpFixture('draft-admin');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
  });
  afterAll(() => deleteFixtures([owner, reader, admin]));

  async function post(path: string, body: unknown, actor = owner, expected = 201) {
    const response = await request(path, { method: 'POST', cookie: actor.cookie, body });
    expect(response.status, path).toBe(expected);
    return response.json() as Promise<{ id: string }>;
  }

  async function get(path: string, actor = reader) {
    const response = await request(path, { cookie: actor.cookie });
    expect(response.status, path).toBe(200);
    return response.json();
  }

  async function draft() {
    const work = await post('/api/works', { title: 'First title' });
    const edition = await post('/api/editions', {
      workId: work.id, format: 'print', progressUnit: 'page', editionLength: 80,
    });
    return { workPath: `/api/works/${work.id}`, editionPath: `/api/editions/${edition.id}`, editionId: edition.id };
  }

  function decide(id: string, decision: 'accept' | 'reject') {
    return request(`${queue}/${id}`, { method: 'POST', cookie: admin.cookie, body: { decision } });
  }

  it('makes exactly one decision and applies the change only if acceptance wins', async () => {
    const { workPath } = await draft();
    const proposed = await request(workPath, {
      method: 'PATCH', cookie: reader.cookie, body: { title: 'Second title' },
    });
    expect(proposed.status).toBe(202);
    const { id } = await proposed.json() as { id: string };
    const [accept, reject] = await Promise.all([decide(id, 'accept'), decide(id, 'reject')]);
    expect([accept.status, reject.status].sort()).toEqual([200, 409]);
    expect(await get(workPath)).toMatchObject({ title: accept.ok ? 'Second title' : 'First title' });
    expect(await get('/api/catalog-proposals')).toContainEqual(
      expect.objectContaining({ id, status: accept.ok ? 'accepted' : 'rejected' })
    );
  });

  it('leaves a proposal pending when another Edition claimed its identifier before approval', async () => {
    const first = await draft();
    const second = await draft();
    const identifier = { namespace: 'oclc', value: '947205173' };
    const { id } = await post(first.editionPath + '/identifiers', identifier, reader, 202);
    const proposals = await get('/api/catalog-proposals') as { id: string; change: { input: unknown } }[];
    expect(proposals.find(item => item.id === id)?.change.input).toEqual({ ...identifier, provenance: null });
    await post(second.editionPath + '/identifiers', identifier);
    expect((await decide(id, 'accept')).status).toBe(409);
    expect(await get(first.editionPath)).toMatchObject({ identifiers: [] });
    expect(await get(second.editionPath)).toMatchObject({ identifiers: [identifier] });
    expect(await get(queue, admin)).toContainEqual(expect.objectContaining({ id, status: 'pending' }));
    expect((await decide(id, 'reject')).status).toBe(200);
  });

  it('preserves the Edition Length bound when appending a Work during a correction', async () => {
    const { editionPath } = await draft();
    const appendix = await post('/api/works', { title: 'Appendix' });
    const cookie = owner.cookie;
    const [shorten, append] = await Promise.all([
      request(editionPath, { method: 'PATCH', cookie, body: { editionLength: 40 } }),
      request(editionPath + '/contents', { method: 'POST', cookie, body: { workId: appendix.id, endPosition: 55 } }),
    ]);
    expect([200, 400, 409]).toContain(shorten.status);
    expect([201, 400, 409]).toContain(append.status);
    expect(shorten.ok).not.toBe(append.ok);
    if (!append.ok) expect(await append.text()).not.toContain('already in this Edition');
    const edition = await get(editionPath) as { editionLength: number; contents: { workId: string }[] };
    expect(edition.editionLength).toBe(shorten.ok ? 40 : 80);
    expect(edition.contents.some(content => content.workId === appendix.id)).toBe(append.ok);
  });

  it('keeps the title seen after a second Reader adds the Edition to their Library', async () => {
    const { workPath, editionId } = await draft();
    const edit = (title: string) => request(workPath, { method: 'PATCH', cookie: owner.cookie, body: { title } });
    const [editResult, onJoining] = await Promise.all([
      edit('Second title'),
      post('/api/library-entries', { editionId }, reader).then(() => get(workPath)),
    ]);
    // Direct editing can win before the other Reader joins. Once shared, any retry needs review.
    expect([200, 202, 409]).toContain(editResult.status);
    const expectedTitle = editResult.status === 200 ? 'Second title' : 'First title';
    expect(onJoining).toMatchObject({ title: expectedTitle });
    expect((await edit('Third title')).status).toBe(202);
    expect(await get(workPath)).toMatchObject({ title: expectedTitle });
  });

  it('rejects malformed sources and keeps an unsourced Unknown report unattributed before review', async () => {
    const { workPath } = await draft();
    await post(workPath + '/contributions', { role: 'author', name: `Jo ${crypto.randomUUID()}` });
    const { contributions } = await get(workPath) as { contributions: { contributor: { id: string } }[] };
    const path = `/api/contributors/${contributions[0].contributor.id}`;
    const change = (actor: Fixture, genderProvenance: unknown) => request(path, {
      method: 'PATCH', cookie: actor.cookie, body: { gender: 'unknown', genderProvenance },
    });
    expect((await change(reader, 42)).status).toBe(400);
    expect((await change(admin, 42)).status).toBe(400);
    const proposed = await change(reader, null);
    expect(proposed.status).toBe(202);
    expect(await proposed.json()).toMatchObject({
      status: 'pending', change: { gender: 'unknown', genderProvenance: null },
    });
    expect(await get(path)).toMatchObject({ gender: 'unknown', genderProvenance: null });
  });

  it('protects Works used in another Reader’s Edition or Adaptation before anyone adds a copy', async () => {
    for (const dependency of ['edition', 'adaptation']) {
      const work = await post('/api/works', { title: 'Original' });
      if (dependency === 'edition') {
        await post('/api/editions', { workId: work.id, format: 'print', progressUnit: 'page' }, reader);
      } else {
        const adaptation = await post('/api/works', { title: 'Retelling' }, reader);
        await post(`/api/works/${adaptation.id}/sources`, { sourceWorkId: work.id }, reader);
      }
      const path = '/api/works/' + work.id;
      const change = await request(path, { method: 'PATCH', cookie: owner.cookie, body: { title: 'New name' } });
      expect(change.status).toBe(202);
      expect(await get(path)).toMatchObject({ title: 'Original' });
    }
  });
});
