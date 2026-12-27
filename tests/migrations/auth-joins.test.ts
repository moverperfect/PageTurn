/**
 * Verify the queries better-auth makes through the relations in schema.ts.
 *
 * The acceptance suite can neither count database trips nor sign in through
 * GitHub or Google, so this runs the real auth configuration against a scratch
 * database holding every migration.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getAuth } from '../../src/lib/auth';

const db = new DatabaseSync(':memory:');
const trips: string[] = [];

/** The part of D1 these queries use. Each raw() is one trip to the database. */
const d1 = {
  prepare: (sql: string) => ({
    bind: (...params: SQLInputValue[]) => ({
      raw: async () => {
        trips.push(sql);
        return db.prepare(sql).all(...params).map((row) => Object.values(row));
      },
    }),
  }),
};

const env = {
  DB: d1,
  ACCEPTANCE_TEST_AUTH: 'true',
  BETTER_AUTH_URL: 'http://localhost:4321',
  BETTER_AUTH_SECRET: 'a-made-up-secret-for-this-test-only',
  GITHUB_CLIENT_ID: 'x', GITHUB_CLIENT_SECRET: 'x',
  GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x',
} as unknown as Env;
const auth = getAuth(env);

describe('better-auth joins', () => {
  let cookie: string;
  let userId: string;

  beforeAll(async () => {
    const migrations = path.resolve(import.meta.dirname, '../../migrations');
    for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
      db.exec(readFileSync(path.join(migrations, file), 'utf8'));
    }
    const { headers, response } = await auth.api.signUpEmail({
      body: { name: 'Reader', email: 'reader@migrations.invalid', password: 'made-up-password' },
      returnHeaders: true,
    });
    cookie = headers.getSetCookie()[0].split(';')[0];
    userId = response.user.id;
  });

  beforeEach(() => {
    trips.length = 0;
  });

  const check = () => auth.api.getSession({ headers: new Headers({ cookie }) });

  it('checks a session in one database trip', async () => {
    const checked = await check();
    expect(trips).toHaveLength(1);
    expect(checked?.user).toMatchObject({ id: userId, email: 'reader@migrations.invalid', role: 'user' });
    expect(checked?.user.createdAt).toBeInstanceOf(Date);
    expect(checked?.session.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('finds the Reader behind a GitHub or Google account', async () => {
    const { internalAdapter } = await auth.$context;
    await internalAdapter.linkAccount({ userId, providerId: 'github', accountId: '12345' });
    expect(await internalAdapter.findAccountOwnerByKey({ providerId: 'github', accountId: '12345' }))
      .toMatchObject({ kind: 'owned', user: { id: userId }, account: { userId, accountId: '12345' } });
    expect(await internalAdapter.findAccountOwnerByKey({ providerId: 'google', accountId: '12345' }))
      .toBeNull();
    const byEmail = await internalAdapter.findUserByEmail('reader@migrations.invalid', { includeAccounts: true });
    expect(byEmail?.accounts.map((account) => account.providerId).sort()).toEqual(['credential', 'github']);
  });

  it('returns no accounts for a Reader who has none', async () => {
    db.exec(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
      VALUES ('bare', 'Bare', 'bare@migrations.invalid', 1, 0, 0)`);
    const { internalAdapter } = await auth.$context;
    expect(await internalAdapter.findUserByEmail('bare@migrations.invalid', { includeAccounts: true }))
      .toMatchObject({ user: { id: 'bare' }, accounts: [] });
  });

  // The joins option shares its config object with the cookie domain, which the
  // acceptance suite's local address never sets.
  it('keeps the live site\'s cookie domain and flags', async () => {
    const live = getAuth({ ...env, BETTER_AUTH_URL: 'https://pageturn.example' });
    expect((await live.$context).authCookies.sessionToken).toMatchObject({
      name: '__Secure-better-auth.session_token',
      attributes: { domain: '.pageturn.example', secure: true, httpOnly: true, sameSite: 'lax', path: '/', maxAge: 604800 },
    });
  });
});
