import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../lib/api-auth';
import { createReadingAttempt, listReadingAttempts, ReadingAttemptError } from '../../lib/reading-attempts';

export const GET: APIRoute = async ({ locals, url }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  const workId = url.searchParams.get('workId')?.trim() || undefined;
  return jsonResponse(await listReadingAttempts(readerId, env, { workId }));
};

export const POST: APIRoute = async ({ locals, request }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();

  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || !('workId' in body) || Object.keys(body).length !== 1) {
    return jsonResponse({ error: 'Send only the Work ID' }, 400);
  }
  try {
    return jsonResponse(await createReadingAttempt(readerId, body.workId, env), 201);
  } catch (error) {
    if (error instanceof ReadingAttemptError) return jsonResponse({ error: error.message }, error.status);
    console.error('Error creating Reading Attempt:', error);
    return jsonResponse({ error: 'Failed to create Reading Attempt' }, 500);
  }
};
