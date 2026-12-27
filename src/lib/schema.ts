import { relations, sql } from 'drizzle-orm';
import { type AnySQLiteColumn, check, sqliteTable, text, integer, real, index, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const EDITION_FORMATS = ['print', 'ebook', 'audiobook'] as const;
export type EditionFormat = (typeof EDITION_FORMATS)[number];

export const PROGRESS_UNITS = ['page', 'time_position'] as const;
export type ProgressUnit = (typeof PROGRESS_UNITS)[number];

export const HOLDING_TYPES = ['owned', 'borrowed', 'subscription_access'] as const;
export type HoldingType = (typeof HOLDING_TYPES)[number];

export const HOLDING_END_REASONS = [
  'sold',
  'gifted',
  'lost',
  'destroyed',
  'returned',
  'access_ended',
  'other',
] as const;
export type HoldingEndReason = (typeof HOLDING_END_REASONS)[number];

export const IDENTIFIER_NAMESPACES = [
  'isbn_10',
  'isbn_13',
  'asin',
  'oclc',
  'open_library',
] as const;
export type IdentifierNamespace = (typeof IDENTIFIER_NAMESPACES)[number];

export const CONTRIBUTION_ROLES = [
  'author',
  'editor',
  'translator',
  'illustrator',
  'narrator',
] as const;
export type ContributionRole = (typeof CONTRIBUTION_ROLES)[number];

export const works = sqliteTable('works', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  titleSearch: text('title_search').notNull(),
  firstPublicationDate: text('first_publication_date'),
}, (table) => [
  index('works_title_idx').on(table.title),
  index('works_title_search_idx').on(table.titleSearch),
]);

export const editions = sqliteTable('editions', {
  id: text('id').primaryKey(),
  displayedTitle: text('displayed_title'),
  language: text('language'),
  publisher: text('publisher'),
  publicationDate: text('publication_date'),
  format: text('format', { enum: EDITION_FORMATS }).notNull(),
  progressUnit: text('progress_unit', { enum: PROGRESS_UNITS }).notNull(),
  coverUrl: text('cover_url'),
  editionLength: integer('edition_length'),
}, (table) => [
  index('editions_format_idx').on(table.format),
]);

export const editionIdentifiers = sqliteTable('edition_identifiers', {
  id: text('id').primaryKey(),
  editionId: text('edition_id')
    .notNull()
    .references(() => editions.id, { onDelete: 'cascade' }),
  namespace: text('namespace', { enum: IDENTIFIER_NAMESPACES }).notNull(),
  value: text('value').notNull(),
  valueNormalized: text('value_normalized').notNull(),
  provenance: text('provenance'),
}, (table) => [
  uniqueIndex('edition_identifiers_namespace_value_uidx').on(
    table.namespace,
    table.valueNormalized
  ),
  index('edition_identifiers_value_normalized_idx').on(table.valueNormalized),
  index('edition_identifiers_edition_id_idx').on(table.editionId),
]);

export const editionContents = sqliteTable('edition_contents', {
  id: text('id').primaryKey(),
  editionId: text('edition_id')
    .notNull()
    .references(() => editions.id, { onDelete: 'cascade' }),
  workId: text('work_id')
    .notNull()
    .references(() => works.id),
  sortOrder: integer('sort_order').notNull(),
  // Optional native position range in the Edition's Progress Unit: page
  // numbers for Page, elapsed seconds for Time Position.
  startPosition: integer('start_position'),
  endPosition: integer('end_position'),
  // Abridged: the Work's material was intentionally shortened in this Edition,
  // which still presents the same Work (an Adaptation is a separate Work).
  abridged: integer('abridged', { mode: 'boolean' }).notNull().default(false),
}, (table) => [
  uniqueIndex('edition_contents_edition_sort_order_uidx').on(table.editionId, table.sortOrder),
  uniqueIndex('edition_contents_edition_work_uidx').on(table.editionId, table.workId),
  index('edition_contents_work_id_idx').on(table.workId),
]);

/**
 * An Adaptation's link to a source Work it materially transforms: Work
 * `workId` adapts `sourceWorkId`. Both stay separate Works.
 */
export const adaptationSources = sqliteTable('adaptation_sources', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  sourceWorkId: text('source_work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
}, (table) => [
  uniqueIndex('adaptation_sources_work_source_uidx').on(table.workId, table.sourceWorkId),
  index('adaptation_sources_source_work_id_idx').on(table.sourceWorkId),
]);

