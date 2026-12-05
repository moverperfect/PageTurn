import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  CatalogConflictError,
  CatalogNotFoundError,
  CatalogValidationError,
  linkAdaptationSource,
} from '../../../../lib/catalog';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../lib/api-auth';

/** Records that Work :id is an Adaptation of the given source Work. */
export const POST: APIRoute = async ({ params, request, locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  const { id } = params;
  if (!id) {
    return jsonResponse({ error: 'Work ID is required' }, 400);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid Adaptation data' }, 400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid Adaptation data' }, 400);
  }

  try {
    const { work, created } = await linkAdaptationSource(
      id,
      body as Record<string, unknown>,
      env
    );
    return jsonResponse(work, created ? 201 : 200);
  } catch (error) {
    if (error instanceof CatalogValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    if (error instanceof CatalogNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    if (error instanceof CatalogConflictError) {
      return jsonResponse({ error: error.message }, 409);
    }
    console.error('Error linking Adaptation:', error);
    return jsonResponse({ error: 'Failed to link Adaptation' }, 500);
  }
};
