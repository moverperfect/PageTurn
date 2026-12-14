# Data Export

Sign in, open **My Profile** and choose **Download Data Export**. Save
`pageturn-data.json` somewhere private. It contains personal information,
including your email, notes, reading activity and any staged spreadsheet rows.
Downloading it changes nothing in PageTurn.

The authenticated `GET /api/data-export` endpoint takes no parameters. It
returns a UTF-8 JSON attachment for the signed-in Reader. Signed-out requests
receive HTTP 401 and requests with query parameters receive HTTP 403. The
response requests private, no-store caching. PageTurn keeps no export file.

## Version 1

Check the top-level `version` (number 1) before reading the file. `exportedAt`
is a UTC ISO timestamp. Record lists are arrays, including empty ones. Within an Import Batch,
`choices` maps CSV row numbers to `new`, a Work ID or a `Work ID/Edition ID` pair.
IDs are opaque strings. Join records by ID, never by array position or title.
Null indicates a missing or inapplicable value.

| Field | Contents |
| --- | --- |
| `reader` | Your ID, name, email, verification flag, profile image URL, role and account timestamps |
| `libraryEntries` | Your relationship with each Edition, keyed by `id` |
| `holdingPeriods` | Copies, loans and access periods linked by `libraryEntryId`, with dates, end reasons, Acquisition Cost and currency |
| `costConversions` | Recorded conversions, including original amounts, target totals, rates and valuation dates in `lines` |
| `recommendations` | Independent Recommendations with `workId`, source and date |
| `readingAttempts` | Every retained Attempt, including rereads, status, dates, Finishing Session ID, confirmed Work Progress and pending review |
| `attemptEditions` | Links from `attemptId` to `editionId`, including Content Start Position and prior page |
| `readingSessions` | Follow `attemptEditionId` to the Attempt and Edition. Includes Reading Date, Reading Time, positions, retained legacy page counts and live timing |
| `liveCaptures` | In-progress timing with segments and pauses, separate from saved Reading Sessions |
| `importBatches` | Private staged rows and choices or a completed receipt with resulting IDs |
| `catalogDrafts`, `catalogProposals` | Your draft references and proposed changes with their review outcomes |
| `catalog` | Referenced Works, Editions, Edition Contents, Edition Identifiers, Contributors, Contributions, Subjects, classifications, Adaptation links and redirects |
| `legacy` | Original records and reconciliation links, described below |

A Reading Date is a calendar date. Reading Time is in seconds. Live timing
instants are Unix milliseconds. Page positions start at 1 and audio positions
are elapsed seconds from 0. Money fields ending in `Minor` use the currency's
minor units. Each Reading Attempt preserves its stored status and interval.
PageTurn does not record a timeline of every status change.

Use the `duplicateId` → `canonicalId` pairs in `workRedirects`, `editionRedirects`
and `contributorRedirects` when an older reference predates a Catalog Merge.
Adaptation links describe exported Works that adapt another Work. Their
`sourceWorkId` can name a shared Work outside the file.
The file excludes sign-in credentials, account tokens, administrative undo
tokens and other Readers' private records.

## Legacy records

The read-only archive preserves original facts as of cutover. The `legacy`
field name stays the same in version 1. Catalog Merge redirects resolve
historical IDs. Unresolved history appears separately under Reading Sessions.

Keep `legacy.books` and `legacy.readingSessions` separate from current totals.
These include migrated history and can describe the same reading twice.
Legacy costs and date strings keep their original values. A legacy Reading
Session is included only when both it and its book belong to you.

`catalogLinks`, `libraryLinks` and `readingLinks` connect original book IDs to
migration outcomes. Original facts and warnings are decoded JSON. A reading
link can contain `sourceFacts` and an `importedFacts` snapshot from migration.
The latter is an ordered array containing Reader ID, Work ID, status, start
date, end date, Finishing Session ID, Work Progress, progress Edition ID,
review reason, suggested progress, review Edition ID, revision, Attempt–Edition
records and Reading Sessions. Each Attempt–Edition record contains ID, Edition
ID, Content Start Position and prior page. Each Reading Session contains ID,
Attempt–Edition ID, Reading Date, seconds, legacy pages, start position, end
position and live timing. Conflicting ownership excludes the affected history.
Your own book remains in the file even when a Reading Session on it or a
snapshot has incompatible ownership. An excluded link does not imply that
the book was never migrated.

## Deleting your account

On **My Profile**, download a copy first if you want one. You can skip the
download. Type `DELETE` and choose **Permanently delete my account**. This
signs you out on every device and permanently erases your private PageTurn
records, including imports, legacy history and any unfinished live timing.
It cannot remove copies you already downloaded.

PageTurn removes personal Work and Edition drafts that nobody else needs.
Shared catalog records remain, without a link to your account. Pending and
rejected proposals are removed. Accepted changes remain anonymous and lose
their review notes. Administrators deleting an account use the same cleanup.
Neither export nor deletion is available while impersonating a Reader.