export const subjects = sqliteTable('subjects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  nameNormalized: text('name_normalized').notNull(),
}, (table) => [
  uniqueIndex('subjects_name_normalized_uidx').on(table.nameNormalized),
]);

export const workSubjects = sqliteTable('work_subjects', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  subjectId: text('subject_id')
    .notNull()
    .references(() => subjects.id),
  provenance: text('provenance'),
}, (table) => [
  uniqueIndex('work_subjects_work_subject_uidx').on(table.workId, table.subjectId),
  index('work_subjects_subject_id_idx').on(table.subjectId),
]);

export const GENDERS = ['woman', 'man', 'non_binary', 'another_identity', 'unknown'] as const;
export type Gender = (typeof GENDERS)[number];

export const contributors = sqliteTable('contributors', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  nameSearch: text('name_search').notNull(),
  gender: text('gender', { enum: GENDERS }).notNull().default('unknown'),
  genderProvenance: text('gender_provenance'),
}, (table) => [
  uniqueIndex('contributors_name_search_uidx').on(table.nameSearch),
]);

export const contributions = sqliteTable('contributions', {
  id: text('id').primaryKey(),
  contributorId: text('contributor_id')
    .notNull()
    .references(() => contributors.id),
  workId: text('work_id').references(() => works.id, { onDelete: 'cascade' }),
  editionId: text('edition_id').references(() => editions.id, { onDelete: 'cascade' }),
  role: text('role', { enum: CONTRIBUTION_ROLES }).notNull(),
}, (table) => [
  index('contributions_contributor_id_idx').on(table.contributorId),
  index('contributions_work_id_idx').on(table.workId),
  index('contributions_edition_id_idx').on(table.editionId),
]);

export const catalogProviderCache = sqliteTable('catalog_provider_cache', {
  cacheKey: text('cache_key').primaryKey(),
  payload: text('payload').notNull(),
  fetchedAt: integer('fetched_at').notNull(),
});

/**
 * A Reader's enduring personal relationship with an Edition. It exists
 * independently of any Holding Period and never implies a Reading Attempt.
 */
export const libraryEntries = sqliteTable('library_entries', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  editionId: text('edition_id')
    .notNull()
    .references(() => editions.id),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('library_entries_user_edition_uidx').on(table.userId, table.editionId),
  index('library_entries_user_created_idx').on(table.userId, table.createdAt),
  index('library_entries_edition_id_idx').on(table.editionId),
]);

/**
 * One continuous span during which a Reader holds one copy of a Library
 * Entry's Edition. Ending it keeps the record; it is never deleted by removal.
 */
export const holdingPeriods = sqliteTable('holding_periods', {
  id: text('id').primaryKey(),
  libraryEntryId: text('library_entry_id')
    .notNull()
    .references(() => libraryEntries.id, { onDelete: 'cascade' }),
  type: text('type', { enum: HOLDING_TYPES }).notNull(),
  startedOn: text('started_on').notNull(), // ISO date (YYYY-MM-DD)
  endedOn: text('ended_on'), // ISO date; null while the Holding is active
  endReason: text('end_reason', { enum: HOLDING_END_REASONS }),
  // Acquisition Cost in its original currency: whole minor units (pence for
  // GBP) and an ISO 4217 code, both set or both null.
  acquisitionCostMinor: integer('acquisition_cost_minor'),
  acquisitionCurrency: text('acquisition_currency'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  index('holding_periods_entry_started_idx').on(table.libraryEntryId, table.startedOn),
]);

/**
 * An explicit conversion a Reader requested of their Acquisition Cost totals:
 * the rates and valuation dates they supplied, kept as an auditable record.
 * Nothing converts automatically.
 */
export const costConversions = sqliteTable('cost_conversions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  targetCurrency: text('target_currency').notNull(),
  totalMinor: integer('total_minor').notNull(),
  // JSON: [{currency, originalMinor, rate, valuationDate, convertedMinor}]
  lines: text('lines').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  index('cost_conversions_user_created_idx').on(table.userId, table.createdAt),
]);

