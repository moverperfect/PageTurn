import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  correctHolding,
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

type HoldingAction = typeof endHolding | typeof correctHolding;

/** Runs one change to the Reader's Holding Period, mapping Library errors to statuses. */
async function changeHolding(
  action: HoldingAction,
  failure: string,
  { params, request, locals }: Parameters<APIRoute>[0]
): Promise<Response> {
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
    return jsonResponse(await action(readerId, { holdingId: params.id ?? '' }, body as Record<string, unknown>, env));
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
    console.error(`${failure}:`, error);
    return jsonResponse({ error: failure }, 500);
  }
}

/** Ends an active Holding Period; the Holding and its Library Entry remain. */
export const PATCH: APIRoute = (context) => changeHolding(endHolding, 'Failed to end Holding Period', context);

/**
 * Corrects a Holding Period: its start date and Acquisition Cost, and once
 * ended its end date and Holding End Reason. Like a replacement, send every
 * field (`acquisitionCost` and `endReason` as null when unknown). An optional
 * `expected` version refuses the correction if the Holding changed since.
 */
export const PUT: APIRoute = (context) => changeHolding(correctHolding, 'Failed to correct Holding Period', context);
