import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../../lib/api-auth';
import { CatalogValidationError } from '../../../../lib/catalog';
import { logManualReading, readingHistory } from '../../../../lib/manual-reading';
import { ReadingAttemptError } from '../../../../lib/reading-attempts';

const handle: APIRoute = async ({ locals, params, request }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  const attemptId = params.id ?? '';
  try {
    if (request.method === 'POST') {
      const body: unknown = await request.json().catch(() => null);
      return jsonResponse(await logManualReading(readerId, attemptId, body, env), 201);
    }
    return jsonResponse(await readingHistory(readerId, attemptId, env));
  } catch (error) {
    if (error instanceof CatalogValidationError) return jsonResponse({ error: error.message }, 400);
    if (error instanceof ReadingAttemptError) return jsonResponse({ error: error.message }, error.status);
    console.error('Reading Session request failed:', error);
    return jsonResponse({ error: 'Reading Session request failed' }, 500);
  }
};

export const GET = handle;
export const POST = handle;
