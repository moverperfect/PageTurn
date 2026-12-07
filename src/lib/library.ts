import { CatalogValidationError, parseIsoDate } from './catalog';
import {
  deleteLibraryEntryForReader,
  endHoldingPeriod,
  getEditionById,
  getHoldingPeriodsForReader,
  getLibraryEntriesForReader,
  getLibraryWorksByEdition,
  insertHoldingPeriod,
  insertLibraryEntryIfMissing,
  type LibraryEntryFilter,
} from './db';
import {
  HOLDING_END_REASONS,
  HOLDING_TYPES,
  type Edition,
  type EditionFormat,
  type HoldingEndReason,
  type HoldingPeriod,
  type HoldingType,
  type LibraryEntry,
  type ProgressUnit,
} from './schema';

export class LibraryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryValidationError';
  }
}

export class LibraryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryNotFoundError';
  }
}

export class LibraryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryConflictError';
  }
}

export const HOLDING_TYPE_LABELS: Record<HoldingType, string> = {
  owned: 'Owned',
};

export const HOLDING_END_REASON_LABELS: Record<HoldingEndReason, string> = {
  sold: 'Sold',
  gifted: 'Gifted',
  lost: 'Lost',
  destroyed: 'Destroyed',
  other: 'Other',
};

export type HoldingPeriodResource = Pick<
  HoldingPeriod,
  'id' | 'type' | 'startedOn' | 'endedOn' | 'endReason'
>;

export interface LibraryEntryResource {
  id: string;
  createdAt: string;
  holdingPeriods: HoldingPeriodResource[];
  edition: {
    id: string;
    displayedTitle: string | null;
    format: EditionFormat;
    progressUnit: ProgressUnit;
    works: { id: string; title: string }[];
  };
}

function toHoldingPeriodResource({
  id,
  type,
  startedOn,
  endedOn,
  endReason,
}: HoldingPeriod): HoldingPeriodResource {
  return { id, type, startedOn, endedOn, endReason };
}

function toLibraryEntryResource(
  entry: LibraryEntry,
  edition: Edition,
  works: { id: string; title: string }[],
  holdings: HoldingPeriod[]
): LibraryEntryResource {
  return {
    id: entry.id,
    createdAt: entry.createdAt.toISOString(),
    holdingPeriods: holdings.map(toHoldingPeriodResource),
    edition: {
      id: edition.id,
      displayedTitle: edition.displayedTitle ?? null,
      format: edition.format,
      progressUnit: edition.progressUnit,
      works,
    },
  };
}

/** A Library Entry's display title: its Edition's own title, else its Works' titles. */
export function libraryEntryTitle(entry: LibraryEntryResource): string {
  return (
    entry.edition.displayedTitle ??
    (entry.edition.works.map((work) => work.title).join(' / ') || 'Untitled Edition')
  );
}

/**
 * A Reader's own Library Entries, most recently added first; `filter` narrows
 * to one entry or one Edition. Other Readers' entries are never included.
 */
export async function listLibraryEntries(
  readerId: string,
  env: Env,
  filter: LibraryEntryFilter = {}
): Promise<LibraryEntryResource[]> {
  const [rows, worksByEdition, holdings] = await Promise.all([
    getLibraryEntriesForReader(readerId, env, filter),
    getLibraryWorksByEdition(readerId, env, filter),
    getHoldingPeriodsForReader(readerId, env, filter),
  ]);
  const holdingsByEntry = new Map<string, HoldingPeriod[]>();
  for (const holding of holdings) {
    const group = holdingsByEntry.get(holding.libraryEntryId);
    if (group) {
      group.push(holding);
    } else {
      holdingsByEntry.set(holding.libraryEntryId, [holding]);
    }
  }
  return rows.map(({ entry, edition }) =>
    toLibraryEntryResource(
      entry,
      edition,
      worksByEdition.get(edition.id) ?? [],
      holdingsByEntry.get(entry.id) ?? []
    )
  );
}

/**
 * The Reader's own Library Entry matching `filter`, or null when there is
 * none; another Reader's entry reads as missing.
 */
export async function findLibraryEntry(
  readerId: string,
  filter: LibraryEntryFilter,
  env: Env
): Promise<LibraryEntryResource | null> {
  return (await listLibraryEntries(readerId, env, filter))[0] ?? null;
}

/**
 * Explicitly adds an Edition to a Reader's Library. Adding it again resolves
 * to the Reader's enduring Library Entry. Adding records no Holding Period and
 * starts no Reading Attempt.
 */
export async function addEditionToLibrary(
  readerId: string,
  input: { editionId?: unknown },
  env: Env
): Promise<{ entry: LibraryEntryResource; created: boolean }> {
  if (typeof input.editionId !== 'string' || !input.editionId.trim()) {
    throw new LibraryValidationError('Edition is required');
  }
  const edition = await getEditionById(input.editionId.trim(), env);
  if (!edition) {
    throw new LibraryNotFoundError('Edition not found');
  }
  const created = await insertLibraryEntryIfMissing(readerId, edition.id, env);
  const entry = await findLibraryEntry(readerId, { editionId: edition.id }, env);
  if (!entry) {
    throw new Error('Library Entry missing after add');
  }
  return { entry, created };
}

