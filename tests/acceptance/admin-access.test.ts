import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  promoteToAdmin,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

describe('administrator access', () => {
  let admin: Fixture;
  let reader: Fixture;

  beforeAll(async () => {
    admin = await signUpFixture('admin');
    reader = await signUpFixture('reader');
    promoteToAdmin(admin);
  });

  afterAll(() => {
    deleteFixtures([admin, reader]);
  });

  it('shows the admin dashboard to an administrator', async () => {
    const response = await request('/admin', { cookie: admin.cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('User Administration');
  });

  it('redirects a plain Reader away from the admin dashboard', async () => {
    const response = await request('/admin', { cookie: reader.cookie });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/');
  });

  it('applies removed admin rights to the next request', async () => {
    const former = await signUpFixture('former-admin');
    try {
      promoteToAdmin(former);
      expect((await request('/admin', { cookie: former.cookie })).status).toBe(200);
      expect((await request('/api/admin/catalog-proposals', { cookie: former.cookie })).status).toBe(200);

      const { user } = await (await request('/api/auth/get-session', { cookie: former.cookie })).json() as
        { user: { id: string } };
      const demoted = await request('/api/auth/admin/set-role', {
        method: 'POST', cookie: admin.cookie, body: { userId: user.id, role: 'user' },
      });
      expect(demoted.status).toBe(200);

      const page = await request('/admin', { cookie: former.cookie });
      expect(page.status).toBe(302);
      expect(page.headers.get('location')).toBe('/');
      expect((await request('/api/admin/catalog-proposals', { cookie: former.cookie })).status).toBe(403);
      expect((await request('/library', { cookie: former.cookie })).status).toBe(200);
    } finally {
      deleteFixtures([former]);
    }
  });

  it('redirects unauthenticated visitors to the login page', async () => {
    const response = await request('/admin');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login');
  });
});
