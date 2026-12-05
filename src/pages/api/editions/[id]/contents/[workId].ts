import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  CatalogNotFoundError,
  CatalogValidationError,
  classifyEditionContentAbridged,
} from '../../../../../lib/catalog';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../../lib/api-auth';

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  const { id, workId } = params;
  if (!id || !workId) {
    return jsonResponse({ error: 'Edition and Work IDs are required' }, 400);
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
    return jsonResponse(
      await classifyEditionContentAbridged(id, workId, body as Record<string, unknown>, env)
    );
  } catch (error) {
    if (error instanceof CatalogValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    if (error instanceof CatalogNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    console.error('Error classifying Edition Content:', error);
    return jsonResponse({ error: 'Failed to update Edition Content' }, 500);
  }
};
