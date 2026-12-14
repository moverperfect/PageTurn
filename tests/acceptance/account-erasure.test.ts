import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteFixtures, promoteToAdmin, request, sessionCookie, signInFixture, signUpFixture,
  withRetirementFailure, type Fixture,
} from './helpers';
import { stageCsv } from './import-fixture';

describe('Account erasure', () => {
  let reader: Fixture;
  let other: Fixture;
  const account = '/api/user/account';
  const confirmation = { confirmation: 'DELETE' };
  const adminPath = (id: string) => '/api/admin/users/' + id;

  beforeEach(async () => {
    reader = await signUpFixture('erasure');
    other = await signUpFixture('remaining');
  });
  afterEach(() => deleteFixtures([reader, other]));

  async function promoteOther() {
    promoteToAdmin(other);
    other.cookie = await signInFixture(other);
  }

  function erase(cookie = reader.cookie, path = account) {
    return request(path, { method: 'DELETE', cookie, body: confirmation });
  }

  async function read(path: string, actor = reader) {
    const response = await request(path, { cookie: actor.cookie });
    expect(response.status, path).toBe(200);
    return response.json();
  }

  async function userId(actor: Fixture) {
    const session = await read('/api/auth/get-session', actor) as { user: { id: string } };
    return session.user.id;
  }

  async function create(path: string, body: unknown, actor = reader) {
    const response = await request('/api/' + path, { method: 'POST', cookie: actor.cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }

  async function draft() {
    const { id: workId } = await create('works', { title: 'Private draft ' + crypto.randomUUID() });
    const { id: editionId } = await create('editions', { workId, format: 'print', progressUnit: 'page' });
    return { workId, editionId };
  }

  it('refuses erasure from a profile opened before switching accounts', async () => {
    const response = await request(account, {
      method: 'DELETE', cookie: reader.cookie, headers: { 'If-Match': '"previous-reader"' }, body: confirmation,
    });
    expect(response.status).toBe(412);
    expect((await request('/profile', { cookie: reader.cookie })).status).toBe(200);
  });

  it('offers Data Export first, requires explicit confirmation and revokes all sessions even without a download', async () => {
    const { cookie } = reader;
    const second = await signInFixture(reader);
    const profile = await (await request('/profile', { cookie })).text();
    expect(profile).toMatch(/Download Data Export[\s\S]*Delete account/);
    expect((await erase('')).status).toBe(401);
    for (const body of [{}, { confirmation: 'delete' }]) {
      expect((await request(account, { cookie, method: 'DELETE', body })).status).toBe(400);
    }
    expect((await erase()).status).toBe(204);
    for (const stale of [cookie, second]) {
      expect((await request('/api/data-export', { cookie: stale })).status).toBe(401);
      expect((await request('/stats', { cookie: stale })).headers.get('location')).toBe('/login');
    }
    const login = await request('/api/auth/sign-in/email', {
      method: 'POST', body: { email: reader.email, password: reader.password },
    });
    expect(login.ok).toBe(false);
  });

  it('erases personal drafts after export and preserves the other Reader’s Library, history and catalog navigation', async () => {
    const personal = await draft();
    const entry = await create('library-entries', { editionId: personal.editionId });
    await create('library-entries/' + entry.id + '/holding-periods', { type: 'owned', startedOn: '2023-01-01' });
    await create('recommendations', { workId: personal.workId, source: 'Private note' });
    await stageCsv('title,format\nPrivate import,ebook', reader.cookie);
    const shared = await draft();
    for (const actor of [reader, other]) {
      for (const { workId, editionId } of actor === reader ? [personal, shared] : [shared]) {
        const attempt = await create('reading-attempts', { workId }, actor);
        await create('reading-attempts/' + attempt.id + '/reading-sessions', {
          editionId, readingDate: '2024-04-01', readingTimeSeconds: 500, startPosition: 1, endPosition: 8,
        }, actor);
      }
    }
    const before = await read('/api/data-export', other) as { exportedAt: string };
    expect(before).toMatchObject({
      readingAttempts: [{ workId: shared.workId }], readingSessions: [{ readingTimeSeconds: 500 }],
      libraryEntries: [{ editionId: shared.editionId }],
    });
    expect(await read('/api/data-export')).toMatchObject({
      holdingPeriods: [{ libraryEntryId: entry.id }], recommendations: [{ source: 'Private note' }],
      importBatches: [expect.anything()], readingSessions: [expect.anything(), expect.anything()],
    });
    expect((await erase()).status).toBe(204);
    expect(await read('/api/data-export', other)).toEqual({ ...before, exportedAt: expect.any(String) });
    for (const path of ['/api/works/' + personal.workId, '/api/editions/' + personal.editionId]) {
      expect((await request(path, { cookie: other.cookie })).status).toBe(404);
    }
    expect(await read('/api/editions/' + shared.editionId, other)).toMatchObject({ contents: [{ workId: shared.workId }] });
    const change = await request('/api/works/' + shared.workId, {
      cookie: other.cookie, method: 'PATCH', body: { title: 'Reviewed change' },
    });
    expect(change.status).toBe(202);
  });

  it('protects drafts referenced only by another Reader’s saved import choice or pending proposal', async () => {
    const title = 'Saved choice ' + crypto.randomUUID();
    const { id } = await create('works', { title });
    const cookie = other.cookie;
    const batch = await stageCsv('title,format\n' + title + ',ebook', cookie);
    const form = new URLSearchParams({ action: 'resolve', revision: '0', row: '2', choice: id });
    expect((await request(batch, { method: 'POST', cookie, form })).status).toBe(303);
    const { workId, editionId } = await draft();
    const proposal = await request('/api/editions/' + editionId, {
      method: 'PATCH', cookie, body: { publisher: 'Corrected publisher' },
    });
    expect(proposal.status).toBe(202);
    expect((await erase()).status).toBe(204);
    expect(await read('/api/works/' + id, other)).toMatchObject({ title });
    expect(await read('/api/editions/' + editionId, other)).toMatchObject({ contents: [{ workId }] });
    expect(await read('/api/data-export', other)).toMatchObject({
      importBatches: [{ choices: { 2: id } }], catalogProposals: [{ status: 'pending', change: { targetId: editionId } }],
    });
  });

  it('keeps the full source chain of another Reader’s Adaptation', async () => {
    const source = await create('works', { title: 'Original' });
    const middle = await create('works', { title: 'Second' });
    const last = await create('works', { title: 'Third' }, other);
    await create('works/' + middle.id + '/sources', { sourceWorkId: source.id });
    await create('works/' + last.id + '/sources', { sourceWorkId: middle.id }, other);
    expect((await erase()).status).toBe(204);
    expect(await read('/api/works/' + middle.id, other)).toMatchObject({ title: 'Second' });
    expect(await read('/api/works/' + source.id, other)).toMatchObject({ title: 'Original' });
  });

  it('withdraws pending and rejected proposals while keeping accepted changes', async () => {
    const { id } = await create('works', { title: 'Shared title' }, other);
    await promoteOther();
    async function propose(title: string) {
      const response = await request('/api/works/' + id, { method: 'PATCH', cookie: reader.cookie, body: { title } });
      expect(response.status).toBe(202);
      return (await response.json() as { id: string }).id;
    }
    const decide = (proposal: string, decision: string) => request('/api/admin/catalog-proposals/' + proposal, {
      method: 'POST', cookie: other.cookie, body: { decision },
    });
    const accepted = await propose('Accepted title');
    expect((await decide(accepted, 'accept')).status).toBe(200);
    const rejected = await propose('Rejected title');
    expect((await decide(rejected, 'reject')).status).toBe(200);
    const pending = await propose('Withdrawn title');
    expect((await erase()).status).toBe(204);
    expect((await decide(pending, 'accept')).status).toBe(404);
    expect((await decide(rejected, 'accept')).status).toBe(404);
    expect((await decide(accepted, 'reject')).status).toBe(409);
    expect(await read('/api/works/' + id, other)).toMatchObject({ title: 'Accepted title' });
  });

  it('blocks impersonation and the old removal route, and applies the same cleanup for administrators', async () => {
    const { workId } = await draft();
    const id = await userId(reader);
    const path = adminPath(id);
    expect((await erase(other.cookie, path)).status).toBe(403);
    await promoteOther();
    const { cookie } = other;
    expect((await erase(cookie, adminPath(await userId(other)))).status).toBe(403);
    const options = { method: 'POST', cookie, body: { userId: id } };
    expect((await request('/api/auth/admin/remove-user', options)).status).toBe(404);
    const impersonation = await request('/api/auth/admin/impersonate-user', options);
    expect(impersonation.status).toBe(200);
    const acting = sessionCookie(impersonation);
    expect((await erase(acting)).status).toBe(403);
    expect((await request('/api/data-export', { cookie: acting })).status).toBe(403);
    expect((await erase(cookie, path)).status).toBe(204);
    expect((await request('/api/works/' + workId, { cookie })).status).toBe(404);
    expect((await request('/api/data-export', { cookie: reader.cookie })).status).toBe(401);
  });

  it('rolls back the whole erasure when draft removal fails', async () => {
    const { editionId } = await draft();
    await create('library-entries', { editionId });
    const before = await read('/api/data-export') as { exportedAt: string };
    const failure = await withRetirementFailure('works', () => erase());
    expect(failure.status).toBe(500);
    expect(await read('/api/data-export')).toEqual({ ...before, exportedAt: expect.any(String) });
    expect((await erase()).status).toBe(204);
  });
});
