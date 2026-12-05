import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  endHolding,
  LibraryConflictError,
  LibraryNotFoundError,
  LibraryValidationError,
} from '../../../lib/library';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

/** Ends an active Holding Period; the Holding and its Library Entry remain. */
export const PATCH: APIRoute = async ({ params, request, locals }) => {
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
      await endHolding(readerId, { holdingId: params.id ?? '' }, body as Record<string, unknown>, env)
    );
  } catch (error) {
    if (error instanceof LibraryValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    if (error instanceof LibraryNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    if (error instanceof LibraryConflictError) {
      return jsonResponse({ error: error.message }, 409);
    }
    console.error('Error ending Holding Period:', error);
    return jsonResponse({ error: 'Failed to end Holding Period' }, 500);
  }
};
