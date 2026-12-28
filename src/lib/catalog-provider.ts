import { getProviderCache, setProviderCache } from './db';
import { parseIsbn } from './isbn';

export class CatalogProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogProviderError';
  }
}

export interface CatalogSuggestion {
  provider: 'open_library';
  workKey: string;
  /**
   * Where Open Library keeps the edition to store: `/books/OL1M`, or
   * `/isbn/9780061054884` when the Reader searched for that ISBN.
   */
  editionKey: string | null;
  title: string;
  authors: string[];
  firstPublishYear: number | null;
  coverUrl: string | null;
}

const USER_AGENT = 'PageTurn/0.0.1 (https://github.com/moverperfect/PageTurn)';
const DEFAULT_PROVIDER_BASE = 'https://openlibrary.org';
const SEARCH_LIMIT = 5;
const FETCH_TIMEOUT_MS = 5_000;

export function providerBaseUrl(env: Env): string {
  const configured = env.OPEN_LIBRARY_BASE_URL?.trim();
  return (configured || DEFAULT_PROVIDER_BASE).replace(/\/$/, '');
}

interface OpenLibrarySearchDoc {
  key?: unknown;
  title?: unknown;
  author_name?: unknown;
  first_publish_year?: unknown;
  cover_i?: unknown;
  cover_edition_key?: unknown;
}

function parseCachedSuggestions(cached: string): CatalogSuggestion[] | null {
  try {
    const parsed: unknown = JSON.parse(cached);
    return Array.isArray(parsed) ? (parsed as CatalogSuggestion[]) : null;
  } catch {
    return null;
  }
}

function parseSearchDocs(body: unknown): OpenLibrarySearchDoc[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CatalogProviderError('Open Library is unavailable');
  }
  if (!('docs' in body) || body.docs === undefined || body.docs === null) {
    return [];
  }
  if (!Array.isArray(body.docs)) {
    throw new CatalogProviderError('Open Library is unavailable');
  }
  return body.docs.flatMap((doc) =>
    doc && typeof doc === 'object' && !Array.isArray(doc) ? [doc as OpenLibrarySearchDoc] : []
  );
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => (typeof entry === 'string' && entry.trim() ? [entry.trim()] : []))
    : [];
}

function coverUrlFromId(coverId: unknown): string | null {
  return typeof coverId === 'number' && Number.isInteger(coverId) && coverId > 0
    ? `https://covers.openlibrary.org/b/id/${coverId}-M.jpg`
    : null;
}

function toSuggestion(doc: OpenLibrarySearchDoc, searchedIsbn?: string): CatalogSuggestion | null {
  const workKey = asString(doc.key);
  const title = asString(doc.title);
  if (!workKey || !title) {
    return null;
  }
  const coverEdition = asString(doc.cover_edition_key);
  return {
    provider: 'open_library',
    workKey,
    editionKey: searchedIsbn ? `/isbn/${searchedIsbn}` : coverEdition && `/books/${coverEdition}`,
    title,
    authors: asStringArray(doc.author_name),
    firstPublishYear:
      typeof doc.first_publish_year === 'number' && Number.isInteger(doc.first_publish_year)
        ? doc.first_publish_year
        : null,
    coverUrl: coverUrlFromId(doc.cover_i),
  };
}

async function fetchOpenLibrary(path: string, env: Env): Promise<unknown> {
  try {
    const response = await fetch(`${providerBaseUrl(env)}${path}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.ok) {
      return await response.json();
    }
  } catch {
    // Unreachable, too slow or not JSON.
  }
  throw new CatalogProviderError('Open Library is unavailable');
}

/**
 * The key and listed ISBNs of the edition at `editionKey`, or null unless it
 * holds that Work alone. Search results don't include ISBNs.
 */
export async function findOpenLibraryEdition(
  editionKey: string,
  workKey: string,
  env: Env
): Promise<{ key: string; isbns: string[] } | null> {
  // The key comes back from the browser, so only ever request an edition.
  if (!/^\/(books\/OL\d+M|isbn\/\d{13})$/.test(editionKey)) {
    return null;
  }
  const record = (await fetchOpenLibrary(`${editionKey}.json`, env)) as {
    key?: unknown;
    works?: unknown;
    isbn_13?: unknown;
    isbn_10?: unknown;
  } | null;
  const key = asString(record?.key);
  const works = record?.works;
  if (!key || !Array.isArray(works) || works.length !== 1 || works[0]?.key !== workKey) {
    return null;
  }
  return { key, isbns: [...asStringArray(record?.isbn_13), ...asStringArray(record?.isbn_10)] };
}

export async function searchOpenLibrary(
  query: string,
  env: Env
): Promise<CatalogSuggestion[]> {
  const needle = query.trim();
  if (!needle) {
    return [];
  }

  // Change the number when CatalogSuggestion changes, so old entries aren't read.
  const cacheKey = `ol:search:2:${needle.toLowerCase()}`;
  const cached = await getProviderCache(cacheKey, env);
  if (cached) {
    const suggestions = parseCachedSuggestions(cached);
    if (suggestions) {
      return suggestions;
    }
  }

  const body = await fetchOpenLibrary(
    `/search.json?q=${encodeURIComponent(needle)}&limit=${SEARCH_LIMIT}`, env);
  const isbn = parseIsbn(needle)?.isbn13;
  const suggestions = parseSearchDocs(body)
    .map((doc) => toSuggestion(doc, isbn))
    .flatMap((suggestion) => (suggestion ? [suggestion] : []));
  await setProviderCache(cacheKey, JSON.stringify(suggestions), env);
  return suggestions;
}
