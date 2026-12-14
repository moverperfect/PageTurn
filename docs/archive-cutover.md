# Private archive and storage retirement

## Before retiring the tables

Migration 0034 and the archive-aware Worker (#361) must already be live.
Check the production build on main. Branch previews share production data.
In **Admin → Archive reconciliation**, compare the counts, distinct Readers
and review reasons against the saved backfill reports for original records,
Catalog links, Library links, Reading links, Reading Sessions and Session
claims. Do not sum distinct Readers across groups. Investigate discrepancies
before merging #289. A Catalog warning can coexist with reconciled activity.

0034 required processing decisions and preserved the source records and
backfill evidence. Missing or conflicting ownership never grants access.
Readers can see unresolved history on **Reading Sessions** and download
their own records from **My Profile** in [Data Export v1](data-export.md).
Account erasure removes their archive too. The old administrative backfill
and undo actions closed with #361.

## What 0035 changes

The main deploy applies 0035 before switching Workers. The migration checks
each surviving source key, ownership and original facts against the archive.
It checks decisions and snapshots independently of live Catalog pointers
that can move during merges and references that deletion can clear.

A failed check stops the migration before any drops. Keep the archive-aware
Worker running. Compare the affected sources privately and resolve the
discrepancy with a reviewed repair before retrying 0035. A migration
numbered after the failed check cannot run first. For example, erasing one
Reader during the overlap can remove a quarantined snapshot that referred
to two Readers. Never repopulate erased data to satisfy the check.

The migration also checks that each Reading Attempt uses Editions containing
its Work. Database triggers enforce membership on new pairs and edits.
Catalog Merges record the redirect before moving the affected references.

On success, the migration removes the seven temporary triggers, Session
claims, the three backfill link tables, reading_sessions and books. This
discards the operational copies and undo tokens. It leaves the private
archive, normalized Reading activity and shared Catalog intact. Original
completion flags are historical evidence only. Reading Attempt status
determines the outcome.

After deployment, compare Admin counts again and check Reader history and
export. Allow for any intervening account erasures.

## Rollback

If the Worker needs reverting, #361 is the oldest compatible version.
Reverting code cannot recreate dropped tables or undo tokens. If the tables
themselves must be recovered, use a pre-migration recovery point in isolation,
reconcile subsequent writes and erasures, and review a forward repair before
restoring anything to production. Do not roll the live database back over
new Reader activity.
