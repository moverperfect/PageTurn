import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { deleteLibraryEntry, findLibraryEntry, LibraryConflictError, LibraryNotFoundError } from '../../../lib/library';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

export const GET: APIRoute = async ({ params, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  // Another Reader's entry is indistinguishable from a missing one.
  const entry = params.id ? await findLibraryEntry(readerId, { id: params.id }, env) : null;
  if (!entry) {
    return jsonResponse({ error: 'Library Entry not found' }, 404);
  }
  return jsonResponse(entry);
};

/**
 * Permanently deletes a Library Entry and its Holding Periods, for a mistaken
 * entry or an erasure request. Ending a Holding never deletes.
 */
export const DELETE: APIRoute = async ({ params, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  try {
    await deleteLibraryEntry(readerId, params.id ?? '', env);
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof LibraryConflictError) return jsonResponse({ error: error.message }, 409);
    if (error instanceof LibraryNotFoundError) {
      return jsonResponse({ error: 'Library Entry not found' }, 404);
    }
    console.error('Error deleting Library Entry:', error);
    return jsonResponse({ error: 'Failed to delete Library Entry' }, 500);
  }
};
