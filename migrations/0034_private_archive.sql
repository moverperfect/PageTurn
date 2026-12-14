CREATE TABLE `reader_archive` (
	`kind` text NOT NULL,
	`source_id` text NOT NULL,
	`owner_id` text,
	`related_owner_id` text,
	`visible` integer NOT NULL,
	`reason` text,
	`payload` text NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`related_owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "archive_json" CHECK(json_valid(payload)),
	CONSTRAINT "archive_visibility" CHECK(visible=0 OR (visible=1 AND owner_id IS NOT NULL AND related_owner_id IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reader_archive_source` ON `reader_archive` (`kind`,`source_id`);--> statement-breakpoint
CREATE INDEX `reader_archive_owner` ON `reader_archive` (`owner_id`,`kind`);--> statement-breakpoint
CREATE INDEX `reader_archive_related` ON `reader_archive` (`related_owner_id`);
--> statement-breakpoint
-- Fail before switching Workers if a runnable backfill queue remains.
-- A catalog review or missing owner makes Library processing ineligible.
CREATE TABLE archive_gate (
  unprocessed INTEGER CONSTRAINT unprocessed_backfill_rows CHECK (unprocessed=0)
);
--> statement-breakpoint
INSERT INTO archive_gate SELECT count(*) FROM books b
LEFT JOIN legacy_catalog_links c ON c.book_id=b.id
LEFT JOIN legacy_library_links l ON l.book_id=b.id
LEFT JOIN legacy_reading_links r ON r.book_id=b.id
WHERE c.book_id IS NULL OR r.book_id IS NULL OR
 (b.user_id IS NOT NULL AND c.status='linked' AND c.work_id IS NOT NULL
  AND c.edition_id IS NOT NULL AND l.book_id IS NULL);
--> statement-breakpoint
-- A stored source snapshot is only produced for a single verified
-- owner. Do not copy corrupt embedded ownership into a different account.
INSERT INTO archive_gate SELECT count(*) FROM legacy_reading_links r JOIN books b ON b.id=r.book_id
WHERE r.source_facts IS NOT NULL AND (r.source_facts ->> 'owner' IS NOT b.user_id OR EXISTS (
  SELECT 1 FROM json_each(r.source_facts,'$.sessions') WHERE value ->> 'owner' IS NOT b.user_id));
--> statement-breakpoint
-- Reasons are fixed categories. Raw review notes stay inside the private payload.
INSERT INTO reader_archive
SELECT 'books',b.id,b.user_id,NULL,b.user_id IS NOT NULL,
  CASE
    WHEN b.user_id IS NULL THEN 'Missing Reader'
    WHEN EXISTS (SELECT 1 FROM reading_sessions s WHERE s.book_id=b.id AND s.user_id IS NOT b.user_id)
      OR (l.book_id IS NOT NULL AND l.user_id IS NOT b.user_id) THEN 'Conflicting ownership'
    WHEN (r.imported_facts IS NOT NULL AND r.imported_facts ->> 0 IS NOT b.user_id)
      OR (r.attempt_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM reading_attempts t WHERE t.id=r.attempt_id AND t.user_id=b.user_id))
      THEN 'Conflicting ownership'
    WHEN c.status<>'linked' OR c.work_id IS NULL OR c.edition_id IS NULL THEN 'Catalog review'
    WHEN l.status IS NOT 'migrated' OR l.work_id IS NOT c.work_id OR l.edition_id IS NOT c.edition_id THEN 'Library review'
    WHEN r.status NOT IN ('untouched','migrated') THEN 'Reading review'
    WHEN c.legacy_facts ->> 'title' IS NOT b.title OR c.legacy_facts ->> 'author' IS NOT b.author
      OR c.legacy_facts ->> 'isbn' IS NOT b.isbn OR c.legacy_facts ->> 'format' IS NOT b.format
      OR c.legacy_facts ->> 'publishedYear' IS NOT b.published_year OR c.legacy_facts ->> 'genre' IS NOT b.genre
      OR c.legacy_facts ->> 'publisher' IS NOT b.publisher OR c.legacy_facts ->> 'pageCount' IS NOT b.page_count
      OR c.legacy_facts ->> 'authorSex' IS NOT b.author_sex THEN 'Catalog facts changed'
    WHEN l.legacy_facts ->> 'cost' IS NOT b.cost OR l.legacy_facts ->> 'recommended' IS NOT b.recommended
      OR l.legacy_facts ->> 'dateAcquired' IS NOT b.date_acquired OR l.legacy_facts ->> 'dateRemoved' IS NOT b.date_removed
      THEN 'Library facts changed'
    -- Match the pre-cutover comparison, following Catalog Merge redirects
    -- and allowing a replacement Entry only for a merged Edition.
    WHEN COALESCE(wm.canonical_id,r.source_facts ->> 'work') IS NOT w.work_id
      OR COALESCE(em.canonical_id,r.source_facts ->> 'edition') IS NOT e.id
      OR CASE WHEN r.source_facts ->> 'entry' IS NOT NULL AND em.canonical_id=l.edition_id
        AND l.library_entry_id IS NOT NULL THEN l.library_entry_id ELSE r.source_facts ->> 'entry' END IS NOT entry.id
      OR r.source_facts ->> 'unit' IS NOT e.progress_unit OR r.source_facts ->> 'length' IS NOT e.edition_length
      OR r.source_facts ->> 'first' IS NOT w.start_position OR r.source_facts ->> 'last' IS NOT w.end_position
      OR r.source_facts ->> 'omnibus' IS NOT EXISTS (
        SELECT 1 FROM edition_contents o WHERE o.edition_id=e.id AND o.work_id<>w.work_id)
      OR r.source_facts ->> 'offset' IS NOT b.starting_page
      OR r.source_facts ->> 'finished' IS NOT b.finished OR (r.status='migrated' AND r.attempt_id IS NULL)
      OR r.source_facts ->> 'sessions' IS NOT (SELECT json_group_array(json_object(
        'id',id,'owner',user_id,'date',date,'pages',pages_read,'seconds',duration,'finished',finished))
        FROM (SELECT * FROM reading_sessions WHERE book_id=b.id ORDER BY id))
      THEN 'Reading facts changed'
    WHEN EXISTS (SELECT 1 FROM reading_sessions s LEFT JOIN legacy_reading_claims claim ON claim.session_id=s.id
      WHERE s.book_id=b.id AND claim.book_id IS NOT b.id) THEN 'Unmatched Reading Session'
  END,
  json_object('id',b.id,'userId',b.user_id,'title',b.title,'author',b.author,'format',b.format,
    'pageCount',b.page_count,'isbn',b.isbn,'authorSex',b.author_sex,'recommended',json(iif(b.recommended,'true','false')),
    'genre',b.genre,'publishedYear',b.published_year,'publisher',b.publisher,'dateAcquired',b.date_acquired,
    'dateRemoved',b.date_removed,'cost',b.cost,'startingPage',b.starting_page,'finished',json(iif(b.finished,'true','false')))
