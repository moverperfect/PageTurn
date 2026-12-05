import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CatalogNotFoundError, unlinkAdaptationSource } from '../../../../../lib/catalog';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../../lib/api-auth';

/** Removes only the Adaptation link; both Works remain. */
export const DELETE: APIRoute = async ({ params, locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  const { id, sourceWorkId } = params;
  if (!id || !sourceWorkId) {
    return jsonResponse({ error: 'Work IDs are required' }, 400);
  }
  try {
    return jsonResponse(await unlinkAdaptationSource(id, sourceWorkId, env));
  } catch (error) {
    if (error instanceof CatalogNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    console.error('Error unlinking Adaptation:', error);
    return jsonResponse({ error: 'Failed to remove Adaptation link' }, 500);
  }
};
