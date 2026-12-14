import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseURL, deleteFixtures, retireOnEditionInsert, withRetirementFailure, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('Catalog Merge of duplicate Works', () => {
  const api = '/api/admin/work-merges';
  const page = '/admin/work-merges';
  const print = { format: 'print', progressUnit: 'page' };
  let admin: Fixture;
  let reader: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    reader = await signUpFixture('merge-reader');
    other = await signUpFixture('merge-other');
    admin = await signUpFixture('merge-admin');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
  });
  afterAll(() => deleteFixtures([reader, other, admin]));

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

  const work = async (title: string, firstPublicationDate?: string) =>
    (await create('/api/works', { title, firstPublicationDate })).id;
  const post = (body: object, actor = admin) => request(api, { method: 'POST', cookie: actor.cookie, body });
  async function preview(canonicalId: string, duplicateId: string) {
    const response = await post({ action: 'preview', canonicalId, duplicateId });
    expect(response.status).toBe(200);
    const data = await response.json() as { token: string; incompatibleContents: boolean };
    expect(data.token).toEqual(expect.any(String));
    return { data, commit: { action: 'merge', canonicalId, duplicateId, token: data.token } };
  }

  it('previews shared facts only, moves all references, and retains conflicting catalog facts for review', async () => {
    const canonicalId = await work('The Island', '1980');
    const duplicateId = await work('Old Island title', '1982');
    const source = await work('Source novel');
    const adaptation = await work('Stage adaptation');
    const old = '/api/works/' + duplicateId;
    await create(old + '/contributions', { role: 'author', name: 'Island author' });
    await create(old + '/subjects', { name: 'Islands', provenance: 'Index' });
    await create(old + '/sources', { sourceWorkId: source });
    await create('/api/works/' + adaptation + '/sources', { sourceWorkId: duplicateId });
    const edition = await create('/api/editions', { ...print, workId: duplicateId });
    const attempt = await create('/api/reading-attempts', { workId: duplicateId });
    const sessions = '/api/reading-attempts/' + attempt.id + '/reading-sessions';
    const session = await create(sessions, { editionId: edition.id, readingDate: '2024-06-01', readingTimeSeconds: 400 });
    const recommendation = await create('/api/recommendations', { workId: duplicateId, source: 'Private Island club' });
    const { data, commit } = await preview(canonicalId, duplicateId);
    expect(data).toMatchObject({
      canonical: { id: canonicalId }, duplicate: { id: duplicateId, title: 'Old Island title' },
      editions: 1, contributions: 1, subjects: 1,
    });
    const form = await request(page, {
      cookie: admin.cookie, method: 'POST', form: new URLSearchParams({ action: 'preview', canonicalId, duplicateId }),
    });
    expect(form.status).toBe(200);
    const confirmation = await form.text();
    expect(confirmation).toContain('Old Island title');
    expect(confirmation).toContain('name="token"');
    expect((await request(api)).status).toBe(401);
    expect((await request(api, { cookie: reader.cookie })).status).toBe(403);
    expect((await request(api, { method: 'POST', body: commit })).status).toBe(401);
    expect((await post({ action: 'preview', canonicalId, duplicateId }, reader)).status).toBe(403);
    expect((await post(commit, reader)).status).toBe(403);
    expect((await request(page, { cookie: reader.cookie })).headers.get('location')).toBe('/');
    const result = await post(commit);
    expect(result.status).toBe(200);
    const history = JSON.stringify(await read(api, admin));
    expect(history).toContain('Old Island title');
    expect(history).toContain('1982');
    const review = await request(page, { cookie: admin.cookie });
    expect(review.status).toBe(200);
    const publicData = [confirmation, JSON.stringify(data), await result.text(), history, await review.text()].join(' ');
    for (const value of [reader.name, reader.email, attempt.id, session.id, recommendation.id, 'Private Island club']) {
      expect(publicData).not.toContain(value);
    }
    expect(await read('/api/works/' + canonicalId)).toMatchObject({
      title: 'The Island', firstPublicationDate: '1980',
      contributions: [{ contributor: { name: 'Island author' }, role: 'author' }],
      subjects: [{ name: 'Islands', provenance: 'Index' }],
      adaptedFrom: [{ id: source }], adaptations: [{ id: adaptation }],
    });
    expect(await read('/api/editions/' + edition.id)).toMatchObject({ contents: [{ workId: canonicalId }] });
    expect(await read('/api/reading-attempts?workId=' + canonicalId)).toMatchObject([{ id: attempt.id, workId: canonicalId }]);
    expect(await read(sessions)).toMatchObject([{ id: session.id, readingTimeSeconds: 400 }]);
    expect(await read('/api/recommendations/' + recommendation.id)).toMatchObject({ workId: canonicalId, source: 'Private Island club' });
    expect(await read('/api/recommendations?workId=' + canonicalId, admin)).toEqual([]);
    expect((await request(sessions, { cookie: admin.cookie })).status).toBe(404);
  });

  it('collapses equivalent contents and resolves old links and writes under canonical governance across two merges', async () => {
    const first = await work('Earliest title');
    const second = await work('Second title');
    const last = await work('Current title');
    const edition = await create('/api/editions', { ...print, contents: [{ workId: second }, { workId: first }] });
    const pending = await request('/api/works/' + first, {
      cookie: other.cookie, method: 'PATCH', body: { title: 'Pending correction' },
    });
    expect(pending.status).toBe(202);
    const proposal = await pending.json() as { id: string };
    for (const [from, to] of [[first, second], [second, last]]) {
      expect((await post((await preview(to, from)).commit)).status).toBe(200);
    }
    expect(await read('/api/editions/' + edition.id)).toMatchObject({ contents: [{ workId: last }] });
    for (const path of ['/works/', '/api/works/']) {
      const redirect = await request(path + first + '?keep=1', { cookie: reader.cookie });
      expect(redirect.status).toBe(308);
      expect(new URL(redirect.headers.get('location')!, baseURL).href).toBe(baseURL + path + last + '?keep=1');
    }
    const proposed = await request('/api/works/' + first, { cookie: reader.cookie, method: 'PATCH', body: { title: 'New draft' } });
    expect(proposed.status).toBe(202);
    expect(await read('/api/works/' + last)).toMatchObject({ title: 'Current title' });
    const queue = await request('/admin/catalog-proposals', { cookie: admin.cookie });
    expect(await queue.text()).toContain('Merged into Current title');
    const accepted = await request('/api/admin/catalog-proposals/' + proposal.id, {
      cookie: admin.cookie, method: 'POST', body: { decision: 'accept' },
    });
    expect(accepted.status).toBe(200);
    expect(await read('/api/works/' + last)).toMatchObject({ title: 'Pending correction' });
    expect(await create('/api/reading-attempts', { workId: first })).toMatchObject({ workId: last });
    expect(await create('/api/editions', { ...print, workId: second })).toMatchObject({ contents: [{ workId: last }] });
  });

  it('rolls back the redirect, governed status and moved references when retirement fails', async () => {
    const canonicalId = await work('Keep me');
    const duplicateId = await work('Retirement fails');
    const edition = await create('/api/editions', { ...print, workId: duplicateId });
    const attempt = await create('/api/reading-attempts', { workId: duplicateId });
    const { commit } = await preview(canonicalId, duplicateId);
    const response = await withRetirementFailure('works', () => post(commit));
    expect(response.status).toBe(500);
    expect(await read('/api/works/' + duplicateId)).toMatchObject({ id: duplicateId });
    expect(await read('/api/editions/' + edition.id)).toMatchObject({ contents: [{ workId: duplicateId }] });
    expect(await read('/api/reading-attempts/' + attempt.id)).toMatchObject({ workId: duplicateId });
    expect(JSON.stringify(await read(api, admin))).not.toContain(duplicateId);
    const edit = await request('/api/works/' + canonicalId, {
      cookie: reader.cookie, method: 'PATCH', body: { title: 'Still editable' },
    });
    expect(edit.status).toBe(200);
  });

  it('merges from the admin form and retains alternative provenance without duplicate credits', async () => {
    const canonicalId = await work('Two editions');
    const duplicateId = await work('Two editions again');
    for (const id of [canonicalId, duplicateId]) {
      await create('/api/works/' + id + '/contributions', { role: 'author', name: 'Shared Author' });
      await create('/api/works/' + id + '/subjects', { name: 'Essays', provenance: id === canonicalId ? 'Index' : 'Catalogue B' });
    }
    const form = (action: string, token = '') => request(page, {
      method: 'POST', cookie: admin.cookie, form: new URLSearchParams({ action, token, canonicalId, duplicateId }),
    });
    const html = await (await form('preview')).text();
    const token = html.match(/name="token" value="([^"]+)"/)?.[1];
    expect(token).toBeTruthy();
    expect((await form('merge', token)).status).toBe(303);
    expect(await read('/api/works/' + canonicalId)).toMatchObject({
      subjects: [{ name: 'Essays', provenance: 'Index' }], contributions: [{ role: 'author' }],
    });
    expect(JSON.stringify(await read(api, admin))).toContain('Catalogue B');
  });

  it('resolves a Work retired between validation and the Edition Contents insert', async () => {
    const keep = await work('Current');
    const retire = await work('Retired during creation');
    const result = await retireOnEditionInsert(retire, keep, () =>
      create('/api/editions', { ...print, workId: retire }));
    expect(result).toMatchObject({ contents: [{ workId: keep }] });
    expect(await read('/api/editions/' + result.id)).toMatchObject({ contents: [{ workId: keep }] });
  });

  it('rolls back the entire Edition if two Works converge during creation', async () => {
    const keep = await work('Original volume');
    const retire = await work('Same volume');
    // Put the conflicting row in a later chunk to exercise rollback across statements.
    const contents = [{ workId: keep }];
    for (let i = 0; i < 12; i++) contents.push({ workId: await work('Middle volume ' + i) });
    contents.push({ workId: retire });
    const result = await retireOnEditionInsert(retire, keep, () => request('/api/editions', {
      cookie: reader.cookie, method: 'POST', body: { ...print, contents },
    }));
    expect(result.status).toBe(409);
    expect(await read('/api/works/' + retire)).toMatchObject({ id: retire });
  });

  it('rejects an outdated preview without changing either Work', async () => {
    const canonicalId = await work('Unchanged');
    const duplicateId = await work('Before');
    const { commit } = await preview(canonicalId, duplicateId);
    const update = await request('/api/works/' + duplicateId, { cookie: admin.cookie, method: 'PATCH', body: { title: 'After' } });
    expect(update.status).toBe(200);
    expect((await post(commit)).status).toBe(409);
    expect(await read('/api/works/' + canonicalId)).toMatchObject({ title: 'Unchanged' });
    expect(await read('/api/works/' + duplicateId)).toMatchObject({ title: 'After' });
  });

  it('blocks two unfinished Attempts without identifying the Reader or moving any references', async () => {
    const canonicalId = await work('One attempt');
    const duplicateId = await work('Another attempt');
    const edition = await create('/api/editions', { ...print, workId: duplicateId });
    const first = await create('/api/reading-attempts', { workId: canonicalId });
    const second = await create('/api/reading-attempts', { workId: duplicateId });
    const { data, commit } = await preview(canonicalId, duplicateId);
    const result = await post(commit);
    expect(result.status).toBe(409);
    const report = JSON.stringify(data) + await result.text();
    for (const privateValue of [reader.name, reader.email, first.id, second.id]) expect(report).not.toContain(privateValue);
    expect(await read('/api/reading-attempts/' + first.id)).toMatchObject({ workId: canonicalId });
    expect(await read('/api/reading-attempts/' + second.id)).toMatchObject({ workId: duplicateId });
    expect(await read('/api/editions/' + edition.id)).toMatchObject({ contents: [{ workId: duplicateId }] });
    expect(await read('/api/works/' + duplicateId)).toMatchObject({ id: duplicateId });
    expect(JSON.stringify(await read(api, admin))).not.toContain(duplicateId);
  });

  it.each([{ abridged: true }, { startPosition: 20 }])('blocks incompatible Edition Contents %o', async difference => {
    const canonicalId = await work('Original');
    const duplicateId = await work('Variant');
    const contents = [{ workId: canonicalId }, { workId: duplicateId, ...difference }];
    const edition = await create('/api/editions', { ...print, contents });
    const { data, commit } = await preview(canonicalId, duplicateId);
    expect(data.incompatibleContents).toBe(true);
    expect((await post(commit)).status).toBe(409);
    expect(await read('/api/editions/' + edition.id)).toMatchObject({ contents });
  });

  it('rejects a merge that would create an Adaptation cycle through another Work', async () => {
    const source = await work('Original story');
    const middle = await work('Dramatisation');
    const duplicate = await work('Screen adaptation');
    await create('/api/works/' + middle + '/sources', { sourceWorkId: source });
    await create('/api/works/' + duplicate + '/sources', { sourceWorkId: middle });
    expect((await post((await preview(source, duplicate)).commit)).status).toBe(409);
    expect(await read('/api/works/' + middle)).toMatchObject({ adaptedFrom: [{ id: source }], adaptations: [{ id: duplicate }] });
  });
});