FROM books b JOIN legacy_catalog_links c ON c.book_id=b.id
LEFT JOIN legacy_library_links l ON l.book_id=b.id JOIN legacy_reading_links r ON r.book_id=b.id
LEFT JOIN editions e ON e.id=c.edition_id
LEFT JOIN edition_contents w ON w.edition_id=e.id AND w.work_id=c.work_id
LEFT JOIN library_entries entry ON entry.id=l.library_entry_id AND entry.user_id=b.user_id AND entry.edition_id=e.id
LEFT JOIN work_merges wm ON wm.duplicate_id=r.source_facts ->> 'work'
LEFT JOIN edition_merges em ON em.duplicate_id=r.source_facts ->> 'edition';
--> statement-breakpoint
INSERT INTO reader_archive
SELECT 'readingSessions',s.id,s.user_id,CASE WHEN s.user_id IS NOT b.user_id THEN b.user_id END,
  s.user_id IS NOT NULL AND s.user_id IS b.user_id,
  CASE WHEN s.user_id IS NULL OR s.user_id IS NOT b.user_id THEN 'Missing or conflicting Reader'
    WHEN claim.book_id IS NOT b.id THEN 'Unmatched Reading Session' ELSE a.reason END,
  json_object('id',s.id,'userId',s.user_id,'bookId',s.book_id,'date',s.date,'pagesRead',s.pages_read,
    'duration',s.duration,'finished',json(iif(s.finished,'true','false')))
