import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  loadWorkResource,
} from '../../../lib/catalog';
import { catalogMutation } from '../../../lib/catalog-api';
import { getWorkById } from '../../../lib/db';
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
    return jsonResponse({ error: 'Work ID is required' }, 400);
  }

  const work = await getWorkById(id, env);
  if (!work) {
    return jsonResponse({ error: 'Work not found' }, 404);
  }

  if (work.id !== id) return redirect(`/api/works/${work.id}${url.search}`, 308);
  return jsonResponse(await loadWorkResource(work, env));
};

export const PATCH = catalogMutation('editWork');
