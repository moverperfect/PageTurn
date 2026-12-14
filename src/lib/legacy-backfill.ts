/**
 * The legacy backfill turns combined legacy `books` rows into the normalized
 * domain model. This first stage (#267) builds the shared catalog: Works,
 * Editions, Edition Contents, author Contributions, Subjects and Edition
 * Identifiers. An administrator runs it in batches. Each legacy row gets one
 * link record, written atomically with everything the row produced; a linked
 * row is not processed again, so a run can stop and resume. Rows in review
 * can be returned to the queue. Legacy rows themselves are never changed.
 */
import {
  FORMAT_PROGRESS_UNIT,
  normalizeIdentifierValue,
  normalizeSubjectName,
  yearOnlyDate,
} from './catalog';
import {
  commitLegacyCatalogRow,
  deleteBackfillReviewLinks,
  findIdentifier,
  findLegacyEdition,
  foldSearchText,
  getCreditsForWorks,
  getEditionById,
  getEditionContents,
  getLegacyCatalogCounts,
  getLegacyLinksNeedingAttention,
  getBackfillWarningCounts,
  getUnlinkedLegacyBooks,
  getUnlinkedLegacyFormats,
  getWorksByIds,
  getWorksWithAuthorsByTitle,
  canonicalAuthorKeys,
  type LegacyCatalogCounts,
  type LegacyRowCommit,
} from './db';
import {
  legacyCatalogLinks,
  legacyLibraryLinks,
  type Book,
  type EditionFormat,
  type IdentifierNamespace,
  type LegacyCatalogLink,
  type LegacyLinkStatus,
  type LegacyMatch,
  type Work,
} from './schema';
import { getTableName } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

/** The catalog facts of one legacy row, kept verbatim as provenance. */
export interface LegacyCatalogFacts {
  title: string;
  author: string;
  isbn: string;
  publisher: string;
  publishedYear: number;
  format: string;
  pageCount: number;
  genre: string;
  /** The legacy author-sex value, kept for Contributor Gender (#280); never inferred. */
  authorSex: string;
}

export const LEGACY_WARNING_LABELS = {
  no_owner: 'no owning Reader: catalog facts only, assigned to no one',
  no_author: 'no author text',
  author_has_comma: 'an author name contains a comma and was kept whole',
  unusable_isbn: 'the identifier is not a valid ISBN-10 or ISBN-13, so it was not recorded',
  unusable_year: 'the publication year is outside 1–9999, so it was not recorded',
  audiobook_page_count: 'the legacy page count of an audiobook was not used as its Edition Length',
  identifier_title_mismatch:
    'the identified Edition’s Work has a different title, so the row’s authors and Subject were not added to it',
  identifier_author_mismatch: 'the identified Edition’s Work has different authors',
  identifier_format_mismatch:
    'the identifier belongs to an Edition in another format, so the row has its own Edition in its format',
  same_title_other_authors: 'another Work has this title with different authors',
} as const;
export type LegacyWarning = keyof typeof LEGACY_WARNING_LABELS;

export const LEGACY_REVIEW_LABELS = {
  missing_title: 'no title',
  unknown_format: 'the format text is not recognised',
  ambiguous_work_match: 'several Works have this title and these authors',
  no_author_evidence: 'no author text, and a Work with this title already exists',
  identifier_on_multi_work_edition:
    'the identifier belongs to a multi-Work Edition and no included Work has this title',
  identifier_title_and_format_mismatch:
    'the identifier belongs to an Edition of a different title in another format',
  identifier_conflict: 'the ISBN-10 and ISBN-13 forms of the identifier name different Editions',
  backfill_error: 'writing this row failed; return it to the queue to retry',
} as const;
export type LegacyReviewReason = keyof typeof LEGACY_REVIEW_LABELS;

export interface LegacyRowOutcome {
  bookId: string;
  status: LegacyLinkStatus;
  reviewReason: string | null;
  workId: string | null;
  editionId: string | null;
  matchedBy: LegacyMatch | null;
  workCreated: boolean;
  editionCreated: boolean;
  warnings: string[];
  legacyFacts: LegacyCatalogFacts;
}

