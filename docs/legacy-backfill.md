# Legacy backfill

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
   fixed (the Reader corrects the row's format or title, or duplicate Works
   are merged), "Return rows in review to the queue" and run again. Linked
   rows are kept as they are.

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

## Undoing a run

A run adds catalog rows and link records, and "Return rows in review to the
queue" deletes only the link records of rows in review. To undo the backfill,
restore the production D1 database to a point just before its first batch
with D1 Time Travel
(`wrangler d1 time-travel restore page-turn --timestamp=<before the first batch>`).
Time Travel reaches back 30 days on the Workers Paid plan and 7 days on Free.
A restore also discards every other write made after that time, so note the
time before starting, and keep one backfill within one sitting where you can.
