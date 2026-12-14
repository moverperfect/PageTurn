import type { ImportWrites } from './import-commit';
import { activeMilliseconds } from './live-time';
import { SQLiteAsyncDialect } from 'drizzle-orm/sqlite-core';
// Types for our book and reading session data
import { eq, and, or, sql, inArray, asc, desc, lt, exists, notExists, getTableColumns, isNull, isNotNull, count, sum, type SQL } from 'drizzle-orm';
import { getDbClient } from './db-client';
import {
  adaptationSources,
  attemptSessions,
  books,
  catalogDrafts,
  catalogProposals,
  user,
  targets,
  type CatalogChange,
  type RecordChange,
  catalogProviderCache,
  contributions,
  contributors,
  contributorMerges,
  editionContents,
  editionIdentifiers,
  costConversions,
  editions,
  holdingPeriods,
  importBatches,
  type ImportReceipt,
  legacyCatalogLinks,
  legacyLibraryLinks,
  legacyReadingLinks,
  libraryEntries,
  liveCaptures,
  type LiveCapture,
  attemptEditions,
  type LiveTiming,
  readingAttempts,
  readingSessions,
  recommendations,
  subjects,
  works,
  workMerges,
  editionMerges,
  workSubjects,
  type Book,
  type Contribution,
  type Contributor,
  type Edition,
  type EditionContent,
  type EditionIdentifier,
  type CostConversion,
  type HoldingPeriod,
  type LegacyCatalogLink,
  type LegacyLibraryLink,
  type LibraryEntry,
  type Recommendation,
  type Work,
} from './schema';
import { v4 as uuidv4 } from 'uuid';

const WORK_SEARCH_LIMIT = 50;

// D1 binds at most 100 parameters per statement.
const D1_MAX_BOUND_PARAMETERS = 100;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/**
 * Runs a query over an `IN` list of `ids` in batches D1 accepts and
 * concatenates the rows. `otherParameters` counts any further values the
 * query binds, so each batch stays within D1's limit. Each ID's rows come
 * from one batch, so per-ID ordering from the query is kept.
 */
async function selectInBatches<T>(
  ids: string[],
  query: (batch: string[]) => Promise<T[]>,
  otherParameters = 0
): Promise<T[]> {
  const unique = [...new Set(ids)];
  return (
    await Promise.all(chunk(unique, D1_MAX_BOUND_PARAMETERS - otherParameters).map(query))
  ).flat();
}

export function foldSearchText(value: string): string {
  // toLowerCase() maps Greek final sigma (ΟΣ → ος) but not a lone Σ → σ,
  // and leaves ß distinct from ss. Fold those so caseless keys match.
  return value.normalize('NFC').toLowerCase().replaceAll('ß', 'ss').replaceAll('ς', 'σ');
}

/**
 * Inserts a Work and returns the persisted record with a generated ID.
 *
 * Persists `titleSearch` as the NFC-normalized, lowercased title (with final
 * sigma folded to σ) so catalog search can filter in D1 without loading the
 * full table.
 */
