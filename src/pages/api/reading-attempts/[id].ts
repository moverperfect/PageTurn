import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';
import { listReadingAttempts } from '../../../lib/reading-attempts';

export const GET: APIRoute = async ({ locals, params }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  const [attempt] = params.id ? await listReadingAttempts(readerId, env, { id: params.id }) : [];
  return attempt ? jsonResponse(attempt) : jsonResponse({ error: 'Reading Attempt not found' }, 404);
};
