# Legacy backfill

> These instructions apply only to the Worker before the [archive cutover](archive-cutover.md).
> The cutover removes the backfill routes. Do not run the undo steps after cutover.

The legacy Library stored each copy as one combined `books` row. The backfill
moves those rows into the normalized model in stages, without changing the
legacy rows. Each stage is run by an administrator after its code is deployed;
nothing runs automatically at deploy time.

## Stage 1: shared catalog (#267)

Open **Admin → Catalog backfill** (`/admin/backfills/catalog`).

1. **Preview.** The page and `GET /api/admin/backfills/catalog` report how
   many legacy rows remain and which format texts they use. Unknown formats are
   listed before anything runs. Loading the report writes nothing.
2. **Run.** "Run next batch" processes five rows; "Run all remaining" keeps
   calling `POST /api/admin/backfills/catalog/run` until no rows remain or a
   batch processes nothing. Batches are small so each request stays within
   D1's per-invocation query limit. Each row's catalog records and its link
   record are written in one D1 batch, so a row is either fully linked or
   not written. A row that fails unexpectedly goes to review as
   "backfill error" instead of blocking later runs. A stopped run resumes
   where it left off.
3. **Review.** Rows that can't be matched with certainty go to review
   instead of being guessed: no title, an unrecognised format, several Works
   with the same title and authors, no author text when a Work with that
   title already exists, an Edition Identifier on a multi-Work Edition none of
   whose Works has the row's title, an Edition Identifier on an Edition with
   a different title and format, or a backfill error. Rows linked with
   warnings are listed too: for example an Edition Identifier that names an
   Edition in another format (the row gets its own Edition under the same
   Work), or one whose Work has a different title (the row is linked, but the
   shared Work gains none of its authors or Subjects).

   An administrator can't edit a Reader's legacy row, and there is no Catalog
   Merge yet (#281–#283), so some rows in review can't be resolved in the app
   today: they stay in review, and later stages skip them. When the cause is
   fixed (duplicate Works are merged, or, before the Library cutover (#269),
   the Reader corrected the row's format or title), "Return rows in review to
   the queue" and run again. Linked rows are kept as they are.

What a run writes: Works, Editions, Edition Contents, author Contributions,
Subjects (provenance `legacy`), ISBN-10/ISBN-13 Edition Identifiers
(provenance `legacy`), and one `legacy_catalog_links` row per legacy row recording what it
became and its raw catalog facts. A run can also add to existing shared
records, but only on strong evidence: a Work matched by its Edition
Identifier and title gains the row's Subject, and its authors when it had no
credits at all; an Edition matched through the other ISBN form gains the
row's form. Legacy rows, Library Entries and private Reader data are not
touched. Rows with no owning Reader still contribute
catalog facts and are flagged so later stages never assign them to a Reader.

## Stage 2: private Library history (#268)

Run it after stage 1, from **Admin → Library backfill**
(`/admin/backfills/library`). The page, `GET /api/admin/backfills/library`,
`POST /api/admin/backfills/library/run` (at most five rows a batch, to stay
within D1's per-request query limit) and
`POST /api/admin/backfills/library/recheck` work as stage 1's do.

A legacy row is migrated once it has an owning Reader and stage 1 has
linked it to an Edition. Rows with no owning Reader are never migrated.
Rows that stage 1 hasn't linked yet, or holds in review, wait and are counted
as "waiting for the catalog backfill". Each migrated row gives:

- **A Library Entry** for the Reader and the linked Edition. If the Reader
  already has one, from another legacy row or from the new app, it is reused.
- **An Owned Holding Period** when the row has an acquisition date. It starts
  on that date and ends on the removal date, if there is one. No Holding End
  Reason is recorded, because legacy rows never stored one.
  - A row with no acquisition date gets the entry and no Holding. The legacy
    add form filled a blank date with the day it was added, so only rows
    whose date was cleared later have none.
- **An Acquisition Cost in GBP** when the cost is above 0. The legacy app showed
  every cost in pounds, and the legacy schema has no currency. The legacy
  forms saved a blank cost as 0, so a cost of 0 records no Acquisition Cost.
- **One Recommendation per Reader and Work** for "Recommended to me", with no
  source or date. Several flagged rows of the same Work share it.

Several rows that link to one Edition give one entry with one Holding per
row, so no copy is lost. Each of these cases is kept and flagged:
- identical dates and cost on two legacy rows;
- a Holding the Reader had already recorded on that entry in the new app;
- a Recommendation of the Work the Reader had already made in the new app.

The Library backfill reads spreadsheet acquisition and removal dates in
`DD/MM/YYYY` order and checks that the calendar date exists.
A timestamped acquisition date counts as its UTC day, as the legacy app
showed it. It is flagged when it carries a time of day: the spreadsheet import
gave rows without a date the time of the import.

These rows go to review, with nothing written:
- an unreadable or impossible date;
- a removal date with no acquisition date;
- a removal before the acquisition;
- a row whose earlier sibling migrated to a Library Entry the Reader has
  since deleted. Deleted entries are not recreated. If the Reader adds the
  Edition again in the new app, the row migrates into that entry.

Since the Library cutover (#269), legacy rows can't be changed in the app.
So fix rows in review before that cutover deploys. Before it, the legacy
app's edit form could fix a row with no removal date; it always saved no
removal date, so a row with one needed the legacy API (`PUT /api/books/<id>`).
After a fix, use "Return rows in review to the queue" and run again. A row
still in review after the cutover stays there, and the Reader adds that copy
to their Library directly. A row in review whose legacy row is deleted is
dropped from the list at the next run.

The report counts what migrated rows became, and lists:
- rows in review;
- flagged rows;
- rows **changed since migration**;
- rows **deleted from the legacy app since**.

A migrated row is never processed again. A Reader's later edit or deletion in
the legacy app doesn't reach their Library. The link record outlives its
legacy row, so those rows stay listed and undoable. A legacy row deleted
during a run is skipped. Run this stage just before the Library cutover
(#269) deploys: after it, legacy rows no longer change. Then check:
- "changed since migration" is 0;
- every row "deleted since" is one the Reader meant to delete. Its history
  stays in their Library, where they can delete it. The report
shows reasons and titles, never a Reader's dates or costs. Deleting a Reader
erases their link records with the rest of their data.

A Reader can end or delete what was migrated like any other Library data.

## Stage 3 — Reading history (#276)

Run after the Catalog and Library backfills. Deployment adds storage for
the import. Only an administrator can start copying activity.

1. Open **Admin → Reading backfill** (`/admin/backfills/reading`). This page
   and `GET /api/admin/backfills/reading` preview the queue without writing.
2. Choose **Run next batch** to process up to five legacy books, or **Run all
   remaining** for consecutive batches. The API is
   `POST /api/admin/backfills/reading/run`. Resume a stopped run the same
   way. Each processed book has a record keyed by its legacy book ID, so
   retries skip it.
3. Reconcile the Reader, Reading Attempt and Reading Session totals against
   the legacy counts. Check conflicts and changes even when there are zero
   books remaining. The processed list shows book IDs and reasons without
   exposing Readers' names, dates or activity values.
4. Resolve the causes of conflicts before choosing **Return rows in review
   to the queue** (`POST /api/admin/backfills/reading/recheck`). Run again.
   Leave unresolved records in review and keep their legacy history.

A removed copy keeps its history. A book with no Reading Sessions, prior progress
or completion evidence gets no Reading Attempt. A positive starting offset
alone makes an Attempt Currently Reading. An offset of 10 means the Reader
had reached page 10 before logging activity. Content Start Position stays
at page 1. PageTurn retains the exact prior page even without Edition Length.
The import keeps the original Pages Read and Reading Time in
seconds. Reading Session positions stay unknown because the legacy app recorded
counts. Page counts on an audiobook go to review because they cannot be
converted to listening positions. Where a percentage can be calculated,
the Reader can confirm the suggestion based on offset plus counts. Counts
can include rereads.

Use the calendar day written in each legacy timestamp. An explicit offset
keeps its local day. A timestamp ending in `Z` supplies only a UTC day.

Finished requires a finished book and exactly one flagged Reading Session in the
entire history. It must fall on the latest Reading Date. That Reading Session is
the Finishing Session. The first and last Reading Dates bound the inclusive
Attempt Interval. Reaching the last page alone never makes an Attempt Finished.
Conflicting completion evidence, incompatible ownership, progress past Edition Length and competing
unfinished Attempts go to review. The import leaves existing Attempts alone.

### Changes and rollback

The imported totals describe the original import. Later Reader corrections
do not alter those totals or disclose new activity to administrators. Each
book retains private source and result snapshots for reconciliation and
undo. Erasing the Reader removes both snapshots.

The reading cutover (#277) stops legacy Reading Session writes, including
spreadsheet imports. Run the backfill after cutover if it has not yet run.
Otherwise check **Changed since migration** for edits made before cutover.
Reconcile these even when the queue is empty. Readers can still open their
unreconciled records from Reading Sessions. The read-only archive is
separate from Reading Attempt totals. Browser-only timers stay in browser
storage. PageTurn no longer reads or writes them.

To reverse a book's import, find its legacy book ID under **Processed books**,
expand **Undo import** and choose **Confirm undo**. The equivalent API is
`POST /api/admin/backfills/reading/undo` with JSON
`{"bookId":"<legacy ID>","undoToken":"<token from the report>"}`.
Each import has a fresh token, so stale forms cannot undo a replacement.
Undo removes an unchanged imported Attempt and its Reading Sessions, clears the
processing record and returns the book to the queue. For an untouched book,
only the processing record is removed. Legacy records, Library Entries and
other Attempts remain intact. Run again to import corrected legacy data.

Undo refuses with HTTP 409 if the Reader changed the imported history,
a Live Reading Session uses it, or the import token is stale.
Leave both histories intact for reconciliation. To roll back the whole
stage, stop running batches and undo unchanged imports individually before
reverting the application. A code revert alone leaves the imports in place.
Keep the additional storage while any imports remain.

## Contributor Gender (#280)

After stage 1, open **Admin → Contributor Gender backfill**
(`/admin/backfills/gender`). Its preview and `GET /api/admin/backfills/gender`
reconcile linked catalog rows without writing. Run a batch or use **Run all
remaining** to apply the changes. Finish the backfill before making individual
corrections so the review list reflects the complete import. The page rechecks
the evidence on each run. If a linked row or an Author credit disappears, run
the backfill again. Contributors who lose all supporting evidence return to
Unknown with no provenance unless an administrator has reviewed them.

A single Author Sex value on a book with multiple Authors is never assigned
to any coauthor. For each Contributor, the backfill checks other linked rows
that name that Contributor alone and match an Author credit. It excludes
ambiguous comma-separated names and identifier matches where the title or
Authors disagree. The source values M, F and Other map to Man, Woman and
Another Identity. Unknown supplies no evidence for a known Gender. Imported
values have `legacy` provenance.

Conflicting known values resolve to Unknown. The report lists those conflicts
and Authors with ambiguous rows and no individual evidence. Blank and
unrecognised Author Sex values have separate review reasons. A Contributor link
opens the correction form for a sourced decision. Administrator decisions,
including an explicit Unknown, survive subsequent runs. Neither legacy rows
nor Reader history change.

To undo all Gender imports, reset only Contributors still carrying `legacy`
provenance to Unknown with no provenance. This leaves later administrator
decisions intact. A rollback of the application alone leaves imported values
stored.

## Undoing the Catalog or Library backfill

For Contributor Gender, use the [scoped rollback above](#contributor-gender-280).
A database restore would discard unrelated writes.

The Catalog and Library backfills add records. "Return rows in review to the
queue" deletes only the link records of rows in review. To undo the backfill,
restore the production D1 database to a point just before its first batch
with D1 Time Travel
(`wrangler d1 time-travel restore page-turn --timestamp=<before the first batch>`).
Time Travel reaches back 30 days on the Workers Paid plan and 7 days on Free.
A restore also discards every other write made after that time, so note the
time before starting, and keep one backfill within one sitting where you can.

Stage 2 can also be undone on its own, without discarding other writes. Its
link records name everything it created, so these statements remove exactly
that, in this order:
1. Delete the migrated Holdings and Recommendations.
2. Delete the Library Entries it created that hold nothing else. An entry the
   Reader has since used for a Holding or Reading Session is kept.
3. Delete the link records.

Run them against production only with the owner's go-ahead, as
`wrangler d1 execute page-turn --remote --command "<statement>"`:

```sql
DELETE FROM holding_periods WHERE id IN (SELECT holding_period_id FROM legacy_library_links);
DELETE FROM recommendations WHERE id IN (SELECT recommendation_id FROM legacy_library_links);
DELETE FROM library_entries
  WHERE id IN (SELECT library_entry_id FROM legacy_library_links WHERE entry_created = 1)
    AND NOT EXISTS (SELECT 1 FROM holding_periods h WHERE h.library_entry_id = library_entries.id)
    AND NOT EXISTS (
      SELECT 1 FROM attempt_editions pair
      JOIN reading_attempts a ON a.id = pair.attempt_id
      JOIN attempt_sessions s ON s.attempt_edition_id = pair.id
      WHERE a.user_id = library_entries.user_id AND pair.edition_id = library_entries.edition_id
    );
DELETE FROM legacy_library_links;
```