export interface CatalogBackfillReport extends LegacyCatalogCounts {
  /** Format text of the remaining rows, so unknown formats show before a run. */
  remainingFormats: { format: string; rows: number; editionFormat: EditionFormat | null }[];
  warningCounts: Record<string, number>;
  /** How many rows are in review or carry warnings, and one page of them. */
  attentionTotal: number;
  attentionOffset: number;
  attention: LegacyRowOutcome[];
}

const FORMAT_ALIASES: Record<string, EditionFormat> = {
  physical: 'print',
  print: 'print',
  paperback: 'print',
  hardback: 'print',
  hardcover: 'print',
  'e-book': 'ebook',
  ebook: 'ebook',
  kindle: 'ebook',
  epub: 'ebook',
  audiobook: 'audiobook',
  'audio book': 'audiobook',
  audio: 'audiobook',
  audible: 'audiobook',
};

/** Maps legacy format text to an Edition format, or null when unknown. */
export function legacyEditionFormat(text: string): EditionFormat | null {
  return FORMAT_ALIASES[text.trim().toLowerCase()] ?? null;
}

/**
 * Splits legacy author text into distinct Contributor names on "&", ";" and
 * the word "and". Commas never split: "Le Guin, Ursula K." is one person.
 */
export function splitLegacyAuthors(text: string): { name: string; nameSearch: string }[] {
  const authors = new Map<string, string>();
  for (const part of text.split(/\s*(?:&|;|\band\b)\s*/i)) {
    const name = part.trim().replace(/\s+/g, ' ');
    const nameSearch = foldSearchText(name);
    if (name && !authors.has(nameSearch)) {
      authors.set(nameSearch, name);
    }
  }
  return [...authors].map(([nameSearch, name]) => ({ name, nameSearch }));
}

function isbn10CheckDigit(nine: string): string {
  const sum = [...nine].reduce((total, digit, index) => total + Number(digit) * (10 - index), 0);
  const check = (11 - (sum % 11)) % 11;
  return check === 10 ? 'X' : String(check);
}

function isbn13CheckDigit(twelve: string): string {
  const sum = [...twelve].reduce(
    (total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3),
    0
  );
  return String((10 - (sum % 10)) % 10);
}

export interface LegacyIsbn {
  namespace: IdentifierNamespace;
  value: string;
  valueNormalized: string;
  /** The same book's identifier in the other ISBN namespace, when one exists. */
  equivalent: { namespace: IdentifierNamespace; valueNormalized: string } | null;
}

/** A legacy ISBN as an Edition Identifier, or null when it is not a valid ISBN. */
export function parseLegacyIsbn(text: string): LegacyIsbn | null {
  const compact = text.replace(/[-\s]/g, '').toUpperCase();
  if (/^0+$/.test(compact)) {
    return null;
  }
  if (/^\d{9}[\dX]$/.test(compact) && isbn10CheckDigit(compact.slice(0, 9)) === compact[9]) {
    const twelve = `978${compact.slice(0, 9)}`;
    return {
      namespace: 'isbn_10',
      value: text.trim(),
      valueNormalized: normalizeIdentifierValue('isbn_10', compact),
      equivalent: { namespace: 'isbn_13', valueNormalized: `${twelve}${isbn13CheckDigit(twelve)}` },
    };
  }
  if (/^97[89]\d{10}$/.test(compact) && isbn13CheckDigit(compact.slice(0, 12)) === compact[12]) {
    const nine = compact.slice(3, 12);
    return {
      namespace: 'isbn_13',
      value: text.trim(),
      valueNormalized: normalizeIdentifierValue('isbn_13', compact),
      equivalent: compact.startsWith('978')
        ? { namespace: 'isbn_10', valueNormalized: `${nine}${isbn10CheckDigit(nine)}` }
        : null,
    };
  }
  return null;
}

function legacyFacts(book: Book): LegacyCatalogFacts {
  return {
    title: book.title,
    author: book.author,
    isbn: book.isbn,
    publisher: book.publisher,
    publishedYear: book.publishedYear,
    format: book.format,
    pageCount: book.pageCount,
    genre: book.genre,
    authorSex: book.authorSex,
  };
}

function sameKeys(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((key) => right.has(key));
}