/** Parses a required calendar date (YYYY-MM-DD). */
function requireDate(value: unknown, field: string): string {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    throw new LibraryValidationError(`${field} is required`);
  }
  try {
    return parseIsoDate(value, field) as string;
  } catch (error) {
    if (error instanceof CatalogValidationError) {
      throw new LibraryValidationError(`${field} must be a date (YYYY-MM-DD)`);
    }
    throw error;
  }
}

const listOf = (values: readonly string[]) =>
  new Intl.ListFormat('en', { type: 'disjunction' }).format(values);

/**
 * Begins a Holding Period on one of the Reader's Library Entries. A Reader
 * may hold several copies at once, so an active Holding does not block another.
 */
export async function beginHolding(
  readerId: string,
  libraryEntryId: string,
  input: { type?: unknown; startedOn?: unknown },
  env: Env
): Promise<HoldingPeriodResource> {
  const entry = await findLibraryEntry(readerId, { id: libraryEntryId }, env);
  if (!entry) {
    throw new LibraryNotFoundError('Library Entry not found');
  }
  if (typeof input.type !== 'string' || !HOLDING_TYPES.includes(input.type as HoldingType)) {
    throw new LibraryValidationError(`Holding type must be ${listOf(HOLDING_TYPES)}`);
  }
  const startedOn = requireDate(input.startedOn, 'Start date');
  return toHoldingPeriodResource(
    await insertHoldingPeriod(
      { libraryEntryId: entry.id, type: input.type as HoldingType, startedOn },
      env
    )
  );
}

/**
 * Ends one of the Reader's active Holding Periods. The Holding, its Library
 * Entry and any reading history remain; for an Owned Holding this is Removed.
 * With `libraryEntryId`, only a Holding of that entry can be ended.
 */
export async function endHolding(
  readerId: string,
  target: { holdingId: string; libraryEntryId?: string },
  input: { endedOn?: unknown; endReason?: unknown },
  env: Env
): Promise<HoldingPeriodResource> {
  const [holding] = await getHoldingPeriodsForReader(readerId, env, {
    holdingId: target.holdingId,
    id: target.libraryEntryId,
  });
  if (!holding) {
    throw new LibraryNotFoundError('Holding Period not found');
  }
  if (holding.endedOn) {
    throw new LibraryConflictError('That Holding Period has already ended');
  }
  const endedOn = requireDate(input.endedOn, 'End date');
  if (endedOn < holding.startedOn) {
    throw new LibraryValidationError('End date cannot come before the start date');
  }
  let endReason: HoldingEndReason | null = null;
  if (input.endReason != null && input.endReason !== '') {
    if (!HOLDING_END_REASONS.includes(input.endReason as HoldingEndReason)) {
      throw new LibraryValidationError(`End reason must be ${listOf(HOLDING_END_REASONS)}`);
    }
    endReason = input.endReason as HoldingEndReason;
  }
  if (!(await endHoldingPeriod(holding.id, { endedOn, endReason }, env))) {
    // Ended by a concurrent request, or its entry was deleted meanwhile.
    const [current] = await getHoldingPeriodsForReader(readerId, env, { holdingId: holding.id });
    if (!current) {
      throw new LibraryNotFoundError('Holding Period not found');
    }
    throw new LibraryConflictError('That Holding Period has already ended');
  }
  return toHoldingPeriodResource({ ...holding, endedOn, endReason });
}

/**
 * Permanently deletes a Library Entry with its Holding Periods, for a mistaken
 * entry or an erasure request. This is Deletion, never the normal end of a
 * Holding.
 */
export async function deleteLibraryEntry(
  readerId: string,
  id: string,
  env: Env
): Promise<void> {
  if (!(await deleteLibraryEntryForReader(readerId, id, env))) {
    throw new LibraryNotFoundError('Library Entry not found');
  }
}

/** How an entry's Holdings read at a glance: "Owned since …", "Removed on …". */
export function holdingSummary(entry: LibraryEntryResource): string {
  const active = entry.holdingPeriods.filter((holding) => !holding.endedOn);
  if (active.length > 0) {
    const since = active.map((holding) => holding.startedOn).sort()[0];
    return active.length === 1 ? `Owned since ${since}` : `${active.length} copies owned since ${since}`;
  }
  const [latest] = [...entry.holdingPeriods].sort((a, b) =>
    (b.endedOn ?? '').localeCompare(a.endedOn ?? '')
  );
  if (!latest) {
    return 'No Holding Period recorded';
  }
  return `Removed on ${latest.endedOn}${latest.endReason ? ` (${HOLDING_END_REASON_LABELS[latest.endReason]})` : ''}`;
}
