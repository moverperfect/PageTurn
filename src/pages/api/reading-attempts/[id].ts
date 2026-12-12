import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';
import { CatalogValidationError } from '../../../lib/catalog';
import { endReadingAttempt, listReadingAttempts, ReadingAttemptError } from '../../../lib/reading-attempts';

export const GET: APIRoute = async ({ locals, params }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  const [attempt] = params.id ? await listReadingAttempts(readerId, env, { id: params.id }) : [];
  return attempt ? jsonResponse(attempt) : jsonResponse({ error: 'Reading Attempt not found' }, 404);
};

export const PATCH: APIRoute = async ({ locals, params, request }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  try {
    const body: unknown = await request.json().catch(() => null);
    return jsonResponse(await endReadingAttempt(readerId, params.id ?? '', body, env));
  } catch (error) {
    if (error instanceof CatalogValidationError) return jsonResponse({ error: error.message }, 400);
    if (error instanceof ReadingAttemptError) return jsonResponse({ error: error.message }, error.status);
    console.error('Error recording Reading Attempt outcome:', error);
    return jsonResponse({ error: 'Failed to record the outcome' }, 500);
  }
};
