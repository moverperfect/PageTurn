/**
 * Stage 2 of the legacy backfill (#268): each Reader's private Library
 * history. A legacy `books` row that the catalog stage (#267) linked to an
 * Edition becomes the Reader's Library Entry for that Edition (an existing
 * entry is reused), an Owned Holding Period when it records an acquisition,
 * and one Recommendation of its Work when it was "Recommended to me". Each row
 * is written with its link record in one D1 batch, so it is migrated whole or
 * not at all, and never twice. Rows whose dates cannot make a Holding go to
 * review instead of being guessed. Legacy rows themselves are never changed.
 */
import { parseIsoDate } from './catalog';
import {
  commitLegacyLibraryRow,
  deleteBackfillReviewLinks,
  deleteOrphanedLibraryReviewLinks,
  getBackfillWarningCounts,
  getLegacyLibraryCounts,
  getLegacyLibraryLinksNeedingAttention,
  getLegacyRowsForReaderEdition,
  getReaderLibraryState,
  getUnmigratedLegacyRows,
  insertLegacyLibraryReviewLink,
  type LegacyLibraryAttentionRow,
  type LegacyLibraryCandidate,
  type LegacyLibraryCounts,
} from './db';
import { processLegacyRows } from './legacy-backfill';
import { parseAmount } from './money';
import { legacyLibraryLinks, type Book, type LegacyLibraryStatus } from './schema';
import { v4 as uuidv4 } from 'uuid';

export const LEGACY_LIBRARY_WARNING_LABELS = {
  acquired_time_of_day:
    'the acquisition date carries a time of day, which the spreadsheet import gave rows without a date, so it may be the import date',
  duplicate_holding: 'another of the Reader’s legacy rows has the same Edition, dates and cost; each kept its own Holding',
  entry_has_other_holdings:
    'the Reader’s Library Entry already had a Holding recorded in the new app; both were kept, so check they are not the same copy',
  reader_recommendation_exists:
    'the Reader already had a Recommendation of this Work from the new app; both were kept',
  uneven_cost: 'the cost had more than two decimal places and was rounded to the penny',
  invalid_cost: 'the cost is not a valid amount, so no Acquisition Cost was recorded',
  cost_without_holding: 'the row has a cost but no acquisition date, so no Acquisition Cost was recorded',
} as const;
export type LegacyLibraryWarning = keyof typeof LEGACY_LIBRARY_WARNING_LABELS;

export const LEGACY_LIBRARY_REVIEW_LABELS = {
  unreadable_acquisition_date: 'the acquisition date is not a date',
  unreadable_removal_date: 'the removal date is not a date',
  removed_without_acquisition: 'the row has a removal date but no acquisition date',
  removed_before_acquired: 'the removal date is before the acquisition date',
  entry_deleted_by_reader:
    'the Reader deleted the Library Entry an earlier legacy row of this Edition migrated to, so it was not recreated',
  backfill_error: 'writing this row failed; return it to the queue to retry',
} as const;
export type LegacyLibraryReviewReason = keyof typeof LEGACY_LIBRARY_REVIEW_LABELS;

/** What happened to one legacy row. Private values stay out: an administrator sees reasons only. */
export interface LegacyLibraryOutcome {
  bookId: string;
  status: LegacyLibraryStatus;
  reviewReason: string | null;
  warnings: string[];
}

export interface LibraryBackfillReport extends LegacyLibraryCounts {
  warningCounts: Record<string, number>;
  /** How many rows are in review, flagged, or changed or deleted since migration, and one page of them. */
  attentionTotal: number;
  attentionOffset: number;
  attention: (LegacyLibraryOutcome & { title: string; changed: boolean; deleted: boolean })[];
}

const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?$/;

type LegacyDate = { date: string | null; timeOfDay: boolean } | 'unreadable';

/**
 * A legacy date as an ISO calendar date. A full timestamp counts as its UTC
 * day, as the legacy app showed it. Blank means no date; an impossible date
 * or time is unreadable rather than rolled over.
 */
