import { CatalogValidationError, parseIsoDate } from './catalog';
import {
  convertMinor,
  formatAmount,
  MoneyError,
  parseAmount,
  parseCurrency,
  parseRate,
} from './money';
import {
  correctHoldingPeriod,
  deleteLibraryEntryForReader,
  getAcquisitionCostTotals,
  getCreditsForWorks,
  getCostConversionsForReader,
  insertCostConversion,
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
  HOLDING_TYPES,
  type CostConversion,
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
  borrowed: 'Borrowed',
  subscription_access: 'Subscription Access',
};

export const HOLDING_END_REASON_LABELS: Record<HoldingEndReason, string> = {
  sold: 'Sold',
  gifted: 'Gifted',
  lost: 'Lost',
  destroyed: 'Destroyed',
  returned: 'Returned',
  access_ended: 'Access Ended',
  other: 'Other',
};

/** The Holding End Reasons that make sense for each Holding type. */
export const HOLDING_END_REASONS_BY_TYPE: Record<HoldingType, readonly HoldingEndReason[]> = {
  owned: ['sold', 'gifted', 'lost', 'destroyed', 'other'],
  borrowed: ['returned', 'lost', 'destroyed', 'other'],
  subscription_access: ['access_ended', 'other'],
};

/**
 * How an ended Holding reads. Only an Owned Holding is Removed; a loan or a
 * subscription simply ends.
 */
export const HOLDING_ENDED_LABELS: Record<HoldingType, string> = {
  owned: 'Removed',
  borrowed: 'Ended',
  subscription_access: 'Ended',
};

const HOLDING_ACTIVE_SUMMARIES: Record<HoldingType, (count: number) => string> = {
  owned: (count) => (count === 1 ? 'Owned' : `${count} copies owned`),
  borrowed: (count) => (count === 1 ? 'Borrowed' : `${count} copies borrowed`),
  subscription_access: (count) =>
    count === 1 ? 'Subscription Access' : `${count} Subscription Access entitlements`,
};

const HOLDING_ENDED_SUMMARIES: Record<HoldingType, string> = {
  owned: 'Removed',
  borrowed: 'Loan ended',
  subscription_access: 'Subscription Access ended',
};

export type HoldingPeriodResource = Pick<
  HoldingPeriod,
  'id' | 'type' | 'startedOn' | 'endedOn' | 'endReason'
> & {
  /** In its original currency; null when unknown. */
  acquisitionCost: { amount: string; currency: string } | null;
};

export interface LibraryEntryResource {
  id: string;
  createdAt: string;
  holdingPeriods: HoldingPeriodResource[];
  edition: {
    id: string;
    displayedTitle: string | null;
    format: EditionFormat;
    progressUnit: ProgressUnit;
    /** Each Work with its authors' names, ordered by name. */
    works: { id: string; title: string; authors: string[] }[];
  };
}

function toHoldingPeriodResource({
  id,
  type,
  startedOn,
  endedOn,
  endReason,
  acquisitionCostMinor,
  acquisitionCurrency,
}: HoldingPeriod): HoldingPeriodResource {
  return {
    id,
    type,
    startedOn,
    endedOn,
    endReason,
    acquisitionCost:
      acquisitionCostMinor !== null && acquisitionCurrency
        ? { amount: formatAmount(acquisitionCostMinor, acquisitionCurrency), currency: acquisitionCurrency }
        : null,
  };
}

/** Runs a money parse, reporting its failure as a Library validation error. */
function asValidation<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw error instanceof MoneyError ? new LibraryValidationError(error.message) : error;
  }
}

/**
 * Parses an optional Acquisition Cost: an amount and an ISO currency, both
 * given or both absent. Returns minor units and the code.
 */
