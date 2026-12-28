import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ageSessions,
  deleteFixtures,
  request,
  signUpFixture,
  withoutScripts,
  type Fixture,
} from './helpers';

// The stub waits 2 s on "provider-slow", never answers "provider-timeout" and
// finds nothing for "provider-empty". "provider-slow" and "provider-own" each find
// a Work no other search does. Searches add their own words, because Open
// Library's answers are cached.
describe('Catalog search page', () => {
  let reader: Fixture;

  beforeAll(async () => {
    reader = await signUpFixture('catalog-search');
  });
  afterAll(() => deleteFixtures([reader]));

  async function storeWork(title: string) {
    const created = await request('/api/works', { method: 'POST', cookie: reader.cookie, body: { title } });
    expect(created.status).toBe(201);
  }

  // This wrangler holds a compressed page back until it ends, which Cloudflare
  // doesn't (cloudflare/workers-sdk#17784), so ask for it uncompressed.
  const search = (query: string) =>
    request(`/works?q=${encodeURIComponent(query)}`, {
      cookie: reader.cookie,
      headers: { 'Accept-Encoding': 'identity' },
    });

  /** The page as it was after a second, the whole page, and how long that took. */
  async function readInParts(query: string) {
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const parts = (await search(query)).body!.pipeThrough(new TextDecoderStream()).getReader();
    let html = '';
    let early = '';
    for (let part = await parts.read(); !part.done; part = await parts.read()) {
      html += part.value;
      if (elapsed() < 1_000) early = html;
    }
    return { early, html, ms: elapsed() };
  }

  const openLibraryState = (html: string) => html.match(/--open-library-state:\s*"([^"]*)"/)?.[1];
  const openTab = (html: string) =>
    html.match(/<input[^>]*type="radio"[^>]*>/g)?.filter((input) => /\schecked/.test(input))
      .map((input) => input.match(/value="([^"]*)"/)?.[1]);

  it('sends stored Works before Open Library answers', async () => {
    const title = `provider-slow ${crypto.randomUUID()}`;
    await storeWork(title);
    const { early, html, ms } = await readInParts(title);
    expect(early).toContain(`>${title}</a>`);
    expect(ms).toBeGreaterThan(1_900);
    expect(openLibraryState(early)).toBeUndefined();
    expect(early).not.toContain(`Suggested for ${title}`);
    expect(html).toContain(`Suggested for ${title}`);
    // Announced only if it was there, and empty, before the answer.
    expect(early).toMatch(/<p role="status"[^>]*>$/);
    // The header's script can't wait for the answer either.
    expect(early).toContain("setupMenu('navigation-button', 'navigation-menu')");
    expect(openLibraryState(html)).toBe('1 shown');
    expect(html).toContain('</html>');
  });

  it('says so when Open Library takes longer than 5 seconds', async () => {
    const title = `provider-timeout ${crypto.randomUUID()}`;
    await storeWork(title);
    const { early, html, ms } = await readInParts(title);
    expect(early).toContain(`>${title}</a>`);
    expect(ms).toBeLessThan(8_000);
    expect(openLibraryState(html)).toBe('Unavailable');
    expect(html).toContain('Open Library is unavailable');
  });

  it('renews the session cookie on a page sent in two parts', async () => {
    const visitor = await signUpFixture('catalog-search-renewal');
    try {
      ageSessions(visitor, 2 * 24 * 60 * 60);
      const response = await request(`/works?q=provider-slow+${crypto.randomUUID()}`, { cookie: visitor.cookie });
      expect(response.headers.getSetCookie().join()).toMatch(/better-auth\.session_token=.+Max-Age=604800/);
      expect(openLibraryState(await response.text())).toBe('1 shown');
    } finally {
      deleteFixtures([visitor]);
    }
  });

  it('redirects a visitor who is not signed in', async () => {
    const response = await request('/works?q=provider-slow');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login');
  });

  it('opens on PageTurn when it has a match, and on Open Library when it has none', async () => {
    const title = `provider-empty ${crypto.randomUUID()}`;
    await storeWork(title);
    const matched = await (await search(title)).text();
    expect(openTab(matched)).toEqual(['pageturn']);
    expect(openLibraryState(matched)).toBe('No results');
    expect(withoutScripts(matched)).toContain('Open Library has no new results');

    const unmatched = await (await search(`provider-empty ${crypto.randomUUID()}`)).text();
    expect(openTab(unmatched)).toEqual(['open-library']);
    expect(withoutScripts(unmatched)).toContain('PageTurn has no results');
  });

  it('gives both sources the same heading level', async () => {
    const html = await (await search(`equal ${crypto.randomUUID()}`)).text();
    const headings = [...html.matchAll(/<(h\d)([^>]*)>\s*(PageTurn|Open Library)\s*<\/\1>/g)];
    expect(headings.map(([, level, , name]) => [level, name])).toEqual([['h2', 'PageTurn'], ['h2', 'Open Library']]);
    const classes = headings.map(([, , attributes]) => attributes.match(/class="[^"]*"/)?.[0]);
    expect(classes[0]).toBe(classes[1]);
  });

  it('stores an Open Library result accepted from the page', async () => {
    const query = `provider-own ${crypto.randomUUID()}`;
    const html = await (await search(query)).text();
    const value = html.match(/name="suggestion"\s+value="([^"]*)"/)![1];
    const suggestion = value.replaceAll('&quot;', '"');
    const accepted = await request(`/works?q=${encodeURIComponent(query)}`, {
      method: 'POST', cookie: reader.cookie, form: new URLSearchParams({ suggestion }),
    });
    expect(accepted.status).toBe(302);
    expect(accepted.headers.get('location')).toMatch(/^\/works\/[\w-]+$/);
    // Now stored, so Open Library's cached answer has nothing new.
    expect(openLibraryState(await (await search(query)).text())).toBe('No results');

    const refused = await request(`/works?q=${encodeURIComponent(query)}`, {
      method: 'POST', cookie: reader.cookie, form: new URLSearchParams({ suggestion: '{"provider":"open_library"}' }),
    });
    expect(refused.status).toBe(200);
    const page = await refused.text();
    expect(page).toContain('role="alert"');
    expect(openLibraryState(page)).toBe('No results');
  });
});
