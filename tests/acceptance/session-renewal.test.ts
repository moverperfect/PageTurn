import { afterAll, describe, expect, it } from 'vitest';
import {
  ageSessions,
  deleteFixtures,
  promoteToAdmin,
  request,
  signInFixture,
  signUpFixture,
  type Fixture,
  type RequestOptions,
} from './helpers';

const DAY = 24 * 60 * 60;
const SESSION = 'better-auth.session_token';

/** A browser's cookie store on a clock the test can move forward. */
class Browser {
  private now = 0;
  private cookies = new Map<string, { value: string; expires: number }>();

  constructor(readonly fixture: Fixture) {}

  /** Moves the browser's clock and the server's view of the session together. */
  wait(seconds: number) {
    this.now += seconds;
    ageSessions(this.fixture, seconds);
  }

  async request(path: string, options: RequestOptions = {}) {
    const response = await request(path, { ...options, cookie: this.cookie() });
    this.store(response);
    return response;
  }

  cookie() {
    return [...this.cookies]
      .filter(([, { expires }]) => expires > this.now)
      .map(([name, { value }]) => `${name}=${value}`)
      .join('; ');
  }

  // As a browser does, the last Set-Cookie for a name wins.
  store(response: Response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(';').map((part) => part.trim());
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      const maxAge = attributes.find((part) => /^max-age=/i.test(part))?.split('=')[1];
      this.cookies.set(name, {
        value,
        expires: maxAge === undefined ? Infinity : this.now + Number(maxAge),
      });
    }
  }
}

function sessionSetCookies(response: Response) {
  return response.headers.getSetCookie().filter((header) => header.startsWith(`${SESSION}=`));
}

/** Everything after the value: the lifetime and flags the browser obeys. */
function attributes(header: string) {
  return header.split(';').slice(1).map((part) => part.trim()).sort();
}

describe('session renewal', () => {
  const fixtures: Fixture[] = [];

  async function signedIn() {
    const fixture = await signUpFixture('renewal');
    fixtures.push(fixture);
    const browser = new Browser(fixture);
    const response = await browser.request('/api/auth/sign-in/email', {
      method: 'POST',
      body: { email: fixture.email, password: fixture.password },
    });
    expect(response.status).toBe(200);
    return { browser, issued: sessionSetCookies(response)[0] };
  }

  async function expectRefused(cookie: string) {
    const page = await request('/library', { cookie });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/login');
    expect(page.headers.getSetCookie()).toEqual([]);
    const api = await request('/api/data-export', { cookie });
    expect(api.status).toBe(401);
    expect(api.headers.getSetCookie()).toEqual([]);
  }

  afterAll(() => deleteFixtures(fixtures));

  it('keeps a Reader who visits every day signed in past 7 days', async () => {
    const { browser } = await signedIn();
    for (let day = 1; day <= 15; day++) {
      browser.wait(DAY + 60);
      const response = await browser.request('/library');
      expect(response.status, `day ${day}`).toBe(200);
    }
  });

  it.each([
    ['a page', '/library', 200],
    ['a redirect', '/admin', 302],
    ['the login page', '/login', 200],
    ['an API', '/api/data-export', 200],
    ['the auth API', '/api/auth/get-session', 200],
  ])('sends the renewed cookie once, as sign-in issued it, on %s', async (_, path, status) => {
    const { browser, issued } = await signedIn();
    browser.wait(2 * DAY);
    const response = await browser.request(path);
    expect(response.status).toBe(status);
    const renewed = sessionSetCookies(response);
    expect(renewed).toHaveLength(1);
    expect(renewed[0].split(';')[0]).toBe(issued.split(';')[0]);
    expect(attributes(renewed[0])).toEqual(attributes(issued));
    expect(attributes(renewed[0])).toContain(`Max-Age=${7 * DAY}`);
  });

  it('leaves the cookie alone until the session is a day old', async () => {
    const { browser } = await signedIn();
    browser.wait(DAY - 60 * 60);
    const response = await browser.request('/library');
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('signs out a Reader who stays away for 7 days', async () => {
    const { browser } = await signedIn();
    const kept = browser.cookie();
    browser.wait(7 * DAY + 60);
    expect(browser.cookie()).toBe('');
    await expectRefused(browser.cookie());
    // The server refuses it too, even from a client that ignores the expiry.
    await expectRefused(kept);
  });

  it('signs out for good when the session was due for renewal', async () => {
    const { browser } = await signedIn();
    const kept = browser.cookie();
    browser.wait(2 * DAY);
    const response = await browser.request('/api/auth/sign-out', { method: 'POST', body: {} });
    expect(response.status).toBe(200);
    expect(browser.cookie()).toBe('');
    await expectRefused(kept);
  });

  it('keeps the new session when a Reader signs in over one due for renewal', async () => {
    const { browser } = await signedIn();
    const other = await signUpFixture('renewal-other');
    fixtures.push(other);
    browser.wait(2 * DAY);
    const response = await browser.request('/api/auth/sign-in/email', {
      method: 'POST',
      body: { email: other.email, password: other.password },
    });
    expect(response.status).toBe(200);
    const current = await (await browser.request('/api/auth/get-session')).json() as
      { user: { email: string } };
    expect(current.user.email).toBe(other.email);
  });

  it('does not renew the session of an administrator acting as a Reader', async () => {
    const { browser } = await signedIn();
    promoteToAdmin(browser.fixture);
    const reader = await signUpFixture('renewal-reader');
    fixtures.push(reader);
    const { user } = await (await request('/api/auth/get-session', { cookie: reader.cookie })).json() as
      { user: { id: string } };
    browser.wait(2 * DAY);
    const response = await browser.request('/api/auth/admin/impersonate-user', {
      method: 'POST', body: { userId: user.id },
    });
    expect(response.status).toBe(200);
    const page = await browser.request('/profile');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(reader.email);
    expect(page.headers.getSetCookie()).toEqual([]);
  });

  it('refuses a session revoked from another device when it was due for renewal', async () => {
    const { browser } = await signedIn();
    const revoked = browser.cookie();
    browser.wait(2 * DAY);
    const elsewhere = await signInFixture(browser.fixture);
    const response = await request('/api/auth/revoke-other-sessions', {
      method: 'POST', cookie: elsewhere, body: {},
    });
    expect(response.status).toBe(200);
    await expectRefused(revoked);
    expect((await request('/library', { cookie: elsewhere })).status).toBe(200);
  });
});