export const user = sqliteTable("user", {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull(),
  image: text('image'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  role: text('role'),
  banned: integer('banned', { mode: 'boolean' }),
  banReason: text('ban_reason'),
  banExpires: integer('ban_expires', { mode: 'timestamp' })
});

export const session = sqliteTable("session", {
  id: text('id').primaryKey(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  token: text('token').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  impersonatedBy: text('impersonated_by')
}, (table) => [
  index('session_user_id_idx').on(table.userId),
  index('session_expires_at_idx').on(table.expiresAt),
]);

export const account = sqliteTable("account", {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp' }),
  refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp' }),
  scope: text('scope'),
  password: text('password'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
}, (table) => [
  index('account_user_id_idx').on(table.userId),
  index('account_provider_idx').on(table.providerId, table.accountId),
]);

// better-auth joins these tables through Drizzle's relations. They describe the
// foreign keys above and add nothing to the database.
export const userRelations = relations(user, ({ many }) => ({
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));

export const verification = sqliteTable("verification", {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
}, (table) => [
  index('verification_identifier_idx').on(table.identifier),
  index('verification_expires_at_idx').on(table.expiresAt),
]);

/**
 * One inbound suggestion connecting a Reader to a Work. It is independent of
 * any Library Entry, Holding Period or Reading Attempt.
 */
export const recommendations = sqliteTable('recommendations', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  workId: text('work_id')
    .notNull()
    .references(() => works.id),
  source: text('source'),
  date: text('date'), // ISO date (YYYY-MM-DD) the Recommendation was made, optional
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  index('recommendations_user_work_idx').on(table.userId, table.workId),
  index('recommendations_user_created_idx').on(table.userId, table.createdAt),
  index('recommendations_work_id_idx').on(table.workId),
]);

export const ATTEMPT_STATUSES = ['not_started', 'currently_reading', 'finished', 'abandoned'] as const;

// An intention belongs to a Work even before a Reader has selected an Edition.
// Creation time is distinct from the Reading Dates of retrospective Reading Sessions.
export const readingAttempts = sqliteTable('reading_attempts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  workId: text('work_id').notNull().references(() => works.id),
  workProgress: real('work_progress'),
  progressEditionId: text('progress_edition_id'),
  progressReview: text('progress_review', { enum: ['switch', 'gap', 'correction', 'legacy'] }),
  suggestedProgress: real('suggested_progress'),
  reviewEditionId: text('review_edition_id'),
  progressRevision: integer('progress_revision').notNull().default(0),
  status: text('status', { enum: ATTEMPT_STATUSES }).notNull().default('not_started'),
  startedOn: text('started_on'),
  endedOn: text('ended_on'),
  // The outcome survives correction or deletion of its optional Finishing Session.
  finishingSessionId: text('finishing_session_id').references(
    (): AnySQLiteColumn => attemptSessions.id, { onDelete: 'set null' }
  ),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, table => [
  check('reading_attempts_status', sql`${table.status} IN ('not_started', 'currently_reading', 'finished', 'abandoned')`),
  uniqueIndex('reading_attempts_unfinished_uidx').on(table.userId, table.workId)
    .where(sql`${table.status} IN ('not_started', 'currently_reading')`),
  index('reading_attempts_user_created_idx').on(table.userId, table.createdAt),
  index('reading_attempts_finishing_session_idx').on(table.finishingSessionId),
  index('reading_attempts_work_id_idx').on(table.workId),
]);

export type ReadingAttempt = typeof readingAttempts.$inferSelect;

// The same Reader can start at a different page on a later Reading Attempt.
export const attemptEditions = sqliteTable('attempt_editions', {
  id: text('id').primaryKey(),
  attemptId: text('attempt_id').notNull().references(() => readingAttempts.id, { onDelete: 'cascade' }),
  editionId: text('edition_id').notNull().references(() => editions.id),
  contentStartPosition: integer('content_start_position').notNull(),
  priorPage: integer('prior_page'), // Progress before the first legacy Session
}, table => [
  uniqueIndex('attempt_editions_pair').on(table.attemptId, table.editionId),
  index('attempt_editions_edition_idx').on(table.editionId),
]);

export interface LiveTiming {
  startedAt: number;
  endedAt: number;
  pauses: { startedAt: number; endedAt: number }[];
}

export interface LiveSegment extends Omit<LiveTiming, 'endedAt'> {
  attemptId: string;
  editionId: string;
  readingDate: string;
  contentStartPosition: number;
  startPosition?: number;
  endPosition?: number;
  endedAt: number | null;
}

// One private, temporary capture. All instants are epoch milliseconds.
export const liveCaptures = sqliteTable('live_captures', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  pausedAt: integer('paused_at'),
  segments: text('segments', { mode: 'json' }).$type<LiveSegment[]>().notNull(),
}, table => [
  uniqueIndex('live_captures_reader').on(table.userId),
]);

export type LiveCapture = Omit<typeof liveCaptures.$inferSelect, 'userId'>;

// Reading history for manual, timed and backfilled Reading Sessions.
export const attemptSessions = sqliteTable('attempt_sessions', {
  id: text('id').primaryKey(),
  attemptEditionId: text('attempt_edition_id').notNull().references(() => attemptEditions.id, { onDelete: 'cascade' }),
  readingDate: text('reading_date').notNull(),
  readingTimeSeconds: integer('reading_time_seconds').notNull(),
  legacyPagesRead: integer('legacy_pages_read'), // Legacy effort without observed positions
  liveTiming: text('live_timing', { mode: 'json' }).$type<LiveTiming>(),
  startPosition: integer('start_position'),
  endPosition: integer('end_position'),
}, table => [
  index('attempt_sessions_edition_date_idx').on(table.attemptEditionId, table.readingDate),
]);

export type Work = typeof works.$inferSelect;
export type NewWork = typeof works.$inferInsert;
export type Edition = typeof editions.$inferSelect;
export type NewEdition = typeof editions.$inferInsert;
export type EditionContent = typeof editionContents.$inferSelect;
export type AdaptationSource = typeof adaptationSources.$inferSelect;
export type NewEditionContent = typeof editionContents.$inferInsert;
export type EditionIdentifier = typeof editionIdentifiers.$inferSelect;
export type NewEditionIdentifier = typeof editionIdentifiers.$inferInsert;
export type Subject = typeof subjects.$inferSelect;
export type NewSubject = typeof subjects.$inferInsert;
export type WorkSubject = typeof workSubjects.$inferSelect;
export type NewWorkSubject = typeof workSubjects.$inferInsert;
export type Contributor = typeof contributors.$inferSelect;
export type NewContributor = typeof contributors.$inferInsert;
export type Contribution = typeof contributions.$inferSelect;
export type NewContribution = typeof contributions.$inferInsert;
export type CatalogProviderCache = typeof catalogProviderCache.$inferSelect;
export type LibraryEntry = typeof libraryEntries.$inferSelect;
export type HoldingPeriod = typeof holdingPeriods.$inferSelect;
export type CostConversion = typeof costConversions.$inferSelect;
export type NewLibraryEntry = typeof libraryEntries.$inferInsert;

export type User = typeof user.$inferSelect;
export type NewUser = typeof user.$inferInsert;

export type Session = typeof session.$inferSelect;
export type NewSession = typeof session.$inferInsert;

export type Recommendation = typeof recommendations.$inferSelect;
export type NewRecommendation = typeof recommendations.$inferInsert;

// Provenance is private. Only Reader-created records get a draft row.
export const catalogDrafts = sqliteTable('catalog_drafts', {
  id: text('id').primaryKey(),
  creatorId: text('creator_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  workId: text('work_id').unique().references(() => works.id, { onDelete: 'cascade' }),
  editionId: text('edition_id').unique().references(() => editions.id, { onDelete: 'cascade' }),
}, table => [index('catalog_drafts_creator_idx').on(table.creatorId)]);

export type RecordChange = {
  kind: 'editWork' | 'editEdition' | 'creditWork' | 'creditEdition' | 'classifyWork'
    | 'linkAdaptationSource' | 'unlinkAdaptationSource' | 'addWorkToEdition'
    | 'assignEditionIdentifier' | 'classifyEditionContentAbridged'
    | 'removeWorkContribution' | 'removeEditionContribution';
  targetId: string;
  input: Record<string, unknown>;
};

export const targets = {
  editWork: 'work', creditWork: 'work', classifyWork: 'work', linkAdaptationSource: 'work',
  unlinkAdaptationSource: 'work', removeWorkContribution: 'work',
  editEdition: 'edition', creditEdition: 'edition', addWorkToEdition: 'edition',
  assignEditionIdentifier: 'edition', classifyEditionContentAbridged: 'edition', removeEditionContribution: 'edition',
} as const satisfies Record<RecordChange['kind'], 'work' | 'edition'>;

export type CatalogChange = RecordChange | {
  kind: 'gender';
  contributorId: string;
  gender: Gender;
  genderProvenance: string | null;
};

export const catalogProposals = sqliteTable('catalog_proposals', {
  id: text('id').primaryKey(),
  proposerId: text('proposer_id').references(() => user.id, { onDelete: 'set null' }),
  change: text('change', { mode: 'json' }).$type<CatalogChange>().notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'rejected'] }).notNull().default('pending'),
  note: text('note'),
  createdAt: text('created_at').notNull(),
}, table => [
  index('catalog_proposals_proposer_idx').on(table.proposerId, table.createdAt),
  index('catalog_proposals_status_idx').on(table.status, table.createdAt),
]);

