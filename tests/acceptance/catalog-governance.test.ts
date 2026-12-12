import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('Catalog governance', () => {
  let reader: Fixture;
  let admin: Fixture;
  let adminCookie: string;

  beforeAll(async () => {
    reader = await signUpFixture('catalog-reader');
    admin = await signUpFixture('catalog-admin');
    promoteToAdmin(admin);
    adminCookie = await signInFixture(admin);
  });
  afterAll(() => deleteFixtures([reader, admin]));

  it('keeps Gender Unknown until an administrator records an explicit source', async () => {
    const cookie = reader.cookie;
    const work = await request('/api/works', { cookie, method: 'POST', body: { title: 'The Long Afternoon' } });
    const { id } = await work.json() as { id: string };
    const credit = await request(`/api/works/${id}/contributions`, {
      cookie, method: 'POST', body: { name: `Casey ${crypto.randomUUID()}`, role: 'author', gender: 'man' },
    });
    expect(credit.status).toBe(201);
    const detail = await request(`/api/works/${id}`, { cookie });
    const { contributions } = await detail.json() as { contributions: { contributor: { id: string } }[] };
    const path = `/api/contributors/${contributions[0].contributor.id}`;
    const read = () => request(path, { cookie }).then(response => response.json());
    expect(await read()).toMatchObject({ gender: 'unknown', genderProvenance: null });
    const change = (body: unknown) => request(path, { cookie: adminCookie, method: 'PATCH', body });
    expect((await change({ gender: 'woman', genderProvenance: ' ' })).status).toBe(400);
    expect((await change({ gender: 'invalid', genderProvenance: 'Interview' })).status).toBe(400);
    const facts = { gender: 'non_binary', genderProvenance: 'Contributor statement' };
    expect((await change(facts)).status).toBe(200);
    expect(await read()).toMatchObject(facts);

    const report = { gender: 'woman', genderProvenance: 'Updated statement' };
    const submit = () => request(path, { cookie, method: 'PATCH', body: { ...report, privateNotes: 'excluded' } });
    const pending = await submit();
    expect(pending.status).toBe(202);
    const proposal = await pending.json() as { id: string };
    expect(await read()).toMatchObject(facts);
    const queue = '/api/admin/catalog-proposals';
    expect((await request(queue, { cookie })).status).toBe(403);
    expect((await request(queue)).status).toBe(401);
    expect((await request('/api/catalog-proposals')).status).toBe(401);
    expect(await (await request('/api/catalog-proposals', { cookie: adminCookie })).json()).toEqual([]);
    const review = await request(queue, { cookie: adminCookie });
    expect(review.status).toBe(200);
    const items = await review.json();
    expect(items).toContainEqual(expect.objectContaining({ id: proposal.id, status: 'pending', proposerName: reader.name }));
    expect(JSON.stringify(items)).not.toContain('excluded');
    const decide = (id: string, decision: string, actor = adminCookie) =>
      request(`${queue}/${id}`, { cookie: actor, method: 'POST', body: { decision } });
    expect((await decide(proposal.id, 'accept', cookie)).status).toBe(403);
    expect((await decide(proposal.id, 'reject')).status).toBe(200);
    expect((await decide(proposal.id, 'accept')).status).toBe(409);
    expect(await read()).toMatchObject(facts);
    const second = await (await submit()).json() as { id: string };
    expect((await decide(second.id, 'accept')).status).toBe(200);
    expect(await read()).toMatchObject(report);
    const mine = await request('/api/catalog-proposals', { cookie });
    expect(await mine.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: proposal.id, status: 'rejected' }),
      expect.objectContaining({ id: second.id, status: 'accepted' }),
    ]));
  });

  it('governs every mutation once a second Reader uses a draft, including removing credits', async () => {
    const other = await signUpFixture('other-catalog');
    try {
      const cookie = reader.cookie;
      const post = async (path: string, body: unknown, actor = cookie) => {
        const response = await request(path, { method: 'POST', body, cookie: actor });
        expect(response.status, path).toBe(201);
        return response.json() as Promise<{ id: string; contributions: { id: string }[] }>;
      };
      const work = await post('/api/works', { title: 'Double take' });
      const source = await post('/api/works', { title: 'First take' });
      const edition = await post('/api/editions', { workId: work.id, format: 'print', progressUnit: 'page' });
      const w = `/api/works/${work.id}`;
      const e = `/api/editions/${edition.id}`;
      const credit = await post(w + '/contributions', { role: 'editor', name: 'Initial credit' });
      const editionCredit = await post(e + '/contributions', { role: 'translator', name: 'Translator' });
      const entry = await post('/api/library-entries', { editionId: edition.id }, other.cookie);
      const proposals: string[] = [];
      const operations: [string, string, unknown?][] = [
        ['POST', w + '/subjects', { name: 'Reviewed subject', privateNote: 'never forward this' }],
        ['POST', w + '/contributions', { role: 'author', name: 'Reviewed author' }],
        ['POST', e + '/contributions', { role: 'editor', name: 'Reviewed editor' }],
        ['POST', e + '/identifiers', { namespace: 'oclc', value: '98228871' }],
        ['POST', e + '/contents', { workId: source.id }],
        ['PATCH', e + '/contents/' + work.id, { abridged: true }],
        ['POST', w + '/sources', { sourceWorkId: source.id }],
        ['DELETE', '/api/contributions/' + credit.contributions[0].id],
        ['DELETE', '/api/contributions/' + editionCredit.contributions[0].id],
        ['PATCH', w, { title: 'Reviewed title' }],
        ['PATCH', e, { publisher: 'Reviewed publisher' }],
      ];
      for (const [method, path, body] of operations) {
        const response = await request(path, { method, cookie, body });
        expect(response.status, path).toBe(202);
        proposals.push((await response.json() as { id: string }).id);
      }
      const queue = '/api/admin/catalog-proposals';
      const pending = await (await request(queue, { cookie: adminCookie })).text();
      expect(pending).not.toContain(entry.id);
      expect(pending).not.toContain('never forward this');
      expect((await request(`/api/library-entries/${entry.id}`, { cookie: adminCookie })).status).toBe(404);
      const current = async (path: string) => (await request(path, { cookie })).json();
      expect(await current(w)).toMatchObject({ title: 'Double take', subjects: [], contributions: [{ role: 'editor' }] });
      expect(await current(e)).toMatchObject({ identifiers: [], contents: [{ abridged: false }] });
      for (const id of proposals) {
        const accepted = await request(queue + '/' + id, { method: 'POST', cookie: adminCookie, body: { decision: 'accept' } });
        expect(accepted.status, await accepted.text()).toBe(200);
      }
      expect(await current(w)).toMatchObject({ title: 'Reviewed title', contributions: [{ role: 'author' }] });
      expect(await current(e)).toMatchObject({ publisher: 'Reviewed publisher', contents: [{ abridged: true }, { workId: source.id }] });
      expect((await request(w + '/sources/' + source.id, { method: 'DELETE', cookie })).status).toBe(202);
    } finally {
      deleteFixtures([other]);
    }
  });

  it('protects recommended Works and revalidates proposals without resolving failed changes', async () => {
    const cookie = reader.cookie;
    const work = await request('/api/works', { cookie, method: 'POST', body: { title: 'Notes' } });
    const { id } = await work.json() as { id: string };
    const path = '/api/works/' + id;
    const recommendation = await request('/api/recommendations', {
      method: 'POST', cookie: adminCookie, body: { workId: id, source: 'Private source' },
    });
    expect(recommendation.status).toBe(201);
    const patch = (actor: string, title: string) =>
      request(path, { method: 'PATCH', cookie: actor, body: { title } });
    expect((await patch(cookie, 'Revised')).status).toBe(202);
    expect((await patch(adminCookie, 'Corrected')).status).toBe(200);
    const edition = await request('/api/editions', {
      method: 'POST', cookie: adminCookie, body: { workId: id, format: 'print', progressUnit: 'page' },
    });
    const e = '/api/editions/' + (await edition.json() as { id: string }).id;
    const proposed = await request(e, { method: 'PATCH', cookie, body: { editionLength: 40 } });
    expect(proposed.status).toBe(202);
    const other = await request('/api/works', { cookie, method: 'POST', body: { title: 'Appendix' } });
    const appended = await request(e + '/contents', {
      cookie: adminCookie, method: 'POST', body: { workId: (await other.json() as { id: string }).id, endPosition: 55 },
    });
    expect(appended.status).toBe(201);
    const review = '/api/admin/catalog-proposals/' + (await proposed.json() as { id: string }).id;
    const decide = (decision: string) => request(review, { cookie: adminCookie, method: 'POST', body: { decision } });
    expect((await decide('accept')).status).toBe(400);
    expect((await decide('reject')).status).toBe(200);
    expect(await (await request(e, { cookie })).json()).toMatchObject({ editionLength: null });
  });
});
