import {
  findIdentifier,
  findIdentifiersByNormalizedValue,
  foldSearchText,
  getCreditsForEdition,
  getCreditsForWorks,
  getEditionById,
  getEditionContents,
  getIdentifiersForEdition,
  getSubjectClassificationsForWorks,
  getWorkById,
  IdentifierConflictError,
  insertEditionIdentifier,
  getAdaptationLinksForWorks,
  type AdaptationLinks,
  getWorksByIds,
  resolveWorkId,
  resolveWorkIds,
  insertEditionWithContents,
  type EditionContentInput,
  getContributionById,
  getContributorById,
  commitRecordChange,
  insertWork,
  searchWorks,
  type ContributionCredit,
  type SubjectClassification,
} from './db';
import {
  CatalogProviderError,
  findOpenLibraryEdition,
  searchOpenLibrary,
  type CatalogSuggestion,
} from './catalog-provider';
import { formatDuration } from './format';
import { parseIsbn } from './isbn';
import {
  CONTRIBUTION_ROLES,
  EDITION_FORMATS,
  IDENTIFIER_NAMESPACES,
  PROGRESS_UNITS,
  type ContributionRole,
  type Edition,
  type EditionContent,
  type EditionFormat,
  type EditionIdentifier,
  type IdentifierNamespace,
  type ProgressUnit,
  type Work,
  type RecordChange,
} from './schema';

export class CatalogValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogValidationError';
  }
}

export class CatalogNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogNotFoundError';
  }
}

export class CatalogConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogConflictError';
  }
}

export interface WorkResource extends AdaptationLinks {
  id: string;
  title: string;
  firstPublicationDate: string | null;
  subjects: SubjectClassification[];
  contributions: ContributionCredit[];
}

export interface EditionContentResource {
  workId: string;
  sortOrder: number;
  startPosition: number | null;
  endPosition: number | null;
  abridged: boolean;
}

export interface EditionIdentifierResource {
  namespace: IdentifierNamespace;
  value: string;
  provenance: string | null;
}

export interface EditionResource {
  id: string;
  displayedTitle: string | null;
  language: string | null;
  publisher: string | null;
  publicationDate: string | null;
  format: EditionFormat;
  progressUnit: ProgressUnit;
  coverUrl: string | null;
  editionLength: number | null;
  contents: EditionContentResource[];
  identifiers: EditionIdentifierResource[];
  contributions: ContributionCredit[];
}

export const ROLE_LABELS: Record<ContributionRole, string> = {
  author: 'Author',
  editor: 'Editor',
  translator: 'Translator',
  illustrator: 'Illustrator',
  narrator: 'Narrator',
};

export const NAMESPACE_LABELS: Record<IdentifierNamespace, string> = {
  isbn_10: 'ISBN-10',
  isbn_13: 'ISBN-13',
  asin: 'ASIN',
  oclc: 'OCLC',
  open_library: 'Open Library',
};

export const FORMAT_LABELS: Record<EditionFormat, string> = {
  print: 'Print',
  ebook: 'E-book',
  audiobook: 'Audiobook',
};

export function readingEditionLabel(edition?: Edition) {
  if (!edition) return 'Edition';
  const length = edition.editionLength && (edition.progressUnit === 'page'
    ? `${edition.editionLength} pages` : formatDuration(edition.editionLength));
  return [edition.displayedTitle, FORMAT_LABELS[edition.format], edition.publisher,
    edition.publicationDate, length].filter(Boolean).join(' · ');
}

export const PROGRESS_UNIT_LABELS: Record<ProgressUnit, string> = {
  page: 'Page',
  time_position: 'Time Position',
};

export const FORMAT_PROGRESS_UNIT: Record<EditionFormat, ProgressUnit> = {
  print: 'page',
  ebook: 'page',
  audiobook: 'time_position',
};

/** The lowest position each Progress Unit allows: page 1, or 0 seconds. */
export const POSITION_MINIMUM: Record<ProgressUnit, number> = {
  page: 1,
  time_position: 0,
};

/** How positions in each Progress Unit are entered: page numbers or seconds. */
export const POSITION_UNIT_LABELS: Record<ProgressUnit, string> = {
  page: 'page',
  time_position: 'seconds',
};

/** Formats a native position or Edition Length for display. */
export function describePosition(position: number, unit: ProgressUnit): string {
  return unit === 'page' ? String(position) : formatDuration(position);
}

