import { v4 as uuid } from 'uuid';
import { applyImport, foldSearchText, getImportBatch, type ImportBatch } from './db';
import { previewBatch } from './import-preview';
import type { ImportReceipt } from './schema';

type Records = ({ id: string } & Record<string, string | number | null>)[];
function emptyWrites() {
  // Foreign keys require parents before children. Only these fixed table and
  // column names reach SQL. Spreadsheet values are bound as JSON.
  return {
    works: [] as Records, contributors: [] as Records, contributions: [] as { id: string; contributorNameKey: string; work_id: string }[],
    editions: [] as Records, edition_contents: [] as Records, edition_identifiers: [] as Records,
    catalog_drafts: [] as Records, library_entries: [] as Records, holding_periods: [] as Records,
    reading_attempts: [] as Records, attempt_editions: [] as Records, attempt_sessions: [] as Records,
  };
}
export type ImportWrites = ReturnType<typeof emptyWrites>;

export async function commitImport(batch: ImportBatch, token: FormDataEntryValue | null, env: Env) {
  if (batch.receipt) return true;
  const { preview, token: current, snapshot, aliasesRevision, aliases } = await previewBatch(batch, env);
  const completed = async () => !!(await getImportBatch(batch.userId, batch.id, env))?.receipt;
  if (!current || current !== token) return completed();

  const writes = emptyWrites();
  const entries = new Map<string, string>();
  const now = Date.now();
  const receipt: ImportReceipt = { id: uuid(), completedAt: new Date(now).toISOString(), rows: [] };
  for (const { number, item, result } of preview) {
    if (!item || !result?.selected) return false;
    const { work, edition } = result.selected;
    const workId = work?.workId ?? uuid();
    const editionId = edition?.editionId ?? uuid();
    if (!work) {
      writes.works.push({ id: workId, title: item.title, title_search: foldSearchText(item.title) });
      writes.catalog_drafts.push({ id: uuid(), creator_id: batch.userId, work_id: workId, edition_id: null });
      for (const name of item.authors) {
        const key = aliases.get(foldSearchText(name))!;
        writes.contributors.push({ id: uuid(), name, name_search: key });
        // Resolve the canonical name key to its Contributor ID inside the transaction.
        writes.contributions.push({ id: uuid(), contributorNameKey: key, work_id: workId });
      }
    }
    if (!edition) {
      writes.editions.push({ id: editionId, format: item.format, progress_unit: item.progressUnit, edition_length: item.editionLength });
      writes.catalog_drafts.push({ id: uuid(), creator_id: batch.userId, work_id: null, edition_id: editionId });
      writes.edition_contents.push({ id: uuid(), edition_id: editionId, work_id: workId, sort_order: 0 });
      for (const i of item.identifiers) {
        writes.edition_identifiers.push({ id: uuid(), edition_id: editionId, namespace: i.namespace,
          value: i.value, value_normalized: i.valueNormalized, provenance: 'csv' });
      }
    }
    const prior = edition?.libraryEntry ?? entries.get(editionId);
    const entryId = prior ?? uuid();
    if (!prior) {
      writes.library_entries.push({ id: entryId, user_id: batch.userId, edition_id: editionId, created_at: now });
      entries.set(editionId, entryId);
    }
    const row: ImportReceipt['rows'][number] = { number, workId, editionId, entryId,
      createdWork: !work, createdEdition: !edition, createdEntry: !prior, sessionIds: [] };
    const { holding, attempt } = item;
    if (holding) {
      row.holdingId = uuid();
      writes.holding_periods.push({ id: row.holdingId, library_entry_id: entryId, type: holding.type,
        started_on: holding.startedOn, ended_on: holding.endedOn, created_at: now });
    }
    if (attempt) {
      row.attemptId = uuid();
      writes.reading_attempts.push({ id: row.attemptId, user_id: batch.userId, work_id: workId,
        status: attempt.status, started_on: attempt.startedOn, ended_on: attempt.endedOn, created_at: now });
      if (attempt.sessions.length) {
        const pair = uuid();
        writes.attempt_editions.push({ id: pair, attempt_id: row.attemptId, edition_id: editionId,
          content_start_position: attempt.contentStartPosition });
        // Stable sorting preserves spreadsheet order within a Reading Date.
        for (const s of [...attempt.sessions].sort((a, b) => a.readingDate.localeCompare(b.readingDate))) {
          const id = uuid();
          row.sessionIds.push(id);
          writes.attempt_sessions.push({ id, attempt_edition_id: pair, reading_date: s.readingDate,
            reading_time_seconds: s.readingTimeSeconds, start_position: s.startPosition, end_position: s.endPosition });
        }
      }
    }
    receipt.rows.push(row);
  }
  return await applyImport(batch, snapshot, aliasesRevision, receipt, writes, env) || completed();
}