function legacyDate(value: unknown): LegacyDate {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) {
    return { date: null, timeOfDay: false };
  }
  if (typeof value !== 'string') {
    return 'unreadable';
  }
  // Early Sheets imports stored UK calendar dates verbatim. Validate after reordering.
  const text = value.trim().replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$2-$1');
  const timestamp = TIMESTAMP.exec(text);
  try {
    parseIsoDate(timestamp ? timestamp[1] : text, 'Date');
  } catch {
    return 'unreadable';
  }
  if (!timestamp) {
    return { date: text, timeOfDay: false };
  }
  const iso = new Date(text).toISOString();
  if (!/^\d{4}-/.test(iso)) {
    return 'unreadable'; // an offset carried it out of the years 0000–9999
  }
  return { date: iso.slice(0, 10), timeOfDay: !iso.endsWith('T00:00:00.000Z') };
}

/**
 * A legacy cost as GBP minor units, rounded to the penny as the legacy app
 * displayed it. The legacy forms stored a blank cost as 0, so 0 is no cost.
 */
function legacyCost(value: unknown): { minor: number | null; warning: LegacyLibraryWarning | null } {
  if (value === 0 || (typeof value === 'string' && !value.trim())) {
    return { minor: null, warning: null };
  }
  const amount = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(amount) || amount < 0) {
    return { minor: null, warning: 'invalid_cost' };
  }
  const pounds = amount.toFixed(2);
  try {
    const minor = parseAmount(pounds, 'GBP');
    if (minor === 0) {
      // A positive cost below half a penny is not a price anyone paid.
      return { minor: null, warning: 'invalid_cost' };
    }
    return { minor, warning: Number(pounds) === amount ? null : 'uneven_cost' };
  } catch {
    return { minor: null, warning: 'invalid_cost' };
  }
}

interface LegacyHistory {
  startedOn: string | null;
  endedOn: string | null;
  timeOfDay: boolean;
  cost: ReturnType<typeof legacyCost>;
}

/** The history a legacy row describes, or why its dates can't make a Holding. */
function legacyHistory(book: Book): LegacyHistory | { review: LegacyLibraryReviewReason } {
  const acquired = legacyDate(book.dateAcquired);
  const removed = legacyDate(book.dateRemoved);
  if (acquired === 'unreadable') {
    return { review: 'unreadable_acquisition_date' };
  }
  if (removed === 'unreadable') {
    return { review: 'unreadable_removal_date' };
  }
  if (removed.date && !acquired.date) {
    return { review: 'removed_without_acquisition' };
  }
  if (removed.date && acquired.date && removed.date < acquired.date) {
    return { review: 'removed_before_acquired' };
  }
  return {
    startedOn: acquired.date,
    endedOn: removed.date,
    timeOfDay: acquired.timeOfDay,
    cost: legacyCost(book.cost),
  };
}

/** A key for a row's holding history: rows sharing one duplicate each other. */
function holdingKey(history: LegacyHistory): string | null {
  return history.startedOn ? JSON.stringify([history.startedOn, history.endedOn, history.cost.minor]) : null;
}

/** The row's title and private legacy facts, kept as provenance and to detect later changes. */
function legacyFacts(book: Book): string {
  return JSON.stringify({
    title: book.title,
    dateAcquired: book.dateAcquired,
    dateRemoved: book.dateRemoved,
    cost: book.cost,
    recommended: book.recommended,
  });
}

async function sendToReview(
  candidate: LegacyLibraryCandidate,
  reason: LegacyLibraryReviewReason,
  env: Env
): Promise<LegacyLibraryOutcome> {
  const { book } = candidate;
  await insertLegacyLibraryReviewLink(
    {
      bookId: book.id,
      userId: candidate.readerId,
      editionId: candidate.editionId,
      workId: candidate.workId,
      reviewReason: reason,
      legacyFacts: legacyFacts(book),
      processedAt: new Date(),
    },
    env
  );
  return { bookId: book.id, status: 'review', reviewReason: reason, warnings: [] };
}

