-- 0034 took the snapshot. Check surviving sources by identity and evidence,
-- not just totals, before releasing any of the overlap protections.
CREATE TABLE archive_gate (
  violations INTEGER NOT NULL CONSTRAINT archive_reconciliation_required CHECK (violations=0)
);
--> statement-breakpoint
INSERT INTO archive_gate SELECT count(*) FROM books b
LEFT JOIN reader_archive a ON a.kind='books' AND a.source_id=b.id
WHERE a.owner_id IS NOT b.user_id OR a.visible IS NOT (b.user_id IS NOT NULL)
  OR a.payload IS NOT json_object('id',b.id,'userId',b.user_id,'title',b.title,'author',b.author,'format',b.format,
    'pageCount',b.page_count,'isbn',b.isbn,'authorSex',b.author_sex,'recommended',json(iif(b.recommended,'true','false')),
    'genre',b.genre,'publishedYear',b.published_year,'publisher',b.publisher,'dateAcquired',b.date_acquired,
    'dateRemoved',b.date_removed,'cost',b.cost,'startingPage',b.starting_page,'finished',json(iif(b.finished,'true','false')));
--> statement-breakpoint
INSERT INTO archive_gate SELECT count(*) FROM reading_sessions s
LEFT JOIN books b ON b.id=s.book_id
LEFT JOIN reader_archive a ON a.kind='readingSessions' AND a.source_id=s.id
WHERE a.owner_id IS NOT s.user_id OR a.related_owner_id IS NOT (CASE WHEN s.user_id IS NOT b.user_id THEN b.user_id END)
  OR a.visible IS NOT (s.user_id IS NOT NULL AND s.user_id IS b.user_id)
  OR a.payload IS NOT json_object('id',s.id,'userId',s.user_id,'bookId',s.book_id,'date',s.date,'pagesRead',s.pages_read,
    'duration',s.duration,'finished',json(iif(s.finished,'true','false')));
--> statement-breakpoint
-- Catalog Merges redirect live IDs and foreign keys can clear references.
-- Compare the frozen facts and decisions, not those mutable pointers.
INSERT INTO archive_gate SELECT count(*) FROM legacy_catalog_links c
LEFT JOIN books b ON b.id=c.book_id
LEFT JOIN reader_archive a ON a.kind='catalogLinks' AND a.source_id=c.book_id
WHERE a.owner_id IS NOT b.user_id OR a.payload ->> 'bookId' IS NOT c.book_id
  OR a.payload ->> 'status' IS NOT c.status OR a.payload ->> 'reviewReason' IS NOT c.review_reason
  OR a.payload ->> 'matchedBy' IS NOT c.matched_by OR a.payload ->> 'workCreated' IS NOT c.work_created
  OR a.payload ->> 'editionCreated' IS NOT c.edition_created
  OR a.payload ->> 'processedAt' IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',c.processed_at/1000.0,'unixepoch')
  OR a.payload ->> 'legacyFacts' IS NOT json(c.legacy_facts) OR a.payload ->> 'warnings' IS NOT json(c.warnings);
--> statement-breakpoint
INSERT INTO archive_gate SELECT count(*) FROM legacy_library_links l
LEFT JOIN reader_archive a ON a.kind='libraryLinks' AND a.source_id=l.book_id
WHERE a.owner_id IS NOT l.user_id OR a.payload ->> 'userId' IS NOT l.user_id
  OR a.payload ->> 'bookId' IS NOT l.book_id OR a.payload ->> 'status' IS NOT l.status
  OR a.payload ->> 'reviewReason' IS NOT l.review_reason
  OR a.payload ->> 'holding' IS NOT l.holding OR a.payload ->> 'entryCreated' IS NOT l.entry_created
  OR a.payload ->> 'costRecorded' IS NOT l.cost_recorded OR a.payload ->> 'recommended' IS NOT l.recommended
  OR a.payload ->> 'recommendationCreated' IS NOT l.recommendation_created
  OR a.payload ->> 'processedAt' IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',l.processed_at/1000.0,'unixepoch')
  OR a.payload ->> 'legacyFacts' IS NOT json(l.legacy_facts) OR a.payload ->> 'warnings' IS NOT json(l.warnings);
--> statement-breakpoint
INSERT INTO archive_gate SELECT count(*) FROM legacy_reading_links r
LEFT JOIN books b ON b.id=r.book_id
LEFT JOIN reader_archive a ON a.kind='readingLinks' AND a.source_id=r.book_id
WHERE a.owner_id IS NOT b.user_id OR a.payload ->> 'bookId' IS NOT r.book_id
  OR a.payload ->> 'status' IS NOT r.status OR a.payload ->> 'reviewReason' IS NOT r.review_reason
  OR a.payload ->> 'sessionCount' IS NOT r.session_count OR a.payload ->> 'sourceFacts' IS NOT json(r.source_facts)
  OR a.payload ->> 'importedFacts' IS NOT json(r.imported_facts);
