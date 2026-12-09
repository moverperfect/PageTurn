import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getBookById } from '../../../lib/db';
import {
  forbiddenResponse,
  getAuthenticatedUserId,
  jsonResponse,
  legacyLibraryRetiredResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

export const GET: APIRoute = async ({ params, locals }) => {
  const { id } = params;
  const userId = getAuthenticatedUserId(locals);

  if (!userId) {
    return unauthorizedResponse();
  }
  if (!id) {
    return jsonResponse({ error: 'Book ID is required' }, 400);
  }

  const book = await getBookById(id, env);

  if (!book) {
    return jsonResponse({ error: 'Book not found' }, 404);
  }
  if (book.userId !== userId) {
    return forbiddenResponse();
  }

  return jsonResponse(book);
};

/** Retired: a legacy book's Library history is corrected in its Library Entry now (#269). */
export const PUT: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals) ? legacyLibraryRetiredResponse() : unauthorizedResponse();

/** Retired: Library Entries are deleted through /api/library-entries/{id} now (#269). */
export const DELETE: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals) ? legacyLibraryRetiredResponse() : unauthorizedResponse();
