import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  convertCostTotals,
  LibraryValidationError,
  listCostConversions,
} from '../../../lib/library';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

export const GET: APIRoute = async ({ locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  return jsonResponse(await listCostConversions(readerId, env));
};

/** Records an explicit conversion with the Reader's own rates and valuation dates. */
export const POST: APIRoute = async ({ request, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid conversion data' }, 400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid conversion data' }, 400);
  }
  try {
    return jsonResponse(
      await convertCostTotals(readerId, body as Record<string, unknown>, env),
      201
    );
  } catch (error) {
    if (error instanceof LibraryValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    console.error('Error converting Acquisition Costs:', error);
    return jsonResponse({ error: 'Failed to convert Acquisition Costs' }, 500);
  }
};