function toOutcome(link: LegacyCatalogLink): LegacyRowOutcome {
  return {
    bookId: link.bookId,
    status: link.status,
    reviewReason: link.reviewReason,
    workId: link.workId,
    editionId: link.editionId,
    matchedBy: link.matchedBy,
    workCreated: link.workCreated,
    editionCreated: link.editionCreated,
    warnings: JSON.parse(link.warnings) as string[],
    legacyFacts: JSON.parse(link.legacyFacts) as LegacyCatalogFacts,
  };
}

function emptyLink(book: Book): LegacyCatalogLink {
  return {
    bookId: book.id,
    status: 'review',
    workId: null,
    editionId: null,
    matchedBy: null,
    workCreated: false,
    editionCreated: false,
    reviewReason: null,
    warnings: '[]',
    legacyFacts: JSON.stringify(legacyFacts(book)),
    processedAt: new Date(),
  };
}

async function sendToReview(
  book: Book,
  reason: LegacyReviewReason,
  warnings: LegacyWarning[],
  env: Env
): Promise<LegacyCatalogLink> {
  const link = { ...emptyLink(book), reviewReason: reason, warnings: JSON.stringify(warnings) };
  await commitLegacyCatalogRow(
    { newWork: null, authors: [], subject: null, newEdition: null, addIdentifier: null, link },
    env
  );
  return link;
}

/**
 * The Edition a legacy identifier already names, in either ISBN form, and
 * whether the row's own form is the one recorded there. 'conflict' when the
 * two forms name different Editions.
 */
async function findIdentifiedEdition(
  isbn: LegacyIsbn,
  env: Env
): Promise<{ editionId: string; ownFormRecorded: boolean } | 'conflict' | null> {
  const [own, other] = await Promise.all([
    findIdentifier(isbn.namespace, isbn.valueNormalized, env),
    isbn.equivalent
      ? findIdentifier(isbn.equivalent.namespace, isbn.equivalent.valueNormalized, env)
      : undefined,
  ]);
  if (own && other && own.editionId !== other.editionId) {
    return 'conflict';
  }
  const found = own ?? other;
  return found ? { editionId: found.editionId, ownFormRecorded: Boolean(own) } : null;
}

/** Works an Edition contains, in Edition Content order. */
async function worksInEdition(editionId: string, env: Env): Promise<Work[]> {
  const contents = await getEditionContents(editionId, env);
  const found = new Map(
    (await getWorksByIds(contents.map((content) => content.workId), env)).map((work) => [
      work.id,
      work,
    ])
  );
  return contents.flatMap((content) => found.get(content.workId) ?? []);
}

/**
 * Decides what one legacy row becomes and commits it. Identifier evidence
 * wins; otherwise the folded title and the full, non-empty set of authors
 * must point to at most one Work. Anything uncertain goes to review. A row
 * matched by identifier changes a shared Work only when its title agrees.
 */
