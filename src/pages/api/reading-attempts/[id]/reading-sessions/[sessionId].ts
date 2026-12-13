import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../../../lib/api-auth';
import { CatalogValidationError } from '../../../../../lib/catalog';
import { changeManualReading } from '../../../../../lib/manual-reading';
import { ReadingAttemptError } from '../../../../../lib/reading-attempts';

const handle: APIRoute = async ({ locals, params, request }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  try {
    const deleting = request.method === 'DELETE';
    const body: unknown = deleting ? undefined : await request.json().catch(() => null);
    const saved = await changeManualReading(readerId, params.id ?? '', params.sessionId ?? '', body, env);
    return deleting ? new Response(null, { status: 204 }) : jsonResponse(saved);
  } catch (error) {
    if (error instanceof CatalogValidationError) return jsonResponse({ error: error.message }, 400);
    if (error instanceof ReadingAttemptError) return jsonResponse({ error: error.message }, error.status);
    console.error('Reading Session correction failed:', error);
    return jsonResponse({ error: 'Reading Session correction failed' }, 500);
  }
};

export const PUT = handle;
export const DELETE = handle;