// The redirect follows subsequent merges. The original decision and conflicting
// shared facts remain available for review without any Reader references.
export const workMerges = sqliteTable('work_merges', {
  duplicateId: text('duplicate_id').primaryKey(),
  canonicalId: text('canonical_id').notNull().references(() => works.id),
  originalCanonicalId: text('original_canonical_id').notNull(),
  operationId: text('operation_id').notNull(),
  canonicalTitle: text('canonical_title').notNull(),
  canonicalDate: text('canonical_date'),
  duplicateTitle: text('duplicate_title').notNull(),
  duplicateDate: text('duplicate_date'),
  conflicts: text('conflicts', { mode: 'json' }).$type<string[]>().notNull(),
  mergedAt: text('merged_at').notNull(),
}, table => [
  index('work_merges_canonical_idx').on(table.canonicalId),
]);

export const editionMerges = sqliteTable('edition_merges', {
  duplicateId: text('duplicate_id').primaryKey(),
  canonicalId: text('canonical_id').notNull().references(() => editions.id),
  originalCanonicalId: text('original_canonical_id').notNull(),
  operationId: text('operation_id').notNull(),
  canonicalTitle: text('canonical_title').notNull(),
  canonicalDate: text('canonical_date'),
  duplicateTitle: text('duplicate_title').notNull(),
  duplicateDate: text('duplicate_date'),
  conflicts: text('conflicts', { mode: 'json' }).$type<string[]>().notNull(),
  mergedAt: text('merged_at').notNull(),
}, table => [
  index('edition_merges_canonical_idx').on(table.canonicalId),
]);