async function backfillRow(book: Book, env: Env): Promise<LegacyCatalogLink> {
  const warnings: LegacyWarning[] = [];
  if (!book.userId) {
    warnings.push('no_owner');
  }
  const title = book.title.trim().replace(/\s+/g, ' ');
  if (!title) {
    return sendToReview(book, 'missing_title', warnings, env);
  }
  const format = legacyEditionFormat(book.format);
  if (!format) {
    return sendToReview(book, 'unknown_format', warnings, env);
  }
  const authors = splitLegacyAuthors(book.author);
  const { authorKeys, revision } = await canonicalAuthorKeys(authors.map((author) => author.nameSearch), env);
  if (authors.length === 0) {
    warnings.push('no_author');
  }
  if (authors.some((author) => author.name.includes(','))) {
    warnings.push('author_has_comma');
  }
  const isbn = parseLegacyIsbn(book.isbn);
  if (book.isbn.trim() && !isbn) {
    warnings.push('unusable_isbn');
  }
  const publicationDate = yearOnlyDate(book.publishedYear);
  if (book.publishedYear !== 0 && !publicationDate) {
    warnings.push('unusable_year');
  }
  if (format === 'audiobook' && book.pageCount > 0) {
    warnings.push('audiobook_page_count');
  }
  const editionFacts = {
    displayedTitle: title,
    format,
    publisher: book.publisher.trim() || null,
    publicationDate,
    editionLength: format !== 'audiobook' && book.pageCount > 0 ? book.pageCount : null,
  };
  const genre = book.genre.trim().replace(/\s+/g, ' ');
  const subject = genre ? { name: genre, nameNormalized: normalizeSubjectName(genre) } : null;
  const titleSearch = foldSearchText(title);

  let work: Work | null = null;
  let editionId: string | null = null;
  let matchedBy: LegacyMatch = 'new';
  let authorsToCredit = authors;
  let subjectToAdd = subject;
  // The new Edition records the identifier unless another Edition already has it.
  let identifierForNewEdition = isbn;

  let identifierForMatchedEdition: LegacyRowCommit['addIdentifier'] = null;
  const identifiedMatch = isbn ? await findIdentifiedEdition(isbn, env) : null;
  if (identifiedMatch === 'conflict') {
    return sendToReview(book, 'identifier_conflict', warnings, env);
  }
  const identified = identifiedMatch ? await getEditionById(identifiedMatch.editionId, env) : undefined;
  if (identified && identifiedMatch) {
    const included = await worksInEdition(identified.id, env);
    const sameTitle = included.filter((candidate) => candidate.titleSearch === titleSearch);
    work = included.length === 1 ? included[0] : sameTitle.length === 1 ? sameTitle[0] : null;
    if (!work) {
      return sendToReview(book, 'identifier_on_multi_work_edition', warnings, env);
    }
    matchedBy = 'identifier';
    identifierForNewEdition = null;
    const titleAgrees =
      work.titleSearch === titleSearch ||
      (identified.displayedTitle !== null && foldSearchText(identified.displayedTitle) === titleSearch);
    if (!titleAgrees && identified.format !== format) {
      return sendToReview(book, 'identifier_title_and_format_mismatch', warnings, env);
    }
    const credits = (await getCreditsForWorks([work.id], env)).get(work.id) ?? [];
    const workAuthors = credits
      .filter((credit) => credit.role === 'author')
      .map((credit) => foldSearchText(credit.contributor.name));
    if (!titleAgrees) {
      // Likely a mistyped identifier: link the row, but leave the shared Work as it is.
      warnings.push('identifier_title_mismatch');
      authorsToCredit = [];
      subjectToAdd = null;
    } else if (credits.length > 0) {
      // A credited Work keeps its own credits in every role; a disagreement is reported.
      authorsToCredit = [];
    }
    if (authors.length > 0 && credits.length > 0 && !sameKeys(workAuthors, authorKeys)) {
      warnings.push('identifier_author_mismatch');
    }
    if (identified.format === format) {
      editionId = identified.id;
      if (!identifiedMatch.ownFormRecorded) {
        // Matched through the other ISBN form: record this form on the Edition too.
        const { equivalent: _equivalent, ...identifier } = isbn!;
        identifierForMatchedEdition = {
          ...identifier,
          id: uuidv4(),
          editionId: identified.id,
          provenance: 'legacy',
        };
      }
    } else {
      warnings.push('identifier_format_mismatch');
    }
  } else {
    const sameTitle = await getWorksWithAuthorsByTitle(titleSearch, env);
    if (authors.length === 0 && sameTitle.length > 0) {
      return sendToReview(book, 'no_author_evidence', warnings, env);
    }
    const matches = sameTitle.filter((candidate) => sameKeys(candidate.authorKeys, authorKeys));
    if (matches.length > 1) {
      return sendToReview(book, 'ambiguous_work_match', warnings, env);
    }
    if (matches.length === 1) {
      work = matches[0].work;
      matchedBy = 'title_and_authors';
      authorsToCredit = [];
    } else if (sameTitle.length > 0) {
      warnings.push('same_title_other_authors');
    }
  }

  const newWork: Work | null = work
    ? null
    : { id: uuidv4(), title, titleSearch, firstPublicationDate: null };
  const workId = (work ?? newWork)!.id;

  // Rows describing the same identifier-less publication share its Edition,
  // including rows whose identifier belongs to an Edition in another format.
  if (!editionId && work && !identifierForNewEdition) {
    editionId = (await findLegacyEdition(work.id, editionFacts, env))?.id ?? null;
  }
  let newEdition: LegacyRowCommit['newEdition'] = null;
  if (!editionId) {
    const edition = {
      id: uuidv4(),
      ...editionFacts,
      language: null,
      progressUnit: FORMAT_PROGRESS_UNIT[format],
      coverUrl: null,
    };
    newEdition = {
      edition,
      content: {
        id: uuidv4(),
        editionId: edition.id,
        workId,
        sortOrder: 0,
        startPosition: null,
        endPosition: null,
        // Legacy rows record no abridgement.
        abridged: false,
      },
      identifier: identifierForNewEdition
        ? (({ equivalent: _equivalent, ...identifier }) => ({
            ...identifier,
            id: uuidv4(),
            editionId: edition.id,
            provenance: 'legacy',
          }))(identifierForNewEdition)
        : null,
    };
    editionId = edition.id;
  }

  const linked: LegacyCatalogLink = {
    ...emptyLink(book),
    status: 'linked',
    workId,
    editionId,
    matchedBy,
    workCreated: newWork !== null,
    editionCreated: newEdition !== null,
    warnings: JSON.stringify(warnings),
  };
  await commitLegacyCatalogRow(
    {
      newWork,
      contributorRevision: revision,
      authors: authorsToCredit,
      subject: subjectToAdd,
      newEdition,
      addIdentifier: identifierForMatchedEdition,
      link: linked,
    },
    env
  );
  return linked;
}