/**
 * Describes an Edition Content's position range for display, such as
 * "Pages 21–48" or "From 01:02:03"; null when no position is known.
 */
export function describeContentRange(
  content: Pick<EditionContentResource, 'startPosition' | 'endPosition'>,
  unit: ProgressUnit
): string | null {
  const { startPosition: start, endPosition: end } = content;
  const show = (position: number) =>
    `${unit === 'page' ? 'page ' : ''}${describePosition(position, unit)}`;
  if (start !== null && start === end) {
    return unit === 'page' ? `Page ${start}` : `At ${describePosition(start, unit)}`;
  }
  if (start !== null && end !== null) {
    return `${unit === 'page' ? 'Pages ' : ''}${describePosition(start, unit)}–${describePosition(end, unit)}`;
  }
  if (start !== null) {
    return `From ${show(start)}`;
  }
  return end !== null ? `Through ${show(end)}` : null;
}

export function toWorkResource(
  work: Work,
  subjects: SubjectClassification[] = [],
  contributions: ContributionCredit[] = [],
  links: AdaptationLinks = { adaptedFrom: [], adaptations: [] }
): WorkResource {
  return {
    id: work.id,
    title: work.title,
    firstPublicationDate: work.firstPublicationDate ?? null,
    subjects,
    contributions,
    adaptedFrom: links.adaptedFrom,
    adaptations: links.adaptations,
  };
}

export async function loadWorkResource(work: Work, env: Env): Promise<WorkResource> {
  const [resource] = await loadWorkResources([work], env);
  return resource;
}

export async function loadWorkResources(works: Work[], env: Env): Promise<WorkResource[]> {
  const workIds = works.map((work) => work.id);
  const [classified, credited, linked] = await Promise.all([
    getSubjectClassificationsForWorks(workIds, env),
    getCreditsForWorks(workIds, env),
    getAdaptationLinksForWorks(workIds, env),
  ]);
  return works.map((work) =>
    toWorkResource(
      work,
      classified.get(work.id) ?? [],
      credited.get(work.id) ?? [],
      linked.get(work.id)
    )
  );
}

export function toEditionResource(
  edition: Edition,
  contents: EditionContent[],
  identifiers: EditionIdentifier[] = [],
  contributions: ContributionCredit[] = []
): EditionResource {
  return {
    id: edition.id,
    displayedTitle: edition.displayedTitle ?? null,
    language: edition.language ?? null,
    publisher: edition.publisher ?? null,
    publicationDate: edition.publicationDate ?? null,
    format: edition.format,
    progressUnit: edition.progressUnit,
    coverUrl: edition.coverUrl ?? null,
    editionLength: edition.editionLength ?? null,
    contents: contents
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((content) => ({
        workId: content.workId,
        sortOrder: content.sortOrder,
        startPosition: content.startPosition ?? null,
        endPosition: content.endPosition ?? null,
        abridged: content.abridged,
      })),
    identifiers: identifiers.map((identifier) => ({
      namespace: identifier.namespace,
      value: identifier.value,
      provenance: identifier.provenance ?? null,
    })),
    contributions,
  };
}

export async function loadEditionResource(edition: Edition, env: Env): Promise<EditionResource> {
  const [contents, identifiers, contributions] = await Promise.all([
    getEditionContents(edition.id, env),
    getIdentifiersForEdition(edition.id, env),
    getCreditsForEdition(edition.id, env),
  ]);
  return toEditionResource(edition, contents, identifiers, contributions);
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new CatalogValidationError('Title is required');
  }
  const title = value.trim();
  if (!title) {
    throw new CatalogValidationError('Title is required');
  }
  return title;
}

function parseOptionalText(
  value: unknown,
  field: string
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new CatalogValidationError(`${field} must be text or unknown`);
  }
  const trimmed = value.trim();
  return trimmed || null;
}

