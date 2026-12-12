import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from './api-auth';
import {
  CatalogConflictError, CatalogNotFoundError, CatalogValidationError, loadWorkResource, loadEditionResource,
} from './catalog';
import { submitChange, targets } from './catalog-governance';
import { getContributionById, getWorkById, getEditionById } from './db';
import type { RecordChange } from './schema';

export function catalogMutation(action: RecordChange['kind'] | 'removeContribution'): APIRoute {
  return async ({ params, locals, request }) => {
    if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
    if (!params.id) return jsonResponse({ error: 'Missing catalog record' }, 400);
    try {
      let id = params.id;
      let kind: RecordChange['kind'];
      let input: Record<string, unknown>;
      if (action === 'removeContribution') {
        const credit = await getContributionById(id, env);
        if (!credit) return jsonResponse({ error: 'Contribution not found' }, 404);
        kind = credit.workId ? 'removeWorkContribution' : 'removeEditionContribution';
        input = { contributionId: id };
        id = credit.workId ?? credit.editionId!;
      } else if (action === 'unlinkAdaptationSource') {
        kind = action;
        input = { sourceWorkId: params.sourceWorkId };
      } else {
        const body: unknown = await request.json().catch(() => null);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return jsonResponse({ error: 'Invalid catalog change' }, 400);
        }
        kind = action;
        input = body as Record<string, unknown>;
        if (kind === 'classifyEditionContentAbridged') input.workId = params.workId;
      }
      const { proposal, applied } = await submitChange(locals, kind, id, input, env);
      if (proposal) return jsonResponse(proposal, 202);
      if (action === 'removeContribution') return jsonResponse({ ok: true });
      const status = request.method === 'POST' && (kind !== 'linkAdaptationSource' || applied) ? 201 : 200;
      if (targets[kind] === 'work') {
        const work = await getWorkById(id, env);
        if (!work) throw new CatalogNotFoundError('Work not found');
        return jsonResponse(await loadWorkResource(work, env), status);
      }
      const edition = await getEditionById(id, env);
      if (!edition) throw new CatalogNotFoundError('Edition not found');
      return jsonResponse(await loadEditionResource(edition, env), status);
    } catch (error) {
      if (error instanceof CatalogValidationError) return jsonResponse({ error: error.message }, 400);
      if (error instanceof CatalogNotFoundError) return jsonResponse({ error: error.message }, 404);
      if (error instanceof CatalogConflictError) return jsonResponse({ error: error.message }, 409);
      console.error('Failed to apply catalog change', action, error);
      return jsonResponse({ error: 'Failed to apply catalog change' }, 500);
    }
  };
}
