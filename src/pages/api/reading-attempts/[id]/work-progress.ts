import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../../lib/api-auth';
import { ReadingAttemptError } from '../../../../lib/reading-attempts';
import { updateWorkProgress } from '../../../../lib/work-progress';

export const PATCH: APIRoute = async ({ locals, params, request }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  try {
    const body: unknown = await request.json().catch(() => null);
    return jsonResponse(await updateWorkProgress(readerId, params.id ?? '', body, env));
  } catch (error) {
    if (error instanceof ReadingAttemptError) return jsonResponse({ error: error.message }, error.status);
    console.error('Work Progress update failed:', error);
    return jsonResponse({ error: 'Work Progress update failed' }, 500);
  }
};
