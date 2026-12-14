import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  CatalogNotFoundError,
  loadEditionResource,
} from '../../../lib/catalog';
import { catalogMutation } from '../../../lib/catalog-api';
import { getEditionById } from '../../../lib/db';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

export const GET: APIRoute = async ({ params, locals, url, redirect }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }

  const { id } = params;
  if (!id) {
    return jsonResponse({ error: 'Edition ID is required' }, 400);
  }

  const edition = await getEditionById(id, env);
  if (!edition) {
    return jsonResponse({ error: 'Edition not found' }, 404);
  }

  if (edition.id !== id) return redirect(`/api/editions/${edition.id}${url.search}`, 308);
  try {
    return jsonResponse(await loadEditionResource(edition, env));
  } catch (error) {
    if (error instanceof CatalogNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    console.error('Error loading Edition:', error);
    return jsonResponse({ error: 'Failed to load Edition' }, 500);
  }
};

export const PATCH = catalogMutation('editEdition');