// Preserve both original names, classifications and sources. Only the
// redirect target changes when the surviving Contributor is merged again.
export type ContributorFacts = Omit<Contributor, 'nameSearch'>;
export const contributorMerges = sqliteTable('contributor_merges', {
  duplicateId: text('duplicate_id').primaryKey(),
  duplicateNameSearch: text('duplicate_name_search').notNull(),
  canonicalId: text('canonical_id').notNull().references(() => contributors.id),
  operationId: text('operation_id').notNull(),
  canonical: text('canonical', { mode: 'json' }).$type<ContributorFacts>().notNull(),
  duplicate: text('duplicate', { mode: 'json' }).$type<ContributorFacts>().notNull(),
  mergedAt: text('merged_at').notNull(),
}, table => [
  uniqueIndex('contributor_merges_name_uidx').on(table.duplicateNameSearch),
  index('contributor_merges_canonical_idx').on(table.canonicalId),
]);

// Staging is private. No references to the proposed domain records until commit.
export interface ImportReceipt {
  id: string;
  completedAt: string;
  rows: {
    number: number;
    workId: string;
    editionId: string;
    entryId: string;
    createdWork: boolean;
    createdEdition: boolean;
    createdEntry: boolean;
    holdingId?: string;
    attemptId?: string;
    sessionIds: string[];
  }[];
}

export const importBatches = sqliteTable('import_batches', {
  receipt: text('receipt', { mode: 'json' }).$type<ImportReceipt>(),
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  rows: text('rows', { mode: 'json' }).$type<Record<string, string>[]>().notNull(),
  choices: text('choices', { mode: 'json' }).$type<Record<number, string>>().notNull(),
  revision: integer('revision').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, table => [index('import_batches_user_created_idx').on(table.userId, table.createdAt)]);

// Frozen facts for Data Export v1 and unresolved history. Neither private
// history nor archived completion evidence participates in current totals.
export const readerArchive = sqliteTable('reader_archive', {
  kind: text('kind', { enum: ['books','readingSessions','catalogLinks','libraryLinks','readingLinks','claims'] }).notNull(),
  sourceId: text('source_id').notNull(),
  ownerId: text('owner_id').references(() => user.id, { onDelete: 'cascade' }),
  relatedOwnerId: text('related_owner_id').references(() => user.id, { onDelete: 'cascade' }),
  visible: integer('visible', { mode: 'boolean' }).notNull(),
  reason: text('reason'),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
}, table => [
  uniqueIndex('reader_archive_source').on(table.kind, table.sourceId),
  index('reader_archive_owner').on(table.ownerId, table.kind),
  index('reader_archive_related').on(table.relatedOwnerId),
  check('archive_json', sql`json_valid(payload)`),
  check('archive_visibility', sql`visible=0 OR (visible=1 AND owner_id IS NOT NULL AND related_owner_id IS NULL)`),
]);