async function migrateRow(candidate: LegacyLibraryCandidate, env: Env): Promise<LegacyLibraryOutcome> {
  const { book, readerId, editionId, workId } = candidate;
  const history = legacyHistory(book);
  if ('review' in history) {
    return sendToReview(candidate, history.review, env);
  }
  const state = await getReaderLibraryState(readerId, editionId, workId, env);
  if (state.entryDeletedByReader) {
    return sendToReview(candidate, 'entry_deleted_by_reader', env);
  }
  const warnings: LegacyLibraryWarning[] = [];
  const key = holdingKey(history);
  if (key) {
    if (history.timeOfDay) {
      warnings.push('acquired_time_of_day');
    }
    if (history.cost.warning) {
      warnings.push(history.cost.warning);
    }
    const siblings = await getLegacyRowsForReaderEdition(readerId, editionId, env);
    if (
      siblings.some((sibling) => {
        const other = sibling.id === book.id ? null : legacyHistory(sibling);
        return other !== null && !('review' in other) && holdingKey(other) === key;
      })
    ) {
      warnings.push('duplicate_holding');
    }
    if (state.otherHoldings > 0) {
      warnings.push('entry_has_other_holdings');
    }
  } else if (history.cost.minor !== null || history.cost.warning) {
    warnings.push('cost_without_holding');
  }
  // A Recommendation an earlier legacy row made (even one the Reader has since deleted) stands for this one.
  const recommends = book.recommended && !state.legacyRecommendation;
  if (recommends && state.otherRecommendations > 0) {
    warnings.push('reader_recommendation_exists');
  }
  await commitLegacyLibraryRow(
    {
      candidate,
      newEntryId: uuidv4(),
      holding: history.startedOn
        ? { id: uuidv4(), startedOn: history.startedOn, endedOn: history.endedOn, costMinor: history.cost.minor }
        : null,
      recommended: Boolean(book.recommended),
      newRecommendationId: recommends ? uuidv4() : null,
      warnings,
      legacyFacts: legacyFacts(book),
      processedAt: new Date(),
    },
    env
  );
  return { bookId: book.id, status: 'migrated', reviewReason: null, warnings };
}

/** Migrates up to `limit` legacy rows that are ready and not yet migrated. */
export async function runLibraryBackfill(limit: number, env: Env): Promise<LegacyLibraryOutcome[]> {
  await deleteOrphanedLibraryReviewLinks(env);
  return processLegacyRows(await getUnmigratedLegacyRows(limit, env), {
    linkTable: legacyLibraryLinks,
    bookId: (candidate) => candidate.book.id,
    process: (candidate) => migrateRow(candidate, env),
    holdForReview: (candidate) => sendToReview(candidate, 'backfill_error', env),
  });
}

function toAttention({ link, title, changed, deleted }: LegacyLibraryAttentionRow): LibraryBackfillReport['attention'][number] {
  return {
    bookId: link.bookId,
    status: link.status,
    reviewReason: link.reviewReason,
    warnings: JSON.parse(link.warnings) as string[],
    title,
    changed,
    deleted,
  };
}

/** Reconciliation totals and one page of the rows needing an administrator's attention. */
export async function getLibraryBackfillReport(env: Env, attentionOffset = 0): Promise<LibraryBackfillReport> {
  const [counts, warningCounts, attention] = await Promise.all([
    getLegacyLibraryCounts(env),
    getBackfillWarningCounts(legacyLibraryLinks, env),
    getLegacyLibraryLinksNeedingAttention(env, attentionOffset),
  ]);
  return {
    ...counts,
    warningCounts,
    attentionTotal: attention.total,
    attentionOffset,
    attention: attention.rows.map(toAttention),
  };
}

/** Returns rows in review to the queue, for another run after their causes are fixed. */
export async function recheckLibraryBackfillReview(env: Env): Promise<number> {
  return deleteBackfillReviewLinks(legacyLibraryLinks, env);
}