/**
 * Processes legacy rows one at a time for a backfill stage. A row whose write
 * is overtaken (another run finished it first, or what it builds on was
 * deleted meanwhile) is skipped, to be retried by a later run. A row that
 * fails for any other reason is held for review so it cannot block later runs.
 */
export async function processLegacyRows<Row, Outcome>(
  rows: Row[],
  stage: {
    /** The stage's link table, whose `book_id` key settles a row finished elsewhere or deleted. */
    linkTable: typeof legacyCatalogLinks | typeof legacyLibraryLinks;
    bookId(row: Row): string;
    process(row: Row): Promise<Outcome>;
    holdForReview(row: Row): Promise<Outcome>;
  }
): Promise<Outcome[]> {
  const table = getTableName(stage.linkTable);
  const settled = new RegExp(
    `UNIQUE constraint failed: ${table}\\.book_id|NOT NULL constraint failed: ${table}\\.(book_id|edition_id)|FOREIGN KEY constraint failed`
  );
  const isSettledElsewhere = (error: unknown) =>
    settled.test(error instanceof Error ? `${error.message} ${String(error.cause ?? '')}` : String(error));
  const outcomes: Outcome[] = [];
  for (const row of rows) {
    try {
      outcomes.push(await stage.process(row));
    } catch (error) {
      if (isSettledElsewhere(error)) {
        continue;
      }
      console.error(`Error backfilling legacy row ${stage.bookId(row)} into ${table}:`, error);
      try {
        outcomes.push(await stage.holdForReview(row));
      } catch (holdError) {
        if (!isSettledElsewhere(holdError)) {
          throw error;
        }
      }
    }
  }
  return outcomes;
}

/** Processes up to `limit` legacy rows that have no link yet. */
export async function runCatalogBackfill(
  limit: number,
  env: Env
): Promise<LegacyRowOutcome[]> {
  return processLegacyRows(await getUnlinkedLegacyBooks(limit, env), {
    linkTable: legacyCatalogLinks,
    bookId: (book) => book.id,
    process: async (book) => toOutcome(await backfillRow(book, env)),
    holdForReview: async (book) => toOutcome(await sendToReview(book, 'backfill_error', [], env)),
  });
}

/** Reconciliation totals and one page of the rows needing an administrator's attention. */
export async function getCatalogBackfillReport(
  env: Env,
  attentionOffset = 0
): Promise<CatalogBackfillReport> {
  const [counts, formats, attention, warningCounts] = await Promise.all([
    getLegacyCatalogCounts(env),
    getUnlinkedLegacyFormats(env),
    getLegacyLinksNeedingAttention(env, attentionOffset),
    getBackfillWarningCounts(legacyCatalogLinks, env),
  ]);
  return {
    ...counts,
    remainingFormats: formats.map(({ format, rows }) => ({
      format,
      rows,
      editionFormat: legacyEditionFormat(format),
    })),
    warningCounts,
    attentionTotal: attention.total,
    attentionOffset,
    attention: attention.links.map(toOutcome),
  };
}

/** Returns rows in review to the queue, for another run after fixes. */
export async function recheckCatalogBackfillReview(env: Env): Promise<number> {
  return deleteBackfillReviewLinks(legacyCatalogLinks, env);
}
