import { getAuthenticatedUserId, isAdministrator } from './api-auth';
import { CatalogConflictError, CatalogNotFoundError, CatalogValidationError, proposalInput } from './catalog';
import {
  acceptGenderProposal, commitRecordChange, findIdentifier, getAdaptationLinksForWorks,
  getContributorById, getEditionById, getEditionContents, getProposal, getWorkById,
  proposeCatalogChange, rejectProposal, updateContributorGender,
} from './db';
import { GENDERS, type Gender, type RecordChange, type IdentifierNamespace } from './schema';

export const targets = {
  editWork: 'work', creditWork: 'work', classifyWork: 'work', linkAdaptationSource: 'work',
  unlinkAdaptationSource: 'work', removeWorkContribution: 'work',
  editEdition: 'edition', creditEdition: 'edition', addWorkToEdition: 'edition',
  assignEditionIdentifier: 'edition', classifyEditionContentAbridged: 'edition', removeEditionContribution: 'edition',
} as const satisfies Record<RecordChange['kind'], 'work' | 'edition'>;

async function validatedChange(kind: RecordChange['kind'], targetId: string, input: Record<string, unknown>, env: Env) {
  const work = targets[kind] === 'work';
  // Resolve the target again when accepting a proposal made before a Catalog Merge.
  const target = await (work ? getWorkById : getEditionById)(targetId, env);
  if (!target) {
    throw new CatalogNotFoundError(work ? 'Work not found' : 'Edition not found');
  }
  return { kind, targetId: target.id, input: await proposalInput(kind, target.id, input, env) };
}

/** Distinguish an idempotent direct request from an operation refused by a write-time guard. */
async function unchanged({ kind, targetId, input }: RecordChange, env: Env) {
  switch (kind) {
    case 'classifyWork':
    case 'creditWork':
    case 'creditEdition': return;
    case 'linkAdaptationSource': {
      const links = await getAdaptationLinksForWorks([targetId], env);
      if (links.get(targetId)?.adaptedFrom.some(work => work.id === input.sourceWorkId)) return;
      throw new CatalogConflictError('That source is already an Adaptation of this Work, so the link would make a cycle');
    }
    case 'removeWorkContribution':
    case 'removeEditionContribution': throw new CatalogNotFoundError('Contribution not found');
    case 'unlinkAdaptationSource': throw new CatalogNotFoundError('That Work is not a source of this Adaptation');
    case 'addWorkToEdition': {
      const contents = await getEditionContents(targetId, env);
      if (contents.some(row => row.workId === input.workId)) {
        throw new CatalogConflictError('That Work is already in this Edition');
      }
      throw new CatalogConflictError('The Edition changed. Reload and check the positions.');
    }
    case 'assignEditionIdentifier': {
      const found = await findIdentifier(input.namespace as IdentifierNamespace, String(input.valueNormalized), env);
      if (found?.editionId === targetId) return;
      throw new CatalogConflictError('That identifier is already assigned to another Edition');
    }
    default: throw new CatalogConflictError('The catalog record changed. Reload and try again.');
  }
}

export async function submitChange(
  locals: App.Locals, kind: RecordChange['kind'], targetId: string, input: Record<string, unknown>, env: Env
) {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) throw new CatalogValidationError('Sign in to change the catalog');
  const change = await validatedChange(kind, targetId, input, env);
  const authority = isAdministrator(locals) ? { admin: true as const } : { readerId, target: targets[kind] };
  const { allowed, applied, retired } = await commitRecordChange(change, authority, env);
  if (retired) throw new CatalogConflictError('A catalog record was merged. Reload before applying this change.');
  if (!allowed) {
    // Recompute the lookup key at acceptance. Reviewers only need the supplied identifier.
    if (kind === 'assignEditionIdentifier') delete change.input.valueNormalized;
    return { proposal: await proposeCatalogChange(readerId, change, env), applied: false };
  }
  if (!applied) await unchanged(change, env);
  return { proposal: null, applied };
}

async function acceptRecordProposal(id: string, { kind, targetId, input }: RecordChange, env: Env) {
  const change = await validatedChange(kind, targetId, input, env);
  const { allowed, applied, retired } = await commitRecordChange(change, { proposalId: id }, env);
  if (retired) throw new CatalogConflictError('A catalog record was merged. Reload before applying this change.');
  if (!allowed) throw new CatalogConflictError('Already reviewed');
  if (!applied) {
    await unchanged(change, env);
    throw new CatalogConflictError('This change is already present. Reject the obsolete proposal.');
  }
  return getProposal(id, env);
}

export async function submitGender(locals: App.Locals, contributorId: string, input: unknown, env: Env) {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) throw new CatalogValidationError('Sign in to change the catalog');
  const facts = parseGender(input);
  if (isAdministrator(locals)) {
    if (!await updateContributorGender(contributorId, { ...facts, genderProvenance: facts.genderProvenance ?? 'administrator' }, env)) throw new CatalogNotFoundError('Contributor not found');
    return null;
  }
  const contributor = await getContributorById(contributorId, env);
  if (!contributor) throw new CatalogNotFoundError('Contributor not found');
  return proposeCatalogChange(readerId, { kind: 'gender', contributorId: contributor.id, ...facts }, env);
}

function parseGender(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CatalogValidationError('Expected a Gender and source');
  }
  const { gender, genderProvenance } = input as Record<string, unknown>;
  if (!GENDERS.some(value => value === gender)) {
    throw new CatalogValidationError('Invalid Gender');
  }
  if (genderProvenance != null && typeof genderProvenance !== 'string') throw new CatalogValidationError('Invalid source');
  const source = typeof genderProvenance === 'string' ? genderProvenance.trim() : '';
  if (!source && gender !== 'unknown') {
    throw new CatalogValidationError('A known Gender requires a source');
  }
  if (source.toLowerCase() === 'legacy') throw new CatalogValidationError('Legacy is reserved for imported evidence');
  if (source.toLowerCase() === 'administrator') throw new CatalogValidationError('Provide the original source');
  return { gender: gender as Gender, genderProvenance: source || null };
}

export async function reviewProposal(id: string, input: unknown, env: Env) {
  if (!input || typeof input !== 'object') throw new CatalogValidationError('Expected a decision');
  const { decision, note } = input as Record<string, unknown>;
  if (decision !== 'accept' && decision !== 'reject') throw new CatalogValidationError('Choose accept or reject');
  if (note != null && typeof note !== 'string') throw new CatalogValidationError('Invalid note');
  const proposal = await getProposal(id, env);
  if (!proposal) throw new CatalogNotFoundError('Proposal not found');
  if (proposal.status !== 'pending') throw new CatalogConflictError('Already reviewed');
  const { change } = proposal;
  const result = decision === 'reject'
    ? await rejectProposal(id, note?.trim() || null, env)
    : change.kind !== 'gender' ? await acceptRecordProposal(id, change, env)
    : await acceptGenderProposal(id, { ...change, ...parseGender(change), genderProvenance: change.genderProvenance ?? 'administrator' }, env);
  if (!result) throw new CatalogConflictError('Proposal or target changed. Reload before reviewing.');
  return result;
}
