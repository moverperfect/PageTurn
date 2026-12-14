# Private archive cutover

## Before merging the archive PR

Use the current production Admin pages and [backfill guide](legacy-backfill.md).
Finish Catalog, Contributor Gender, Library and Reading in that order. Check
each remaining count is zero, including the Gender preview, which recomputes
evidence and has no per-book completion flag. Reconcile Reader, book and
Session counts and examine changes and review reasons even if the queues
are empty. Keep the counts for comparison. Do not assign missing owners or
infer a Contributor's Gender from a combined credit.

Stop backfill runs, rechecks and undo before merging. Do not use branch
previews for this check. They share production data and lack the new schema.

## First deploy

The main deploy applies 0034 before switching Workers. It refuses to proceed
if a book lacks a Catalog or Reading decision or if a linked, owned book
has no Library decision. A corrupt snapshot that embeds another Reader’s source data also
blocks cutover. [A failed migration rolls back](https://developers.cloudflare.com/d1/cli-commands/#migrations-apply). Finish the queues
in the existing Worker before retrying the deploy. This check cannot establish
whether the Gender preview has been run. Check that separately before merge.

The migration copies each book, Session, Catalog link, Library link, Reading
link and Session claim once into a private archive. It checks the combined
row count and uses unique source keys. Original facts and decisions remain
separate from normalized activity. Changed inputs and unresolved records
receive reasons. Missing and conflicting owners never confer access.
The archive holds no undo tokens. Shared Catalog IDs in the archive stay
frozen and Data Export v1 includes redirects after merges.

The new Worker has no backfill or old Book routes. **Admin → Archive
reconciliation** shows grouped counts without private records. Compare each
group and its distinct Reader count with the preflight. Do not sum distinct
Reader counts across groups. Readers can check unresolved history on
**Reading Sessions** and download the archive from **My Profile**.
Account erasure removes the Reader's archive too.

## Rollback and retirement

No original tables are dropped in 0034. Temporary triggers keep foreign keys
valid during Catalog Merges and release old links during erasure. If the
Worker rollout fails, the previous Worker can still read its tables. Revert
the Worker changes while retaining the applied migration and pause backfills.
If original data needs repair, reconcile again and refresh the archive with a
reviewed forward migration before resuming cutover. Never restore erased data.

Do not merge #289 until the new Worker is live, the counts agree, the
archive has been reviewed and principal workflows are verified. The second
deploy removes the temporary triggers and operational tables. Once that
happens the oldest compatible Worker is the archive-aware version.