FROM reading_sessions s JOIN books b ON b.id=s.book_id
JOIN reader_archive a ON a.kind='books' AND a.source_id=b.id
LEFT JOIN legacy_reading_claims claim ON claim.session_id=s.id;
--> statement-breakpoint
INSERT INTO reader_archive
-- Advisory metadata warnings belong to their link, not to the Reader's
-- reconciled Sessions. Preserve the original codes in Data Export v1.
SELECT 'catalogLinks',c.book_id,a.owner_id,NULL,a.visible,
  COALESCE(a.reason, CASE
    WHEN c.warnings<>'[]' THEN 'Backfill warnings'
    WHEN a.payload ->> 'authorSex' NOT IN ('Unknown','') AND NOT EXISTS (
      SELECT 1 FROM contributions a JOIN contributors p ON p.id=a.contributor_id
      WHERE a.work_id=c.work_id AND a.role='author' AND p.gender_provenance IS NOT NULL)
      THEN 'Contributor evidence requires review'
  END),
  json_object('bookId',c.book_id,'status',c.status,'workId',c.work_id,'editionId',c.edition_id,
    'matchedBy',c.matched_by,'workCreated',json(iif(c.work_created,'true','false')),
    'editionCreated',json(iif(c.edition_created,'true','false')),'reviewReason',c.review_reason,
    'warnings',json(c.warnings),'legacyFacts',json(c.legacy_facts),
    'processedAt',strftime('%Y-%m-%dT%H:%M:%fZ',c.processed_at/1000.0,'unixepoch'))
FROM legacy_catalog_links c JOIN reader_archive a ON a.kind='books' AND a.source_id=c.book_id;
--> statement-breakpoint
INSERT INTO reader_archive
SELECT 'libraryLinks',l.book_id,l.user_id,CASE WHEN a.owner_id IS NOT l.user_id THEN a.owner_id END,
  a.source_id IS NULL OR a.owner_id IS l.user_id,
  CASE WHEN a.source_id IS NULL THEN 'Original book removed' WHEN a.owner_id IS NOT l.user_id THEN 'Conflicting ownership'
    WHEN a.reason IS NULL AND l.warnings<>'[]' THEN 'Backfill warnings' ELSE a.reason END,
  json_object('bookId',l.book_id,'userId',l.user_id,'status',l.status,'editionId',l.edition_id,'workId',l.work_id,
    'libraryEntryId',l.library_entry_id,'entryCreated',json(iif(l.entry_created,'true','false')),
    'holdingPeriodId',l.holding_period_id,'holding',l.holding,'costRecorded',json(iif(l.cost_recorded,'true','false')),
    'recommended',json(iif(l.recommended,'true','false')),'recommendationId',l.recommendation_id,
    'recommendationCreated',json(iif(l.recommendation_created,'true','false')),'reviewReason',l.review_reason,
    'warnings',json(l.warnings),'legacyFacts',json(l.legacy_facts),
    'processedAt',strftime('%Y-%m-%dT%H:%M:%fZ',l.processed_at/1000.0,'unixepoch'))
FROM legacy_library_links l LEFT JOIN reader_archive a ON a.kind='books' AND a.source_id=l.book_id;
--> statement-breakpoint
-- Keep the visibility predicate self-contained even though the gate
-- above already rejects inconsistent embedded source owners.
INSERT INTO reader_archive
SELECT 'readingLinks',r.book_id,a.owner_id,
  CASE WHEN imported.id IS NOT a.owner_id THEN imported.id END,a.visible AND
  (r.attempt_id IS NULL OR EXISTS (SELECT 1 FROM reading_attempts t WHERE t.id=r.attempt_id AND t.user_id=a.owner_id))
  AND (r.source_facts IS NULL OR (r.source_facts ->> 'owner' IS a.owner_id AND NOT EXISTS (
    SELECT 1 FROM json_each(r.source_facts,'$.sessions') s WHERE s.value ->> 'owner' IS NOT a.owner_id)))
  AND (r.imported_facts IS NULL OR r.imported_facts ->> 0 IS a.owner_id),a.reason,
  json_object('bookId',r.book_id,'status',r.status,'reviewReason',r.review_reason,'attemptId',r.attempt_id,
    'sessionCount',r.session_count,'sourceFacts',json(r.source_facts),'importedFacts',json(r.imported_facts))
