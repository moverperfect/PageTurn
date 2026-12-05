import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { findLibraryEntry } from '../../../lib/library';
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
