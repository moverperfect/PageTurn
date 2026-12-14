import { commitEditionMerge, getEditionMergeFacts, getEditionMerges } from './db';
import type { Edition, EditionContent, EditionIdentifier } from './schema';
import { CatalogMergeError } from './catalog-merge';

type Content = Omit<EditionContent, 'sortOrder' | 'abridged'> & { abridged: number; title: string };
interface Snapshot {
  canonical: Edition;
  duplicate: Edition;
  contents: Content[];
  identifiers: Omit<EditionIdentifier, 'valueNormalized'>[];
  credits: [string, string, string, string][];
}

// Interleave the two lists without reversing either. A shared Work is an
// anchor, and must have the same range and abridgement on both sides.
function combineContents({ canonical, duplicate, contents }: Snapshot) {
  const left = contents.filter(c => c.editionId === canonical.id);
  const right = contents.filter(c => c.editionId === duplicate.id);
  const kept = new Set(left.map(c => c.workId));
  const moved = new Set(right.map(c => c.workId));
  const length = canonical.editionLength ?? duplicate.editionLength;
  const result: Content[] = [];
  let floor = 0;
  let i = 0;
  let j = 0;
  // Emit unpositioned rows first so they cannot hide an earlier range.
  // For a shared boundary, the shorter range comes first. Prefer canonical ties.
  const first = (c: Content) => c.startPosition ?? c.endPosition ?? -1;
  const before = (a: Content, b: Content) => first(a) === first(b)
    ? (a.endPosition ?? first(a)) < (b.endPosition ?? first(b)) : first(a) < first(b);
  while (i < left.length || j < right.length) {
    const a = left[i];
    const b = right[j];
    let next: Content;
    if (!b) next = left[i++];
    else if (!a) next = right[j++];
    else if (a.workId === b.workId) {
      if (a.startPosition !== b.startPosition || a.endPosition !== b.endPosition || a.abridged !== b.abridged) return null;
      next = left[i++];
      j++;
    } else if (moved.has(a.workId) && kept.has(b.workId)) return null;
    else if (moved.has(a.workId) || (!kept.has(b.workId) && before(b, a))) next = right[j++];
    else next = left[i++];
    if (first(next) >= 0 && first(next) < floor) return null;
    floor = next.endPosition ?? next.startPosition ?? floor;
    if (length !== null && floor > length) return null;
    result.push(next);
  }
  return result;
}

async function inspect(keep: string, retire: string, env: Env) {
  if (!keep || !retire || keep === retire) throw new CatalogMergeError('Choose two different Editions.', 400);
  const facts = await getEditionMergeFacts(keep, retire, env);
  if (!facts) throw new CatalogMergeError('Choose two current Editions.', 404);
  const snapshot: Snapshot = JSON.parse(facts);
  const { canonical, duplicate, identifiers, credits } = snapshot;
  const contents = combineContents(snapshot);
  const conflicts: string[] = [];
  for (const key of ['displayedTitle', 'language', 'publisher', 'publicationDate', 'coverUrl'] as const) {
    if (duplicate[key] && canonical[key] && duplicate[key] !== canonical[key]) {
      conflicts.push(key + ' · ' + duplicate[key]);
    }
  }
  for (const id of identifiers) {
    if (id.editionId === retire && identifiers.some(other => other.editionId === keep && other.namespace === id.namespace)) {
      conflicts.push(id.namespace + ' · ' + id.value);
    }
  }
  const blocked = canonical.format !== duplicate.format || canonical.progressUnit !== duplicate.progressUnit
    ? 'Choose Editions with the same format and Progress Unit.'
    : canonical.editionLength !== null && duplicate.editionLength !== null && canonical.editionLength !== duplicate.editionLength
      ? 'Resolve the different Edition Lengths before merging.'
      : !contents ? 'Resolve conflicting Edition Contents before merging.' : null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(facts));
  const token = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  const preview = {
    canonical, duplicate, token, blocked, conflicts, identifiers, contents,
    contributions: credits.filter(([, edition]) => edition === retire).length,
  };
  return { facts, preview };
}

export async function previewEditionMerge(keep: string, retire: string, env: Env) {
  return (await inspect(keep, retire, env)).preview;
}

export async function mergeEditions(canonicalId: string, duplicateId: string, token: string, env: Env) {
  const { facts, preview } = await inspect(canonicalId, duplicateId, env);
  if (token !== preview.token) throw new CatalogMergeError('The catalog changed. Preview the merge again.', 409);
  if (preview.blocked) throw new CatalogMergeError(preview.blocked, 409);
  const order = preview.contents!.map(c => c.id);
  if (!await commitEditionMerge(canonicalId, duplicateId, facts, preview.conflicts, order, env)) {
    throw new CatalogMergeError('These Editions cannot be merged without a conflict. Nothing changed.', 409);
  }
  return { canonicalId, duplicateId };
}

export { getEditionMerges as editionMergeHistory };