FROM legacy_reading_links r JOIN reader_archive a ON a.kind='books' AND a.source_id=r.book_id
LEFT JOIN user imported ON imported.id=r.imported_facts ->> 0;
--> statement-breakpoint
INSERT INTO reader_archive
SELECT 'claims',c.session_id,a.owner_id,NULL,0,
  CASE WHEN s.book_id IS NOT c.book_id THEN 'Session moved or removed' ELSE a.reason END,
  json_object('bookId',c.book_id,'sessionId',c.session_id)
FROM legacy_reading_claims c JOIN reader_archive a ON a.kind='books' AND a.source_id=c.book_id
LEFT JOIN reading_sessions s ON s.id=c.session_id;
--> statement-breakpoint
INSERT INTO archive_gate SELECT
  (SELECT count(*) FROM books)+(SELECT count(*) FROM reading_sessions)+
  (SELECT count(*) FROM legacy_catalog_links)+(SELECT count(*) FROM legacy_library_links)+
  (SELECT count(*) FROM legacy_reading_links)+(SELECT count(*) FROM legacy_reading_claims)
  - (SELECT count(*) FROM reader_archive);
--> statement-breakpoint
DROP TABLE archive_gate;
--> statement-breakpoint
-- Transitional foreign keys still constrain the new Worker until #289.
CREATE TRIGGER archive_work_merge AFTER INSERT ON work_merges BEGIN
  UPDATE legacy_catalog_links SET work_id=NEW.canonical_id WHERE work_id=NEW.duplicate_id;
  UPDATE legacy_library_links SET work_id=NEW.canonical_id WHERE work_id=NEW.duplicate_id;
END;
--> statement-breakpoint
CREATE TRIGGER archive_edition_merge AFTER INSERT ON edition_merges BEGIN
  UPDATE legacy_catalog_links SET edition_id=NEW.canonical_id WHERE edition_id=NEW.duplicate_id;
  UPDATE legacy_library_links SET edition_id=NEW.canonical_id WHERE edition_id=NEW.duplicate_id;
END;
--> statement-breakpoint
-- During account erasure release the old foreign keys before retiring
-- personal drafts. The old Worker and the user cascade may have done this.
CREATE TRIGGER archive_erasure AFTER DELETE ON reader_archive
WHEN OLD.kind='books' OR OLD.kind='libraryLinks' BEGIN
  DELETE FROM legacy_library_links WHERE book_id=OLD.source_id;
  DELETE FROM books WHERE id=OLD.source_id AND OLD.kind='books';
END;
--> statement-breakpoint
-- A quarantined import may contain another Reader's private snapshot.
-- Erasing that Reader must also clear the old copy during the overlap.
CREATE TRIGGER archive_conflict_erasure AFTER DELETE ON reader_archive
WHEN OLD.kind='readingLinks' AND OLD.related_owner_id IS NOT NULL BEGIN
  UPDATE legacy_reading_links SET imported_facts=NULL, undo_token=NULL WHERE book_id=OLD.source_id;
END;
--> statement-breakpoint
-- A stale admin tab must not undo migrated Attempts or re-open Catalog
-- and Reading queues after the snapshot. A book cascade is still allowed.
CREATE TRIGGER archive_reading_freeze BEFORE DELETE ON legacy_reading_links
WHEN EXISTS (SELECT 1 FROM books WHERE id=OLD.book_id) BEGIN
  SELECT RAISE(ABORT, 'Reading backfill closed');
END;
--> statement-breakpoint
CREATE TRIGGER archive_catalog_freeze BEFORE DELETE ON legacy_catalog_links
WHEN EXISTS (SELECT 1 FROM books WHERE id=OLD.book_id) BEGIN
  SELECT RAISE(ABORT, 'Catalog backfill closed');
END;
--> statement-breakpoint
-- The previous Worker also deletes Library review links during erasure.
-- Allow that deletion but prevent new Library imports from committing.
CREATE TRIGGER archive_library_freeze BEFORE INSERT ON legacy_library_links BEGIN
  SELECT RAISE(ABORT, 'Library backfill closed');
END;
