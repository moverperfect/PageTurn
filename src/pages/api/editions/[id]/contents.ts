import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  CatalogConflictError,
  CatalogNotFoundError,
  CatalogValidationError,
  addWorkToEdition,
} from '../../../../lib/catalog';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../lib/api-auth';

export const POST: APIRoute = async ({ params, request, locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }

  const { id } = params;
  if (!id) {
    return jsonResponse({ error: 'Edition ID is required' }, 400);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid Edition Content data' }, 400);
  }

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid Edition Content data' }, 400);
  }

  try {
    const edition = await addWorkToEdition(id, body as Record<string, unknown>, env);
    return jsonResponse(edition, 201);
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
    console.error('Error adding Work to Edition:', error);
    return jsonResponse({ error: 'Failed to add Work to Edition' }, 500);
  }
};