--> statement-breakpoint
INSERT INTO archive_gate SELECT count(*) FROM legacy_reading_claims c
LEFT JOIN books b ON b.id=c.book_id
LEFT JOIN reader_archive a ON a.kind='claims' AND a.source_id=c.session_id
WHERE a.owner_id IS NOT b.user_id OR a.payload IS NOT json_object('bookId',c.book_id,'sessionId',c.session_id);
--> statement-breakpoint
-- Check existing Attempt/Edition pairs before enforcing membership on new writes.
INSERT INTO archive_gate SELECT count(*) FROM attempt_editions p
JOIN reading_attempts a ON a.id=p.attempt_id
WHERE NOT EXISTS (SELECT 1 FROM edition_contents c WHERE c.work_id=a.work_id AND c.edition_id=p.edition_id);
--> statement-breakpoint
DROP TABLE archive_gate;
--> statement-breakpoint
DROP TRIGGER archive_erasure;
--> statement-breakpoint
DROP TRIGGER archive_conflict_erasure;
--> statement-breakpoint
DROP TRIGGER archive_work_merge;
--> statement-breakpoint
DROP TRIGGER archive_edition_merge;
--> statement-breakpoint
DROP TRIGGER archive_reading_freeze;
--> statement-breakpoint
DROP TRIGGER archive_catalog_freeze;
--> statement-breakpoint
DROP TRIGGER archive_library_freeze;
--> statement-breakpoint
DROP TABLE legacy_reading_claims;
--> statement-breakpoint
DROP TABLE legacy_reading_links;
--> statement-breakpoint
DROP TABLE legacy_library_links;
--> statement-breakpoint
DROP TABLE legacy_catalog_links;
--> statement-breakpoint
DROP TABLE reading_sessions;
--> statement-breakpoint
DROP TABLE books;
--> statement-breakpoint
-- Sessions inherit membership from their Attempt/Edition pair.
CREATE TRIGGER attempt_membership_insert BEFORE INSERT ON attempt_editions
WHEN NOT EXISTS (SELECT 1 FROM reading_attempts a JOIN edition_contents c ON c.work_id=a.work_id
  WHERE a.id=NEW.attempt_id AND c.edition_id=NEW.edition_id)
BEGIN
  SELECT RAISE(ABORT, 'Edition must contain the Reading Attempt Work');
END;
--> statement-breakpoint
CREATE TRIGGER attempt_membership_update BEFORE UPDATE OF attempt_id,edition_id ON attempt_editions
WHEN NOT EXISTS (SELECT 1 FROM reading_attempts a JOIN edition_contents c ON c.work_id=a.work_id
  WHERE a.id=NEW.attempt_id AND c.edition_id=NEW.edition_id)
BEGIN
  SELECT RAISE(ABORT, 'Edition must contain the Reading Attempt Work');
END;
--> statement-breakpoint
CREATE TRIGGER attempt_work_membership BEFORE UPDATE OF work_id ON reading_attempts
WHEN EXISTS (SELECT 1 FROM attempt_editions p WHERE p.attempt_id=OLD.id AND NOT EXISTS (
  SELECT 1 FROM edition_contents c WHERE c.edition_id=p.edition_id AND c.work_id=NEW.work_id))
BEGIN
  SELECT RAISE(ABORT, 'Edition must contain the Reading Attempt Work');
END;
--> statement-breakpoint
-- A Catalog Merge records its redirect first, then moves Edition Contents
-- before moving the corresponding Attempts and pairs in the same batch.
CREATE TRIGGER protect_membership_delete BEFORE DELETE ON edition_contents
WHEN NOT EXISTS (SELECT 1 FROM work_merges WHERE duplicate_id=OLD.work_id)
 AND NOT EXISTS (SELECT 1 FROM edition_merges WHERE duplicate_id=OLD.edition_id)
 AND EXISTS (SELECT 1 FROM attempt_editions p JOIN reading_attempts a ON a.id=p.attempt_id
   WHERE p.edition_id=OLD.edition_id AND a.work_id=OLD.work_id)
BEGIN
  SELECT RAISE(ABORT, 'Reading Attempt uses this Edition Content');
END;
--> statement-breakpoint
CREATE TRIGGER protect_membership_update BEFORE UPDATE OF work_id,edition_id ON edition_contents
WHEN (OLD.work_id<>NEW.work_id OR OLD.edition_id<>NEW.edition_id)
 AND NOT EXISTS (SELECT 1 FROM work_merges WHERE duplicate_id=OLD.work_id AND canonical_id=NEW.work_id)
 AND NOT EXISTS (SELECT 1 FROM edition_merges WHERE duplicate_id=OLD.edition_id AND canonical_id=NEW.edition_id)
 AND EXISTS (SELECT 1 FROM attempt_editions p JOIN reading_attempts a ON a.id=p.attempt_id
   WHERE p.edition_id=OLD.edition_id AND a.work_id=OLD.work_id)
BEGIN
  SELECT RAISE(ABORT, 'Reading Attempt uses this Edition Content');
END;
