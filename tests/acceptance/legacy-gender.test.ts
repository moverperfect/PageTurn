import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures, deleteLegacyBooks, insertOwnerlessLegacyBook, promoteToAdmin,
  request, signInFixture, signUpFixture, withNewAlias, type Fixture,
} from './helpers';

describe('Legacy Contributor Gender reconciliation', () => {
  const api = '/api/admin/backfills/gender';
  const suffix = crypto.randomUUID();
  const [first, second, third, fourth, fifth] = ['Ash', 'Jo', 'Morgan', 'Robin', 'Ellis'].map(name => name + suffix);
  const books: string[] = [];
  let admin: Fixture;
  let reader: Fixture;

  beforeAll(async () => {
    admin = await signUpFixture('gender-admin');
    reader = await signUpFixture('gender-reader');
    promoteToAdmin(admin);
    admin.cookie = await signInFixture(admin);
  });

  afterAll(() => {
    deleteLegacyBooks(books);
    deleteFixtures([admin, reader]);
  });

  it('restricts both the report and the run to administrators', async () => {
    for (const [method, path] of [['GET', api], ['POST', api + '/run']]) {
      expect((await request(path, { method })).status).toBe(401);
      expect((await request(path, { method, cookie: reader.cookie })).status).toBe(403);
    }
    expect((await request('/admin/backfills/gender', { cookie: reader.cookie })).status).toBe(302);
  });

  it('uses only separate, unambiguous Author evidence, preserving corrections on reruns', async () => {
    const cookie = admin.cookie;
    function add(author: string, authorSex: string) {
      books.push(insertOwnerlessLegacyBook({ title: crypto.randomUUID(), author, authorSex }));
    }
    add([first, second, third, fourth, fifth].join(' & '), 'F');
    add(first, 'M');
    add(second, 'Other');
    add(third, 'M');
    add(third, 'F');
    add(fourth, 'F');
    const unsplit = `Alex, Jules ${suffix}`;
    add(unsplit, 'M');
    add(`Blank ${suffix}`, '  ');
    add(`Invalid ${suffix}`, 'unrecognised');
    const catalog = await request('/api/admin/backfills/catalog/run', {
      method: 'POST', cookie, body: { limit: 25 },
    });
    expect(catalog.status).toBe(200);
    const { outcomes } = await catalog.json() as { outcomes: { bookId: string; workId: string }[] };
    const workId = outcomes.find(row => row.bookId === books[0])!.workId;
    const work = await request(`/api/works/${workId}`, { cookie });
    const { contributions } = await work.json() as { contributions: { contributor: { id: string; name: string } }[] };
    const path = (name: string) =>
      '/api/contributors/' + contributions.find(row => row.contributor.name === name)!.contributor.id;
    const read = (name: string) => request(path(name), { cookie }).then(response => response.json());
    const preview = await request(api, { cookie });
    expect(preview.status).toBe(200);
    expect(await read(first)).toMatchObject({ gender: 'unknown', genderProvenance: null });
    const run = async () => {
      const result = await request(api + '/run', { method: 'POST', cookie, body: { limit: 25 } });
      expect(result.status).toBe(200);
      return await result.json() as { outcomes: unknown[]; report: { remaining: number; attention: { name: string }[] } };
    };
    const { report } = await run();
    expect(report.remaining).toBe(0);
    expect(report.attention.map(row => row.name)).toEqual(expect.arrayContaining([third, fifth, unsplit]));
    expect(report.attention).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: `Blank ${suffix}`, reason: 'Missing Author Sex' }),
      expect.objectContaining({ name: `Invalid ${suffix}`, reason: 'Unrecognised Author Sex' }),
    ]));
    expect(await read(first)).toMatchObject({ gender: 'man', genderProvenance: 'legacy' });
    expect(await read(second)).toMatchObject({ gender: 'another_identity', genderProvenance: 'legacy' });
    expect(await read(third)).toMatchObject({ gender: 'unknown' });
    expect(await read(fourth)).toMatchObject({ gender: 'woman', genderProvenance: 'legacy' });
    expect(await read(fifth)).toMatchObject({ gender: 'unknown' });
    const page = await request('/admin/backfills/gender', { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(path(fifth).replace('/api/', '/'));
    const correction = { gender: 'non_binary', genderProvenance: 'Contributor statement' };
    expect((await request(path(first), { method: 'PATCH', cookie, body: correction })).status).toBe(200);
    expect((await run()).outcomes).toHaveLength(0);
    expect(await read(first)).toMatchObject(correction);

    // A later catalog run can reveal a disagreement even after the first import.
    add(second, 'F');
    expect((await request('/api/admin/backfills/catalog/run', {
      method: 'POST', cookie, body: { limit: 25 },
    })).status).toBe(200);
    const later = await run();
    expect(later.report.attention.map(row => row.name)).toContain(second);
    expect(await read(second)).toMatchObject({ gender: 'unknown', genderProvenance: 'legacy' });

    // When the last linked book goes away, even Contributors with no
    // remaining links need reconciliation. Reviewed values must survive.
    deleteLegacyBooks(books);
    await run();
    expect(await read(fourth)).toMatchObject({ gender: 'unknown', genderProvenance: null });
    expect(await read(second)).toMatchObject({ gender: 'unknown', genderProvenance: null });
    expect(await read(first)).toMatchObject(correction);
    expect((await run()).outcomes).toHaveLength(0);
  });

  it('reuses merged Author names in later catalog runs and keeps individual evidence under a retired name', async () => {
    const cookie = admin.cookie;
    const current = 'Current ' + suffix;
    const alias = 'Retired ' + suffix;
    const title = 'Collected ' + suffix;
    const add = (title: string, author: string, authorSex = 'Unknown') => {
      const id = insertOwnerlessLegacyBook({ title, author, authorSex });
      books.push(id);
      return id;
    };
    async function catalog() {
      const response = await request('/api/admin/backfills/catalog/run', { method: 'POST', cookie, body: { limit: 25 } });
      expect(response.status).toBe(200);
      const { outcomes } = await response.json() as { outcomes: { bookId: string; workId: string; matchedBy: string }[] };
      return (bookId: string) => outcomes.find(row => row.bookId === bookId)!;
    }
    async function authors(workId: string) {
      const response = await request('/api/works/' + workId, { cookie });
      const { contributions } = await response.json() as { contributions: { contributor: { id: string; name: string } }[] };
      return contributions.map(row => row.contributor);
    }
    const original = add(title, current);
    const evidence = add('Individual ' + suffix, alias, 'F');
    const initial = await catalog();
    const workId = initial(original).workId;
    const [canonical] = await authors(workId);
    const [retired] = await authors(initial(evidence).workId);
    const merge = (action: string, token?: string) => request('/api/admin/contributor-merges', {
      method: 'POST', cookie, body: { canonicalId: canonical.id, duplicateId: retired.id, action, token },
    });
    const { token } = await (await merge('preview')).json() as { token: string };
    expect((await merge('merge', token)).status).toBe(200);

    const repeat = add(title, alias.toUpperCase());
    const fresh = add('New Work ' + suffix, alias);
    // Folding the two names onto one credit must not turn a shared value into individual evidence.
    const combined = add('Combined ' + suffix, current + ' & ' + alias, 'M');
    const later = await catalog();
    expect(later(repeat)).toMatchObject({ workId, matchedBy: 'title_and_authors' });
    expect(await authors(later(fresh).workId)).toEqual([canonical]);
    expect(await authors(later(combined).workId)).toEqual([canonical]);
    expect((await request(api + '/run', { method: 'POST', cookie, body: { limit: 25 } })).status).toBe(200);
    const contributor = await request('/api/contributors/' + canonical.id, { cookie });
    expect(await contributor.json()).toMatchObject({ gender: 'woman', genderProvenance: 'legacy' });
  });

  it('retries stale catalog and Gender evidence when a Contributor gains an alias', async () => {
    const cookie = admin.cookie;
    const run = async (stage: string) => {
      const response = await request('/api/admin/backfills/' + stage + '/run', {
        method: 'POST', cookie, body: { limit: 25 },
      });
      expect(response.status).toBe(200);
      return (await response.json() as { outcomes: { bookId: string; workId: string; id: string }[] }).outcomes;
    };
    const first = insertOwnerlessLegacyBook({ title: crypto.randomUUID(), author: 'A ' + suffix, authorSex: 'M' });
    const last = insertOwnerlessLegacyBook({ title: crypto.randomUUID(), author: 'Z ' + suffix, authorSex: 'F' });
    books.push(first, last);
    const catalog = await run('catalog');
    const target = catalog.find(row => row.bookId === last)!;
    const work = await request('/api/works/' + target.workId, { cookie });
    const { contributions } = await work.json() as { contributions: { contributor: { id: string } }[] };
    const { id } = contributions[0].contributor;
    const fresh = insertOwnerlessLegacyBook({ title: crypto.randomUUID(), author: 'Z ' + suffix, authorSex: 'F' });
    books.push(fresh);
    const stale = await withNewAlias('catalog', id, () => run('catalog'));
    expect(stale.some(row => row.bookId === fresh)).toBe(false);
    expect((await run('catalog')).some(row => row.bookId === fresh)).toBe(true);
    const skipped = await withNewAlias('gender', id, () => run('gender'));
    expect(skipped.some(row => row.id === id)).toBe(false);
    expect((await run('gender')).some(row => row.id === id)).toBe(true);
  });
});
