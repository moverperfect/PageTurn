import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  beginHolding,
  LibraryNotFoundError,
  LibraryValidationError,
} from '../../../../lib/library';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../lib/api-auth';

export const POST: APIRoute = async ({ params, request, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid Holding Period data' }, 400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid Holding Period data' }, 400);
  }

  try {
    return jsonResponse(
      await beginHolding(readerId, params.id ?? '', body as Record<string, unknown>, env),
      201
    );
  } catch (error) {
    if (error instanceof LibraryValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    if (error instanceof LibraryNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    console.error('Error beginning Holding Period:', error);
    return jsonResponse({ error: 'Failed to record Holding Period' }, 500);
  }
};