export function parseIsoDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new CatalogValidationError(
      `${field} must be an ISO date (YYYY-MM-DD) or unknown`
    );
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const match = ISO_DATE.exec(trimmed);
  if (!match) {
    throw new CatalogValidationError(
      `${field} must be an ISO date (YYYY-MM-DD) or unknown`
    );
  }
  const iso = `${trimmed}T00:00:00.000Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== trimmed) {
    throw new CatalogValidationError(
      `${field} must be an ISO date (YYYY-MM-DD) or unknown`
    );
  }
  return trimmed;
}

const PARTIAL_DATE = /^\d{4}(-(0[1-9]|1[0-2]))?$/;

/** A year as a year-only publication date, or null outside 1–9999. */
export function yearOnlyDate(year: number | null): string | null {
  return year !== null && Number.isInteger(year) && year >= 1 && year <= 9999
    ? String(year).padStart(4, '0')
    : null;
}

/**
 * Parses a publication date that may be only partly known: a year ("1974"),
 * a year and month ("1974-06") or a full ISO date. Nothing is invented for
 * the unknown parts.
 */
export function parsePublicationDate(value: unknown, field: string): string | null {
  const message = `${field} must be a date (YYYY, YYYY-MM or YYYY-MM-DD) or unknown`;
  if (typeof value === 'string' && value.trim().startsWith('0000')) {
    throw new CatalogValidationError(message);
  }
  if (typeof value === 'string' && PARTIAL_DATE.test(value.trim())) {
    return value.trim();
  }
  try {
    return parseIsoDate(value, field);
  } catch (error) {
    if (error instanceof CatalogValidationError) {
      throw new CatalogValidationError(message);
    }
    throw error;
  }
}

function parseCoverUrl(value: unknown): string | null {
  const text = parseOptionalText(value, 'Cover URL');
  if (!text) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CatalogValidationError('Cover URL must be an http(s) URL or unknown');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CatalogValidationError('Cover URL must be an http(s) URL or unknown');
  }
  return text;
}

/**
 * Parses an optional whole number at or above `minimum`, from a JSON number or
 * a form field of digits. Blank means unknown.
 */
export function parseWholeNumber(value: unknown, minimum: number, message: string): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  let parsed = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) {
      return null;
    }
    // A number box may submit a whole number as "20.0".
    parsed = /^\d+(\.0+)?$/.test(text) ? Number(text) : Number.NaN;
  }
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new CatalogValidationError(message);
  }
  return parsed;
}

function parseEditionLength(value: unknown): number | null {
  return parseWholeNumber(value, 1, 'Edition Length must be a positive integer or unknown');
}

export function parseFormat(value: unknown): EditionFormat {
  if (value === undefined || value === null || value === '') {
    throw new CatalogValidationError('Format is required');
  }
  if (typeof value !== 'string' || !EDITION_FORMATS.includes(value as EditionFormat)) {
    throw new CatalogValidationError('Format must be print, ebook, or audiobook');
  }
  return value as EditionFormat;
}

function parseProgressUnit(value: unknown): ProgressUnit {
  if (value === undefined || value === null || value === '') {
    throw new CatalogValidationError('Progress Unit is required');
  }
  if (typeof value !== 'string' || !PROGRESS_UNITS.includes(value as ProgressUnit)) {
    throw new CatalogValidationError('Progress Unit must be page or time_position');
  }
  return value as ProgressUnit;
}

function parseWorkId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CatalogValidationError('Work is required');
  }
  return value.trim();
}

/**
 * Creates a Work. With `adaptationOf`, the new Work is an Adaptation of that
 * source Work, and the Work and its link are stored together.
 */
export async function createWork(
  input: { title?: unknown; firstPublicationDate?: unknown; adaptationOf?: unknown },
  env: Env,
  creatorId: string | null = null
): Promise<Work> {
  const workData = {
    title: parseTitle(input.title),
    firstPublicationDate: parsePublicationDate(input.firstPublicationDate, 'First publication date'),
  };
  if (input.adaptationOf === undefined || input.adaptationOf === null || input.adaptationOf === '') {
    return insertWork(workData, env, creatorId);
  }
  const source = await getWorkById(parseWorkId(input.adaptationOf), env);
  if (!source) {
    throw new CatalogNotFoundError('The source Work for this Adaptation was not found');
  }
  return insertWork(workData, env, creatorId, source.id);
}

function parsePosition(
  value: unknown,
  field: string,
  progressUnit: ProgressUnit
): number | null {
  return parseWholeNumber(
    value,
    POSITION_MINIMUM[progressUnit],
    progressUnit === 'page'
      ? `${field} must be a whole page number of at least 1`
      : `${field} must be a whole number of seconds`
  );
}

function parseContentInputs(input: {
  workId?: unknown;
  abridged?: unknown;
  contents?: unknown;
}): unknown[] {
  if (input.contents === undefined || input.contents === null) {
    return [{ workId: input.workId, abridged: input.abridged }];
  }
  if (input.workId !== undefined && input.workId !== null) {
    throw new CatalogValidationError('Give either a Work or Edition Contents, not both');
  }
  if (!Array.isArray(input.contents) || input.contents.length === 0) {
    throw new CatalogValidationError('Edition Contents must list at least one Work');
  }
  return input.contents;
}

/** Parses an optional Abridged flag; unknown means not abridged. */
function parseAbridged(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== 'boolean') {
    throw new CatalogValidationError('Abridged must be true or false');
  }
  return value;
}

function knownPositions(content: EditionContentInput): number[] {
  return [content.startPosition, content.endPosition].filter(
    (position): position is number => position !== null
  );
}

/**
 * Validates Edition Contents in their configured order against the Edition's
 * Progress Unit and Edition Length. Positions run forward through the Edition:
 * a Work may share a boundary position with the Work ahead of it, but none of
 * its known positions may come before the furthest known position of any Work
 * listed ahead of it, whether in `ahead` or earlier in `contents`.
 */
function parseContentRanges(
  contents: unknown[],
  progressUnit: ProgressUnit,
  editionLength: number | null,
  ahead: EditionContentInput[] = []
): EditionContentInput[] {
  const parsed: EditionContentInput[] = [];
  // Math.max() of nothing is -Infinity, so no known position ahead means no floor.
  let floor = Math.max(...ahead.flatMap(knownPositions));
  for (const value of contents) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new CatalogValidationError('Each Edition Content needs a Work');
    }
    const content = value as Record<string, unknown>;
    const workId = parseWorkId(content.workId);
    const range: EditionContentInput = {
      workId,
      startPosition: parsePosition(content.startPosition, 'Start position', progressUnit),
      endPosition: parsePosition(content.endPosition, 'End position', progressUnit),
      abridged: parseAbridged(content.abridged),
    };
    const known = knownPositions(range);
    if (editionLength !== null && known.some((position) => position > editionLength)) {
      throw new CatalogValidationError('Positions cannot exceed the Edition Length');
    }
    if (
      range.startPosition !== null &&
      range.endPosition !== null &&
      range.endPosition < range.startPosition
    ) {
      throw new CatalogValidationError('End position cannot come before start position');
    }
    if (known.some((position) => position < floor)) {
      throw new CatalogValidationError(
        "Edition Contents must be in position order: a Work's positions cannot come before those of a Work listed ahead of it"
      );
    }
    floor = Math.max(floor, ...known);
    parsed.push(range);
  }
  return parsed;
}

async function requireWorkId(id: string, env: Env) {
  const work = await getWorkById(id, env);
  if (!work) throw new CatalogNotFoundError('Work not found');
  return work.id;
}

export async function createEdition(
  input: {
    workId?: unknown;
    abridged?: unknown;
    contents?: unknown;
    displayedTitle?: unknown;
    language?: unknown;
    publisher?: unknown;
    publicationDate?: unknown;
    format?: unknown;
    progressUnit?: unknown;
    coverUrl?: unknown;
    editionLength?: unknown;
  },
  env: Env,
  creatorId: string | null = null
): Promise<{ edition: Edition; contents: EditionContent[] }> {
  const rawContents = parseContentInputs(input);
  const format = parseFormat(input.format);
  const progressUnit = parseProgressUnit(input.progressUnit);
  if (FORMAT_PROGRESS_UNIT[format] !== progressUnit) {
    throw new CatalogValidationError(
      `${FORMAT_LABELS[format]} Editions use the ${PROGRESS_UNIT_LABELS[FORMAT_PROGRESS_UNIT[format]]} Progress Unit`
    );
  }
  const editionLength = parseEditionLength(input.editionLength);
  const contents = parseContentRanges(rawContents, progressUnit, editionLength);
  // A retired ID and its canonical ID refer to the same Work, including in an omnibus.
  const ids = await resolveWorkIds(contents.map(content => content.workId), env);
  if (new Set(ids).size !== ids.length) {
    throw new CatalogValidationError('A Work can appear only once in an Edition');
  }
  if ((await getWorksByIds(ids, env)).length !== ids.length) {
    if ((await resolveWorkIds(ids, env)).some((id, i) => id !== ids[i])) {
      throw new CatalogConflictError('A Work was merged. Reload the Edition Contents and try again.');
    }
    throw new CatalogNotFoundError('Work not found');
  }

  const saved = await insertEditionWithContents(
    {
      displayedTitle: parseOptionalText(input.displayedTitle, 'Displayed title'),
      language: parseOptionalText(input.language, 'Language'),
      publisher: parseOptionalText(input.publisher, 'Publisher'),
      publicationDate: parsePublicationDate(input.publicationDate, 'Publication date'),
      format,
      progressUnit,
      coverUrl: parseCoverUrl(input.coverUrl),
      editionLength,
    },
    contents.map((content, index) => ({ ...content, workId: ids[index] })),
    env,
    creatorId
  );
  if (!saved) throw new CatalogConflictError('Two Works were merged. Remove the duplicate Edition Content and try again.');
  return saved;
}

export function normalizeSubjectName(name: string): string {
  return foldSearchText(name.trim().replace(/\s+/g, ' '));
}

function parseSubjectName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new CatalogValidationError('Subject name is required');
  }
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name) {
    throw new CatalogValidationError('Subject name is required');
  }
  return name;
}

function parseNamespace(value: unknown): IdentifierNamespace {
  if (value === undefined || value === null || value === '') {
    throw new CatalogValidationError('Identifier namespace is required');
  }
  if (typeof value !== 'string' || !IDENTIFIER_NAMESPACES.includes(value as IdentifierNamespace)) {
    throw new CatalogValidationError(
      'Identifier namespace must be isbn_10, isbn_13, asin, oclc, or open_library'
    );
  }
  return value as IdentifierNamespace;
}

export function normalizeIdentifierValue(
  namespace: IdentifierNamespace,
  value: string
): string {
  const trimmed = value.trim();
  switch (namespace) {
    case 'isbn_10':
    case 'isbn_13':
    case 'asin':
      return trimmed.replace(/[-\s]/g, '').toUpperCase();
    case 'oclc':
      return trimmed.replace(/\s+/g, '').replace(/^oc[mn]/i, '');
    case 'open_library':
      return trimmed.replace(/^\/?(books|works)\//i, '').toUpperCase();
  }
}

export function parseIdentifierValue(
  namespace: IdentifierNamespace,
  value: unknown
): { value: string; valueNormalized: string } {
  if (typeof value !== 'string') {
    throw new CatalogValidationError('Identifier value is required');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new CatalogValidationError('Identifier value is required');
  }
  const valueNormalized = normalizeIdentifierValue(namespace, trimmed);
  if (!valueNormalized) {
    throw new CatalogValidationError('Identifier value is required');
  }
  return { value: trimmed, valueNormalized };
}

async function assignEditionIdentifier(
  editionId: string,
  input: { namespace?: unknown; value?: unknown; provenance?: unknown },
  env: Env
): Promise<void> {
  const edition = await getEditionById(editionId, env);
  if (!edition) {
    throw new CatalogNotFoundError('Edition not found');
  }

  const namespace = parseNamespace(input.namespace);
  const { value, valueNormalized } = parseIdentifierValue(namespace, input.value);
  try {
    await insertEditionIdentifier(
      {
        editionId: edition.id,
        namespace,
        value,
        valueNormalized,
        provenance: parseOptionalText(input.provenance, 'Provenance'),
      },
      env
    );
  } catch (error) {
    if (error instanceof IdentifierConflictError) {
      throw new CatalogConflictError(error.message);
    }
    throw error;
  }
}

export async function lookupEditionByIdentifier(
  namespace: unknown,
  value: unknown,
  env: Env
): Promise<EditionResource> {
  const parsedNamespace = parseNamespace(namespace);
  const { valueNormalized } = parseIdentifierValue(parsedNamespace, value);
  const identifier = await findIdentifier(parsedNamespace, valueNormalized, env);
  if (!identifier) {
    throw new CatalogNotFoundError('Edition not found');
  }
  const edition = await getEditionById(identifier.editionId, env);
  if (!edition) {
    throw new CatalogNotFoundError('Edition not found');
  }
  return loadEditionResource(edition, env);
}

async function worksForIdentifiers(
  identifiers: EditionIdentifier[],
  env: Env
): Promise<WorkResource[]> {
  const editionIds = [...new Set(identifiers.map((identifier) => identifier.editionId))];
  const workIds: string[] = [];
  for (const editionId of editionIds) {
    const contents = await getEditionContents(editionId, env);
    for (const content of contents) {
      if (!workIds.includes(content.workId)) {
        workIds.push(content.workId);
      }
    }
  }
  // One batched lookup, not a query per Work: D1 caps queries per invocation.
  const found = new Map((await getWorksByIds(workIds, env)).map((work) => [work.id, work]));
  const works = workIds.flatMap((id) => found.get(id) ?? []);
  return loadWorkResources(works, env);
}

export interface OpenLibraryResults {
  suggestions: CatalogSuggestion[];
  providerError: boolean;
}

export interface CatalogSearchResult extends OpenLibraryResults {
  works: WorkResource[];
}

export async function searchLocalCatalog(query: string, env: Env): Promise<WorkResource[]> {
  const needle = query.trim();
  if (needle) {
    const candidates = [
      ...new Set(
        IDENTIFIER_NAMESPACES.map((namespace) =>
          normalizeIdentifierValue(namespace, needle)
        ).filter(Boolean)
      ),
    ];
    const matches = await findIdentifiersByNormalizedValue(candidates, env);
    // The first candidate with a match wins, whichever namespace sorts first.
    for (const candidate of candidates) {
      const identifiers = matches.filter((identifier) => identifier.valueNormalized === candidate);
      if (identifiers.length > 0) {
        return worksForIdentifiers(identifiers, env);
      }
    }
  }

  return loadWorkResources(await searchWorks(query, env), env);
}

export async function searchCatalog(query: string, env: Env): Promise<CatalogSearchResult> {
  // Open Library can take seconds, so ask it while the local search runs.
  const [works, provider] = await Promise.all([
    searchLocalCatalog(query, env),
    searchNewSuggestions(query, env),
  ]);
  return { works, ...provider };
}

/** Open Library suggestions whose Work is not already stored in PageTurn. */
export async function searchNewSuggestions(
  query: string,
  env: Env
): Promise<OpenLibraryResults> {
  try {
    const suggestions = await searchOpenLibrary(query, env);
    if (suggestions.length === 0) {
      return { suggestions, providerError: false };
    }
    const keyOf = (suggestion: CatalogSuggestion) =>
      normalizeIdentifierValue('open_library', suggestion.workKey);
    const stored = await findIdentifiersByNormalizedValue(suggestions.map(keyOf), env);
    const seen = new Set(
      stored
        .filter((identifier) => identifier.namespace === 'open_library')
        .map((identifier) => identifier.valueNormalized)
    );
    return {
      suggestions: suggestions.filter((suggestion) => !seen.has(keyOf(suggestion))),
      providerError: false,
    };
  } catch (error) {
    if (error instanceof CatalogProviderError) {
      return { suggestions: [], providerError: true };
    }
    throw error;
  }
}

export function parseContributorName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new CatalogValidationError('Contributor name is required');
  }
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name) {
    throw new CatalogValidationError('Contributor name is required');
  }
  return name;
}

function parseRole(value: unknown): ContributionRole {
  if (value === undefined || value === null || value === '') {
    throw new CatalogValidationError('Contribution role is required');
  }
  if (typeof value !== 'string' || !CONTRIBUTION_ROLES.includes(value as ContributionRole)) {
    throw new CatalogValidationError(
      'Contribution role must be author, editor, translator, illustrator, or narrator'
    );
  }
  return value as ContributionRole;
}

function parseSuggestion(value: unknown): CatalogSuggestion {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CatalogValidationError('A catalog suggestion is required');
  }
  const payload = value as Record<string, unknown>;
  if (payload.provider !== 'open_library') {
    throw new CatalogValidationError('Unsupported catalog provider');
  }
  const workKey = asRequiredText(payload.workKey, 'Work key');
  const title = asRequiredText(payload.title, 'Title');
  return {
    provider: 'open_library',
    workKey,
    editionKey: parseOptionalText(payload.editionKey, 'Edition key'),
    title,
    authors: Array.isArray(payload.authors)
      ? payload.authors.flatMap((author) =>
          typeof author === 'string' && author.trim() ? [author.trim()] : []
        )
      : [],
    firstPublishYear:
      typeof payload.firstPublishYear === 'number' && Number.isInteger(payload.firstPublishYear)
        ? payload.firstPublishYear
        : null,
    coverUrl: parseOptionalText(payload.coverUrl, 'Cover URL'),
  };
}

function asRequiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CatalogValidationError(`${field} is required`);
  }
  return value.trim();
}

type IdentifierInput = { namespace: IdentifierNamespace; value: string };

/** Both forms of an ISBN, so a search for either finds the Edition. */
function isbnIdentifiers(value: string): IdentifierInput[] {
  const isbn = parseIsbn(value);
  return [
    ...(isbn ? [{ namespace: 'isbn_13' as const, value: isbn.isbn13 }] : []),
    ...(isbn?.isbn10 ? [{ namespace: 'isbn_10' as const, value: isbn.isbn10 }] : []),
  ];
}

/** Finds a stored identifier that matches one of `identifiers`. */
async function findStoredIdentifier(identifiers: IdentifierInput[], env: Env) {
  const key = (namespace: string, value: string) => `${namespace} ${value}`;
  const wanted = new Map(identifiers.map(({ namespace, value }) => {
    const normalized = normalizeIdentifierValue(namespace, value);
    return [key(namespace, normalized), normalized];
  }));
  const stored = await findIdentifiersByNormalizedValue([...wanted.values()], env);
  return stored.find((identifier) => wanted.has(key(identifier.namespace, identifier.valueNormalized)));
}

export async function acceptCatalogSuggestion(
  input: unknown,
  env: Env
): Promise<{ work: WorkResource; edition: EditionResource }> {
  const suggestion = parseSuggestion(
    input !== null && typeof input === 'object' && !Array.isArray(input) && 'suggestion' in input
      ? (input as { suggestion: unknown }).suggestion
      : input
  );

  const { workKey, editionKey } = suggestion;
  const searched = editionKey?.startsWith('/isbn/') ? isbnIdentifiers(editionKey.slice('/isbn/'.length)) : [];
  const known: IdentifierInput[] = [{ namespace: 'open_library', value: workKey }, ...searched];
  const identifiers: IdentifierInput[] = [];
  let existing = await findStoredIdentifier(known, env);
  if (!existing && editionKey) {
    try {
      const edition = await findOpenLibraryEdition(editionKey, workKey, env);
      if (edition) {
        const listed = edition.isbns.map(isbnIdentifiers);
        identifiers.push(
          ...(searched.length ? searched : listed.find((forms) => forms.length) ?? []),
          { namespace: 'open_library', value: edition.key }
        );
        known.push(...listed.flat(), ...identifiers);
      }
    } catch (error) {
      if (!(error instanceof CatalogProviderError)) {
        throw error;
      }
      // The Work is still worth storing. An edition key can find the ISBN later.
      console.warn(`Accepting an Open Library suggestion without its ISBN: ${editionKey}`);
      if (editionKey.startsWith('/books/')) {
        identifiers.push({ namespace: 'open_library', value: editionKey });
        known.push(...identifiers);
      }
    }
    // Look again: the request can take seconds, and the edition may be stored
    // under an ISBN the search didn't give.
    existing = await findStoredIdentifier(known, env);
  }
  if (existing) {
    const edition = await getEditionById(existing.editionId, env);
    if (!edition) {
      throw new CatalogNotFoundError('Edition not found');
    }
    const resource = await loadEditionResource(edition, env);
    const workId = resource.contents[0]?.workId;
    const work = workId ? await getWorkById(workId, env) : undefined;
    if (!work) {
      throw new CatalogNotFoundError('Work not found');
    }
    return { work: await loadWorkResource(work, env), edition: resource };
  }

  const work = await createWork(
    {
      title: suggestion.title,
      // Open Library gives only the year a Work was first published.
      firstPublicationDate: yearOnlyDate(suggestion.firstPublishYear),
    },
    env
  );
  for (const author of suggestion.authors) {
    // Trusted imports use the same atomic alias lookup as manual credits.
    const { retired } = await commitRecordChange({
      kind: 'creditWork', targetId: work.id, input: { name: parseContributorName(author), role: 'author' },
    }, { admin: true }, env);
    if (retired) throw new CatalogConflictError('This Work was merged. Reload the catalog.');
  }

  const { edition } = await createEdition(
    {
      workId: work.id,
      displayedTitle: suggestion.title,
      format: 'print',
      progressUnit: 'page',
      coverUrl: suggestion.coverUrl,
    },
    env
  );

  await assignEditionIdentifier(edition.id, {
    namespace: 'open_library',
    value: suggestion.workKey,
    provenance: 'open_library',
  }, env);

  for (const identifier of identifiers) {
    await assignEditionIdentifier(edition.id, { ...identifier, provenance: 'open_library' }, env);
  }

  const [workResource, editionResource] = await Promise.all([
    loadWorkResource(work, env),
    loadEditionResource(edition, env),
  ]);
  return { work: workResource, edition: editionResource };
}

function workCorrection(input: Record<string, unknown>) {
  if (Object.keys(input).some(key => !['title', 'firstPublicationDate'].includes(key))) {
    throw new CatalogValidationError('Invalid Work correction');
  }
  const fields: Partial<Pick<Work, 'title' | 'firstPublicationDate'>> = {};
  if ('title' in input) fields.title = parseTitle(input.title);
  if ('firstPublicationDate' in input) fields.firstPublicationDate = parsePublicationDate(input.firstPublicationDate, 'First publication date');
  if (!Object.keys(fields).length) throw new CatalogValidationError('No Work fields to correct');
  return fields;
}

function editionCorrection(input: Record<string, unknown>) {
  if (Object.keys(input).some(key => !['displayedTitle', 'language', 'publisher', 'publicationDate', 'coverUrl', 'editionLength'].includes(key))) {
    throw new CatalogValidationError('Invalid Edition correction');
  }
  const fields: Partial<Omit<Edition, 'id' | 'format' | 'progressUnit'>> = {};
  if ('displayedTitle' in input) fields.displayedTitle = parseOptionalText(input.displayedTitle, 'Displayed title');
  if ('language' in input) fields.language = parseOptionalText(input.language, 'Language');
  if ('publisher' in input) fields.publisher = parseOptionalText(input.publisher, 'Publisher');
  if ('publicationDate' in input) fields.publicationDate = parsePublicationDate(input.publicationDate, 'Publication date');
  if ('coverUrl' in input) fields.coverUrl = parseCoverUrl(input.coverUrl);
  if ('editionLength' in input) fields.editionLength = parseEditionLength(input.editionLength);
  if (!Object.keys(fields).length) throw new CatalogValidationError('No Edition fields to correct');
  return fields;
}

/** Keep only catalog fields. The same domain parsers run again at acceptance. */
export async function proposalInput(kind: RecordChange['kind'], targetId: string, input: Record<string, unknown>, env: Env): Promise<Record<string, unknown>> {
  switch (kind) {
    case 'editWork': return workCorrection(input);
    case 'editEdition': {
      const fields = editionCorrection(input);
      const length = fields.editionLength;
      if (length != null && (await getEditionContents(targetId, env)).some(content =>
        knownPositions(content).some(position => position > length))) {
        throw new CatalogValidationError('Positions cannot exceed the Edition Length');
      }
      return fields;
    }
    case 'creditWork':
    case 'creditEdition': return { name: parseContributorName(input.name), role: parseRole(input.role) };
    case 'classifyWork': return { name: parseSubjectName(input.name), provenance: parseOptionalText(input.provenance, 'Provenance') };
    case 'assignEditionIdentifier': {
      const namespace = parseNamespace(input.namespace);
      return { namespace, ...parseIdentifierValue(namespace, input.value), provenance: parseOptionalText(input.provenance, 'Provenance') };
    }
    case 'linkAdaptationSource':
    case 'unlinkAdaptationSource': {
      const sourceWorkId = await requireWorkId(parseWorkId(input.sourceWorkId), env);
      if (sourceWorkId === targetId) throw new CatalogValidationError('A Work cannot be an Adaptation of itself');
      return { sourceWorkId };
    }
    case 'addWorkToEdition': {
      const edition = await getEditionById(targetId, env);
      if (!edition) throw new CatalogNotFoundError('Edition not found');
      const [content] = parseContentRanges([input], edition.progressUnit, edition.editionLength, await getEditionContents(targetId, env));
      return { ...content, workId: await requireWorkId(content.workId, env) };
    }
    case 'classifyEditionContentAbridged': {
      const workId = await resolveWorkId(parseWorkId(input.workId), env);
      if (typeof input.abridged !== 'boolean') throw new CatalogValidationError('Abridged must be true or false');
      if (!(await getEditionContents(targetId, env)).some(row => row.workId === workId)) throw new CatalogNotFoundError('That Work is not in this Edition');
      return { workId, abridged: input.abridged };
    }
    case 'removeWorkContribution':
    case 'removeEditionContribution': {
      const credit = await getContributionById(String(input.contributionId), env);
      if (!credit || (kind === 'removeWorkContribution' ? credit.workId : credit.editionId) !== targetId) {
        throw new CatalogNotFoundError('Contribution not found');
      }
      const contributor = await getContributorById(credit.contributorId, env);
      return { contributionId: credit.id, role: credit.role, contributorId: credit.contributorId, contributorName: contributor?.name };
    }
  }
}