function parseAcquisitionCost(
  value: unknown
): { acquisitionCostMinor: number | null; acquisitionCurrency: string | null } {
  if (value === undefined || value === null) {
    return { acquisitionCostMinor: null, acquisitionCurrency: null };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new LibraryValidationError('Acquisition Cost must have an amount and a currency');
  }
  const { amount, currency } = value as { amount?: unknown; currency?: unknown };
  const amountGiven = amount !== undefined && amount !== null && amount !== '';
  const currencyGiven = currency !== undefined && currency !== null && currency !== '';
  if (!amountGiven && !currencyGiven) {
    return { acquisitionCostMinor: null, acquisitionCurrency: null };
  }
  if (!amountGiven || !currencyGiven) {
    throw new LibraryValidationError('Acquisition Cost needs both an amount and a currency');
  }
  return asValidation(() => {
    const code = parseCurrency(currency);
    return { acquisitionCostMinor: parseAmount(amount, code, 'Acquisition Cost'), acquisitionCurrency: code };
  });
}

function toLibraryEntryResource(
  entry: LibraryEntry,
  edition: Edition,
  works: LibraryEntryResource['edition']['works'],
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
  const workIds = [...new Set([...worksByEdition.values()].flat().map((work) => work.id))];
  const credits = await getCreditsForWorks(workIds, env);
  const authorsOf = (workId: string) =>
    (credits.get(workId) ?? []).filter((credit) => credit.role === 'author').map((credit) => credit.contributor.name);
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
      (worksByEdition.get(edition.id) ?? []).map((work) => ({ ...work, authors: authorsOf(work.id) })),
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
  input: { type?: unknown; startedOn?: unknown; acquisitionCost?: unknown },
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
  const cost = parseAcquisitionCost(input.acquisitionCost);
  return toHoldingPeriodResource(
    await insertHoldingPeriod(
      { libraryEntryId: entry.id, type: input.type as HoldingType, startedOn, ...cost },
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
  const endReason = parseEndReason(holding.type, input.endReason);
  if (!(await endHoldingPeriod(holding.id, holding.startedOn, { endedOn, endReason }, env))) {
    // Ended or corrected by a concurrent request, or its entry was deleted meanwhile.
    const [current] = await getHoldingPeriodsForReader(readerId, env, { holdingId: holding.id });
    if (!current) {
      throw new LibraryNotFoundError('Holding Period not found');
    }
    throw new LibraryConflictError(
      current.endedOn ? 'That Holding Period has already ended' : 'That Holding Period changed meanwhile; reload and try again'
    );
  }
  return toHoldingPeriodResource({ ...holding, endedOn, endReason });
}

/** An optional Holding End Reason, checked against what fits the Holding's type. */
function parseEndReason(type: HoldingType, value: unknown): HoldingEndReason | null {
  if (value == null || value === '') {
    return null;
  }
  // A type this code doesn't know (e.g. after a rollback) accepts only Other.
  const allowed = HOLDING_END_REASONS_BY_TYPE[type] ?? ['other'];
  if (!allowed.includes(value as HoldingEndReason)) {
    throw new LibraryValidationError(`End reason must be ${listOf(allowed)}`);
  }
  return value as HoldingEndReason;
}

/**
 * The correctable state of a Holding as a Reader last saw it. A correction
 * that carries it is refused when the Holding has changed since.
 */
export function holdingVersion(holding: HoldingPeriodResource): string {
  return JSON.stringify([holding.startedOn, holding.endedOn, holding.endReason, holding.acquisitionCost]);
}

/**
 * Corrects one of the Reader's Holding Periods: its start date and
 * Acquisition Cost, and once it has ended, its end date and Holding End
 * Reason. Its type stays, an active Holding stays active (end it instead),
 * and an ended one stays ended (begin a new Holding instead). Like a
 * replacement, it needs every field: `acquisitionCost` and, once ended,
 * `endReason` are sent as null when unknown, never left out. With `expected`
 * (a `holdingVersion`), it is refused if the Holding changed since. With
 * `libraryEntryId`, only a Holding of that entry can be corrected.
 */
export async function correctHolding(
  readerId: string,
  target: { holdingId: string; libraryEntryId?: string },
  input: {
    startedOn?: unknown;
    endedOn?: unknown;
    endReason?: unknown;
    acquisitionCost?: unknown;
    expected?: unknown;
  },
  env: Env
): Promise<HoldingPeriodResource> {
  const [holding] = await getHoldingPeriodsForReader(readerId, env, {
    holdingId: target.holdingId,
    id: target.libraryEntryId,
  });
  if (!holding) {
    throw new LibraryNotFoundError('Holding Period not found');
  }
  if (input.expected != null && input.expected !== holdingVersion(toHoldingPeriodResource(holding))) {
    throw new LibraryConflictError('That Holding Period changed since you opened it; reload and try again');
  }
  if (!('acquisitionCost' in input)) {
    throw new LibraryValidationError('Send the Acquisition Cost, or null when it is unknown');
  }
  if (holding.endedOn && !('endReason' in input)) {
    throw new LibraryValidationError('Send the end reason, or null when it is not recorded');
  }
  const startedOn = requireDate(input.startedOn, 'Start date');
  const givenEnd = input.endedOn !== undefined && input.endedOn !== null && input.endedOn !== '';
  let endedOn: string | null = null;
  let endReason: HoldingEndReason | null = null;
  if (holding.endedOn) {
    endedOn = requireDate(input.endedOn, 'End date');
    if (endedOn < startedOn) {
      throw new LibraryValidationError('End date cannot come before the start date');
    }
    endReason = parseEndReason(holding.type, input.endReason);
  } else if (givenEnd || (input.endReason != null && input.endReason !== '')) {
    throw new LibraryValidationError('An active Holding has no end date or reason: end it instead');
  }
  const correction = { startedOn, endedOn, endReason, ...parseAcquisitionCost(input.acquisitionCost) };
  if (!(await correctHoldingPeriod(holding.id, holding, correction, env))) {
    const [current] = await getHoldingPeriodsForReader(readerId, env, { holdingId: holding.id });
    if (!current) {
      throw new LibraryNotFoundError('Holding Period not found');
    }
    throw new LibraryConflictError('That Holding Period changed meanwhile; reload and try again');
  }
  return toHoldingPeriodResource({ ...holding, ...correction });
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
    if ((await getLibraryEntriesForReader(readerId, env, { id })).length) {
      throw new LibraryConflictError('Keep this Library Entry while it has Reading Sessions. You can end a Holding instead.');
    }
    throw new LibraryNotFoundError('Library Entry not found');
  }
}

/**
 * How an entry's Holdings read at a glance, one phrase per active type, e.g.
 * "Owned since 2020-01-01 · Borrowed since 2024-03-01", or how the latest
 * Holding ended when none is active.
 */
export function holdingSummary(entry: LibraryEntryResource): string {
  const active = entry.holdingPeriods.filter((holding) => !holding.endedOn);
  if (active.length > 0) {
    const types = [...new Set([...HOLDING_TYPES, ...active.map((holding) => holding.type)])];
    return types.flatMap((type) => {
      const ofType = active.filter((holding) => holding.type === type);
      if (ofType.length === 0) {
        return [];
      }
      const since = ofType.map((holding) => holding.startedOn).sort()[0];
      const held = HOLDING_ACTIVE_SUMMARIES[type]?.(ofType.length) ?? `${ofType.length} held`;
      return [`${held} since ${since}`];
    }).join(' · ');
  }
  const [latest] = [...entry.holdingPeriods].sort((a, b) =>
    (b.endedOn ?? '').localeCompare(a.endedOn ?? '')
  );
  if (!latest) {
    return 'No Holding Period recorded';
  }
  const ended = HOLDING_ENDED_SUMMARIES[latest.type] ?? 'Ended';
  const reason = latest.endReason ? HOLDING_END_REASON_LABELS[latest.endReason] ?? latest.endReason : null;
  return `${ended} on ${latest.endedOn}${reason ? ` (${reason})` : ''}`;
}

export interface CostTotal {
  currency: string;
  total: string;
  holdings: number;
}

/** A Reader's Acquisition Cost totals, one per original currency. */
export async function getCostTotals(readerId: string, env: Env): Promise<CostTotal[]> {
  return (await getAcquisitionCostTotals(readerId, env)).map(({ currency, totalMinor, holdings }) => ({
    currency,
    total: formatAmount(totalMinor, currency),
    holdings,
  }));
}

export interface CostConversionResource {
  id: string;
  createdAt: string;
  targetCurrency: string;
  total: string;
  /** One line per original currency; the target currency's own line has rate "1". */
  lines: {
    currency: string;
    originalTotal: string;
    rate: string;
    valuationDate: string | null;
    converted: string;
  }[];
}

interface StoredLine {
  currency: string;
  originalMinor: number;
  rate: string;
  valuationDate: string | null;
  convertedMinor: number;
}

function toCostConversionResource(conversion: CostConversion): CostConversionResource {
  const lines = JSON.parse(conversion.lines) as StoredLine[];
  return {
    id: conversion.id,
    createdAt: conversion.createdAt.toISOString(),
    targetCurrency: conversion.targetCurrency,
    total: formatAmount(conversion.totalMinor, conversion.targetCurrency),
    lines: lines.map((line) => ({
      currency: line.currency,
      originalTotal: formatAmount(line.originalMinor, line.currency),
      rate: line.rate,
      valuationDate: line.valuationDate,
      converted: formatAmount(line.convertedMinor, conversion.targetCurrency),
    })),
  };
}

/**
 * Converts a Reader's per-currency Acquisition Cost totals into one currency
 * using rates the Reader supplies, each with its valuation date, and records
 * the result for audit. There is no automatic rate feed.
 */
export async function convertCostTotals(
  readerId: string,
  input: { targetCurrency?: unknown; rates?: unknown },
  env: Env
): Promise<CostConversionResource> {
  const target = asValidation(() => parseCurrency(input.targetCurrency, 'Target currency'));
  const totals = await getAcquisitionCostTotals(readerId, env);
  if (totals.length === 0) {
    throw new LibraryValidationError('There are no Acquisition Costs to convert');
  }
  const rateInputs = input.rates ?? [];
  if (!Array.isArray(rateInputs)) {
    throw new LibraryValidationError('Rates must be a list');
  }
  const rates = new Map<string, { rate: string; valuationDate: string }>();
  for (const value of rateInputs) {
    const entry = (value ?? {}) as { currency?: unknown; rate?: unknown; valuationDate?: unknown };
    const currency = asValidation(() => parseCurrency(entry.currency));
    const rate = asValidation(() => parseRate(entry.rate, `Rate for ${currency}`));
    if (rates.has(currency)) {
      throw new LibraryValidationError(`Give one rate for ${currency}`);
    }
    if (currency === target || !totals.some((total) => total.currency === currency)) {
      throw new LibraryValidationError(`No rate is needed for ${currency}`);
    }
    rates.set(currency, { rate, valuationDate: requireDate(entry.valuationDate, `Valuation date for ${currency}`) });
  }
  const lines: StoredLine[] = totals.map(({ currency, totalMinor }) => {
    if (currency === target) {
      return { currency, originalMinor: totalMinor, rate: '1', valuationDate: null, convertedMinor: totalMinor };
    }
    const supplied = rates.get(currency);
    if (!supplied) {
      throw new LibraryValidationError(`A rate to ${target} with its valuation date is needed for ${currency}`);
    }
    return {
      currency,
      originalMinor: totalMinor,
      rate: supplied.rate,
      valuationDate: supplied.valuationDate,
      convertedMinor: asValidation(() => convertMinor(totalMinor, currency, supplied.rate, target)),
    };
  });
  const totalMinor = lines.reduce((sum, line) => sum + line.convertedMinor, 0);
  if (!Number.isSafeInteger(totalMinor)) {
    throw new LibraryValidationError('The converted amount is too large');
  }
  return toCostConversionResource(
    await insertCostConversion(
      {
        userId: readerId,
        targetCurrency: target,
        totalMinor,
        lines: JSON.stringify(lines),
      },
      env
    )
  );
}

/** A Reader's recorded cost conversions, newest first. */
export async function listCostConversions(
  readerId: string,
  env: Env
): Promise<CostConversionResource[]> {
  return (await getCostConversionsForReader(readerId, env)).map(toCostConversionResource);
}
