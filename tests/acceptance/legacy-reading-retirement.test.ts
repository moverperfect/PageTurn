import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteFixtures, insertLegacyBook, insertLegacySession, request, signUpFixture, type Fixture } from './helpers';

describe('legacy reading history after the cutover', () => {
  let reader: Fixture;
  let other: Fixture;
  const sessions = '/api/reading-sessions';

  beforeAll(async () => {
    reader = await signUpFixture('legacy-retirement-reader');
    other = await signUpFixture('legacy-retirement-other');
  });
  afterAll(() => deleteFixtures([reader, other]));

  it('refuses direct and spreadsheet writes without changing legacy history or completion', async () => {
    const cookie = reader.cookie;
    const bookId = insertLegacyBook(reader, { title: 'Read-only history', startingPage: 8 });
    const activity = { bookId, date: '2022-05-08', pagesRead: 15, duration: 901 };
    const id = insertLegacySession(reader, activity);
    for (const [method, path] of [['POST', sessions], ['PUT', sessions + '/' + id], ['DELETE', sessions + '/' + id]]) {
      const body = { ...activity, finished: true };
      expect((await request(path, { method, body })).status).toBe(401);
      const response = await request(path, { method, body, cookie });
      expect(response.status).toBe(410);
      expect(await response.text()).toContain('/api/reading-attempts/');
    }
    expect((await request('/api/import-sheets', { method: 'POST' })).status).toBe(401);
    const imported = await request('/api/import-sheets', { method: 'POST', cookie, body: { type: 'sessions' } });
    expect(imported.status).toBe(410);
    expect(await imported.text()).toContain('Import Batches');
    const page = await (await request('/import', { cookie })).text();
    expect(page).toContain('Reading Session import is turned off');
    expect(page).toMatch(/add it to your\s+<a [^>]*>Library<\/a>\s+from its page\./);
    expect(page).not.toContain('sheetUrl-sessions');
    expect(await (await request('/api/books/' + bookId, { cookie })).json()).toMatchObject({ startingPage: 8, finished: false });
    expect(await (await request(sessions, { cookie })).json()).toMatchObject([{ id, ...activity, finished: false }]);
    const history = await (await request('/books/' + bookId, { cookie })).text();
    expect(history).toMatch(/View your reading history<\/a>\s+or\s+<a [^>]*>log a Reading Session/);
    expect(history).toContain('00:15:01');
    expect(history).not.toContain('/reading-sessions/' + id + '/edit');
    expect(history).not.toContain('?bookId=');
  });

  it('hides incompatible history from both the book owner and the recorded Reading Session owner', async () => {
    const bookId = insertLegacyBook(reader, { title: 'Owner mismatch' });
    const id = insertLegacySession(other, { bookId, date: '2022-05-09', pagesRead: 1, duration: 869 });
    for (const { cookie } of [reader, other]) {
      expect((await request(sessions + '/' + id, { cookie })).status).toBe(404);
      expect(await (await request(sessions, { cookie })).text()).not.toContain(id);
    }
    const cookie = reader.cookie;
    expect(await (await request(sessions + '/book/' + bookId, { cookie })).json()).toEqual([]);
    expect(await (await request('/books/' + bookId, { cookie })).text()).not.toContain('00:14:29');
  });
});
