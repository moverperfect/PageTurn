import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  addEditionToLibrary,
  LibraryNotFoundError,
  LibraryValidationError,
  listLibraryEntries,
} from '../../lib/library';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../lib/api-auth';

export const GET: APIRoute = async ({ locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  return jsonResponse(await listLibraryEntries(readerId, env));
};

export const POST: APIRoute = async ({ request, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid Library Entry data' }, 400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid Library Entry data' }, 400);
  }

  try {
    const { entry, created } = await addEditionToLibrary(
      readerId,
      body as Record<string, unknown>,
      env
    );
    return jsonResponse(entry, created ? 201 : 200);
  } catch (error) {
    if (error instanceof LibraryValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    if (error instanceof LibraryNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    console.error('Error adding Edition to Library:', error);
    return jsonResponse({ error: 'Failed to add Edition to Library' }, 500);
  }
};