export async function insertWork(
  workData: Omit<Work, 'id' | 'titleSearch'>,
  env: Env,
  creatorId: string | null,
  adaptationOf?: string
): Promise<Work> {
  const newWork: Work = {
    ...workData,
    id: uuidv4(),
    titleSearch: foldSearchText(workData.title),
  };

  try {
    const db = getDbClient(env);
    const insert = db.insert(works).values(newWork);
    const draft = creatorId ? [db.insert(catalogDrafts).values({ id: uuidv4(), workId: newWork.id, creatorId })] : [];
    const source = adaptationOf ? [db.insert(adaptationSources).values({
      id: uuidv4(), workId: newWork.id, sourceWorkId: canonicalWorkId(adaptationOf),
    })] : [];
    await db.batch([insert, ...draft, ...source]);
    return newWork;
  } catch (error) {
    console.error('Error adding work:', error);
    throw new Error(`Failed to add work: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

// Resolve inside writes as well as during validation. A merge may commit
// after the request reads its Work but before its INSERT reaches D1.
function canonicalWorkId(id: string) {
  return sql<string>`COALESCE((SELECT canonical_id FROM work_merges WHERE duplicate_id=${id}), ${id})`;
}

export async function resolveWorkIds(ids: string[], env: Env): Promise<string[]> {
  const db = getDbClient(env);
  const redirects = await selectInBatches(ids, batch =>
    db.select({ from: workMerges.duplicateId, to: workMerges.canonicalId }).from(workMerges)
      .where(inArray(workMerges.duplicateId, batch)));
  const canonical = new Map(redirects.map(row => [row.from, row.to]));
  return ids.map(id => canonical.get(id) ?? id);
}

export async function resolveWorkId(id: string, env: Env) {
  return (await resolveWorkIds([id], env))[0];
}

// The preview fingerprint deliberately excludes private references. Recompute
// these same ordered facts in the write transaction to reject stale previews.
const mergeFacts = `SELECT json_object(
  'canonical', json_object('id', k.id, 'title', k.title, 'firstPublicationDate', k.first_publication_date),
  'duplicate', json_object('id', d.id, 'title', d.title, 'firstPublicationDate', d.first_publication_date),
  'contents', (SELECT json_group_array(json_array(id, work_id, edition_id, start_position, end_position, abridged, sort_order))
    FROM (SELECT * FROM edition_contents WHERE work_id IN (k.id,d.id) ORDER BY id)),
  'credits', (SELECT json_group_array(json_array(id, work_id, contributor_id, role))
    FROM (SELECT * FROM contributions WHERE work_id IN (k.id,d.id) ORDER BY id)),
  'subjects', (SELECT json_group_array(json_array(id, work_id, subject_id, provenance, name))
    FROM (SELECT s.*, t.name FROM work_subjects s JOIN subjects t ON t.id=s.subject_id
      WHERE s.work_id IN (k.id,d.id) ORDER BY s.id)),
  'adaptations', (SELECT json_group_array(json_array(id, work_id, source_work_id))
    FROM (SELECT * FROM adaptation_sources WHERE work_id IN (k.id,d.id) OR source_work_id IN (k.id,d.id) ORDER BY id))
) AS facts FROM works k, works d WHERE k.id=? AND d.id=? AND k.id<>d.id`;

export function getWorkMergeFacts(keep: string, retire: string, env: Env) {
  return env.DB.prepare(mergeFacts).bind(keep, retire).first<string>('facts');
}

export async function getWorkMerges(env: Env) {
  const { operationId, ...fields } = getTableColumns(workMerges);
  return getDbClient(env).select(fields).from(workMerges).orderBy(desc(workMerges.mergedAt));
}

export async function commitWorkMerge(keep: string, retire: string, facts: string, conflicts: string[], env: Env) {
  const db = env.DB;
  const operation = uuidv4();
  // A path between the Works would become an Adaptation cycle. Check that
  // and the partial unique Attempt key in the same snapshot as the move.
  const claim = db.prepare(`WITH RECURSIVE
    pair(k,d) AS (VALUES (?,?)),
    ancestors(id) AS (
      SELECT source_work_id FROM adaptation_sources, pair WHERE work_id IN (k,d)
      UNION SELECT a.source_work_id FROM ancestors p JOIN adaptation_sources a ON a.work_id=p.id
    ), snapshot AS (${mergeFacts})
    INSERT INTO work_merges (duplicate_id,canonical_id,original_canonical_id,operation_id,canonical_title,
      canonical_date,duplicate_title,duplicate_date,conflicts,merged_at)
    SELECT d,k,k,?,json_extract(facts,'$.canonical.title'),json_extract(facts,'$.canonical.firstPublicationDate'),
      json_extract(facts,'$.duplicate.title'),json_extract(facts,'$.duplicate.firstPublicationDate'),?,?
    FROM pair,snapshot WHERE facts=?
      AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id IN (k,d))
      AND NOT EXISTS (SELECT 1 FROM reading_attempts WHERE work_id IN (k,d)
        AND status IN ('not_started','currently_reading') GROUP BY user_id HAVING COUNT(*)>1)`)
    .bind(keep, retire, keep, retire, operation, JSON.stringify(conflicts), new Date().toISOString(), facts);

  // Gate every statement on this invocation's successful claim. A competing
  // merge, stale preview or private conflict makes the entire batch a no-op.
  const source = '(SELECT duplicate_id FROM work_merges WHERE duplicate_id=? AND operation_id=?)';
  const move = (query: string) => db.prepare(query).bind(keep, retire, operation);
  const [result] = await db.batch([
    claim,
    move(`DELETE FROM edition_contents WHERE edition_id IN (SELECT edition_id FROM edition_contents WHERE work_id=?)
      AND work_id=${source}`),
    move(`DELETE FROM contributions WHERE (contributor_id,role) IN
      (SELECT contributor_id,role FROM contributions WHERE work_id=?) AND work_id=${source}`),
    move(`DELETE FROM work_subjects WHERE subject_id IN (SELECT subject_id FROM work_subjects WHERE work_id=?)
      AND work_id=${source}`),
    move(`DELETE FROM adaptation_sources WHERE source_work_id IN
      (SELECT source_work_id FROM adaptation_sources WHERE work_id=?) AND work_id=${source}`),
    move(`DELETE FROM adaptation_sources WHERE work_id IN
      (SELECT work_id FROM adaptation_sources WHERE source_work_id=?) AND source_work_id=${source}`),
    move(`UPDATE adaptation_sources SET source_work_id=? WHERE source_work_id=${source}`),
    ...['edition_contents','contributions','work_subjects','adaptation_sources','recommendations',
      'reading_attempts','legacy_catalog_links','legacy_library_links'].map(table =>
      move(`UPDATE ${table} SET work_id=? WHERE work_id=${source}`)),
    move(`UPDATE work_merges SET canonical_id=? WHERE canonical_id=${source}`),
    move(`DELETE FROM catalog_drafts WHERE work_id=? AND ${source} IS NOT NULL`),
    db.prepare(`DELETE FROM works WHERE id=${source}`).bind(retire, operation),
  ]);
  return result.meta.changes === 1;
}

/**
 * Retrieves a Work by its unique ID.
 */
export async function getWorkById(id: string, env: Env): Promise<Work | undefined> {
  try {
    const db = getDbClient(env);
    const results = await db.select().from(works).where(eq(works.id, canonicalWorkId(id))).limit(1);
    return results[0];
  } catch (error) {
    console.error('Error getting work by ID:', error);
    throw new Error(`Failed to retrieve work: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves the Works with the given IDs; missing IDs are simply absent.
 */
export async function getWorksByIds(ids: string[], env: Env): Promise<Work[]> {
  if (ids.length === 0) {
    return [];
  }
  try {
    const db = getDbClient(env);
    return await selectInBatches(ids, (batch) =>
      db.select().from(works).where(inArray(works.id, batch))
    );
  } catch (error) {
    console.error('Error getting works by ID:', error);
    throw new Error(`Failed to retrieve works: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Searches locally stored Works by title substring.
 *
 * Matching uses the persisted NFC-lowercase `titleSearch` key (final sigma
 * folded to σ) so D1 can filter without SQLite `lower()` or loading the full
 * catalog into the Worker. D1 rejects LIKE patterns longer than 50 characters,
 * so substring matching uses `instr` instead of `LIKE`. A btree cannot serve
 * substring `instr`; FTS5 is follow-on. An empty query returns a title-ordered
 * page rather than every row. Results are always bounded with LIMIT 50.
 * `excludeEditionId` leaves out Works already in that Edition before the limit.
 */
export async function searchWorks(
  query: string,
  env: Env,
  options: { excludeEditionId?: string } = {}
): Promise<Work[]> {
  try {
    const db = getDbClient(env);
    const needle = foldSearchText(query.trim());
    const { excludeEditionId } = options;
    return await db
      .select()
      .from(works)
      .where(
        and(
          needle ? sql`instr(${works.titleSearch}, ${needle}) > 0` : undefined,
          excludeEditionId
            ? notExists(
                db
                  .select({ workId: editionContents.workId })
                  .from(editionContents)
                  .where(
                    and(
                      eq(editionContents.editionId, excludeEditionId),
                      eq(editionContents.workId, works.id)
                    )
                  )
              )
            : undefined
        )
      )
      .orderBy(asc(works.title))
      .limit(WORK_SEARCH_LIMIT);
  } catch (error) {
    console.error('Error searching works:', error);
    throw new Error(`Failed to search works: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export type EditionContentInput = Pick<
  EditionContent,
  'workId' | 'startPosition' | 'endPosition' | 'abridged'
>;

/**
 * Inserts an Edition and its ordered Edition Contents in one D1 batch. Each
 * content's sort order is its position in `contents`.
 */
export async function insertEditionWithContents(
  editionData: Omit<Edition, 'id'>,
  contents: EditionContentInput[],
  env: Env,
  creatorId: string | null
): Promise<{ edition: Edition; contents: EditionContent[] } | null> {
  const edition: Edition = {
    ...editionData,
    id: uuidv4(),
  };
  const rows: EditionContent[] = contents.map((content, sortOrder) => ({
    ...content,
    id: uuidv4(),
    editionId: edition.id,
    sortOrder,
  }));

  try {
    const db = getDbClient(env);
    // The canonical ID expression binds the Work ID twice. Resolve it in
    // the batch and return the actual saved IDs, including across chunks.
    const bindingsPerRow = Object.keys(getTableColumns(editionContents)).length + 1;
    const inserts = chunk(rows, Math.floor(D1_MAX_BOUND_PARAMETERS / bindingsPerRow)).map(batch =>
      db.insert(editionContents).values(batch.map(row => ({
        ...row, workId: canonicalWorkId(row.workId),
      }))).returning()
    );
    const results = await db.batch([
      db.insert(editions).values(edition),
      ...(creatorId ? [db.insert(catalogDrafts).values({ id: uuidv4(), editionId: edition.id, creatorId })] : []),
      ...inserts,
    ]);
    const saved = results.slice(-inserts.length).flat() as EditionContent[];
    return { edition, contents: saved.sort((a, b) => a.sortOrder - b.sortOrder) };
  } catch (error) {
    // Two separately validated Works can become one just before the batch.
    // The unique index rolls back the Edition, its draft and all chunks.
    if (error instanceof Error && error.message.includes('UNIQUE constraint failed: edition_contents.edition_id, edition_contents.work_id')) {
      return null;
    }
    console.error('Error adding edition:', error);
    throw new Error(`Failed to add edition: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

function canonicalEditionId(id: string) {
  return sql<string>`COALESCE((SELECT canonical_id FROM edition_merges WHERE duplicate_id=${id}), ${id})`;
}

/**
 * Retrieves an Edition by its unique ID.
 */
export async function getEditionById(id: string, env: Env): Promise<Edition | undefined> {
  try {
    const db = getDbClient(env);
    const results = await db.select().from(editions).where(eq(editions.id, canonicalEditionId(id))).limit(1);
    return results[0];
  } catch (error) {
    console.error('Error getting edition by ID:', error);
    throw new Error(`Failed to retrieve edition: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves Edition Contents for an Edition, ordered for display.
 */
export async function getEditionContents(
  editionId: string,
  env: Env
): Promise<EditionContent[]> {
  try {
    const db = getDbClient(env);
    return await db
      .select()
      .from(editionContents)
      .where(eq(editionContents.editionId, editionId))
      .orderBy(asc(editionContents.sortOrder));
  } catch (error) {
    console.error('Error getting edition contents:', error);
    throw new Error(`Failed to retrieve edition contents: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves Editions that contain a Work, ordered by displayed title with
 * untitled Editions last.
 */
export async function getEditionsForWork(
  workId: string,
  env: Env
): Promise<(Edition & { abridged: boolean; workStart: number | null; workEnd: number | null })[]> {
  try {
    const db = getDbClient(env);
    return await db
      .select({
        id: editions.id,
        displayedTitle: editions.displayedTitle,
        language: editions.language,
        publisher: editions.publisher,
        publicationDate: editions.publicationDate,
        format: editions.format,
        progressUnit: editions.progressUnit,
        coverUrl: editions.coverUrl,
        editionLength: editions.editionLength,
        workStart: editionContents.startPosition,
        // Match progressBounds below. Neighbouring Works cannot supply missing bounds.
        workEnd: sql<number | null>`CASE WHEN
          (${editionContents.startPosition} IS NOT NULL AND ${editionContents.endPosition} IS NOT NULL)
          OR NOT EXISTS (SELECT 1 FROM edition_contents other
            WHERE other.edition_id = ${editions.id} AND other.work_id <> ${editionContents.workId})
          THEN COALESCE(${editionContents.endPosition}, ${editions.editionLength}) END`,
        abridged: editionContents.abridged,
      })
      .from(editions)
      .innerJoin(editionContents, eq(editionContents.editionId, editions.id))
      .where(eq(editionContents.workId, workId))
      .orderBy(
        sql`${editions.displayedTitle} IS NULL`,
        sql`${editions.displayedTitle} COLLATE NOCASE`,
        asc(editions.id)
      );
  } catch (error) {
    console.error('Error getting editions for work:', error);
    throw new Error(`Failed to retrieve editions: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export interface AdaptationLinks {
  adaptedFrom: Pick<Work, 'id' | 'title'>[];
  adaptations: Pick<Work, 'id' | 'title'>[];
}

/**
 * Retrieves, for each Work, the source Works it adapts and the Adaptations of
 * it, each ordered by title.
 */
export async function getAdaptationLinksForWorks(
  workIds: string[],
  env: Env
): Promise<Map<string, AdaptationLinks>> {
  const links = new Map<string, AdaptationLinks>(
    workIds.map((id) => [id, { adaptedFrom: [], adaptations: [] }])
  );
  if (workIds.length === 0) {
    return links;
  }
  try {
    const db = getDbClient(env);
    // Rows keyed by `key`, naming the Work at the other end of each link.
    type LinkColumn = typeof adaptationSources.workId | typeof adaptationSources.sourceWorkId;
    const linked = (key: LinkColumn, other: LinkColumn) =>
      selectInBatches(workIds, (batch) =>
        db
          .select({ workId: key, id: works.id, title: works.title })
          .from(adaptationSources)
          .innerJoin(works, eq(works.id, other))
          .where(inArray(key, batch))
          .orderBy(asc(works.title))
      );
    const [sources, adaptations] = await Promise.all([
      linked(adaptationSources.workId, adaptationSources.sourceWorkId),
      linked(adaptationSources.sourceWorkId, adaptationSources.workId),
    ]);
    for (const { workId, id, title } of sources) {
      links.get(workId)?.adaptedFrom.push({ id, title });
    }
    for (const { workId, id, title } of adaptations) {
      links.get(workId)?.adaptations.push({ id, title });
    }
    return links;
  } catch (error) {
    console.error('Error getting adaptation links:', error);
    throw new Error(`Failed to retrieve adaptation links: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export class IdentifierConflictError extends Error {
  constructor(
    message: string,
    readonly existingEditionId: string
  ) {
    super(message);
    this.name = 'IdentifierConflictError';
  }
}

/**
 * Retrieves typed identifiers for an Edition.
 */
export async function getIdentifiersForEdition(
  editionId: string,
  env: Env
): Promise<EditionIdentifier[]> {
  try {
    const db = getDbClient(env);
    return await db
      .select()
      .from(editionIdentifiers)
      .where(eq(editionIdentifiers.editionId, editionId))
      .orderBy(asc(editionIdentifiers.namespace), asc(editionIdentifiers.value));
  } catch (error) {
    console.error('Error getting edition identifiers:', error);
    throw new Error(`Failed to retrieve identifiers: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Finds an identifier by namespace and normalized value.
 */
export async function findIdentifier(
  namespace: EditionIdentifier['namespace'],
  valueNormalized: string,
  env: Env
): Promise<EditionIdentifier | undefined> {
  try {
    const db = getDbClient(env);
    const results = await db
      .select()
      .from(editionIdentifiers)
      .where(
        and(
          eq(editionIdentifiers.namespace, namespace),
          eq(editionIdentifiers.valueNormalized, valueNormalized)
        )
      )
      .limit(1);
    return results[0];
  } catch (error) {
    console.error('Error finding identifier:', error);
    throw new Error(`Failed to find identifier: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Finds identifiers whose normalized value matches, any namespace.
 */
export async function findIdentifiersByNormalizedValue(
  valueNormalized: string,
  env: Env
): Promise<EditionIdentifier[]> {
  try {
    const db = getDbClient(env);
    return await db
      .select()
      .from(editionIdentifiers)
      .where(eq(editionIdentifiers.valueNormalized, valueNormalized))
      .orderBy(asc(editionIdentifiers.namespace));
  } catch (error) {
    console.error('Error finding identifiers by value:', error);
    throw new Error(`Failed to find identifier: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Assigns a typed identifier to an Edition. Conflicting values are rejected.
 */
export async function insertEditionIdentifier(
  identifier: Omit<EditionIdentifier, 'id'>,
  env: Env
): Promise<EditionIdentifier> {
  const existing = await findIdentifier(identifier.namespace, identifier.valueNormalized, env);
  if (existing) {
    if (existing.editionId === identifier.editionId) {
      return existing;
    }
    throw new IdentifierConflictError(
      'That identifier is already assigned to another Edition',
      existing.editionId
    );
  }

  const row: EditionIdentifier = {
    ...identifier,
    id: uuidv4(),
  };

  try {
    const db = getDbClient(env);
    await db.insert(editionIdentifiers).values(row);
    return row;
  } catch (error) {
    const raced = await findIdentifier(identifier.namespace, identifier.valueNormalized, env);
    if (raced) {
      if (raced.editionId === identifier.editionId) {
        return raced;
      }
      throw new IdentifierConflictError(
        'That identifier is already assigned to another Edition',
        raced.editionId
      );
    }
    console.error('Error adding identifier:', error);
    throw new Error(`Failed to add identifier: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export interface SubjectClassification {
  id: string;
  name: string;
  provenance: string | null;
}

/**
 * Retrieves Subject classifications for many Works.
 */
export async function getSubjectClassificationsForWorks(
  workIds: string[],
  env: Env
): Promise<Map<string, SubjectClassification[]>> {
  const classified = new Map<string, SubjectClassification[]>();
  if (workIds.length === 0) {
    return classified;
  }

  try {
    const db = getDbClient(env);
    const rows = await selectInBatches(workIds, (batch) =>
      db
        .select({
          workId: workSubjects.workId,
          id: subjects.id,
          name: subjects.name,
          provenance: workSubjects.provenance,
        })
        .from(workSubjects)
        .innerJoin(subjects, eq(subjects.id, workSubjects.subjectId))
        .where(inArray(workSubjects.workId, batch))
        .orderBy(asc(subjects.name))
    );

    for (const id of workIds) {
      classified.set(id, []);
    }
    for (const row of rows) {
      classified.get(row.workId)?.push({
        id: row.id,
        name: row.name,
        provenance: row.provenance ?? null,
      });
    }
    return classified;
  } catch (error) {
    console.error('Error getting subject classifications:', error);
    throw new Error(`Failed to retrieve subjects: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export interface ContributionCredit {
  id: string;
  role: Contribution['role'];
  contributor: { id: string; name: string };
}

function canonicalContributorId(id: string) {
  return sql<string>`COALESCE((SELECT canonical_id FROM contributor_merges WHERE duplicate_id=${id}), ${id})`;
}

export async function contributorMergeChoices(query: string, env: Env) {
  const key = foldSearchText(query);
  return getDbClient(env).select({ id: contributors.id, title: contributors.name }).from(contributors)
    .where(sql`${contributors.id}=${query} OR instr(${contributors.nameSearch}, ${key}) > 0`)
    .orderBy(sql`(${contributors.id}=${query}) DESC`, contributors.nameSearch).limit(50);
}

export async function getContributorById(id: string, env: Env) {
  return getDbClient(env).select().from(contributors).where(eq(contributors.id, canonicalContributorId(id))).get();
}

export async function updateContributorGender(
  id: string,
  facts: Pick<Contributor, 'gender' | 'genderProvenance'>,
  env: Env
) {
  return getDbClient(env).update(contributors).set(facts).where(eq(contributors.id, canonicalContributorId(id))).returning().get();
}

export async function getContributionById(
  id: string,
  env: Env
): Promise<Contribution | undefined> {
  try {
    const db = getDbClient(env);
    const results = await db
      .select()
      .from(contributions)
      .where(eq(contributions.id, id))
      .limit(1);
    return results[0];
  } catch (error) {
    console.error('Error getting contribution:', error);
    throw new Error(`Failed to retrieve contribution: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

const PROVIDER_CACHE_TTL_SECONDS = 60 * 60;

export async function getProviderCache(
  cacheKey: string,
  env: Env
): Promise<string | null> {
  try {
    const db = getDbClient(env);
    const rows = await db
      .select()
      .from(catalogProviderCache)
      .where(eq(catalogProviderCache.cacheKey, cacheKey))
      .limit(1);
    const row = rows[0];
    if (!row) {
      return null;
    }
    if (Math.floor(Date.now() / 1000) - row.fetchedAt > PROVIDER_CACHE_TTL_SECONDS) {
      await db.delete(catalogProviderCache).where(eq(catalogProviderCache.cacheKey, cacheKey));
      return null;
    }
    return row.payload;
  } catch (error) {
    console.error('Error reading provider cache:', error);
    return null;
  }
}

export async function setProviderCache(
  cacheKey: string,
  payload: string,
  env: Env
): Promise<void> {
  try {
    const db = getDbClient(env);
    const fetchedAt = Math.floor(Date.now() / 1000);
    await db
      .delete(catalogProviderCache)
      .where(lt(catalogProviderCache.fetchedAt, fetchedAt - PROVIDER_CACHE_TTL_SECONDS));
    await db
      .insert(catalogProviderCache)
      .values({ cacheKey, payload, fetchedAt })
      .onConflictDoUpdate({
        target: catalogProviderCache.cacheKey,
        set: { payload, fetchedAt },
      });
  } catch (error) {
    console.error('Error writing provider cache:', error);
  }
}

async function creditsWhere(
  column: typeof contributions.workId | typeof contributions.editionId,
  ids: string[],
  env: Env
): Promise<Map<string, ContributionCredit[]>> {
  const credits = new Map<string, ContributionCredit[]>();
  if (ids.length === 0) {
    return credits;
  }

  const db = getDbClient(env);
  const rows = await selectInBatches(ids, (batch) =>
    db
      .select({
        targetId: column,
        id: contributions.id,
        role: contributions.role,
        contributorId: contributors.id,
        contributorName: contributors.name,
      })
      .from(contributions)
      .innerJoin(contributors, eq(contributors.id, contributions.contributorId))
      .where(inArray(column, batch))
      .orderBy(asc(contributions.role), asc(contributors.name))
  );

  for (const id of ids) {
    credits.set(id, []);
  }
  for (const row of rows) {
    if (!row.targetId) {
      continue;
    }
    credits.get(row.targetId)?.push({
      id: row.id,
      role: row.role,
      contributor: { id: row.contributorId, name: row.contributorName },
    });
  }
  return credits;
}

export async function getCreditsForWorks(
  workIds: string[],
  env: Env
): Promise<Map<string, ContributionCredit[]>> {
  return creditsWhere(contributions.workId, workIds, env);
}

export async function getCreditsForEdition(
  editionId: string,
  env: Env
): Promise<ContributionCredit[]> {
  return (await creditsWhere(contributions.editionId, [editionId], env)).get(editionId) ?? [];
}

export interface LibraryEntryFilter {
  id?: string;
  editionId?: string;
}

/**
 * Adds a Library Entry for a Reader and Edition unless they already have one,
 * and reports whether it was added. The unique (Reader, Edition) index makes a
 * repeated or concurrent add leave the one enduring entry in place.
 */
export async function insertLibraryEntryIfMissing(
  userId: string,
  editionId: string,
  env: Env
): Promise<boolean> {
  try {
    const db = getDbClient(env);
    const inserted = await db
      .insert(libraryEntries)
      .values({ id: uuidv4(), userId, editionId: canonicalEditionId(editionId), createdAt: new Date() })
      .onConflictDoNothing({ target: [libraryEntries.userId, libraryEntries.editionId] })
      .returning({ id: libraryEntries.id });
    return inserted.length > 0;
  } catch (error) {
    console.error('Error adding library entry:', error);
    throw new Error(`Failed to add library entry: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

function libraryEntryConditions(userId: string, filter: LibraryEntryFilter) {
  return and(
    eq(libraryEntries.userId, userId),
    filter.id !== undefined ? eq(libraryEntries.id, filter.id) : undefined,
    filter.editionId !== undefined ? eq(libraryEntries.editionId, canonicalEditionId(filter.editionId)) : undefined
  );
}

/**
 * Retrieves a Reader's Library Entries with their Editions, most recently
 * added first. `filter` narrows to one entry or one Edition; entries owned by
 * other Readers are never returned.
 */
export async function getLibraryEntriesForReader(
  userId: string,
  env: Env,
  filter: LibraryEntryFilter = {}
): Promise<{ entry: LibraryEntry; edition: Edition }[]> {
  try {
    const db = getDbClient(env);
    // deferred: returns the whole Library unpaged; page by (created_at, id),
    // which library_entries_user_created_idx serves, once a Library reaches
    // thousands of entries.
    return await db
      .select({ entry: libraryEntries, edition: editions })
      .from(libraryEntries)
      .innerJoin(editions, eq(editions.id, libraryEntries.editionId))
      .where(libraryEntryConditions(userId, filter))
      .orderBy(desc(libraryEntries.createdAt), asc(libraryEntries.id));
  } catch (error) {
    console.error('Error getting library entries:', error);
    throw new Error(`Failed to retrieve library entries: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves the Works contained in the Editions of a Reader's Library Entries
 * that match `filter`, keyed by Edition ID in Edition Content order. Joining
 * through the Reader's entries keeps the query free of an unbounded `IN` list.
 */
export async function getLibraryWorksByEdition(
  userId: string,
  env: Env,
  filter: LibraryEntryFilter = {}
): Promise<Map<string, Pick<Work, 'id' | 'title'>[]>> {
  try {
    const db = getDbClient(env);
    const rows = await db
      .select({ editionId: editionContents.editionId, id: works.id, title: works.title })
      .from(libraryEntries)
      .innerJoin(editionContents, eq(editionContents.editionId, libraryEntries.editionId))
      .innerJoin(works, eq(works.id, editionContents.workId))
      .where(libraryEntryConditions(userId, filter))
      .orderBy(asc(editionContents.editionId), asc(editionContents.sortOrder));
    const byEdition = new Map<string, Pick<Work, 'id' | 'title'>[]>();
    for (const { editionId, id, title } of rows) {
      byEdition.set(editionId, [...(byEdition.get(editionId) ?? []), { id, title }]);
    }
    return byEdition;
  } catch (error) {
    console.error('Error getting library works:', error);
    throw new Error(`Failed to retrieve library works: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Permanently deletes a Reader's Library Entry and, by cascade, its Holding
 * Periods. For mistaken entries and erasure only: ending a Holding never
 * deletes. Returns false for missing entries and entries with reading activity.
 */
export async function deleteLibraryEntryForReader(
  userId: string,
  id: string,
  env: Env
): Promise<boolean> {
  try {
    const db = getDbClient(env);
    const deleted = await db
      .delete(libraryEntries)
      .where(and(eq(libraryEntries.userId, userId), eq(libraryEntries.id, id), sql`NOT EXISTS (
        SELECT 1 FROM attempt_editions pair
        JOIN reading_attempts a ON a.id = pair.attempt_id
        JOIN attempt_sessions s ON s.attempt_edition_id = pair.id
        WHERE a.user_id = ${userId} AND pair.edition_id = library_entries.edition_id
      )`))
      .returning({ id: libraryEntries.id });
    return deleted.length > 0;
  } catch (error) {
    console.error('Error deleting library entry:', error);
    throw new Error(`Failed to delete library entry: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export async function insertHoldingPeriod(
  holding: Pick<
    HoldingPeriod,
    'libraryEntryId' | 'type' | 'startedOn' | 'acquisitionCostMinor' | 'acquisitionCurrency'
  >,
  env: Env
): Promise<HoldingPeriod> {
  const row: HoldingPeriod = {
    ...holding,
    id: uuidv4(),
    endedOn: null,
    endReason: null,
    createdAt: new Date(),
  };
  try {
    const db = getDbClient(env);
    await db.insert(holdingPeriods).values(row);
    return row;
  } catch (error) {
    console.error('Error adding holding period:', error);
    throw new Error(`Failed to add holding period: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves the Holding Periods of a Reader's Library Entries matching
 * `filter`, newest first. A `holdingId` narrows to one Holding; Holdings on
 * other Readers' entries are never returned.
 */
export async function getHoldingPeriodsForReader(
  userId: string,
  env: Env,
  filter: LibraryEntryFilter & { holdingId?: string } = {}
): Promise<HoldingPeriod[]> {
  try {
    const db = getDbClient(env);
    return await db
      .select({ holding: holdingPeriods })
      .from(holdingPeriods)
      .innerJoin(libraryEntries, eq(libraryEntries.id, holdingPeriods.libraryEntryId))
      .where(
        and(
          libraryEntryConditions(userId, filter),
          filter.holdingId !== undefined ? eq(holdingPeriods.id, filter.holdingId) : undefined
        )
      )
      .orderBy(desc(holdingPeriods.startedOn), desc(holdingPeriods.createdAt))
      .then((rows) => rows.map((row) => row.holding));
  } catch (error) {
    console.error('Error getting holding periods:', error);
    throw new Error(`Failed to retrieve holding periods: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Ends an active Holding Period. Returns false when it has already ended, so
 * an ended Holding keeps its original end date and reason.
 */
export async function endHoldingPeriod(
  id: string,
  /** The start date the end was checked against: a concurrent correction of it fails the end. */
  startedOn: string,
  end: Pick<HoldingPeriod, 'endedOn' | 'endReason'>,
  env: Env
): Promise<boolean> {
  try {
    const db = getDbClient(env);
    const updated = await db
      .update(holdingPeriods)
      .set(end)
      .where(and(eq(holdingPeriods.id, id), isNull(holdingPeriods.endedOn), eq(holdingPeriods.startedOn, startedOn)))
      .returning({ id: holdingPeriods.id });
    return updated.length > 0;
  } catch (error) {
    console.error('Error ending holding period:', error);
    throw new Error(`Failed to end holding period: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

type HoldingCorrection = Pick<
  HoldingPeriod,
  'startedOn' | 'endedOn' | 'endReason' | 'acquisitionCostMinor' | 'acquisitionCurrency'
>;

/**
 * Corrects a Holding Period's dates, end reason and Acquisition Cost, only
 * while every one of them is still as `read`, so a concurrent end or
 * correction is never overwritten. False when anything changed meanwhile.
 */
export async function correctHoldingPeriod(
  id: string,
  read: HoldingCorrection,
  correction: HoldingCorrection,
  env: Env
): Promise<boolean> {
  const db = getDbClient(env);
  const updated = await db
    .update(holdingPeriods)
    .set(correction)
    .where(
      and(
        eq(holdingPeriods.id, id),
        sql`${holdingPeriods.startedOn} IS ${read.startedOn}`,
        sql`${holdingPeriods.endedOn} IS ${read.endedOn}`,
        sql`${holdingPeriods.endReason} IS ${read.endReason}`,
        sql`${holdingPeriods.acquisitionCostMinor} IS ${read.acquisitionCostMinor}`,
        sql`${holdingPeriods.acquisitionCurrency} IS ${read.acquisitionCurrency}`
      )
    )
    .returning({ id: holdingPeriods.id });
  return updated.length > 0;
}

/**
 * A Reader's Acquisition Costs totalled per original currency, never across
 * currencies. Every Holding Period with a cost counts, ended or not.
 */
export async function getAcquisitionCostTotals(
  userId: string,
  env: Env
): Promise<{ currency: string; totalMinor: number; holdings: number }[]> {
  const db = getDbClient(env);
  const rows = await db
    .select({
      currency: holdingPeriods.acquisitionCurrency,
      totalMinor: sum(holdingPeriods.acquisitionCostMinor).mapWith(Number),
      holdings: count(),
    })
    .from(holdingPeriods)
    .innerJoin(libraryEntries, eq(libraryEntries.id, holdingPeriods.libraryEntryId))
    .where(and(eq(libraryEntries.userId, userId), isNotNull(holdingPeriods.acquisitionCurrency)))
    .groupBy(holdingPeriods.acquisitionCurrency)
    .orderBy(asc(holdingPeriods.acquisitionCurrency));
  return rows.map((row) => ({
    currency: row.currency!,
    totalMinor: row.totalMinor,
    holdings: row.holdings,
  }));
}

export async function insertCostConversion(
  conversion: Omit<CostConversion, 'id' | 'createdAt'>,
  env: Env
): Promise<CostConversion> {
  const row: CostConversion = { ...conversion, id: uuidv4(), createdAt: new Date() };
  const db = getDbClient(env);
  await db.insert(costConversions).values(row);
  return row;
}

/** A Reader's own cost conversions, newest first. */
export async function getCostConversionsForReader(
  userId: string,
  env: Env
): Promise<CostConversion[]> {
  const db = getDbClient(env);
  return db
    .select()
    .from(costConversions)
    .where(eq(costConversions.userId, userId))
    .orderBy(desc(costConversions.createdAt), desc(costConversions.id));
}

/**
 * Retrieves all books belonging to a specific user.
 *
 * @param userId - The unique identifier of the user whose books are being retrieved.
 * @returns A promise that resolves to an array of books owned by the specified user.
 *
 * @throws {Error} If a database error occurs while retrieving the books.
 */
export async function getAllBooksForUser(userId: string, env: Env): Promise<Book[]> {
  try {
    const db = getDbClient(env);
    return await db.select().from(books).where(eq(books.userId, userId));
  } catch (error) {
    console.error('Error getting all books for user:', error);
    throw new Error(`Failed to get all books for user: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves a book by its unique ID.
 *
 * @param id - The unique identifier of the book to retrieve.
 * @returns The book with the specified {@link id}, or undefined if not found.
 *
 * @throws {Error} If a database error occurs during retrieval.
 */
export async function getBookById(id: string, env: Env): Promise<Book | undefined> {
  try {
    const db = getDbClient(env);
    const results = await db.select().from(books).where(eq(books.id, id));
    return results[0];
  } catch (error) {
    console.error('Error getting book by ID:', error);
    throw new Error(`Failed to retrieve book: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

// A legacy book and its activity must agree on ownership, even on read-only routes.
function legacyActivity(env: Env) {
  return getDbClient(env).select(getTableColumns(readingSessions)).from(readingSessions)
    .innerJoin(books, and(eq(books.id, readingSessions.bookId), eq(books.userId, readingSessions.userId)));
}

export function getAllReadingSessionsForUser(userId: string, env: Env) {
  return legacyActivity(env).where(eq(readingSessions.userId, userId));
}

export function getReadingSessionsForBook(bookId: string, env: Env) {
  return legacyActivity(env).where(eq(readingSessions.bookId, bookId));
}

export async function getReadingSessionById(sessionId: string, env: Env) {
  const [session] = await legacyActivity(env).where(eq(readingSessions.id, sessionId));
  return session ?? null;
}

export async function getUnfinishedWorksForReader(readerId: string, env: Env) {
  // A retained Content Start Position alone is not evidence of reading.
  // UNION keeps an Edition used and held (even in several copies) unique.
  const rows = await getDbClient(env).select({
    id: readingAttempts.id, workId: works.id, title: works.title, status: readingAttempts.status, edition: editions,
  }).from(readingAttempts)
    .innerJoin(works, eq(works.id, readingAttempts.workId))
    .leftJoin(editions, sql`${readingAttempts.status} = 'currently_reading' AND ${editions.id} IN (
      SELECT p.edition_id FROM attempt_editions p WHERE p.attempt_id = ${readingAttempts.id}
        AND (p.prior_page > 0 OR EXISTS (SELECT 1 FROM attempt_sessions s WHERE s.attempt_edition_id = p.id))
      UNION
      SELECT c.edition_id FROM edition_contents c
        JOIN library_entries l ON l.edition_id = c.edition_id
        JOIN holding_periods h ON h.library_entry_id = l.id
        WHERE c.work_id = ${works.id} AND l.user_id = ${readingAttempts.userId} AND h.ended_on IS NULL
    )`)
    .where(and(eq(readingAttempts.userId, readerId), inArray(readingAttempts.status, ['not_started', 'currently_reading'])))
    .orderBy(desc(readingAttempts.createdAt), desc(readingAttempts.id), asc(editions.format), asc(editions.id));

  return Array.from(Map.groupBy(rows, row => row.id).values(), group => {
    const { workId, title, status } = group[0];
    return { workId, title, status, editions: group.flatMap(row => row.edition ?? []) };
  });
}

// Let the partial unique index arbitrate concurrent creation requests.
export async function insertReadingAttempt(readerId: string, workId: string, env: Env) {
  const [attempt] = await getDbClient(env).insert(readingAttempts)
    .values({ id: uuidv4(), userId: readerId, workId: canonicalWorkId(workId), createdAt: new Date() })
    .onConflictDoNothing()
    .returning();
  return attempt;
}


export interface AttemptOutcome {
  status: 'finished' | 'abandoned';
  startedOn: string | null;
  endedOn: string;
  finishingSessionId: string | null;
}

// Determine the interval and check every Reading Session in the same write.
// A concurrent log must either fit the interval or prevent this decision.
export async function recordAttemptOutcome(readerId: string, id: string, outcome: AttemptOutcome, env: Env) {
  const { startedOn, endedOn, finishingSessionId } = outcome;
  const history = sql`FROM attempt_sessions s JOIN attempt_editions pair ON pair.id = s.attempt_edition_id
    WHERE pair.attempt_id = ${id}`;
  const [saved] = await getDbClient(env).update(readingAttempts).set({
    ...outcome,
    startedOn: startedOn ?? sql`(SELECT MIN(s.reading_date) ${history})`,
  }).where(and(
    eq(readingAttempts.id, id),
    eq(readingAttempts.userId, readerId),
    inArray(readingAttempts.status, ['not_started', 'currently_reading']),
    sql`NOT EXISTS (SELECT 1 FROM live_captures c, json_each(c.segments) segment
      WHERE c.user_id = ${readerId} AND json_extract(segment.value, '$.attemptId') = ${id})`,
    startedOn === null ? sql`EXISTS (SELECT 1 ${history})` : undefined,
    sql`NOT EXISTS (SELECT 1 ${history} AND (s.reading_date < ${startedOn} OR s.reading_date > ${endedOn}))`,
    finishingSessionId === null ? undefined : sql`EXISTS (SELECT 1 ${history}
      AND s.id = ${finishingSessionId} AND s.reading_date = ${endedOn})`
  )).returning();
  return saved;
}

export type ReadingAttemptFilter = { id?: string; workId?: string };

export async function getReadingAttemptsForReader(readerId: string, env: Env, filter: ReadingAttemptFilter) {
  return getDbClient(env).select({
    ...getTableColumns(readingAttempts),
    priorPage: sql<number | null>`(SELECT prior_page FROM attempt_editions
      WHERE attempt_id=reading_attempts.id AND prior_page IS NOT NULL)`,
  }).from(readingAttempts)
    .where(and(
      eq(readingAttempts.userId, readerId),
      filter.id !== undefined ? eq(readingAttempts.id, filter.id) : undefined,
      filter.workId !== undefined ? eq(readingAttempts.workId, filter.workId) : undefined
    ))
    .orderBy(desc(readingAttempts.createdAt), desc(readingAttempts.id));
}

/**
 * Records one Recommendation for a Reader and Work. Every call adds a new
 * record: several Recommendations for one Work are kept independently.
 */
export async function insertRecommendation(
  recommendation: Pick<Recommendation, 'userId' | 'workId' | 'source' | 'date'>,
  env: Env
): Promise<Recommendation> {
  const row: Recommendation = { ...recommendation, id: uuidv4(), createdAt: new Date() };
  try {
    const db = getDbClient(env);
    const [saved] = await db.insert(recommendations).values({
      ...row, workId: canonicalWorkId(row.workId),
    }).returning();
    return saved;
  } catch (error) {
    console.error('Error adding recommendation:', error);
    throw new Error(`Failed to add recommendation: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Retrieves a Reader's own Recommendations, most recently recorded first.
 * `filter` narrows to one Recommendation or one Work; other Readers'
 * Recommendations are never returned.
 */
export async function getRecommendationsForReader(
  userId: string,
  env: Env,
  filter: { id?: string; workId?: string } = {}
): Promise<Recommendation[]> {
  try {
    const db = getDbClient(env);
    return await db
      .select()
      .from(recommendations)
      .where(
        and(
          eq(recommendations.userId, userId),
          filter.id ? eq(recommendations.id, filter.id) : undefined,
          filter.workId ? eq(recommendations.workId, filter.workId) : undefined
        )
      )
      .orderBy(desc(recommendations.createdAt), desc(recommendations.id));
  } catch (error) {
    console.error('Error getting recommendations:', error);
    throw new Error(`Failed to retrieve recommendations: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

// Legacy catalog backfill (#267) ------------------------------------------

/** Legacy `books` rows the catalog backfill has not yet linked, by id. */
export async function getUnlinkedLegacyBooks(limit: number, env: Env): Promise<Book[]> {
  const db = getDbClient(env);
  const rows = await db
    .select({ book: books })
    .from(books)
    .leftJoin(legacyCatalogLinks, eq(legacyCatalogLinks.bookId, books.id))
    .where(isNull(legacyCatalogLinks.bookId))
    .orderBy(asc(books.id))
    .limit(limit);
  return rows.map((row) => row.book);
}

// Source names stay verbatim. Only their folded comparison keys follow Catalog Merges.
export async function canonicalAuthorKeys(keys: string[], env: Env) {
  const rows = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM contributor_merges) AS revision,
    json_group_array(COALESCE(c.name_search, n.value)) AS names
    FROM json_each(?) n LEFT JOIN contributor_merges m ON m.duplicate_name_search=n.value
    LEFT JOIN contributors c ON c.id=m.canonical_id`).bind(JSON.stringify(keys)).first<{ revision: number; names: string }>();
  return { authorKeys: JSON.parse(rows!.names) as string[], revision: rows!.revision };
}

/** The folded names of each Work's author Contributors. */
export async function getAuthorKeysForWorks(
  workIds: string[],
  env: Env
): Promise<Map<string, string[]>> {
  const db = getDbClient(env);
  const credits = await selectInBatches(workIds, (batch) =>
    db
      .select({ workId: contributions.workId, nameSearch: contributors.nameSearch })
      .from(contributions)
      .innerJoin(contributors, eq(contributors.id, contributions.contributorId))
      .where(and(inArray(contributions.workId, batch), eq(contributions.role, 'author'))),
    1 // the bound 'author' role
  );
  const keys = new Map<string, string[]>(workIds.map((id) => [id, []]));
  for (const { workId, nameSearch } of credits) {
    if (workId) {
      keys.get(workId)?.push(nameSearch);
    }
  }
  return keys;
}

/**
 * Every Work whose folded title is `titleSearch`, each with the folded names
 * of its author Contributors. Unbounded on purpose: a match must consider all
 * same-title Works, or a duplicate could be created.
 */
export async function getWorksWithAuthorsByTitle(
  titleSearch: string,
  env: Env
): Promise<{ work: Work; authorKeys: string[] }[]> {
  const db = getDbClient(env);
  const matches = await db
    .select()
    .from(works)
    .where(eq(works.titleSearch, titleSearch))
    .orderBy(asc(works.id));
  const keys = await getAuthorKeysForWorks(matches.map((work) => work.id), env);
  return matches.map((work) => ({ work, authorKeys: keys.get(work.id) ?? [] }));
}

export interface LegacyEditionFacts {
  displayedTitle: string;
  format: Edition['format'];
  publisher: string | null;
  publicationDate: string | null;
  editionLength: number | null;
}

/**
 * An Edition the backfill already made for this Work with exactly these facts
 * and no Edition Identifier, so legacy rows describing the same publication
 * share one Edition.
 */
export async function findLegacyEdition(
  workId: string,
  facts: LegacyEditionFacts,
  env: Env
): Promise<Edition | undefined> {
  const db = getDbClient(env);
  const [found] = await db
    .select({ edition: editions })
    .from(editions)
    .innerJoin(legacyCatalogLinks, eq(legacyCatalogLinks.editionId, editions.id))
    .where(
      and(
        eq(legacyCatalogLinks.workId, workId),
        eq(editions.format, facts.format),
        sql`${editions.displayedTitle} IS ${facts.displayedTitle}`,
        sql`${editions.publisher} IS ${facts.publisher}`,
        sql`${editions.publicationDate} IS ${facts.publicationDate}`,
        sql`${editions.editionLength} IS ${facts.editionLength}`,
        notExists(
          db
            .select({ id: editionIdentifiers.id })
            .from(editionIdentifiers)
            .where(eq(editionIdentifiers.editionId, editions.id))
        )
      )
    )
    .orderBy(asc(editions.id))
    .limit(1);
  return found?.edition;
}

export interface LegacyRowCommit {
  contributorRevision?: number;
  newWork: Work | null;
  /** Author names to credit on the row's Work, with their folded keys. */
  authors: { name: string; nameSearch: string }[];
  subject: { name: string; nameNormalized: string } | null;
  newEdition: { edition: Edition; content: EditionContent; identifier: EditionIdentifier | null } | null;
  /** An Edition Identifier to add to an existing Edition, unless already taken. */
  addIdentifier: EditionIdentifier | null;
  link: LegacyCatalogLink;
}

/**
 * Writes everything one legacy row produces in a single D1 batch, so a row is
 * either fully linked or not touched at all. Shared Contributors and Subjects
 * are found or created by their unique keys inside the batch. The link is
 * inserted last: if another run linked the row meanwhile, its primary key
 * fails and the whole batch, catalog rows included, rolls back.
 */
export async function commitLegacyCatalogRow(row: LegacyRowCommit, env: Env): Promise<void> {
  const db = getDbClient(env);
  // Drizzle's D1 batch cannot carry raw SQL with parameters, so builders are
  // compiled to prepared statements and run in one native batch.
  const compiled = (query: { toSQL(): { sql: string; params: unknown[] } }) => {
    const { sql: text, params } = query.toSQL();
    return env.DB.prepare(text).bind(...params);
  };
  const raw = (text: string, ...params: unknown[]) => env.DB.prepare(text).bind(...params);
  const workId = row.link.workId;
  const statements: D1PreparedStatement[] = [];
  if (row.newWork) {
    statements.push(compiled(db.insert(works).values(row.newWork)));
  }
  for (const author of workId ? row.authors : []) {
    statements.push(
      raw(
        `INSERT INTO contributors (id, name, name_search) SELECT ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM contributor_merges WHERE duplicate_name_search=?)
         ON CONFLICT (name_search) DO NOTHING`,
        uuidv4(),
        author.name,
        author.nameSearch,
        author.nameSearch
      ),
      // Conditional, so two runs crediting the same Work never duplicate a credit.
      raw(
        `INSERT INTO contributions (id, contributor_id, work_id, edition_id, role)
         SELECT ?, c.id, ?, NULL, 'author' FROM contributors c
         WHERE c.id = COALESCE((SELECT canonical_id FROM contributor_merges WHERE duplicate_name_search=?),
           (SELECT id FROM contributors WHERE name_search=?))
           AND NOT EXISTS (
             SELECT 1 FROM contributions existing
             WHERE existing.contributor_id = c.id AND existing.work_id = ? AND existing.role = 'author'
           )`,
        uuidv4(),
        workId,
        author.nameSearch,
        author.nameSearch,
        workId
      )
    );
  }
  if (row.subject && workId) {
    statements.push(
      raw(
        `INSERT INTO subjects (id, name, name_normalized) VALUES (?, ?, ?)
         ON CONFLICT (name_normalized) DO NOTHING`,
        uuidv4(),
        row.subject.name,
        row.subject.nameNormalized
      ),
      raw(
        `INSERT INTO work_subjects (id, work_id, subject_id, provenance)
         SELECT ?, ?, id, 'legacy' FROM subjects WHERE name_normalized = ?
         ON CONFLICT (work_id, subject_id) DO NOTHING`,
        uuidv4(),
        workId,
        row.subject.nameNormalized
      )
    );
  }
  if (row.newEdition) {
    statements.push(
      compiled(db.insert(editions).values(row.newEdition.edition)),
      compiled(db.insert(editionContents).values(row.newEdition.content))
    );
    if (row.newEdition.identifier) {
      statements.push(compiled(db.insert(editionIdentifiers).values(row.newEdition.identifier)));
    }
  }
  if (row.addIdentifier) {
    statements.push(
      compiled(db.insert(editionIdentifiers).values(row.addIdentifier).onConflictDoNothing())
    );
  }
  // The append-only merge count fences the title/Author match. If it has
  // changed, the required link key fails and processLegacyRows retries later.
  const bookId = row.contributorRevision === undefined ? row.link.bookId
    : sql`CASE WHEN (SELECT COUNT(*) FROM contributor_merges)=${row.contributorRevision} THEN ${row.link.bookId} END`;
  statements.push(compiled(db.insert(legacyCatalogLinks).values({ ...row.link, bookId })));
  await env.DB.batch(statements);
}

export interface LegacyCatalogCounts {
  legacyRows: number;
  ownerless: number;
  /** Legacy rows with no link record, counted directly. */
  remaining: number;
  linked: number;
  review: number;
  worksCreated: number;
  editionsCreated: number;
  matchedByIdentifier: number;
  matchedByTitleAndAuthors: number;
}

/** Totals reconciling legacy rows with what the backfill linked or sent to review. */
export async function getLegacyCatalogCounts(env: Env): Promise<LegacyCatalogCounts> {
  const db = getDbClient(env);
  const [[legacy], [links]] = await Promise.all([
    db
      .select({
        legacyRows: count(),
        ownerless: sql<number>`COALESCE(SUM(${books.userId} IS NULL), 0)`,
        remaining: sql<number>`COALESCE(SUM(${legacyCatalogLinks.bookId} IS NULL), 0)`,
      })
      .from(books)
      .leftJoin(legacyCatalogLinks, eq(legacyCatalogLinks.bookId, books.id)),
    db
      .select({
        linked: sql<number>`COALESCE(SUM(${legacyCatalogLinks.status} = 'linked'), 0)`,
        review: sql<number>`COALESCE(SUM(${legacyCatalogLinks.status} = 'review'), 0)`,
        worksCreated: sql<number>`COALESCE(SUM(${legacyCatalogLinks.workCreated}), 0)`,
        editionsCreated: sql<number>`COALESCE(SUM(${legacyCatalogLinks.editionCreated}), 0)`,
        matchedByIdentifier: sql<number>`COALESCE(SUM(${legacyCatalogLinks.matchedBy} = 'identifier'), 0)`,
        matchedByTitleAndAuthors: sql<number>`COALESCE(SUM(${legacyCatalogLinks.matchedBy} = 'title_and_authors'), 0)`,
      })
      .from(legacyCatalogLinks),
  ]);
  return { ...legacy, ...links };
}

/** Format text of legacy rows not yet linked, with how many rows use each. */
export async function getUnlinkedLegacyFormats(
  env: Env
): Promise<{ format: string; rows: number }[]> {
  const db = getDbClient(env);
  return db
    .select({ format: books.format, rows: count() })
    .from(books)
    .leftJoin(legacyCatalogLinks, eq(legacyCatalogLinks.bookId, books.id))
    .where(isNull(legacyCatalogLinks.bookId))
    .groupBy(books.format)
    .orderBy(desc(count()));
}

type BackfillLinkTable = typeof legacyCatalogLinks | typeof legacyLibraryLinks;

/** How many of a backfill stage's link records carry each warning code. */
export async function getBackfillWarningCounts(
  table: BackfillLinkTable,
  env: Env
): Promise<Record<string, number>> {
  const db = getDbClient(env);
  const rows = await db.all<{ warning: string; rows: number }>(sql`
    SELECT warning.value AS warning, COUNT(*) AS rows
    FROM ${table}, json_each(${table.warnings}) AS warning
    GROUP BY warning.value
  `);
  return Object.fromEntries(rows.map(({ warning, rows: total }) => [warning, Number(total)]));
}

/** Returns a backfill stage's rows in review to its queue. Finished rows are kept. */
export async function deleteBackfillReviewLinks(table: BackfillLinkTable, env: Env): Promise<number> {
  const db = getDbClient(env);
  const result = await db.run(sql`DELETE FROM ${table} WHERE ${table.status} = 'review'`);
  return result.meta.changes;
}

export const LEGACY_ATTENTION_PAGE_SIZE = 100;

/**
 * Links in review or carrying warnings, with their legacy catalog facts: one
 * page of them and how many there are in all.
 */
export async function getLegacyLinksNeedingAttention(
  env: Env,
  offset = 0
): Promise<{ total: number; links: LegacyCatalogLink[] }> {
  const db = getDbClient(env);
  const needsAttention = sql`${legacyCatalogLinks.status} = 'review' OR ${legacyCatalogLinks.warnings} != '[]'`;
  const [[{ total }], links] = await Promise.all([
    db.select({ total: count() }).from(legacyCatalogLinks).where(needsAttention),
    db
      .select()
      .from(legacyCatalogLinks)
      .where(needsAttention)
      .orderBy(desc(legacyCatalogLinks.status), asc(legacyCatalogLinks.bookId))
      .limit(LEGACY_ATTENTION_PAGE_SIZE)
      .offset(offset),
  ]);
  return { total, links };
}

// Legacy Library backfill (#268) -------------------------------------------

/** A catalog link the Library backfill can build on: linked to a Work and an Edition. */
const catalogLinkReady = sql`(${legacyCatalogLinks.status} = 'linked' AND ${legacyCatalogLinks.editionId} IS NOT NULL AND ${legacyCatalogLinks.workId} IS NOT NULL)`;

/** Whether a migrated row's private legacy facts differ from those it was migrated with. */
const legacyLibraryFactsChanged = sql`(
  json_extract(${legacyLibraryLinks.legacyFacts}, '$.dateAcquired') IS NOT ${books.dateAcquired}
  OR json_extract(${legacyLibraryLinks.legacyFacts}, '$.dateRemoved') IS NOT ${books.dateRemoved}
  OR json_extract(${legacyLibraryLinks.legacyFacts}, '$.cost') IS NOT ${books.cost}
  OR json_extract(${legacyLibraryLinks.legacyFacts}, '$.recommended') IS NOT ${books.recommended}
)`;

export interface LegacyLibraryCandidate {
  book: Book;
  readerId: string;
  editionId: string;
  workId: string;
}

/**
 * Legacy rows the Library backfill can migrate next, by id: an owning Reader,
 * a catalog link to an Edition, and no Library link yet.
 */
export async function getUnmigratedLegacyRows(limit: number, env: Env): Promise<LegacyLibraryCandidate[]> {
  const db = getDbClient(env);
  const rows = await db
    .select({ book: books, editionId: legacyCatalogLinks.editionId, workId: legacyCatalogLinks.workId })
    .from(books)
    .innerJoin(legacyCatalogLinks, eq(legacyCatalogLinks.bookId, books.id))
    .leftJoin(legacyLibraryLinks, eq(legacyLibraryLinks.bookId, books.id))
    .where(and(isNotNull(books.userId), catalogLinkReady, isNull(legacyLibraryLinks.bookId)))
    .orderBy(asc(books.id))
    .limit(limit);
  return rows.map(({ book, editionId, workId }) => ({
    book,
    readerId: book.userId!,
    editionId: editionId!,
    workId: workId!,
  }));
}

/** The Reader's legacy rows linked to one Edition, to spot duplicated history. */
export async function getLegacyRowsForReaderEdition(
  readerId: string,
  editionId: string,
  env: Env
): Promise<Book[]> {
  const db = getDbClient(env);
  const rows = await db
    .select({ book: books })
    .from(books)
    .innerJoin(legacyCatalogLinks, eq(legacyCatalogLinks.bookId, books.id))
    .where(and(eq(books.userId, readerId), eq(legacyCatalogLinks.editionId, editionId)));
  return rows.map((row) => row.book);
}

export interface ReaderLibraryState {
  /** The Reader deleted the Library Entry an earlier legacy row of this Edition migrated to. */
  entryDeletedByReader: boolean;
  /** An earlier legacy row already recommended the Work to the Reader. */
  legacyRecommendation: boolean;
  /** Holdings on the Reader's entry for the Edition that the backfill did not create. */
  otherHoldings: number;
  /** The Reader's Recommendations of the Work that the backfill did not create. */
  otherRecommendations: number;
}

/** What the Reader's Library already holds for an Edition and its Work, apart from the backfill. */
export async function getReaderLibraryState(
  readerId: string,
  editionId: string,
  workId: string,
  env: Env
): Promise<ReaderLibraryState> {
  const db = getDbClient(env);
  const [state] = await db.all<{
    entryDeletedByReader: number;
    legacyRecommendation: number;
    otherHoldings: number;
    otherRecommendations: number;
  }>(sql`
    SELECT
      (NOT EXISTS (SELECT 1 FROM library_entries WHERE user_id = ${readerId} AND edition_id = ${editionId})
        AND EXISTS (
          SELECT 1 FROM legacy_library_links
          WHERE user_id = ${readerId} AND edition_id = ${editionId}
            AND status = 'migrated' AND library_entry_id IS NULL
        )) AS entryDeletedByReader,
      EXISTS (
        SELECT 1 FROM legacy_library_links
        WHERE user_id = ${readerId} AND work_id = ${workId} AND status = 'migrated' AND recommended = 1
      ) AS legacyRecommendation,
      (SELECT COUNT(*) FROM holding_periods h
        JOIN library_entries e ON e.id = h.library_entry_id
        WHERE e.user_id = ${readerId} AND e.edition_id = ${editionId}
          AND NOT EXISTS (SELECT 1 FROM legacy_library_links l WHERE l.holding_period_id = h.id)
      ) AS otherHoldings,
      (SELECT COUNT(*) FROM recommendations r
        WHERE r.user_id = ${readerId} AND r.work_id = ${workId}
          AND NOT EXISTS (SELECT 1 FROM legacy_library_links l WHERE l.recommendation_id = r.id)
      ) AS otherRecommendations
  `);
  return {
    entryDeletedByReader: Boolean(state.entryDeletedByReader),
    legacyRecommendation: Boolean(state.legacyRecommendation),
    otherHoldings: Number(state.otherHoldings),
    otherRecommendations: Number(state.otherRecommendations),
  };
}

export interface LegacyLibraryCommit {
  candidate: LegacyLibraryCandidate;
  /** Used only when the Reader has no Library Entry for the Edition yet. */
  newEntryId: string;
  holding: { id: string; startedOn: string; endedOn: string | null; costMinor: number | null } | null;
  /** The row's own "Recommended to me" flag. */
  recommended: boolean;
  /** Set when the row recommends a Work no earlier legacy row recommended to the Reader. */
  newRecommendationId: string | null;
  warnings: string[];
  legacyFacts: string;
  processedAt: Date;
}

/**
 * Writes one legacy row's Library history in a single D1 batch, so it is
 * migrated whole or not at all. The Reader's Library Entry for the Edition is
 * found or created by its unique key, but never recreated once the Reader has
 * deleted the entry an earlier sibling migrated to. A Recommendation is
 * created only when no earlier legacy row recommended the Work to the Reader,
 * so one the Reader deleted is not recreated either. The link is inserted
 * last and fails, rolling the whole batch back, if another run migrated the
 * row meanwhile (duplicate key) or if the legacy row or the entry vanished
 * (NULL `book_id` or `edition_id`); the row is then retried by a later run.
 */
export async function commitLegacyLibraryRow(row: LegacyLibraryCommit, env: Env): Promise<void> {
  const { candidate, holding } = row;
  const raw = (text: string, ...params: unknown[]) => env.DB.prepare(text).bind(...params);
  const reader = [candidate.readerId, candidate.editionId];
  const entry = 'SELECT id FROM library_entries WHERE user_id = ? AND edition_id = ?';
  const statements: D1PreparedStatement[] = [
    raw(
      `INSERT INTO library_entries (id, user_id, edition_id, created_at)
       SELECT ?, ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM legacy_library_links
         WHERE user_id = ? AND edition_id = ? AND status = 'migrated' AND library_entry_id IS NULL
       )
       ON CONFLICT (user_id, edition_id) DO NOTHING`,
      row.newEntryId,
      ...reader,
      row.processedAt.getTime(),
      ...reader
    ),
  ];
  const processedAt = row.processedAt.getTime();
  if (holding) {
    statements.push(
      raw(
        `INSERT INTO holding_periods (id, library_entry_id, type, started_on, ended_on, end_reason,
           acquisition_cost_minor, acquisition_currency, created_at)
         SELECT ?, id, 'owned', ?, ?, NULL, ?, ?, ? FROM (${entry})`,
        holding.id,
        holding.startedOn,
        holding.endedOn,
        holding.costMinor,
        holding.costMinor === null ? null : 'GBP',
        processedAt,
        ...reader
      )
    );
  }
  if (row.newRecommendationId) {
    statements.push(
      raw(
        `INSERT INTO recommendations (id, user_id, work_id, source, date, created_at)
         SELECT ?, ?, ?, NULL, NULL, ? WHERE EXISTS (${entry}) AND NOT EXISTS (
           SELECT 1 FROM legacy_library_links
           WHERE user_id = ? AND work_id = ? AND status = 'migrated' AND recommended = 1
         )`,
        row.newRecommendationId,
        candidate.readerId,
        candidate.workId,
        processedAt,
        ...reader,
        candidate.readerId,
        candidate.workId
      )
    );
  }
  statements.push(
    raw(
      `INSERT INTO legacy_library_links (book_id, user_id, status, edition_id, work_id,
         library_entry_id, entry_created, holding_period_id, holding, cost_recorded, recommended,
         recommendation_id, recommendation_created, review_reason, warnings, legacy_facts, processed_at)
       SELECT (SELECT id FROM books WHERE id = ?), ?, 'migrated', e.edition_id, ?, e.id, e.id = ?, ?, ?, ?, ?,
         r.id, r.id IS NOT NULL, NULL, ?, ?, ?
       FROM (SELECT 1)
         LEFT JOIN library_entries e ON e.user_id = ? AND e.edition_id = ?
         LEFT JOIN recommendations r ON r.id = ?`,
      candidate.book.id,
      candidate.readerId,
      candidate.workId,
      row.newEntryId,
      holding?.id ?? null,
      holding ? (holding.endedOn ? 'removed' : 'active') : null,
      holding?.costMinor != null ? 1 : 0,
      row.recommended ? 1 : 0,
      JSON.stringify(row.warnings),
      row.legacyFacts,
      processedAt,
      ...reader,
      row.newRecommendationId
    )
  );
  await env.DB.batch(statements);
}

/** Holds a legacy row for review, recording why. */
export async function insertLegacyLibraryReviewLink(
  link: Pick<LegacyLibraryLink, 'bookId' | 'userId' | 'editionId' | 'workId' | 'reviewReason' | 'legacyFacts' | 'processedAt'>,
  env: Env
): Promise<void> {
  const db = getDbClient(env);
  await db.insert(legacyLibraryLinks).values({ ...link, status: 'review' });
}

export interface LegacyLibraryCounts {
  legacyRows: number;
  /** Rows with no owning Reader: never migrated into anyone's Library. */
  ownerless: number;
  /** Rows the catalog backfill has not linked to an Edition yet, or holds in review. */
  waitingForCatalog: number;
  remaining: number;
  migrated: number;
  review: number;
  entriesCreated: number;
  ownedHoldings: number;
  removedHoldings: number;
  /** Migrated rows with no acquisition: a Library Entry without a Holding. */
  unowned: number;
  recommendedOnly: number;
  costsRecorded: number;
  recommendations: number;
  /** Migrated rows whose private legacy facts changed afterwards. */
  changedSinceMigration: number;
  /** Migrated rows deleted from the legacy app afterwards; what they created remains. */
  deletedSinceMigration: number;
}

/**
 * Totals reconciling legacy rows with the Library history migrated from
 * them. The first five row counts partition the legacy rows that exist; what
 * migrated rows became includes rows deleted from the legacy app since.
 */
export async function getLegacyLibraryCounts(env: Env): Promise<LegacyLibraryCounts> {
  const db = getDbClient(env);
  const total = (condition: SQL) => sql<number>`COALESCE(SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END), 0)`;
  const migrated = sql`${legacyLibraryLinks.status} = 'migrated'`;
  const [[legacy], [links]] = await Promise.all([
    db
      .select({
        legacyRows: count(),
        ownerless: total(sql`${books.userId} IS NULL`),
        waitingForCatalog: total(
          sql`${books.userId} IS NOT NULL AND ${legacyLibraryLinks.bookId} IS NULL AND NOT COALESCE(${catalogLinkReady}, 0)`
        ),
        remaining: total(
          sql`${books.userId} IS NOT NULL AND ${legacyLibraryLinks.bookId} IS NULL AND ${catalogLinkReady}`
        ),
        migrated: total(migrated),
        review: total(sql`${legacyLibraryLinks.status} = 'review'`),
        changedSinceMigration: total(sql`${migrated} AND ${legacyLibraryFactsChanged}`),
      })
      .from(books)
      .leftJoin(legacyCatalogLinks, eq(legacyCatalogLinks.bookId, books.id))
      .leftJoin(legacyLibraryLinks, eq(legacyLibraryLinks.bookId, books.id)),
    db
      .select({
        entriesCreated: total(sql`${legacyLibraryLinks.entryCreated}`),
        ownedHoldings: total(sql`${legacyLibraryLinks.holding} IS NOT NULL`),
        removedHoldings: total(sql`${legacyLibraryLinks.holding} = 'removed'`),
        unowned: total(sql`${migrated} AND ${legacyLibraryLinks.holding} IS NULL`),
        recommendedOnly: total(
          sql`${migrated} AND ${legacyLibraryLinks.recommended} AND ${legacyLibraryLinks.holding} IS NULL`
        ),
        costsRecorded: total(sql`${legacyLibraryLinks.costRecorded}`),
        recommendations: total(sql`${legacyLibraryLinks.recommendationCreated}`),
        deletedSinceMigration: total(sql`${migrated} AND ${books.id} IS NULL`),
      })
      .from(legacyLibraryLinks)
      .leftJoin(books, eq(books.id, legacyLibraryLinks.bookId)),
  ]);
  return { ...legacy, ...links };
}

export interface LegacyLibraryAttentionRow {
  link: LegacyLibraryLink;
  title: string;
  changed: boolean;
  deleted: boolean;
}

/**
 * Library links in review, carrying warnings, or whose legacy row changed
 * or was deleted since migration: one page of them, with each row's title,
 * and how many there are in all.
 */
export async function getLegacyLibraryLinksNeedingAttention(
  env: Env,
  offset = 0
): Promise<{ total: number; rows: LegacyLibraryAttentionRow[] }> {
  const db = getDbClient(env);
  const migrated = sql`${legacyLibraryLinks.status} = 'migrated'`;
  const deleted = sql<number>`(${migrated} AND ${books.id} IS NULL)`;
  const changed = sql<number>`(${migrated} AND ${books.id} IS NOT NULL AND ${legacyLibraryFactsChanged})`;
  const needsAttention = sql`(${legacyLibraryLinks.status} = 'review' AND ${books.id} IS NOT NULL)
    OR (${migrated} AND (${legacyLibraryLinks.warnings} != '[]' OR ${books.id} IS NULL OR ${legacyLibraryFactsChanged}))`;
  const [[{ total }], rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(legacyLibraryLinks)
      .leftJoin(books, eq(books.id, legacyLibraryLinks.bookId))
      .where(needsAttention),
    db
      .select({
        link: legacyLibraryLinks,
        title: sql<string>`COALESCE(${books.title}, json_extract(${legacyLibraryLinks.legacyFacts}, '$.title'), '')`,
        changed,
        deleted,
      })
      .from(legacyLibraryLinks)
      .leftJoin(books, eq(books.id, legacyLibraryLinks.bookId))
      .where(needsAttention)
      .orderBy(desc(legacyLibraryLinks.status), asc(legacyLibraryLinks.bookId))
      .limit(LEGACY_ATTENTION_PAGE_SIZE)
      .offset(offset),
  ]);
  return {
    total,
    rows: rows.map((row) => ({ ...row, changed: Boolean(row.changed), deleted: Boolean(row.deleted) })),
  };
}

/**
 * Deletes review links whose legacy row the Reader has deleted: nothing was
 * created from them, and they would otherwise keep its private facts.
 */
export async function deleteOrphanedLibraryReviewLinks(env: Env): Promise<void> {
  const db = getDbClient(env);
  await db
    .delete(legacyLibraryLinks)
    .where(
      and(
        eq(legacyLibraryLinks.status, 'review'),
        notExists(db.select({ id: books.id }).from(books).where(eq(books.id, legacyLibraryLinks.bookId)))
      )
    );
}

function catalogReferencesExist(editionId: string | undefined, ...workIds: unknown[]) {
  const checks = workIds.filter((id): id is string => typeof id === 'string')
    .map(id => sql`EXISTS (SELECT 1 FROM works WHERE id=${id})`);
  if (editionId) checks.push(sql`EXISTS (SELECT 1 FROM editions WHERE id=${editionId})`);
  return and(...checks);
}

export async function proposeCatalogChange(proposerId: string, change: CatalogChange, env: Env) {
  const proposal = { id: uuidv4(), change, status: 'pending' as const, createdAt: new Date().toISOString() };
  // A draft can disappear between validation and this write.
  const guard = change.kind === 'gender' ? sql`1` : catalogReferencesExist(
    targets[change.kind] === 'edition' ? change.targetId : undefined,
    targets[change.kind] === 'work' ? change.targetId : undefined, change.input.workId, change.input.sourceWorkId);
  const result = await getDbClient(env).run(sql`INSERT INTO catalog_proposals (id, proposer_id, change, created_at)
    SELECT ${proposal.id}, ${proposerId}, ${JSON.stringify(change)}, ${proposal.createdAt} WHERE ${guard}`);
  if (!result.meta.changes) return null;
  return proposal;
}

const proposalFields = {
  targetName: sql<string | null>`coalesce(
    (select name from contributors where id = json_extract(${catalogProposals.change}, '$.contributorId')),
    (select 'Merged into ' || c.name from contributor_merges m join contributors c on c.id=m.canonical_id
      where m.duplicate_id = json_extract(${catalogProposals.change}, '$.contributorId')),
    (select title from works where id = json_extract(${catalogProposals.change}, '$.targetId')),
    (select 'Merged into ' || w.title from work_merges m join works w on w.id=m.canonical_id
      where m.duplicate_id = json_extract(${catalogProposals.change}, '$.targetId')),
    (select displayed_title from editions where id = json_extract(${catalogProposals.change}, '$.targetId')),
    (select 'Merged into ' || coalesce(e.displayed_title, e.format) from edition_merges m join editions e on e.id=m.canonical_id
      where m.duplicate_id = json_extract(${catalogProposals.change}, '$.targetId'))
  )`,
  id: catalogProposals.id, change: catalogProposals.change, status: catalogProposals.status,
  note: catalogProposals.note, createdAt: catalogProposals.createdAt,
};

export async function readerProposals(readerId: string, env: Env) {
  return getDbClient(env).select(proposalFields).from(catalogProposals)
    .where(eq(catalogProposals.proposerId, readerId)).orderBy(desc(catalogProposals.createdAt)).all();
}

export async function pendingProposals(env: Env) {
  return getDbClient(env).select({ ...proposalFields, proposerName: user.name }).from(catalogProposals)
    .leftJoin(user, eq(user.id, catalogProposals.proposerId))
    .where(eq(catalogProposals.status, 'pending')).orderBy(asc(catalogProposals.createdAt)).all();
}

function pending(id: string) {
  return and(eq(catalogProposals.id, id), eq(catalogProposals.status, 'pending'));
}

export async function getProposal(id: string, env: Env) {
  return getDbClient(env).select(proposalFields).from(catalogProposals).where(eq(catalogProposals.id, id)).get();
}

export async function rejectProposal(id: string, note: string | null, env: Env) {
  return getDbClient(env).update(catalogProposals).set({ status: 'rejected', note })
    .where(pending(id)).returning(proposalFields).get();
}

export async function acceptGenderProposal(id: string, change: Extract<CatalogChange, { kind: 'gender' }>, env: Env) {
  const db = getDbClient(env);
  const target = eq(contributors.id, canonicalContributorId(change.contributorId));
  // D1 runs both statements atomically. A racing decision makes both no-ops.
  const [, decisions] = await db.batch([
    db.update(contributors).set({ gender: change.gender, genderProvenance: change.genderProvenance })
      .where(and(target, exists(db.select().from(catalogProposals).where(pending(id))))),
    db.update(catalogProposals).set({ status: 'accepted' })
      .where(and(pending(id), exists(db.select().from(contributors).where(target))))
      .returning(proposalFields),
  ]);
  return decisions[0];
}

/** Keep legacy classifications in scope even after their last Author credit or link disappears. */
export async function legacyGenderEvidence(env: Env) {
  return getDbClient(env).selectDistinct({
    id: contributors.id,
    name: contributors.name,
    nameSearch: contributors.nameSearch,
    aliases: sql<string>`(SELECT json_group_array(duplicate_name_search)
      FROM contributor_merges WHERE canonical_id=${contributors.id})`,
    gender: contributors.gender,
    genderProvenance: contributors.genderProvenance,
    author: sql<string | null>`json_extract(${legacyCatalogLinks.legacyFacts}, '$.author')`,
    authorSex: sql<string | null>`json_extract(${legacyCatalogLinks.legacyFacts}, '$.authorSex')`,
    warnings: legacyCatalogLinks.warnings,
  }).from(contributors)
    .leftJoin(contributions, and(
      eq(contributors.id, contributions.contributorId),
      eq(contributions.role, 'author')
    ))
    .leftJoin(legacyCatalogLinks, and(
      eq(contributions.workId, legacyCatalogLinks.workId),
      eq(legacyCatalogLinks.status, 'linked')
    ))
    .where(sql`(${legacyCatalogLinks.bookId} IS NOT NULL OR ${contributors.genderProvenance} = 'legacy')`)
    .orderBy(contributors.nameSearch, contributors.id).all();
}

/** Never replace a reviewed value, even when the review races the import. */
export async function applyLegacyGender(
  change: Pick<Contributor, 'id' | 'gender' | 'genderProvenance'> & {
    aliasCount: number;
    nextGender: Contributor['gender'];
    nextProvenance: 'legacy' | null;
  },
  env: Env
) {
  return getDbClient(env).update(contributors)
    .set({ gender: change.nextGender, genderProvenance: change.nextProvenance })
    .where(and(
      eq(contributors.id, change.id),
      eq(contributors.gender, change.gender),
      sql`${contributors.genderProvenance} IS ${change.genderProvenance}`,
      sql`(SELECT COUNT(*) FROM contributor_merges WHERE canonical_id=${change.id})=${change.aliasCount}`
    )).returning({ id: contributors.id, gender: contributors.gender }).get();
}

/** The permission and the mutation must see the same database snapshot. */
function draftPermission(readerId: string, target: 'work' | 'edition', id: string) {
  if (target === 'edition') return sql`EXISTS (
    SELECT 1 FROM catalog_drafts WHERE creator_id = ${readerId} AND edition_id = ${id}
  ) AND NOT EXISTS (
    SELECT 1 FROM library_entries WHERE edition_id = ${id} AND user_id <> ${readerId}
  )`;
  return sql`EXISTS (
    SELECT 1 FROM catalog_drafts WHERE creator_id = ${readerId} AND work_id = ${id}
  ) AND NOT EXISTS (
    SELECT 1 FROM reading_attempts WHERE work_id = ${id} AND user_id <> ${readerId}
  ) AND NOT EXISTS (
    SELECT 1 FROM recommendations WHERE work_id = ${id} AND user_id <> ${readerId}
  ) AND NOT EXISTS (
    SELECT 1 FROM edition_contents c JOIN library_entries l USING (edition_id)
    WHERE c.work_id = ${id} AND l.user_id <> ${readerId}
  ) AND NOT EXISTS (
    SELECT 1 FROM edition_contents c LEFT JOIN catalog_drafts d USING (edition_id)
    WHERE c.work_id = ${id} AND d.creator_id IS NOT ${readerId}
  ) AND NOT EXISTS (
    SELECT 1 FROM adaptation_sources a LEFT JOIN catalog_drafts d USING (work_id)
    WHERE a.source_work_id = ${id} AND d.creator_id IS NOT ${readerId}
  )`;
}

type Authority = { readerId: string; target: 'work' | 'edition' } | { proposalId: string } | { admin: true };

/** Build only from validated catalog fields, never raw request keys. */
function recordStatements(change: RecordChange, allowed: SQL, env: Env): SQL[] {
  const { targetId: id, input, kind } = change;
  const db = getDbClient(env);
  switch (kind) {
    case 'editWork':
      return [db.update(works).set({
        ...input, titleSearch: typeof input.title === 'string' ? foldSearchText(input.title) : undefined,
      }).where(and(eq(works.id, id), allowed)).getSQL()];
    case 'editEdition': {
      const length = input.editionLength;
      const withinLength = length == null ? undefined : sql`NOT EXISTS (
        SELECT 1 FROM edition_contents WHERE edition_id = ${id}
        AND (start_position > ${length} OR end_position > ${length})
      )`;
      return [db.update(editions).set(input).where(and(eq(editions.id, id), allowed, withinLength)).getSQL()];
    }
    case 'creditWork':
    case 'creditEdition': {
      const key = foldSearchText(String(input.name));
      const workId = kind === 'creditWork' ? id : null;
      const editionId = kind === 'creditEdition' ? id : null;
      const alias = sql`(SELECT canonical_id FROM contributor_merges WHERE duplicate_name_search=${key})`;
      return [
        sql`INSERT INTO contributors (id, name, name_search)
          SELECT ${uuidv4()}, ${input.name}, ${key} WHERE ${allowed} AND ${alias} IS NULL
          ON CONFLICT(name_search) DO NOTHING`,
        sql`INSERT INTO contributions (id, contributor_id, work_id, edition_id, role)
          SELECT ${uuidv4()}, c.id, ${workId}, ${editionId}, ${input.role}
          FROM contributors c WHERE c.id=COALESCE(${alias}, (SELECT id FROM contributors WHERE name_search=${key})) AND ${allowed}
          AND NOT EXISTS (SELECT 1 FROM contributions WHERE contributor_id = c.id
            AND work_id IS ${workId} AND edition_id IS ${editionId} AND role = ${input.role})`,
      ];
    }
    case 'classifyWork': {
      const key = foldSearchText(String(input.name));
      return [
        sql`INSERT INTO subjects (id, name, name_normalized)
          SELECT ${uuidv4()}, ${input.name}, ${key} WHERE ${allowed}
          ON CONFLICT(name_normalized) DO NOTHING`,
        sql`INSERT INTO work_subjects (id, work_id, subject_id, provenance)
          SELECT ${uuidv4()}, ${id}, s.id, ${input.provenance} FROM subjects s
          WHERE s.name_normalized = ${key} AND ${allowed}
          ON CONFLICT(work_id, subject_id) DO NOTHING`,
      ];
    }
    case 'linkAdaptationSource':
      return [sql`WITH RECURSIVE ancestors(id) AS (
        SELECT source_work_id FROM adaptation_sources WHERE work_id = ${input.sourceWorkId}
        UNION SELECT a.source_work_id FROM adaptation_sources a JOIN ancestors s ON a.work_id = s.id
      ) INSERT INTO adaptation_sources (id, work_id, source_work_id)
        SELECT ${uuidv4()}, ${id}, ${input.sourceWorkId} WHERE ${allowed}
        AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ${id})
        ON CONFLICT(work_id, source_work_id) DO NOTHING`];
    case 'unlinkAdaptationSource':
      return [sql`DELETE FROM adaptation_sources WHERE work_id = ${id} AND source_work_id = ${input.sourceWorkId} AND ${allowed}`];
    case 'addWorkToEdition': {
      const positions = [input.startPosition, input.endPosition].filter((n): n is number => typeof n === 'number');
      const bounds = positions.length ? sql`AND (e.edition_length IS NULL OR e.edition_length >= ${Math.max(...positions)})
        AND NOT EXISTS (SELECT 1 FROM edition_contents WHERE edition_id = e.id
          AND (start_position > ${Math.min(...positions)} OR end_position > ${Math.min(...positions)}))` : sql``;
      return [sql`INSERT INTO edition_contents (id, edition_id, work_id, sort_order, start_position, end_position, abridged)
        SELECT ${uuidv4()}, e.id, ${input.workId},
          (SELECT coalesce(max(sort_order) + 1, 0) FROM edition_contents WHERE edition_id = e.id),
          ${input.startPosition}, ${input.endPosition}, ${input.abridged ? 1 : 0}
        FROM editions e WHERE e.id = ${id} AND ${allowed} ${bounds}
        ON CONFLICT(edition_id, work_id) DO NOTHING`];
    }
    case 'classifyEditionContentAbridged':
      return [sql`UPDATE edition_contents SET abridged = ${input.abridged ? 1 : 0}
        WHERE edition_id = ${id} AND work_id = ${input.workId} AND ${allowed}`];
    case 'assignEditionIdentifier':
      return [sql`INSERT INTO edition_identifiers (id, edition_id, namespace, value, value_normalized, provenance)
        SELECT ${uuidv4()}, ${id}, ${input.namespace}, ${input.value}, ${input.valueNormalized}, ${input.provenance}
        WHERE ${allowed} ON CONFLICT(namespace, value_normalized) DO NOTHING`];
    case 'removeWorkContribution':
    case 'removeEditionContribution':
      return [sql`DELETE FROM contributions WHERE id = ${input.contributionId}
        AND ${kind === 'removeWorkContribution' ? contributions.workId : contributions.editionId} = ${id}
        AND ${allowed}`];
  }
}

/**
 * D1 batches run in one transaction. The permission query distinguishes a
 * governed draft from a rejected mutation. The final UPDATE tests the last
 * write in the same batch, so a failed change never closes its proposal.
 */
export async function commitRecordChange(change: RecordChange, authority: Authority, env: Env) {
  const proposalId = 'proposalId' in authority ? authority.proposalId : null;
  const permission = 'readerId' in authority
    ? draftPermission(authority.readerId, authority.target, change.targetId)
    : proposalId ? sql`EXISTS (SELECT 1 FROM catalog_proposals WHERE id = ${proposalId} AND status = 'pending')` : sql`1`;
  // Never carry pre-merge permissions or ranges onto another Work or Edition.
  const references = [change.targetId, change.input.workId, change.input.sourceWorkId]
    .filter((id): id is string => typeof id === 'string');
  const retired = sql`(EXISTS (SELECT 1 FROM work_merges WHERE ${inArray(workMerges.duplicateId, references)})
    OR EXISTS (SELECT 1 FROM edition_merges WHERE duplicate_id = ${change.targetId}))`;
  const allowed = sql`(${permission}) AND NOT ${retired}`;
  const statements = [sql`SELECT (${permission}) AS allowed, ${retired} AS retired`, ...recordStatements(change, allowed, env)];
  const lastWrite = statements.length - 1;
  if (proposalId) {
    statements.push(sql`UPDATE catalog_proposals SET status = 'accepted'
      WHERE id = ${proposalId} AND status = 'pending' AND changes() = 1`);
  }
  const dialect = new SQLiteAsyncDialect();
  const results = await env.DB.batch<{ allowed: number; retired: number }>(statements.map(statement => {
    const query = dialect.sqlToQuery(statement);
    return env.DB.prepare(query.sql).bind(...query.params);
  }));
  return { retired: !!results[0].results[0].retired, allowed: !!results[0].results[0].allowed, applied: results[lastWrite].meta.changes > 0 };
}

/** The Reader's Library Entry the Library backfill migrated a legacy book to, if it still exists. */
export async function getMigratedLibraryEntryId(
  bookId: string,
  readerId: string,
  env: Env
): Promise<string | null> {
  const db = getDbClient(env);
  const [link] = await db
    .select({ libraryEntryId: legacyLibraryLinks.libraryEntryId })
    .from(legacyLibraryLinks)
    .where(
      and(
        eq(legacyLibraryLinks.bookId, bookId),
        eq(legacyLibraryLinks.userId, readerId),
        eq(legacyLibraryLinks.status, 'migrated')
      )
    );
  return link?.libraryEntryId ?? null;
}

/** The Reader's legacy books migrated into one Library Entry, for links to their reading pages. */
export async function getLegacyBooksForLibraryEntry(
  libraryEntryId: string,
  readerId: string,
  env: Env
): Promise<{ id: string; title: string }[]> {
  const db = getDbClient(env);
  return db
    .select({ id: books.id, title: books.title })
    .from(legacyLibraryLinks)
    .innerJoin(books, eq(books.id, legacyLibraryLinks.bookId))
    .where(
      and(
        eq(legacyLibraryLinks.libraryEntryId, libraryEntryId),
        eq(legacyLibraryLinks.userId, readerId),
        eq(books.userId, readerId)
      )
    )
    .orderBy(asc(books.id));
}

export type ManualReading = Pick<typeof attemptSessions.$inferSelect,
  'readingDate' | 'readingTimeSeconds' | 'startPosition' | 'endPosition'> & {
  editionId: string;
  contentStartPosition: number | null;
};

export type RecordedReading = ManualReading & {
  id: string;
  attemptId: string;
  contentStartPosition: number;
  progressUnit: Edition['progressUnit'];
  readingPosition: number | null;
  pagesRead: number | null;
  liveTiming: LiveTiming | null;
};

const pagesReadSQL = `CASE WHEN e.progress_unit = 'page' THEN
        COALESCE(s.legacy_pages_read,
          MAX(0, s.end_position - MAX(s.start_position, pair.content_start_position) + 1)) END`;

function sessionQuery(readerId: string, attemptId: string, env: Env, sessionId?: string) {
  // Apply the single-record filter outside the window so a reread still
  // reports the furthest position reached with this Edition.
  const query = `SELECT * FROM (
    SELECT s.id, pair.attempt_id AS attemptId, pair.edition_id AS editionId,
      pair.content_start_position AS contentStartPosition, e.progress_unit AS progressUnit,
      s.reading_date AS readingDate, s.reading_time_seconds AS readingTimeSeconds,
      s.start_position AS startPosition, s.end_position AS endPosition, s.live_timing AS liveTiming,
      ${pagesReadSQL} AS pagesRead,
      MAX(CASE WHEN pair.prior_page IS NULL THEN COALESCE(s.end_position, s.start_position)
        ELSE MAX(pair.prior_page, COALESCE(s.end_position, s.start_position, 0))
      END) OVER (PARTITION BY pair.id) AS readingPosition
    FROM attempt_sessions s
    JOIN attempt_editions pair ON pair.id = s.attempt_edition_id
    JOIN reading_attempts a ON a.id = pair.attempt_id
    JOIN editions e ON e.id = pair.edition_id
    WHERE a.user_id = ? AND a.id = ?
  )`;
  return sessionId
    ? env.DB.prepare(query + ' WHERE id = ?').bind(readerId, attemptId, sessionId)
    : env.DB.prepare(query + ' ORDER BY readingDate DESC, id DESC').bind(readerId, attemptId);
}

export async function getAttemptSessions(readerId: string, attemptId: string, env: Env) {
  const rows = await sessionQuery(readerId, attemptId, env).all<StoredReading>();
  return rows.results.map(decodeReading);
}

// These statements run inside the Session batch. Restrict the denominator
// to the selected Work. Neighbouring positions can bound input validation but
// cannot tell us how long an individual Work in an omnibus actually is.
const progressBounds = `
    -- Pages include both endpoints. Media positions measure elapsed seconds.
    CASE WHEN e.progress_unit = 'page' THEN 1 ELSE 0 END AS inclusive,
    MAX(p.content_start_position, COALESCE(c.start_position, 0)) AS first,
    CASE WHEN (c.start_position IS NOT NULL AND c.end_position IS NOT NULL) OR (e.edition_length IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM edition_contents other WHERE other.edition_id = e.id AND other.work_id <> a.work_id
    )) THEN COALESCE(c.end_position, e.edition_length) END AS last
  FROM attempt_editions p JOIN reading_attempts a ON a.id = p.attempt_id
  JOIN editions e ON e.id = p.edition_id
  JOIN edition_contents c ON c.edition_id = e.id AND c.work_id = a.work_id`;
const positionPercentages = `
    100.0 * MAX(0, s.start_position - b.first) / (b.last - b.first + b.inclusive) AS before,
    CASE WHEN b.last - b.first + b.inclusive > 0 AND s.end_position <= b.last
      THEN 100.0 * MAX(0, s.end_position - b.first + b.inclusive) / (b.last - b.first + b.inclusive)
    END AS percent`;

// An imported offset is an observation before tracking began. Its page
// number only has meaning in the original Edition, even after a switch.
export async function getPriorProgress(readerId: string, attemptId: string, env: Env) {
  return env.DB.prepare(`WITH bounds AS (
    SELECT p.prior_page, ${progressBounds}
    WHERE a.user_id = ? AND a.id = ? AND p.prior_page IS NOT NULL
  ) SELECT 100.0 * MAX(0, prior_page - first + 1) / (last - first + 1) AS percent
    FROM bounds WHERE inclusive = 1 AND last >= first AND prior_page <= last`)
    .bind(readerId, attemptId).first<number>('percent');
}

// Reconstruct the previous set with the one replaced Reading Session.
// Both sets use the same current catalog bounds and transaction.
const correctionEvidence = `WITH bounds AS (
  SELECT p.id, ${progressBounds}
  WHERE a.id = ? AND a.user_id = ? AND p.edition_id = ?
), current_sessions AS (
  SELECT s.id, s.start_position, s.end_position
  FROM bounds b JOIN attempt_sessions s ON s.attempt_edition_id = b.id
), positions AS (
  SELECT 0 AS old, * FROM current_sessions
  UNION ALL SELECT 1, id, start_position, end_position FROM current_sessions WHERE id <> ?
  UNION ALL SELECT 1, ?, ?, ?
), evidence AS (
  SELECT s.id, s.old, ${positionPercentages}
  FROM bounds b CROSS JOIN positions s
  WHERE b.last - b.first + b.inclusive > 0 AND s.end_position <= b.last
)`;

// Only freshly inserted IDs can advance progress. A capture may return to
// the same Work several times. Fold its segments in order, once per Attempt,
// so the usual switch and gap rules apply without a D1 query per switch.
function advanceProgress(env: Env, readerId: string, sessionIds: string[]) {
  const reason = `CASE
      WHEN a.progress_edition_id <> e.edition_id THEN 'switch'
      WHEN a.progress_review IS NOT NULL THEN a.progress_review
      WHEN e.percent > a.work_progress AND ROUND(COALESCE(e.before, e.percent) - a.work_progress, 10) >= 10 THEN 'gap'
    END`;
  return env.DB.prepare(`WITH RECURSIVE input AS (SELECT key, value FROM json_each(?)), bounds AS (
    SELECT p.id, p.attempt_id, p.edition_id, ${progressBounds}
    WHERE a.user_id = ? AND p.id IN (
      SELECT s.attempt_edition_id FROM input j JOIN attempt_sessions s ON s.id = j.value
    )
  ), evidence AS (
    SELECT b.attempt_id, b.edition_id,
      ROW_NUMBER() OVER (PARTITION BY b.attempt_id ORDER BY j.key) AS step,
      ${positionPercentages}
    FROM input j JOIN attempt_sessions s ON s.id = j.value
    JOIN bounds b ON b.id = s.attempt_edition_id
  ), decisions AS (
    SELECT id, 0 AS step, work_progress, progress_edition_id, progress_review, suggested_progress, review_edition_id
    FROM reading_attempts WHERE id IN (SELECT attempt_id FROM evidence)
    UNION ALL
    SELECT a.id, e.step,
      CASE WHEN (${reason}) IS NULL AND e.percent IS NOT NULL THEN MAX(COALESCE(a.work_progress, 0), e.percent) ELSE a.work_progress END,
      COALESCE(a.progress_edition_id, e.edition_id), ${reason},
      CASE WHEN a.progress_review IS NOT NULL AND a.review_edition_id = e.edition_id
        THEN COALESCE(MAX(a.suggested_progress, e.percent), e.percent, a.suggested_progress) ELSE e.percent END,
      e.edition_id
    FROM decisions a JOIN evidence e ON e.attempt_id = a.id AND e.step = a.step + 1
  )
  UPDATE reading_attempts SET
    work_progress = d.work_progress, progress_edition_id = d.progress_edition_id,
    progress_review = d.progress_review,
    suggested_progress = CASE WHEN d.progress_review IS NOT NULL THEN d.suggested_progress END,
    review_edition_id = CASE WHEN d.progress_review IS NOT NULL THEN d.review_edition_id END,
    progress_revision = progress_revision + d.step
  FROM decisions d WHERE reading_attempts.id = d.id
    AND d.step = (SELECT MAX(step) FROM evidence WHERE attempt_id = d.id)`)
    .bind(JSON.stringify(sessionIds), readerId);
}

const workStart = `COALESCE(edition_contents.start_position, (
  SELECT MAX(COALESCE(prev.end_position, prev.start_position)) FROM edition_contents prev
  WHERE prev.edition_id = edition_contents.edition_id AND prev.sort_order < edition_contents.sort_order
))`;
const workEnd = `COALESCE(edition_contents.end_position, (
  SELECT MIN(COALESCE(next.start_position, next.end_position)) FROM edition_contents next
  WHERE next.edition_id = edition_contents.edition_id AND next.sort_order > edition_contents.sort_order
))`;

function manualEligibility(readerId: string, attemptId: string, input: ManualReading) {
  const { editionId, readingDate, startPosition, endPosition, contentStartPosition } = input;
  // Neighbouring Works may share a boundary position. When a bound is
  // missing, apply the same ordering rule as catalog.parseContentRanges.
  const eligible = `FROM (
    SELECT a.id AS attempt, editions.id AS edition, editions.edition_length AS length,
      CASE WHEN editions.progress_unit = 'page' THEN 1 ELSE 0 END AS minimum,
      COALESCE(prior.content_start_position, ?, CASE WHEN editions.progress_unit = 'page' THEN 1 ELSE 0 END) AS contentStart,
      ${workStart} AS lowerBound, ${workEnd} AS upperBound
    FROM reading_attempts a
    JOIN edition_contents ON edition_contents.work_id = a.work_id
    JOIN editions ON editions.id = edition_contents.edition_id
    LEFT JOIN attempt_editions prior ON prior.attempt_id = a.id AND prior.edition_id = editions.id
    WHERE a.id = ? AND a.user_id = ?
      AND (a.status IN ('not_started', 'currently_reading') OR ? BETWEEN a.started_on AND a.ended_on)
      AND editions.id = ?
  ) WHERE contentStart >= minimum AND COALESCE(?, lowerBound, minimum) >= MAX(minimum, COALESCE(lowerBound, minimum))
    AND (upperBound IS NULL OR upperBound >= MAX(contentStart, ?))
    AND (length IS NULL OR length >= MAX(contentStart, ?))`;
  const lastPosition = endPosition ?? startPosition ?? 0;
  const criteria = [contentStartPosition, attemptId, readerId, readingDate, editionId, startPosition ?? endPosition, lastPosition, lastPosition];
  return { eligible, criteria };
}

// D1 runs the batch in one transaction. Check membership and the current
// Edition Length inside it, including when reusing an Attempt/Edition pair.
export async function saveManualReading(readerId: string, attemptId: string, input: ManualReading, env: Env) {
  const { editionId, readingDate, readingTimeSeconds, startPosition, endPosition, contentStartPosition } = input;
  const id = uuidv4();
  const { eligible, criteria } = manualEligibility(readerId, attemptId, input);
  const db = env.DB;
  const [, inserted, , , , saved] = await db.batch<RecordedReading>([
    db.prepare(`INSERT INTO attempt_editions (id, attempt_id, edition_id, content_start_position)
      SELECT ?, attempt, edition, contentStart ${eligible}
      ON CONFLICT(attempt_id, edition_id) DO NOTHING`)
      .bind(uuidv4(), ...criteria),
    db.prepare(`INSERT INTO attempt_sessions
        (id, attempt_edition_id, reading_date, reading_time_seconds, start_position, end_position)
      SELECT ?, pair.id, ?, ?, ?, ? FROM attempt_editions pair
      WHERE pair.attempt_id = ? AND pair.edition_id = ?
        AND pair.content_start_position = COALESCE(?, pair.content_start_position)
        AND EXISTS (SELECT 1 ${eligible})`)
      .bind(id, readingDate, readingTimeSeconds, startPosition, endPosition, attemptId, editionId,
        contentStartPosition, ...criteria),
    db.prepare(`INSERT INTO library_entries (id, user_id, edition_id, created_at)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM attempt_sessions WHERE id = ?)
      ON CONFLICT(user_id, edition_id) DO NOTHING`).bind(uuidv4(), readerId, editionId, Date.now(), id),
    db.prepare(`UPDATE reading_attempts SET status = 'currently_reading'
      WHERE id = ? AND user_id = ? AND status = 'not_started'
        AND EXISTS (SELECT 1 FROM attempt_sessions WHERE id = ?)`).bind(attemptId, readerId, id),
    advanceProgress(env, readerId, [id]),
    sessionQuery(readerId, attemptId, env, id),
  ]);
  return inserted.meta.changes ? saved.results[0] : null;
}

// As for manual logging, neighbouring Works may share a boundary position.
const livePositionMinimum = `COALESCE(${workStart}, CASE WHEN editions.progress_unit = 'page' THEN 1 ELSE 0 END)`;
const livePositionLimit = `COALESCE(${workEnd}, editions.edition_length)`;

export async function getLiveReadingChoices(readerId: string, env: Env, target?: { attemptId: string; editionId: string }) {
  return getDbClient(env).select({
    attemptId: readingAttempts.id, editionId: editions.id, title: works.title,
    displayedTitle: editions.displayedTitle, format: editions.format, progressUnit: editions.progressUnit,
    publisher: editions.publisher, publicationDate: editions.publicationDate,
    positionMinimum: sql<number>`${sql.raw(livePositionMinimum)}`,
    positionLimit: sql<number | null>`${sql.raw(livePositionLimit)}`,
    contentStartPosition: attemptEditions.contentStartPosition,
  }).from(readingAttempts)
    .innerJoin(works, eq(works.id, readingAttempts.workId))
    .innerJoin(editionContents, eq(editionContents.workId, works.id))
    .innerJoin(editions, eq(editions.id, editionContents.editionId))
    .leftJoin(attemptEditions, and(eq(attemptEditions.attemptId, readingAttempts.id), eq(attemptEditions.editionId, editions.id)))
    .where(and(eq(readingAttempts.userId, readerId),
      target && eq(readingAttempts.id, target.attemptId), target && eq(editions.id, canonicalEditionId(target.editionId)),
      inArray(readingAttempts.status, ['not_started', 'currently_reading'])))
    .orderBy(asc(works.title), asc(editions.displayedTitle), asc(editions.id));
}

export async function getLiveCapture(readerId: string, env: Env): Promise<LiveCapture | null> {
  const { id, version, segments, pausedAt } = liveCaptures;
  return await getDbClient(env).select({ id, version, segments, pausedAt }).from(liveCaptures)
    .where(eq(liveCaptures.userId, readerId)).get() ?? null;
}

export async function cancelLiveCapture(readerId: string, capture: LiveCapture, env: Env) {
  return getDbClient(env).delete(liveCaptures).where(and(
    eq(liveCaptures.userId, readerId), eq(liveCaptures.id, capture.id), eq(liveCaptures.version, capture.version)
  )).returning({ id: liveCaptures.id }).get();
}

// Check every segment at the point of writing. One unfinished attempt per
// Reader and Work means a different eligible attempt is a different Work.
// Recheck new positions on Switch and all segments on Complete. Earlier
// Edition corrections must not prevent pausing or switching Works.
const segmentPositionsFit = `COALESCE(json_extract(segment.value, '$.startPosition'),
  json_extract(segment.value, '$.endPosition'), ${Number.MAX_SAFE_INTEGER}) >= ${livePositionMinimum}
  AND COALESCE(json_extract(segment.value, '$.endPosition'), json_extract(segment.value, '$.startPosition'), 0)
    <= COALESCE(${livePositionLimit}, ${Number.MAX_SAFE_INTEGER})`;

const eligibleCapture = (completing = false, newSegment?: number) => `NOT EXISTS (
  SELECT 1 FROM json_each(?) segment
  WHERE NOT EXISTS (
    SELECT 1 FROM reading_attempts a
    JOIN edition_contents ON edition_contents.work_id = a.work_id
    JOIN editions ON editions.id = edition_contents.edition_id
    WHERE a.user_id = ? AND a.status IN ('not_started', 'currently_reading')
      AND a.id = json_extract(segment.value, '$.attemptId')
      AND editions.id = json_extract(segment.value, '$.editionId')
      ${newSegment === undefined ? '' : `AND (segment.key <> ${newSegment} OR (
        json_extract(segment.value, '$.contentStartPosition') <= COALESCE(${livePositionLimit}, ${Number.MAX_SAFE_INTEGER})
        AND NOT EXISTS (SELECT 1 FROM attempt_editions p WHERE p.attempt_id=a.id AND p.edition_id=editions.id
          AND p.content_start_position<>json_extract(segment.value, '$.contentStartPosition'))))`}
      ${newSegment ? `AND (segment.key <> ${newSegment - 1} OR (${segmentPositionsFit}))` : ''}
      ${completing ? `AND ${segmentPositionsFit} AND COALESCE(
          (SELECT pair.content_start_position FROM attempt_editions pair
           WHERE pair.attempt_id = a.id AND pair.edition_id = editions.id),
          json_extract(segment.value, '$.contentStartPosition'))
        <= COALESCE(${livePositionLimit}, ${Number.MAX_SAFE_INTEGER})` : ''}
  )
)`;

export async function putLiveCapture(readerId: string, capture: LiveCapture, env: Env, switching = false) {
  const { id, version, pausedAt } = capture;
  const segments = JSON.stringify(capture.segments);
  const statement = version === 1
    ? env.DB.prepare(`INSERT INTO live_captures (id, user_id, version, segments)
        SELECT ?, ?, 1, ? WHERE ${eligibleCapture(false, 0)} ON CONFLICT(user_id) DO NOTHING`)
      .bind(id, readerId, segments, segments, readerId)
    : env.DB.prepare(`UPDATE live_captures SET segments = ?, paused_at = ?, version = ?
        WHERE id = ? AND user_id = ? AND version = ? AND ${eligibleCapture(false, switching ? capture.segments.length - 1 : undefined)}`)
      .bind(segments, pausedAt, version, id, readerId, version - 1, segments, readerId);
  return (await statement.run()).meta.changes === 1;
}

// Claim this exact version inside the D1 batch. The temporary -1 is never
// committed. A losing request reads no segments, even if a new capture starts.
// Set-based writes keep the number of statements independent of switches.
export async function completeLiveCapture(readerId: string, capture: LiveCapture, env: Env) {
  const db = env.DB;
  const entries = capture.segments.map(segment => {
    const { attemptId, editionId, readingDate, contentStartPosition, startedAt, endedAt, pauses } = segment;
    if (endedAt === null) throw new Error('Cannot complete an open segment');
    return {
      attemptId, editionId, readingDate, contentStartPosition, liveTiming: { startedAt, endedAt, pauses },
      startPosition: segment.startPosition, endPosition: segment.endPosition,
      readingTimeSeconds: Math.floor(activeMilliseconds(segment, endedAt) / 1000),
      pairId: uuidv4(), sessionId: uuidv4(), entryId: uuidv4(),
    };
  });
  const rows = JSON.stringify(entries);
  const claimed = `SELECT value FROM live_captures, json_each(live_captures.segments)
    WHERE live_captures.id = ? AND user_id = ? AND version = -1`;
  const args = [capture.id, readerId];
  const [claim] = await db.batch([
    db.prepare(`UPDATE live_captures SET version = -1, segments = ?
      WHERE id = ? AND user_id = ? AND version = ? AND ${eligibleCapture(true)}`)
      .bind(rows, ...args, capture.version, rows, readerId),
    db.prepare(`INSERT INTO attempt_editions (id, attempt_id, edition_id, content_start_position)
      SELECT json_extract(value, '$.pairId'), json_extract(value, '$.attemptId'),
        json_extract(value, '$.editionId'), json_extract(value, '$.contentStartPosition') FROM (${claimed}) WHERE true
      ON CONFLICT(attempt_id, edition_id) DO NOTHING`).bind(...args),
    db.prepare(`INSERT INTO attempt_sessions
        (id, attempt_edition_id, reading_date, reading_time_seconds, live_timing, start_position, end_position)
      SELECT json_extract(value, '$.sessionId'), pair.id, json_extract(value, '$.readingDate'),
        json_extract(value, '$.readingTimeSeconds'), json_extract(value, '$.liveTiming'),
        json_extract(value, '$.startPosition'), json_extract(value, '$.endPosition')
      FROM (${claimed}) JOIN attempt_editions pair ON pair.attempt_id = json_extract(value, '$.attemptId')
        AND pair.edition_id = json_extract(value, '$.editionId')`).bind(...args),
    db.prepare(`INSERT INTO library_entries (id, user_id, edition_id, created_at)
      SELECT json_extract(value, '$.entryId'), ?, json_extract(value, '$.editionId'), ?
      FROM (${claimed}) WHERE true ON CONFLICT(user_id, edition_id) DO NOTHING`).bind(readerId, Date.now(), ...args),
    db.prepare(`UPDATE reading_attempts SET status = 'currently_reading'
      WHERE user_id = ? AND status = 'not_started'
        AND id IN (SELECT json_extract(value, '$.attemptId') FROM (${claimed}))`).bind(readerId, ...args),
    advanceProgress(env, readerId, entries.map(entry => entry.sessionId)),
    db.prepare('DELETE FROM live_captures WHERE id = ? AND user_id = ? AND version = -1').bind(...args),
  ]);
  return claim.meta.changes === 1;
}

export async function setWorkProgress(attempt: typeof readingAttempts.$inferSelect, value: number | null, env: Env) {
  const result = await getDbClient(env).update(readingAttempts).set({
    workProgress: value,
    // A Catalog Merge can redirect either reference after the form was loaded.
    progressEditionId: sql`CASE WHEN progress_review='switch' THEN review_edition_id ELSE progress_edition_id END`,
    status: value !== null && value > 0
      ? sql`CASE WHEN status = 'not_started' THEN 'currently_reading' ELSE status END` : undefined,
    progressReview: null, reviewEditionId: null, suggestedProgress: null,
    progressRevision: attempt.progressRevision + 1,
  }).where(and(eq(readingAttempts.id, attempt.id), eq(readingAttempts.userId, attempt.userId),
    eq(readingAttempts.progressRevision, attempt.progressRevision)));
  return result.meta.changes === 1;
}

// Immediately follows the guarded mutation, so changes() is scoped to it.
// Only compare evidence within the affected Edition, never native page
// numbers from separate Editions. A correction never writes work_progress.
function reviewCorrection(env: Env, readerId: string, prior: RecordedReading) {
  const { attemptId, editionId } = prior;
  return env.DB.prepare(`${correctionEvidence}, coverage AS (
    SELECT old, percent, before, MAX(percent) OVER (
      PARTITION BY old ORDER BY before, percent, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ) AS previous FROM evidence
  ), gaps AS (
    SELECT old, COALESCE(previous, 0) AS lo, before AS hi FROM coverage
    WHERE ROUND(before - COALESCE(previous, 0), 10) >= 10
  ), comparison AS (
    SELECT MAX(percent) FILTER (WHERE old = 0) AS furthest,
      MAX(percent) FILTER (WHERE old = 1) AS prior_furthest,
      EXISTS (
        SELECT 1 FROM reading_attempts a
        WHERE a.id = ? AND a.user_id = ? AND a.status = 'currently_reading'
          AND COALESCE(a.work_progress, 0) = 0 AND NOT EXISTS (
            SELECT 1 FROM attempt_editions p LEFT JOIN attempt_sessions s ON s.attempt_edition_id = p.id
            WHERE p.attempt_id = a.id AND (p.prior_page > 0 OR s.id IS NOT NULL)
          )
      ) AS reset
    FROM coverage
  )
  UPDATE reading_attempts SET
    status = CASE WHEN reset THEN 'not_started' ELSE status END,
    progress_edition_id = CASE WHEN reset THEN NULL ELSE progress_edition_id END,
    progress_review = CASE WHEN reset THEN NULL WHEN progress_review = 'switch' AND review_edition_id = ?
      AND EXISTS (SELECT 1 FROM current_sessions) THEN 'switch' ELSE 'correction' END,
    suggested_progress = furthest,
    review_edition_id = CASE WHEN NOT reset THEN ? END, progress_revision = progress_revision + 1
  FROM comparison WHERE changes() = 1 AND reading_attempts.id = ? AND user_id = ?
    AND (reset OR (review_edition_id = ? AND NOT EXISTS (
        SELECT 1 FROM evidence WHERE old = 0 AND percent = suggested_progress
      )) OR (furthest IS NOT prior_furthest AND furthest IS NOT work_progress)
      OR EXISTS (
        SELECT 1 FROM gaps g WHERE g.old = 0 AND NOT EXISTS (
          SELECT 1 FROM gaps prev WHERE prev.old = 1 AND prev.lo < g.hi AND prev.hi > g.lo
            AND ROUND(MAX(0, prev.lo - g.lo) + MAX(0, g.hi - prev.hi), 10) < 10
        )
      ))`)
    .bind(attemptId, readerId, editionId, prior.id, prior.id, prior.startPosition, prior.endPosition,
      attemptId, readerId, editionId, editionId, attemptId, readerId, editionId);
}

type StoredReading = Omit<RecordedReading, 'liveTiming'> & { liveTiming: string | null };

function decodeReading(row: StoredReading): RecordedReading {
  return { ...row, liveTiming: row.liveTiming ? JSON.parse(row.liveTiming) as LiveTiming : null };
}

export async function getAttemptSession(readerId: string, attemptId: string, sessionId: string, env: Env) {
  const row = await sessionQuery(readerId, attemptId, env, sessionId).first<StoredReading>();
  return row ? decodeReading(row) : null;
}

// A form may stay open across another tab's save. Compare only editable
// values, then guard those same columns in the mutation below.
export function readingRevision(row: RecordedReading) {
  return [row.readingDate, row.readingTimeSeconds, row.startPosition, row.endPosition].join('|');
}

export async function correctReadingSession(
  readerId: string, attemptId: string, sessionId: string, input: ManualReading | null, env: Env, revision?: string
) {
  const db = env.DB;
  const prior = await getAttemptSession(readerId, attemptId, sessionId, env);
  if (!prior) return undefined;
  if (revision !== undefined && revision !== readingRevision(prior)) return 'stale' as const;
  // Imported zero-second records can retain their original Reading Time.
  if (input?.readingTimeSeconds === 0 && prior.readingTimeSeconds !== 0) return 'zero' as const;
  if (input && prior.liveTiming &&
      (input.readingDate !== prior.readingDate || input.readingTimeSeconds !== prior.readingTimeSeconds)) {
    return 'timed' as const;
  }
  const { editionId } = prior;
  if (input && (input.editionId !== editionId ||
      (input.contentStartPosition !== null && input.contentStartPosition !== prior.contentStartPosition))) return null;

  const owned = `WHERE id = ? AND reading_date = ? AND reading_time_seconds = ?
    AND start_position IS ? AND end_position IS ? AND attempt_edition_id IN (
    SELECT p.id FROM attempt_editions p JOIN reading_attempts a ON a.id = p.attempt_id
    WHERE a.id = ? AND a.user_id = ? AND p.edition_id = ?
      AND (? IS NULL OR a.finishing_session_id IS NOT ? OR a.ended_on = ?)
  )`;
  const keys = [sessionId, prior.readingDate, prior.readingTimeSeconds, prior.startPosition, prior.endPosition, attemptId, readerId, editionId,
    input?.readingDate ?? null, sessionId, input?.readingDate ?? null];
  const statements: D1PreparedStatement[] = [];
  if (input) {
    const { eligible, criteria } = manualEligibility(readerId, attemptId, input);
    // Imported Sessions have a count but no positions. Only a complete
    // replacement range gives us enough evidence to recalculate Pages Read.
    const replaceCount = input.startPosition !== null && input.endPosition !== null;
    statements.push(db.prepare(`UPDATE attempt_sessions SET reading_date = ?, reading_time_seconds = ?,
      legacy_pages_read = ${replaceCount ? 'NULL' : 'legacy_pages_read'},
      start_position = ?, end_position = ? ${owned} AND EXISTS (SELECT 1 ${eligible})`)
      .bind(input.readingDate, input.readingTimeSeconds, input.startPosition, input.endPosition, ...keys, ...criteria));
  } else {
    statements.push(db.prepare(`DELETE FROM attempt_sessions ${owned}`).bind(...keys));
  }
  // Even time-only deletions can remove the last evidence of activity.
  if (!input || prior.endPosition !== input.endPosition || prior.startPosition !== input.startPosition) {
    statements.push(reviewCorrection(env, readerId, prior));
  }
  if (input) statements.push(sessionQuery(readerId, attemptId, env, sessionId));
  const results = await db.batch<StoredReading>(statements);
  if (!results[0].meta.changes) return null;
  return input ? decodeReading(results.at(-1)!.results[0]) : prior;
}

// Reading backfill. The exact same ordered inputs gate the write and detect
// subsequent edits, removals and ownership changes while legacy writes remain.
export interface ReadingSource {
  owner: string | null;
  work: string | null;
  edition: string | null;
  entry: string | null;
  offset: number;
  finished: number;
  unit: string;
  length: number | null;
  first: number | null;
  last: number | null;
  omnibus: number;
  sessions: { id: string; owner: string | null; date: string; pages: number; seconds: number; finished: number }[];
}

const readingJoins = `FROM books b
  LEFT JOIN legacy_catalog_links c ON c.book_id=b.id AND c.status='linked'
  LEFT JOIN editions e ON e.id=c.edition_id
  LEFT JOIN edition_contents w ON w.edition_id=e.id AND w.work_id=c.work_id
  LEFT JOIN legacy_library_links l ON l.book_id=b.id AND l.status='migrated'
    AND l.user_id=b.user_id AND l.work_id=w.work_id AND l.edition_id=e.id
  LEFT JOIN library_entries entry ON entry.id=l.library_entry_id AND entry.user_id=b.user_id AND entry.edition_id=e.id`;

const readingFacts = `json_object('owner', b.user_id, 'work', w.work_id, 'edition', e.id, 'entry', entry.id,
  'offset', b.starting_page, 'finished', b.finished, 'unit', e.progress_unit, 'length', e.edition_length,
  'first', w.start_position, 'last', w.end_position,
  'omnibus', EXISTS (SELECT 1 FROM edition_contents o WHERE o.edition_id=e.id AND o.work_id<>w.work_id),
  'sessions', (SELECT json_group_array(json_object('id', id, 'owner', user_id, 'date', date,
    'pages', pages_read, 'seconds', duration, 'finished', finished))
    FROM (SELECT * FROM reading_sessions WHERE book_id=b.id ORDER BY id)))`;

const unfinishedCollision = `(EXISTS (SELECT 1 FROM reading_attempts a WHERE a.user_id=b.user_id
  AND a.work_id=w.work_id AND a.status IN ('not_started','currently_reading'))
  OR EXISTS (SELECT 1 FROM legacy_catalog_links sibling JOIN books other ON other.id=sibling.book_id
    WHERE sibling.work_id=w.work_id AND sibling.status='linked' AND other.user_id=b.user_id AND other.id<>b.id
    AND other.finished=0 AND (other.starting_page>0 OR EXISTS (
      SELECT 1 FROM reading_sessions s WHERE s.book_id=other.id))))`;

const previouslyImported = `EXISTS (SELECT 1 FROM reading_sessions s JOIN legacy_reading_claims claim
  ON claim.session_id=s.id WHERE s.book_id=b.id AND claim.book_id<>b.id)`;

interface ReadingCandidate { bookId: string; facts: string; collision: number; moved: number }

export async function getLegacyReadingQueue(limit: number, env: Env) {
  return (await env.DB.prepare(`SELECT b.id bookId, ${readingFacts} facts, ${unfinishedCollision} collision, ${previouslyImported} moved
    ${readingJoins} WHERE NOT EXISTS (SELECT 1 FROM legacy_reading_links r WHERE r.book_id=b.id)
    ORDER BY b.id LIMIT ?`).bind(limit).all<ReadingCandidate>()).results;
}

// Compare the full private result at undo time, including later Sessions on
// other Editions, progress decisions and the optional Finishing Session.
const importedReading = `json_array(a.user_id,a.work_id,a.status,a.started_on,a.ended_on,a.finishing_session_id,
  a.work_progress,a.progress_edition_id,a.progress_review,a.suggested_progress,a.review_edition_id,a.progress_revision,
  (SELECT json_group_array(json_array(id,edition_id,content_start_position,prior_page))
    FROM (SELECT * FROM attempt_editions WHERE attempt_id=a.id ORDER BY id)),
  (SELECT json_group_array(json_array(id,attempt_edition_id,reading_date,reading_time_seconds,legacy_pages_read,
    start_position,end_position,live_timing)) FROM (SELECT s.* FROM attempt_sessions s
      JOIN attempt_editions p ON p.id=s.attempt_edition_id WHERE p.attempt_id=a.id ORDER BY s.id)))`;

export async function commitLegacyReading(item: ReadingCandidate, source: ReadingSource,
  decision: import('./legacy-reading-backfill').ReadingDecision, env: Env) {
  const db = env.DB;
  const { bookId, facts } = item;
  const eligible = `${readingJoins} WHERE b.id=? AND ${readingFacts}=?
    AND NOT EXISTS (SELECT 1 FROM legacy_reading_links r WHERE r.book_id=b.id)`;
  if (decision.status !== 'migrated') {
    const reason = decision.status === 'review' ? decision.reason : null;
    const result = await db.prepare(`INSERT INTO legacy_reading_links
      (book_id,status,review_reason,session_count,source_facts,undo_token)
      SELECT b.id,?,?,0,?,? ${eligible}`).bind(decision.status, reason, reason ? null : facts, reason ? null : uuidv4(), bookId, facts).run();
    return result.meta.changes === 1;
  }

  const id = uuidv4();
  const pair = uuidv4();
  const { history, start, end, finishing, progress, suggestion } = decision;
  // Only this batch knows the new UUIDs. If the guarded INSERT lost
  // a race, no later statement can write to the winner's Attempt.
  const [insert] = await db.batch([
    db.prepare(`INSERT INTO reading_attempts (id,user_id,work_id,status,started_on,ended_on,created_at,
      work_progress,progress_edition_id,progress_review,suggested_progress,review_edition_id)
      SELECT ?,b.user_id,w.work_id,?,?,?,?,?,e.id,?,?,? ${eligible}
      AND NOT ${previouslyImported} AND (? IS NOT NULL OR NOT ${unfinishedCollision})`).bind(id, end ? 'finished' : 'currently_reading',
        start,end,Date.now(),progress,suggestion === null ? null : 'legacy',suggestion,
        suggestion === null ? null : source.edition,bookId,facts,end),
    db.prepare(`INSERT INTO attempt_editions (id,attempt_id,edition_id,content_start_position,prior_page)
      SELECT ?,id,progress_edition_id,?,? FROM reading_attempts WHERE id=?`).bind(pair,source.unit === 'page' ? 1 : 0,source.offset || null,id),
    db.prepare(`INSERT INTO attempt_sessions (id,attempt_edition_id,reading_date,reading_time_seconds,legacy_pages_read)
      SELECT json_extract(value,'$.id'),?,json_extract(value,'$.date'),json_extract(value,'$.seconds'),
        json_extract(value,'$.pages') FROM json_each(?) WHERE EXISTS (SELECT 1 FROM attempt_editions WHERE id=?)`)
      .bind(pair,JSON.stringify(history),pair),
    db.prepare('UPDATE reading_attempts SET finishing_session_id=? WHERE id=?').bind(finishing,id),
    db.prepare(`INSERT INTO legacy_reading_links (book_id,status,attempt_id,session_count,source_facts,undo_token,imported_facts)
      SELECT ?,'migrated',a.id,?,?,?,${importedReading} FROM reading_attempts a WHERE a.id=?`)
      .bind(bookId,history.length,facts,uuidv4(),id),
    db.prepare(`INSERT INTO legacy_reading_claims (session_id,book_id)
      SELECT s.id,s.book_id FROM reading_sessions s JOIN legacy_reading_links r ON r.book_id=s.book_id
      WHERE r.attempt_id=?`).bind(id),
  ]);
  return insert.meta.changes === 1;
}

// Compare through Catalog Merge redirects without rewriting the original
// snapshots. A collapsed Entry follows the same Reader's migrated link only
// when its Edition was retired. A missing Entry must still register as a change.
function redirectedId(column: 'source_facts' | 'imported_facts', path: string, table: 'work_merges' | 'edition_merges') {
  const id = `json_extract(r.${column}, '${path}')`;
  return `COALESCE((SELECT canonical_id FROM ${table} WHERE duplicate_id=${id}), ${id})`;
}
const originalSource = `json_replace(r.source_facts,
  '$.work', ${redirectedId('source_facts', '$.work', 'work_merges')},
  '$.edition', ${redirectedId('source_facts', '$.edition', 'edition_merges')},
  '$.entry', CASE WHEN json_extract(r.source_facts,'$.entry') IS NOT NULL AND l.library_entry_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM edition_merges WHERE duplicate_id=json_extract(r.source_facts,'$.edition')
      AND canonical_id=l.edition_id) THEN l.library_entry_id ELSE json_extract(r.source_facts,'$.entry') END)`;

// An import creates exactly one Attempt/Edition pair. Resolve its Edition
// and the progress and review references, keeping every Reading Session ID intact.
const originalImport = `json_replace(r.imported_facts,
  '$[1]', ${redirectedId('imported_facts', '$[1]', 'work_merges')},
  '$[7]', ${redirectedId('imported_facts', '$[7]', 'edition_merges')},
  '$[10]', ${redirectedId('imported_facts', '$[10]', 'edition_merges')},
  '$[12][0][1]', ${redirectedId('imported_facts', '$[12][0][1]', 'edition_merges')})`;

export async function undoReadingBackfill(bookId: string, undoToken: string, env: Env) {
  // ON DELETE SET NULL clears the link's target. Only clear the migration
  // boundary after a successful guarded delete, or for a no-activity row.
  // SQLite changes() counts the immediately preceding direct delete only.
  const [, link] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM reading_attempts AS a WHERE EXISTS (
      SELECT 1 FROM legacy_reading_links r WHERE r.book_id=? AND r.undo_token=? AND r.attempt_id=a.id
      AND ${originalImport}=${importedReading}) AND NOT EXISTS (
      SELECT 1 FROM live_captures c,json_each(c.segments) s WHERE c.user_id=a.user_id
        AND json_extract(s.value,'$.attemptId')=a.id)`).bind(bookId,undoToken),
    env.DB.prepare(`DELETE FROM legacy_reading_links WHERE book_id=? AND undo_token=?
      AND (status='untouched' OR (status='migrated' AND changes()=1))`).bind(bookId,undoToken),
  ]);
  return link.meta.changes > 0;
}

export async function recheckReadingBackfillReview(env: Env) {
  return (await env.DB.prepare("DELETE FROM legacy_reading_links WHERE status='review'").run()).meta.changes;
}

export async function getReadingBackfillReport(env: Env, attentionOffset = 0) {
  const rows = `SELECT b.id bookId,b.user_id owner,r.status,r.review_reason reviewReason,r.undo_token undoToken,r.session_count n,
    r.source_facts IS NOT NULL AND ${originalSource}<>${readingFacts} changed
    ${readingJoins} LEFT JOIN legacy_reading_links r ON r.book_id=b.id`;
  const [summary, page] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`SELECT COUNT(*) legacyRows,COUNT(*)-COUNT(status) remaining,COUNT(status) attentionTotal,
      COUNT(DISTINCT CASE WHEN status='migrated' THEN owner END) readers,
      COUNT(*) FILTER (WHERE status='migrated') migrated,COUNT(*) FILTER (WHERE status='untouched') untouched,
      COUNT(*) FILTER (WHERE status='review') review,COALESCE(SUM(n),0) sessions,
      (SELECT COUNT(*) FROM reading_sessions) legacySessions,COALESCE(SUM(changed),0) changedSinceMigration
      FROM (${rows})`),
    env.DB.prepare(`SELECT bookId,status,reviewReason,undoToken,changed FROM (${rows}) WHERE status IS NOT NULL
      ORDER BY status='review' DESC,changed DESC,bookId LIMIT ? OFFSET ?`).bind(LEGACY_ATTENTION_PAGE_SIZE,attentionOffset),
  ]);
  const totals = summary.results[0] as Record<'legacyRows'|'remaining'|'attentionTotal'|'readers'|'migrated'|
    'untouched'|'review'|'sessions'|'legacySessions'|'changedSinceMigration', number>;
  const attention = page.results.map(row => ({ bookId: String(row.bookId), status: String(row.status),
    undoToken: row.undoToken as string | null, reviewReason: row.reviewReason as string | null, changed: !!row.changed }));
  return { ...totals, attempts: totals.migrated, conflicts: totals.review + totals.changedSinceMigration, attentionOffset, attention };
}

// Keep the legacy archive separate. A changed source can overlap an imported
// Reading Attempt, so it must never contribute to the Reader's totals twice.
export async function getUnreconciledReading(readerId: string, env: Env) {
  return (await env.DB.prepare(`SELECT b.id, b.title, b.author ${readingJoins}
    LEFT JOIN legacy_reading_links r ON r.book_id=b.id
    WHERE b.user_id=? AND (b.starting_page<>0 OR b.finished<>0 OR EXISTS
      (SELECT 1 FROM reading_sessions s WHERE s.book_id=b.id AND s.user_id=b.user_id)
      OR r.status='migrated')
    AND (r.source_facts IS NULL OR ${originalSource}<>${readingFacts})
    ORDER BY b.title, b.id`).bind(readerId).all<Pick<Book, 'id' | 'title' | 'author'>>()).results;
}

export function getReadingChoices(readerId: string, env: Env) {
  return getDbClient(env).select({
    id: readingAttempts.id, workId: works.id, title: works.title, status: readingAttempts.status,
    startedOn: readingAttempts.startedOn, endedOn: readingAttempts.endedOn,
  }).from(readingAttempts).innerJoin(works, eq(works.id, readingAttempts.workId))
    .where(eq(readingAttempts.userId, readerId))
    .orderBy(desc(readingAttempts.endedOn), asc(works.titleSearch), desc(readingAttempts.createdAt));
}

const activityFrom = `FROM attempt_sessions s
  JOIN attempt_editions pair ON pair.id=s.attempt_edition_id
  JOIN reading_attempts a ON a.id=pair.attempt_id
  JOIN editions e ON e.id=pair.edition_id
  JOIN works w ON w.id=a.work_id WHERE a.user_id=?`;

export async function getRecentReading(readerId: string, limit: number, offset: number, env: Env) {
  return (await env.DB.prepare(`SELECT s.id, s.reading_date readingDate, s.reading_time_seconds seconds,
    s.start_position startPosition, s.end_position endPosition, s.live_timing IS NOT NULL timed,
    ${pagesReadSQL} pagesRead, w.id workId, w.title, e.id editionId, e.format, e.progress_unit progressUnit,
    a.id attemptId, a.status, a.finishing_session_id=s.id finishing, a.work_progress workProgress
    ${activityFrom} ORDER BY s.reading_date DESC, s.id DESC LIMIT ? OFFSET ?`).bind(readerId,limit,offset).all<{
      id: string; readingDate: string; seconds: number; startPosition: number | null; endPosition: number | null;
      timed: number; pagesRead: number | null; workId: string; title: string; editionId: string;
      format: Edition['format']; progressUnit: Edition['progressUnit']; attemptId: string;
      status: typeof readingAttempts.$inferSelect.status; finishing: number | null; workProgress: number | null;
    }>()).results;
}

export async function getReadingTotals(readerId: string, env: Env) {
  // Count each measure at its own level so copies and omnibus contents
  // cannot multiply each other or the Reader's recorded effort.
  return env.DB.prepare(`WITH library AS (SELECT id, edition_id FROM library_entries WHERE user_id=?),
    finished AS (SELECT work_id FROM reading_attempts WHERE user_id=? AND status='finished')
    SELECT (SELECT COUNT(DISTINCT c.work_id) FROM library l JOIN edition_contents c ON c.edition_id=l.edition_id) works,
    (SELECT COUNT(*) FROM library) editions,
    (SELECT COUNT(*) FROM library l JOIN holding_periods h ON h.library_entry_id=l.id WHERE h.ended_on IS NULL) holdings,
    (SELECT COUNT(*) FROM finished) finished,
    (SELECT COUNT(DISTINCT work_id) FROM finished) uniqueWorksFinished,
    COUNT(*) sessions, COUNT(DISTINCT day) days, SUM(seconds) seconds, SUM(pages) pages
    FROM (SELECT s.reading_date day, s.reading_time_seconds seconds, ${pagesReadSQL} pages ${activityFrom})`)
    .bind(readerId, readerId, readerId).first<{
      works: number; editions: number; holdings: number; finished: number; uniqueWorksFinished: number;
      sessions: number; days: number; seconds: number | null; pages: number | null;
    }>();
}

export async function getDemographicInsights(readerId: string, from: string | null, to: string | null, env: Env) {
  // Aggregate before joining credits. The denominator counts each Work once
  // even when several Authors represent different Gender categories.
  const { results } = await env.DB.prepare(`WITH population AS (
    SELECT work_id, MAX(owned) owned, SUM(seconds) seconds FROM (
      SELECT c.work_id, 1 owned, 0 seconds FROM library_entries l
      JOIN holding_periods h ON h.library_entry_id=l.id
      JOIN edition_contents c ON c.edition_id=l.edition_id
      WHERE l.user_id=? AND h.type='owned' AND h.ended_on IS NULL
      UNION ALL
      SELECT a.work_id, 0, s.reading_time_seconds ${activityFrom}
      AND s.reading_date BETWEEN COALESCE(?, '0000-01-01') AND COALESCE(?, '9999-12-31')
    ) GROUP BY work_id
  ), represented AS (
    SELECT DISTINCT p.*, CASE WHEN NULLIF(TRIM(c.gender_provenance),'') IS NULL
      THEN 'unknown' ELSE c.gender END gender
    FROM population p LEFT JOIN contributions credit ON credit.work_id=p.work_id AND credit.role='author'
    LEFT JOIN contributors c ON c.id=credit.contributor_id
  )
  SELECT NULL gender, COALESCE(SUM(owned),0) works, COALESCE(SUM(seconds),0) seconds FROM population
  UNION ALL SELECT gender, SUM(owned), SUM(seconds) FROM represented GROUP BY gender`)
    .bind(readerId, readerId, from, to).all<{ gender: Contributor['gender'] | null; works: number; seconds: number }>();
  return { total: results.find(row => row.gender === null)!, categories: results.filter(row => row.gender !== null) };
}

export async function resolveEditionId(id: string, env: Env) {
  return await env.DB.prepare('SELECT canonical_id FROM edition_merges WHERE duplicate_id=?')
    .bind(id).first<string>('canonical_id') ?? id;
}

export async function getEditionMerges(env: Env) {
  const { operationId, ...fields } = getTableColumns(editionMerges);
  return getDbClient(env).select(fields).from(editionMerges).orderBy(desc(editionMerges.mergedAt));
}

export async function editionMergeChoices(query: string, env: Env) {
  return (await env.DB.prepare(`SELECT e.id, e.format, e.publisher, e.publication_date AS publicationDate,
    COALESCE(e.displayed_title, group_concat(w.title, ' / ')) AS title
    FROM editions e JOIN edition_contents c ON c.edition_id=e.id JOIN works w ON w.id=c.work_id
    GROUP BY e.id HAVING e.id=? OR instr(lower(COALESCE(e.displayed_title,'') || ' ' || group_concat(w.title)),lower(?))
    ORDER BY e.id=? DESC, title, e.id LIMIT 50`).bind(query, query, query)
    .all<{ id: string; format: string; publisher: string | null; publicationDate: string | null; title: string }>()).results;
}

const editionDetails = (alias: 'k' | 'd') => `json_object('id', ${alias}.id, 'displayedTitle', ${alias}.displayed_title,
  'format', ${alias}.format, 'progressUnit', ${alias}.progress_unit, 'editionLength', ${alias}.edition_length,
  'language', ${alias}.language, 'publisher', ${alias}.publisher, 'publicationDate', ${alias}.publication_date,
  'coverUrl', ${alias}.cover_url)`;

// Only shared facts belong in a preview or its fingerprint.
const editionMergeFacts = `SELECT json_object(
  'canonical', ${editionDetails('k')}, 'duplicate', ${editionDetails('d')},
  'contents', (SELECT json_group_array(json_object('id',id,'editionId',edition_id,'workId',work_id,
    'title',title,'startPosition',start_position,'endPosition',end_position,'abridged',abridged))
    FROM (SELECT c.*, w.title FROM edition_contents c JOIN works w ON w.id=c.work_id
      WHERE c.edition_id IN (k.id,d.id) ORDER BY c.edition_id,c.sort_order)),
  'identifiers', (SELECT json_group_array(json_object('id',id,'editionId',edition_id,'namespace',namespace,
    'value',value,'provenance',provenance)) FROM (SELECT * FROM edition_identifiers WHERE edition_id IN (k.id,d.id) ORDER BY id)),
  'credits', (SELECT json_group_array(json_array(id,edition_id,contributor_id,role))
    FROM (SELECT * FROM contributions WHERE edition_id IN (k.id,d.id) ORDER BY id))
) AS facts FROM editions k, editions d WHERE k.id=? AND d.id=? AND k.id<>d.id`;

export function getEditionMergeFacts(keep: string, retire: string, env: Env) {
  return env.DB.prepare(editionMergeFacts).bind(keep, retire).first<string>('facts');
}

export async function commitEditionMerge(
  keep: string, retire: string, facts: string, conflicts: string[], order: string[], env: Env
) {
  const db = env.DB;
  const operation = uuidv4();
  const claim = db.prepare(`WITH pair(k,d) AS (VALUES (?,?)), snapshot AS (${editionMergeFacts}),
    -- Apply manualEligibility to the proposed order. Preview has already
    -- rejected differing known lengths, so either known length is sufficient.
    bounds AS (
      SELECT c.work_id,
        COALESCE(c.start_position, MAX(COALESCE(c.end_position,c.start_position)) OVER (
          ORDER BY j.key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)) lo,
        COALESCE(c.end_position, MIN(COALESCE(c.start_position,c.end_position)) OVER (
          ORDER BY j.key ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING),
          json_extract(facts,'$.canonical.editionLength'),json_extract(facts,'$.duplicate.editionLength')) hi
      FROM snapshot,json_each(?) j JOIN edition_contents c ON c.id=j.value
    )
    INSERT INTO edition_merges (duplicate_id,canonical_id,original_canonical_id,operation_id,canonical_title,
      canonical_date,duplicate_title,duplicate_date,conflicts,merged_at)
    SELECT d,k,k,?,COALESCE(json_extract(facts,'$.canonical.displayedTitle'),k),
      json_extract(facts,'$.canonical.publicationDate'),COALESCE(json_extract(facts,'$.duplicate.displayedTitle'),d),
      json_extract(facts,'$.duplicate.publicationDate'),?,?
    FROM pair,snapshot WHERE facts=?
      AND NOT EXISTS (SELECT 1 FROM attempt_editions a JOIN attempt_editions b USING(attempt_id)
        WHERE a.edition_id=k AND b.edition_id=d AND
          (a.content_start_position<>b.content_start_position OR a.prior_page<>b.prior_page))
      AND NOT EXISTS (
        SELECT 1 FROM attempt_editions p JOIN reading_attempts a ON a.id=p.attempt_id
        JOIN bounds USING(work_id) LEFT JOIN attempt_sessions s ON s.attempt_edition_id=p.id
        WHERE p.edition_id IN (k,d) AND (p.content_start_position>hi OR p.prior_page>hi
          OR COALESCE(s.start_position,s.end_position)<lo OR COALESCE(s.end_position,s.start_position)>hi))
      AND NOT EXISTS (
        SELECT 1 FROM live_captures t,json_each(t.segments) s
        JOIN reading_attempts a ON a.id=json_extract(s.value,'$.attemptId') JOIN bounds USING(work_id)
        LEFT JOIN attempt_editions b ON b.attempt_id=a.id AND b.edition_id=d
        WHERE json_extract(s.value,'$.editionId')=d OR (json_extract(s.value,'$.editionId')=k AND (
          b.content_start_position<>json_extract(s.value,'$.contentStartPosition')
          OR json_extract(s.value,'$.contentStartPosition')>hi
          OR COALESCE(json_extract(s.value,'$.startPosition'),json_extract(s.value,'$.endPosition'))<lo
          OR COALESCE(json_extract(s.value,'$.endPosition'),json_extract(s.value,'$.startPosition'))>hi)))`)
    .bind(keep, retire, keep, retire, JSON.stringify(order), operation, JSON.stringify(conflicts), new Date().toISOString(), facts);

  // A stale preview or a private conflict leaves pair empty in every statement.
  const run = (statement: string, ...args: string[]) => db.prepare(`WITH pair(k,d) AS (
    SELECT canonical_id,duplicate_id FROM edition_merges WHERE duplicate_id=? AND operation_id=?)
    ${statement}`).bind(retire, operation, ...args);
  const k = '(SELECT k FROM pair)';
  const d = '(SELECT d FROM pair)';
  const entries = `matches AS (SELECT a.id kept,b.id old,b.created_at FROM library_entries a
    JOIN library_entries b USING(user_id) WHERE a.edition_id=${k} AND b.edition_id=${d})`;
  const attempts = `matches AS (SELECT a.id kept,b.id old,b.prior_page FROM attempt_editions a
    JOIN attempt_editions b USING(attempt_id) WHERE a.edition_id=${k} AND b.edition_id=${d})`;
  const [result] = await db.batch([
    claim,
    // Move children before deleting either kind of redundant parent.
    run(`, ${entries} UPDATE library_entries SET created_at=MIN(library_entries.created_at,m.created_at)
      FROM matches m WHERE id=m.kept`),
    run(`, ${entries} UPDATE holding_periods SET library_entry_id=m.kept FROM matches m WHERE library_entry_id=m.old`),
    // Library undo (docs/legacy-backfill.md) may delete a combined Entry only if it created both originals.
    run(`, ${entries} UPDATE legacy_library_links SET entry_created=0 FROM matches m
      WHERE library_entry_id IN (m.kept,m.old) AND
        (SELECT COUNT(DISTINCT l.library_entry_id) FROM legacy_library_links l
          WHERE l.library_entry_id IN (m.kept,m.old) AND l.entry_created=1)<2`),
    run(`, ${entries} UPDATE legacy_library_links SET library_entry_id=m.kept FROM matches m WHERE library_entry_id=m.old`),
    run(`, ${entries} DELETE FROM library_entries WHERE id IN (SELECT old FROM matches)`),
    run(`, ${attempts} UPDATE attempt_editions SET prior_page=COALESCE(attempt_editions.prior_page,m.prior_page)
      FROM matches m WHERE id=m.kept`),
    run(`, ${attempts} UPDATE attempt_sessions SET attempt_edition_id=m.kept FROM matches m WHERE attempt_edition_id=m.old`),
    run(`, ${attempts} DELETE FROM attempt_editions WHERE id IN (SELECT old FROM matches)`),
    run(`UPDATE reading_attempts SET progress_edition_id=${k} WHERE progress_edition_id=${d}`),
    run(`UPDATE reading_attempts SET review_edition_id=${k} WHERE review_edition_id=${d}`),
    run(`DELETE FROM contributions WHERE edition_id=${d} AND (contributor_id,role) IN
      (SELECT contributor_id,role FROM contributions WHERE edition_id=${k})`),
    run(`DELETE FROM edition_contents WHERE edition_id=${d} AND work_id IN
      (SELECT work_id FROM edition_contents WHERE edition_id=${k})`),
    // Stage the new order below zero to avoid intermediate unique-key collisions.
    run(`UPDATE edition_contents SET sort_order=-1-j.key FROM json_each(?) j
      WHERE edition_id IN (${k},${d}) AND edition_contents.id=j.value`, JSON.stringify(order)),
    ...['edition_contents', 'edition_identifiers', 'contributions', 'library_entries', 'attempt_editions',
      'legacy_catalog_links', 'legacy_library_links'].map(table =>
      run(`UPDATE ${table} SET edition_id=${k} WHERE edition_id=${d}`)),
    run(`UPDATE edition_contents SET sort_order=-1-sort_order WHERE edition_id=${k}`),
    run(`UPDATE editions AS a SET displayed_title=COALESCE(a.displayed_title,b.displayed_title),
      language=COALESCE(a.language,b.language), publisher=COALESCE(a.publisher,b.publisher),
      publication_date=COALESCE(a.publication_date,b.publication_date), cover_url=COALESCE(a.cover_url,b.cover_url),
      edition_length=COALESCE(a.edition_length,b.edition_length) FROM editions b WHERE a.id=${k} AND b.id=${d}`),
    run(`UPDATE edition_merges SET canonical_id=${k} WHERE canonical_id=${d}`),
    run(`DELETE FROM catalog_drafts WHERE edition_id=${k}`),
    run(`DELETE FROM editions WHERE id=${d}`),
  ]);
  return result.meta.changes === 1;
}

// Hash only shared Contributor facts and role-qualified credits. Recompute
// that same ordered snapshot inside the batch before moving any references.
const contributorDetails = (alias: 'k' | 'd') => `json_object('id',${alias}.id,'name',${alias}.name,
  'gender',${alias}.gender,'genderProvenance',${alias}.gender_provenance)`;
const contributorMergeFacts = `SELECT json_object(
  'canonical', ${contributorDetails('k')}, 'duplicate', ${contributorDetails('d')},
  'credits', (SELECT json_group_array(json_array(id,contributor_id,work_id,edition_id,role))
    FROM (SELECT * FROM contributions WHERE contributor_id IN (k.id,d.id) ORDER BY id))
) facts FROM contributors k,contributors d WHERE k.id=? AND d.id=? AND k.id<>d.id`;

export function getContributorMergeFacts(keep: string, retire: string, env: Env) {
  return env.DB.prepare(contributorMergeFacts).bind(keep, retire).first<string>('facts');
}

export async function getContributorMerges(env: Env) {
  const { canonicalId, duplicateId, canonical, duplicate, mergedAt } = contributorMerges;
  return getDbClient(env).select({ canonicalId, duplicateId, canonical, duplicate, mergedAt })
    .from(contributorMerges).orderBy(desc(mergedAt));
}

export async function commitContributorMerge(
  keep: string, retire: string, facts: string, adopt: boolean, env: Env
) {
  const db = env.DB;
  const operation = uuidv4();
  const claim = db.prepare(`WITH snapshot AS (${contributorMergeFacts})
    INSERT INTO contributor_merges (duplicate_id,duplicate_name_search,canonical_id,operation_id,canonical,duplicate,merged_at)
    SELECT id,name_search,?,?,json_extract(facts,'$.canonical'),json_extract(facts,'$.duplicate'),?
    FROM contributors,snapshot WHERE id=? AND facts=?`)
    .bind(keep, retire, keep, operation, new Date().toISOString(), retire, facts);

  // Only this invocation's successful claim enables the remaining statements.
  const source = '(SELECT duplicate_id FROM contributor_merges WHERE duplicate_id=? AND operation_id=?)';
  const move = (query: string) => db.prepare(query).bind(keep, retire, operation);
  // Earlier imports could repeat a credit even on just one side. Keep the
  // canonical ID if present, and resolve pending removals before collapsing.
  const ranked = (statement: string) => db.prepare(`WITH credits AS (
    SELECT c.id, FIRST_VALUE(c.id) OVER (PARTITION BY c.work_id,c.edition_id,c.role
      ORDER BY c.contributor_id=m.canonical_id DESC,c.id) AS kept
    FROM contributor_merges m JOIN contributions c ON c.contributor_id IN (m.canonical_id,m.duplicate_id)
    WHERE m.duplicate_id=? AND m.operation_id=?
  ) ${statement}`).bind(retire, operation);
  const [result] = await db.batch([
    claim,
    ...(adopt ? [move(`UPDATE contributors AS k SET gender=d.gender,gender_provenance=d.gender_provenance
      FROM contributors d WHERE k.id=? AND d.id=${source}`)] : []),
    ranked(`UPDATE catalog_proposals SET change=json_set(change,'$.input.contributionId',credits.kept)
      FROM credits WHERE status='pending' AND credits.id<>credits.kept
        AND json_extract(change,'$.kind') IN ('removeWorkContribution','removeEditionContribution')
        AND json_extract(change,'$.input.contributionId')=credits.id`),
    ranked(`DELETE FROM contributions WHERE id IN (SELECT id FROM credits WHERE id<>kept)`),
    move(`UPDATE contributions SET contributor_id=? WHERE contributor_id=${source}`),
    move(`UPDATE contributor_merges SET canonical_id=? WHERE canonical_id=${source}`),
    db.prepare(`DELETE FROM contributors WHERE id=${source}`).bind(retire, operation),
  ]);
  return result.meta.changes === 1;
}

export type ImportBatch = typeof importBatches.$inferSelect;

export async function stageImportBatch(readerId: string, rows: ImportBatch['rows'], env: Env) {
  const id = uuidv4();
  await getDbClient(env).insert(importBatches).values({ id, userId: readerId, rows, choices: {}, createdAt: new Date() });
  return id;
}

export async function getImportBatch(readerId: string, id: string, env: Env) {
  return getDbClient(env).select().from(importBatches)
    .where(and(eq(importBatches.userId, readerId), eq(importBatches.id, id))).get();
}

export async function listImportBatches(readerId: string, env: Env) {
  return getDbClient(env).select({
    id: importBatches.id, createdAt: importBatches.createdAt,
    completedAt: sql<string | null>`${importBatches.receipt} ->> 'completedAt'`,
  }).from(importBatches)
    .where(eq(importBatches.userId, readerId)).orderBy(desc(importBatches.createdAt));
}

export async function discardImportBatch(readerId: string, id: string, env: Env) {
  return getDbClient(env).delete(importBatches)
    .where(and(eq(importBatches.userId, readerId), eq(importBatches.id, id), isNull(importBatches.receipt)))
    .returning({ id: importBatches.id }).get();
}

export async function chooseImportMatch(batch: ImportBatch, row: number, choice: string | null, env: Env) {
  const { id, userId, revision } = batch;
  const [work, edition] = choice && choice !== 'new' ? choice.split('/') : [];
  const choices = { ...batch.choices };
  if (choice === null) delete choices[row];
  else choices[row] = choice;
  return getDbClient(env).update(importBatches)
    .set({ choices, revision: revision + 1 })
    .where(and(eq(importBatches.id, id), eq(importBatches.userId, userId), eq(importBatches.revision, revision),
      isNull(importBatches.receipt), catalogReferencesExist(edition, work)))
    .returning({ id: importBatches.id }).get();
}

interface ImportCandidate {
  workId: string;
  title: string;
  authors: string[];
  editionId: string | null;
  format: Edition['format'] | null;
  displayedTitle: string | null;
  publisher: string | null;
  publicationDate: string | null;
  editionLength: number | null;
  identifiers: string[][];
  lowerBound: number | null;
  upperBound: number | null;
  libraryEntry: string | null;
  unfinished: number;
}

// Fetch all candidates in one read, including every Work inside a matched
// omnibus. A search result limit would make an ambiguous match look unique.
const importSnapshot = `WITH identified AS (
    SELECT i.edition_id FROM json_each(?) source JOIN edition_identifiers i
      ON i.namespace=(source.value ->> 0) AND i.value_normalized=(source.value ->> 1)
  ), candidates AS (
    SELECT id FROM works WHERE title_search IN (SELECT value FROM json_each(?))
    UNION SELECT work_id FROM edition_contents WHERE edition_id IN (SELECT edition_id FROM identified)
  )
  SELECT json_group_array(json_object(
    'workId', w.id, 'title', w.title,
    'authors', (SELECT json_group_array(c.name ORDER BY c.id) FROM contributions a JOIN contributors c ON c.id=a.contributor_id
      WHERE a.work_id=w.id AND a.role='author'),
    'editionId',e.id,'format',e.format,'publisher',e.publisher,'displayedTitle',e.displayed_title,
    'publicationDate',e.publication_date,'editionLength',e.edition_length,
    'lowerBound',${workStart},'upperBound',${workEnd},
    'identifiers',(SELECT json_group_array(json_array(i.namespace,i.value_normalized) ORDER BY i.id)
      FROM edition_identifiers i WHERE i.edition_id=e.id),
    'libraryEntry',l.id,'unfinished',EXISTS(SELECT 1 FROM reading_attempts a
      WHERE a.user_id=? AND a.work_id=w.id AND a.status IN ('not_started','currently_reading'))
  ) ORDER BY w.id,e.id) facts
  FROM candidates JOIN works w ON w.id=candidates.id
  LEFT JOIN edition_contents ON edition_contents.work_id=w.id
  LEFT JOIN editions e ON e.id=edition_contents.edition_id
  LEFT JOIN library_entries l ON l.edition_id=e.id AND l.user_id=?`;

export async function importCandidates(readerId: string, titles: string[], identifiers: string[][], env: Env) {
  const params = [JSON.stringify(identifiers), JSON.stringify(titles), readerId, readerId];
  const facts = await env.DB.prepare(importSnapshot).bind(...params).first<string>('facts');
  if (!facts) throw new Error('Missing Import Batch snapshot');
  return { params, facts, candidates: JSON.parse(facts) as ImportCandidate[] };
}

// Claim the reviewed snapshot and write each resource in the same transaction.
// Each submission has its own receipt ID. A stale or losing submission selects
// no rows, including when another tab already committed this very batch.
export async function applyImport(
  batch: ImportBatch, snapshot: Awaited<ReturnType<typeof importCandidates>>, aliasesRevision: number,
  receipt: ImportReceipt, writes: ImportWrites, env: Env
) {
  const claim = env.DB.prepare(`UPDATE import_batches SET receipt=?, rows='[]', choices='{}', revision=revision+1
    WHERE id=? AND user_id=? AND receipt IS NULL AND revision=?
      AND (SELECT COUNT(*) FROM contributor_merges)=? AND (${importSnapshot})=?`)
    .bind(JSON.stringify(receipt), batch.id, batch.userId, batch.revision, aliasesRevision, ...snapshot.params, snapshot.facts);
  const statements = [claim];
  const claimed = `EXISTS (SELECT 1 FROM import_batches WHERE id=? AND user_id=? AND receipt ->> 'id'=?)`;
  // One statement per table keeps the number of binds independent of CSV size.
  for (const [table, rows] of Object.entries(writes)) {
    if (!rows.length) continue;
    const params = [JSON.stringify(rows), batch.id, batch.userId, receipt.id];
    if (table === 'contributions') {
      statements.push(env.DB.prepare(`INSERT INTO contributions (id,contributor_id,work_id,role)
        SELECT j.value ->> 'id',c.id,j.value ->> 'work_id','author' FROM json_each(?) j
        LEFT JOIN contributors c ON c.name_search=(j.value ->> 'contributorNameKey')
        WHERE ${claimed}`).bind(...params));
      continue;
    }
    const columns = Object.keys(rows[0]);
    const values = columns.map(key => `j.value ->> '$.${key}'`);
    statements.push(env.DB.prepare(`INSERT INTO ${table} (${columns.join(',')})
      SELECT ${values.join(',')} FROM json_each(?) j
      WHERE ${claimed} ${table === 'contributors' ? 'ON CONFLICT(name_search) DO NOTHING' : ''}`)
      .bind(...params));
  }
  // Only this submission's freshly allocated session IDs can be evidence.
  // A lost claim inserts none of them, so advanceProgress has no input.
  const ids = writes.attempt_sessions.map(session => session.id);
  if (ids.length) statements.push(advanceProgress(env, batch.userId, ids));
  const [result] = await env.DB.batch(statements);
  return result.meta.changes === 1;
}

// Select the referenced part of the shared Catalog inside the same D1 snapshot
// as the private rows. Receipts and saved matches may predate a Catalog Merge.
// Keep each UNION group within the five-term limit enforced by local D1.
function exportReferences(readerId: string, libraryScope: SQL, readingScope: SQL) {
  return sql`WITH
    mine AS (SELECT * FROM reading_attempts WHERE user_id=${readerId}),
    proposals AS (SELECT change, json_extract(${JSON.stringify(targets)}, '$.' || (change ->> 'kind')) AS target
      FROM catalog_proposals WHERE proposer_id=${readerId}),
    imports AS (SELECT choices,receipt FROM import_batches WHERE user_id=${readerId}),
    choices AS (SELECT value AS choice FROM imports,json_each(choices) WHERE value<>'new'),
    receipts AS (SELECT value AS row FROM imports,json_each(receipt,'$.rows')),
    linked AS (
      SELECT work_id,edition_id FROM legacy_catalog_links c JOIN books b ON b.id=c.book_id WHERE b.user_id=${readerId}
      UNION SELECT work_id,edition_id FROM legacy_library_links WHERE ${libraryScope}
      UNION SELECT source_facts ->> 'work',source_facts ->> 'edition' FROM legacy_reading_links WHERE ${readingScope}
      UNION SELECT work_id,edition_id FROM catalog_drafts WHERE creator_id=${readerId}
    ),
    activity_editions(id) AS (
      SELECT edition_id FROM library_entries WHERE user_id=${readerId}
      UNION SELECT edition_id FROM attempt_editions WHERE attempt_id IN (SELECT id FROM mine)
      UNION SELECT progress_edition_id FROM mine
      UNION SELECT review_edition_id FROM mine
      UNION SELECT value ->> 'editionId' FROM live_captures,json_each(segments) WHERE user_id=${readerId}
    ),
    edition_refs(id) AS (
      SELECT id FROM activity_editions
      UNION SELECT edition_id FROM linked
      UNION SELECT change ->> 'targetId' FROM proposals WHERE target='edition'
      UNION SELECT row ->> 'editionId' FROM receipts
      UNION SELECT substr(choice,instr(choice,'/')+1) FROM choices WHERE instr(choice,'/')>0
    ),
    selected_editions(id) AS (
      SELECT id FROM edition_refs UNION SELECT canonical_id FROM edition_merges WHERE duplicate_id IN edition_refs
    ),
    activity_works(id) AS (
      SELECT work_id FROM mine
      UNION SELECT work_id FROM recommendations WHERE user_id=${readerId}
      UNION SELECT work_id FROM edition_contents WHERE edition_id IN selected_editions
      UNION SELECT work_id FROM linked
      UNION SELECT change ->> 'targetId' FROM proposals WHERE target='work'
    ),
    work_refs(id) AS (
      SELECT id FROM activity_works
      UNION SELECT change ->> '$.input.workId' FROM proposals
      UNION SELECT change ->> '$.input.sourceWorkId' FROM proposals
      UNION SELECT row ->> 'workId' FROM receipts
      UNION SELECT substr(choice,1,instr(choice || '/','/')-1) FROM choices
    ),
    selected_works(id) AS (
      SELECT id FROM work_refs UNION SELECT canonical_id FROM work_merges WHERE duplicate_id IN work_refs
    ),
    credits AS (SELECT id,contributor_id FROM contributions
      WHERE work_id IN selected_works OR edition_id IN selected_editions),
    contributor_refs(id) AS (
      SELECT contributor_id FROM credits
      UNION SELECT change ->> 'contributorId' FROM proposals
      UNION SELECT change ->> '$.input.contributorId' FROM proposals
    ),
    selected_contributors(id) AS (
      SELECT id FROM contributor_refs UNION SELECT canonical_id FROM contributor_merges WHERE duplicate_id IN contributor_refs
    )`;
}

// One read-only D1 batch keeps a concurrent import or correction from
// appearing on just one side of the exported relationships.
export async function getDataExport(readerId: string, env: Env) {
  const db = getDbClient(env);
  const entries = db.select({ id: libraryEntries.id }).from(libraryEntries).where(eq(libraryEntries.userId, readerId));
  const attempts = db.select({ id: readingAttempts.id }).from(readingAttempts).where(eq(readingAttempts.userId, readerId));
  const pairs = db.select({ id: attemptEditions.id }).from(attemptEditions).where(inArray(attemptEditions.attemptId, attempts));
  const { id, name, email, emailVerified, image, role, createdAt, updatedAt } = user;
  const ownedBooks = db.select({ id: books.id }).from(books).where(eq(books.userId, readerId));
  const libraryScope = and(eq(legacyLibraryLinks.userId, readerId),
    sql`NOT EXISTS (SELECT 1 FROM books b WHERE b.id=legacy_library_links.book_id AND b.user_id IS NOT ${readerId})`)!;
  const readingScope = and(
    inArray(legacyReadingLinks.bookId, ownedBooks),
    or(isNull(legacyReadingLinks.attemptId), inArray(legacyReadingLinks.attemptId, attempts)),
    sql`(source_facts IS NULL OR (source_facts ->> 'owner'=${readerId} AND NOT EXISTS (
      SELECT 1 FROM json_each(source_facts,'$.sessions') s WHERE (s.value ->> 'owner') IS NOT ${readerId})))`,
    sql`(imported_facts IS NULL OR imported_facts ->> 0=${readerId})`)!;
  const refs = exportReferences(readerId, libraryScope, readingScope);
  const editionIds = sql`(${refs} SELECT id FROM selected_editions)`;
  const workIds = sql`(${refs} SELECT id FROM selected_works)`;
  const { undoToken: _privateToken, ...readingLinkFields } = getTableColumns(legacyReadingLinks);
  const [[reader], library, holdings, conversions, suggestions, history, usedEditions, sessions, captures,
    batches, drafts, proposals, oldBooks, oldSessions, catalogLinks, libraryLinks, readingLinks,
    titles, volumes, contents, identifiers, people, credits, classifications, topics, adaptations,
    workRedirects, editionRedirects, contributorRedirects] = await db.batch([
    db.select({ id, name, email, emailVerified, image, role, createdAt, updatedAt }).from(user).where(eq(user.id, readerId)),
    db.select().from(libraryEntries).where(eq(libraryEntries.userId, readerId)),
    db.select().from(holdingPeriods).where(inArray(holdingPeriods.libraryEntryId, entries)),
    db.select().from(costConversions).where(eq(costConversions.userId, readerId)),
    db.select().from(recommendations).where(eq(recommendations.userId, readerId)),
    db.select().from(readingAttempts).where(eq(readingAttempts.userId, readerId)),
    db.select().from(attemptEditions).where(inArray(attemptEditions.attemptId, attempts)),
    db.select().from(attemptSessions).where(inArray(attemptSessions.attemptEditionId, pairs)),
    db.select().from(liveCaptures).where(eq(liveCaptures.userId, readerId)),
    db.select().from(importBatches).where(eq(importBatches.userId, readerId)),
    db.select().from(catalogDrafts).where(eq(catalogDrafts.creatorId, readerId)),
    db.select().from(catalogProposals).where(eq(catalogProposals.proposerId, readerId)),
    db.select().from(books).where(eq(books.userId, readerId)),
    db.select().from(readingSessions).where(and(eq(readingSessions.userId, readerId), inArray(readingSessions.bookId, ownedBooks))),
    db.select().from(legacyCatalogLinks).where(inArray(legacyCatalogLinks.bookId, ownedBooks)),
    db.select().from(legacyLibraryLinks).where(libraryScope),
    db.select(readingLinkFields).from(legacyReadingLinks).where(readingScope),
    db.select().from(works).where(inArray(works.id, workIds)),
    db.select().from(editions).where(inArray(editions.id, editionIds)),
    db.select().from(editionContents).where(inArray(editionContents.editionId, editionIds)),
    db.select().from(editionIdentifiers).where(inArray(editionIdentifiers.editionId, editionIds)),
    db.select().from(contributors).where(inArray(contributors.id, sql`(${refs} SELECT id FROM selected_contributors)`)),
    db.select().from(contributions).where(inArray(contributions.id, sql`(${refs} SELECT id FROM credits)`)),
    db.select().from(workSubjects).where(inArray(workSubjects.workId, workIds)),
    db.select().from(subjects).where(inArray(subjects.id, sql`(${refs} SELECT subject_id FROM work_subjects WHERE work_id IN selected_works)`)),
    db.select().from(adaptationSources).where(inArray(adaptationSources.workId, workIds)),
    db.select({ duplicateId: workMerges.duplicateId, canonicalId: workMerges.canonicalId })
      .from(workMerges).where(inArray(workMerges.duplicateId, workIds)),
    db.select({ duplicateId: editionMerges.duplicateId, canonicalId: editionMerges.canonicalId })
      .from(editionMerges).where(inArray(editionMerges.duplicateId, editionIds)),
    db.select({ duplicateId: contributorMerges.duplicateId, canonicalId: contributorMerges.canonicalId })
      .from(contributorMerges).where(inArray(contributorMerges.duplicateId, sql`(${refs} SELECT id FROM contributor_refs)`)),
  ]);
  if (!reader) return null;
  return {
    version: 1, exportedAt: new Date().toISOString(), reader,
    libraryEntries: library, holdingPeriods: holdings,
    costConversions: conversions.map(row => ({ ...row, lines: JSON.parse(row.lines) })),
    recommendations: suggestions, readingAttempts: history, attemptEditions: usedEditions,
    readingSessions: sessions, liveCaptures: captures, importBatches: batches,
    catalogDrafts: drafts, catalogProposals: proposals,
    catalog: {
      works: titles, editions: volumes, editionContents: contents, editionIdentifiers: identifiers,
      contributors: people, contributions: credits, workSubjects: classifications, subjects: topics,
      adaptationSources: adaptations, workRedirects, editionRedirects, contributorRedirects,
    },
    legacy: {
      books: oldBooks, readingSessions: oldSessions,
      catalogLinks: catalogLinks.map(parseExportLink), libraryLinks: libraryLinks.map(parseExportLink),
      readingLinks: readingLinks.map(row => ({ ...row,
        sourceFacts: row.sourceFacts && JSON.parse(row.sourceFacts),
        importedFacts: row.importedFacts && JSON.parse(row.importedFacts),
      })),
    },
  };
}

function parseExportLink(row: LegacyCatalogLink | LegacyLibraryLink) {
  return { ...row, warnings: JSON.parse(row.warnings), legacyFacts: JSON.parse(row.legacyFacts) };
}

// Delete dependent private rows before testing whether a draft is still in use.
// Keep the creator links until the very end. The user cascade then removes
// those links from surviving (now governed) records and revokes every login.
export async function eraseReader(reader: string, actor: string, sessionId: string, env: Env) {
  const statement = (query: string, ...params: string[]) => env.DB.prepare(`WITH RECURSIVE departing(id) AS (
    SELECT u.id FROM user u JOIN session s ON s.id=? AND s.impersonated_by IS NULL
    JOIN user a ON a.id=s.user_id
    WHERE u.id=? AND a.id=? AND (u.id=a.id OR a.role='admin')
  ) ${query}`).bind(sessionId, reader, actor, ...params);

  // Import choices and proposals can reference a draft before a Library
  // Entry exists. Committed receipts still refer to it after an Entry goes.
  const references = `, proposals AS (
    SELECT change, json_extract(?, '$.' || (change ->> 'kind')) AS target
      FROM catalog_proposals WHERE json_valid(change)
  ), retained(work,edition) AS (
    SELECT substr(c.value,1,instr(c.value || '/','/')-1),
      CASE WHEN instr(c.value,'/')>0 THEN substr(c.value,instr(c.value,'/')+1) END
      FROM import_batches i,json_each(CASE WHEN json_valid(i.choices) THEN i.choices END) c WHERE c.value<>'new'
    UNION ALL SELECT r.value ->> 'workId',r.value ->> 'editionId'
      FROM import_batches i,json_each(CASE WHEN json_valid(i.receipt) THEN i.receipt END,'$.rows') r
    UNION ALL SELECT CASE WHEN target='work' THEN change ->> 'targetId' END,
      CASE WHEN target='edition' THEN change ->> 'targetId' END FROM proposals
    UNION ALL SELECT change ->> '$.input.workId',NULL FROM proposals
    UNION ALL SELECT change ->> '$.input.sourceWorkId',NULL FROM proposals
  )`;

  const result = await env.DB.batch([
    statement("DELETE FROM catalog_proposals WHERE proposer_id IN departing AND status<>'accepted'"),
    statement('UPDATE catalog_proposals SET note=NULL WHERE proposer_id IN departing'),
    statement('DELETE FROM session WHERE impersonated_by IN departing'),
    statement('DELETE FROM verification WHERE identifier IN (SELECT email FROM user WHERE id IN departing) OR value IN departing'),
    // Library links can outlive their books. Check both ownership keys
    // while the book still identifies the owner of the private snapshot.
    statement(`DELETE FROM legacy_library_links WHERE user_id IN departing
      OR book_id IN (SELECT id FROM books WHERE user_id IN departing)`),
    ...['import_batches','live_captures','reading_attempts','recommendations','library_entries','books']
      .map(table => statement(`DELETE FROM ${table} WHERE user_id IN departing`)),
    statement(`${references}
      DELETE FROM editions WHERE id IN (SELECT edition_id FROM catalog_drafts WHERE creator_id IN departing)
        AND NOT EXISTS (SELECT 1 FROM library_entries WHERE edition_id=editions.id)
        AND NOT EXISTS (SELECT 1 FROM attempt_editions WHERE edition_id=editions.id)
        AND NOT EXISTS (SELECT 1 FROM reading_attempts WHERE progress_edition_id=editions.id OR review_edition_id=editions.id)
        AND NOT EXISTS (SELECT 1 FROM live_captures,json_each(segments) WHERE value ->> 'editionId'=editions.id)
        AND NOT EXISTS (SELECT 1 FROM legacy_catalog_links WHERE edition_id=editions.id)
        AND NOT EXISTS (SELECT 1 FROM legacy_library_links WHERE edition_id=editions.id)
        AND NOT EXISTS (SELECT 1 FROM retained WHERE edition=editions.id)`, JSON.stringify(targets)),
    // Follow Adaptation sources transitively, including chains of drafts.
    // UNION stops at cycles. An entirely private chain has no surviving root.
    statement(`${references}, personal(id) AS (
        SELECT work_id FROM catalog_drafts WHERE creator_id IN departing AND work_id IS NOT NULL
      ), needed(id) AS (
        SELECT id FROM personal w WHERE EXISTS (
            SELECT 1 FROM adaptation_sources WHERE source_work_id=w.id AND work_id NOT IN personal)
          OR EXISTS (SELECT 1 FROM edition_contents WHERE work_id=w.id)
          OR EXISTS (SELECT 1 FROM reading_attempts WHERE work_id=w.id)
          OR EXISTS (SELECT 1 FROM recommendations WHERE work_id=w.id)
          OR EXISTS (SELECT 1 FROM legacy_catalog_links WHERE work_id=w.id)
          OR EXISTS (SELECT 1 FROM legacy_library_links WHERE work_id=w.id)
          OR EXISTS (SELECT 1 FROM retained WHERE work=w.id)
        UNION SELECT a.source_work_id FROM adaptation_sources a JOIN needed n ON n.id=a.work_id
          WHERE a.source_work_id IN personal
      )
      DELETE FROM works WHERE id IN personal AND id NOT IN needed`, JSON.stringify(targets)),
    statement('DELETE FROM user WHERE id IN departing RETURNING id'),
  ]);
  return result.at(-1)!.results.length === 1;
}
