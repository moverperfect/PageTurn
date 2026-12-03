import {
  getEditionById,
  getLibraryEntriesForReader,
  getLibraryWorksByEdition,
  insertLibraryEntryIfMissing,
  type LibraryEntryFilter,
} from './db';
import type { Edition, EditionFormat, LibraryEntry, ProgressUnit } from './schema';

export class LibraryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryValidationError';
  }
}

export class LibraryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryNotFoundError';
  }
}

export interface LibraryEntryResource {
  id: string;
  createdAt: string;
  edition: {
    id: string;
    displayedTitle: string | null;
    format: EditionFormat;
    progressUnit: ProgressUnit;
    works: { id: string; title: string }[];
  };
}

function toLibraryEntryResource(
  entry: LibraryEntry,
  edition: Edition,
  works: { id: string; title: string }[]
): LibraryEntryResource {
  return {
    id: entry.id,
    createdAt: entry.createdAt.toISOString(),
    edition: {
      id: edition.id,
      displayedTitle: edition.displayedTitle ?? null,
      format: edition.format,
      progressUnit: edition.progressUnit,
      works,
    },
  };
}

/** A Library Entry's display title: its Edition's own title, else its Works' titles. */
export function libraryEntryTitle(entry: LibraryEntryResource): string {
  return (
    entry.edition.displayedTitle ??
    (entry.edition.works.map((work) => work.title).join(' / ') || 'Untitled Edition')
  );
}

/**
 * A Reader's own Library Entries, most recently added first; `filter` narrows
 * to one entry or one Edition. Other Readers' entries are never included.
 */
export async function listLibraryEntries(
  readerId: string,
  env: Env,
  filter: LibraryEntryFilter = {}
): Promise<LibraryEntryResource[]> {
  const [rows, worksByEdition] = await Promise.all([
    getLibraryEntriesForReader(readerId, env, filter),
    getLibraryWorksByEdition(readerId, env, filter),
  ]);
  return rows.map(({ entry, edition }) =>
    toLibraryEntryResource(entry, edition, worksByEdition.get(edition.id) ?? [])
  );
}

/**
 * The Reader's own Library Entry matching `filter`, or null when there is
 * none; another Reader's entry reads as missing.
 */
export async function findLibraryEntry(
  readerId: string,
  filter: LibraryEntryFilter,
  env: Env
): Promise<LibraryEntryResource | null> {
  return (await listLibraryEntries(readerId, env, filter))[0] ?? null;
}

/**
 * Explicitly adds an Edition to a Reader's Library. Adding it again resolves
 * to the Reader's enduring Library Entry. Adding records no Holding Period and
 * starts no Reading Attempt.
 */
export async function addEditionToLibrary(
  readerId: string,
  input: { editionId?: unknown },
  env: Env
): Promise<{ entry: LibraryEntryResource; created: boolean }> {
  if (typeof input.editionId !== 'string' || !input.editionId.trim()) {
    throw new LibraryValidationError('Edition is required');
  }
  const edition = await getEditionById(input.editionId.trim(), env);
  if (!edition) {
    throw new LibraryNotFoundError('Edition not found');
  }
  const created = await insertLibraryEntryIfMissing(readerId, edition.id, env);
  const entry = await findLibraryEntry(readerId, { editionId: edition.id }, env);
  if (!entry) {
    throw new Error('Library Entry missing after add');
  }
  return { entry, created };
}
