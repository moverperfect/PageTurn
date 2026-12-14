import { commitWorkMerge, getWorkMergeFacts, getWorkMerges } from './db';
import type { Work } from './schema';

export class WorkMergeError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

type WorkDetails = Pick<Work, 'id' | 'title' | 'firstPublicationDate'>;
interface Snapshot {
  canonical: WorkDetails;
  duplicate: WorkDetails;
  contents: [id: string, work: string, edition: string, start: number | null, end: number | null, abridged: number, order: number][];
  credits: [id: string, work: string, contributor: string, role: string][];
  subjects: [id: string, work: string, subject: string, source: string | null, name: string][];
  adaptations: [id: string, work: string, source: string][];
}

async function inspect(keep: string, retire: string, env: Env) {
  if (!keep || !retire || keep === retire) throw new WorkMergeError('Choose two different Works.', 400);
  const facts = await getWorkMergeFacts(keep, retire, env);
  if (!facts) throw new WorkMergeError('Choose two existing Works that have not been retired.', 404);
  const { canonical, duplicate, contents, credits, subjects, adaptations }: Snapshot = JSON.parse(facts);
  const kept = new Map(contents.filter(row => row[1] === keep).map(row => [row[2], row]));
  const moved = contents.filter(row => row[1] === retire);
  const incompatibleContents = moved.some(([, , edition, start, end, abridged]) => {
    const match = kept.get(edition);
    if (!match) return false;
    const [, , , keptStart, keptEnd, keptAbridged] = match;
    return keptStart !== start || keptEnd !== end || keptAbridged !== abridged;
  });
  const conflicts: string[] = [];
  if (canonical.title !== duplicate.title) conflicts.push('Alternative title · ' + duplicate.title);
  if (duplicate.firstPublicationDate && canonical.firstPublicationDate !== duplicate.firstPublicationDate) {
    conflicts.push('Alternative first publication date · ' + duplicate.firstPublicationDate);
  }
  const provenance = new Map(subjects.filter(row => row[1] === keep).map(row => [row[2], row[3]]));
  for (const [, work, id, source, name] of subjects) {
    if (work === retire && source && provenance.has(id) && provenance.get(id) !== source) {
      conflicts.push('Alternative source for ' + name + ' · ' + source);
    }
  }
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(facts));
  const token = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  const preview = {
    canonical, duplicate, token, incompatibleContents,
    editions: moved.length,
    collapsed: moved.filter(row => kept.has(row[2])).length,
    contributions: credits.filter(row => row[1] === retire).length,
    subjects: subjects.filter(row => row[1] === retire).length,
    adaptations: adaptations.filter(([, work, source]) => work === retire || source === retire).length,
    conflicts,
  };
  return { facts, preview };
}

export async function previewWorkMerge(keep: string, retire: string, env: Env) {
  return (await inspect(keep, retire, env)).preview;
}

export async function mergeWorks(canonicalId: string, duplicateId: string, token: string, env: Env) {
  const { facts, preview } = await inspect(canonicalId, duplicateId, env);
  if (token !== preview.token) throw new WorkMergeError('The catalog changed. Preview the merge again.', 409);
  if (preview.incompatibleContents) throw new WorkMergeError('Resolve conflicting Edition Contents before merging.', 409);
  if (!await commitWorkMerge(canonicalId, duplicateId, facts, preview.conflicts, env)) {
    throw new WorkMergeError('These Works cannot be merged without a conflict. Nothing changed.', 409);
  }
  return { canonicalId, duplicateId };
}

export { getWorkMerges as workMergeHistory };
