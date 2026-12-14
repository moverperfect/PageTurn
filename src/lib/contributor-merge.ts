import { CatalogMergeError, mergeToken } from './catalog-merge';
import { commitContributorMerge, getContributorMergeFacts, getContributorMerges } from './db';
import type { ContributorFacts, ContributionRole } from './schema';

interface Snapshot {
  canonical: ContributorFacts;
  duplicate: ContributorFacts;
  credits: [id: string, contributor: string, work: string | null, edition: string | null, role: ContributionRole][];
}

async function inspect(keep: string, retire: string, env: Env) {
  if (!keep || !retire || keep === retire) throw new CatalogMergeError('Choose two different Contributors.', 400);
  const facts = await getContributorMergeFacts(keep, retire, env);
  if (!facts) throw new CatalogMergeError('Choose two current Contributors.', 404);
  const { canonical, duplicate, credits }: Snapshot = JSON.parse(facts);
  const token = await mergeToken(facts);
  // A sourced Unknown is an explicit decision, not a gap in the record.
  const adopt = canonical.gender === 'unknown' && canonical.genderProvenance === null &&
    duplicate.gender !== 'unknown' && !!duplicate.genderProvenance;
  const moved = credits.filter(([, contributor]) => contributor === retire);
  const preview = {
    canonical, duplicate, token, adopt,
    workCredits: moved.filter(([,, work]) => work !== null).length,
    editionCredits: moved.filter(([,,, edition]) => edition !== null).length,
    collapsed: credits.length - new Set(credits.map(([,, work, edition, role]) => JSON.stringify([work, edition, role]))).size,
  };
  return { facts, preview };
}

export async function previewContributorMerge(keep: string, retire: string, env: Env) {
  return (await inspect(keep, retire, env)).preview;
}

export async function mergeContributors(canonicalId: string, duplicateId: string, token: string, env: Env) {
  const { facts, preview } = await inspect(canonicalId, duplicateId, env);
  if (token !== preview.token || !await commitContributorMerge(canonicalId, duplicateId, facts, preview.adopt, env)) {
    throw new CatalogMergeError('The catalog changed. Preview the merge again.', 409);
  }
  return { canonicalId, duplicateId };
}

export { getContributorMerges as contributorMergeHistory };
