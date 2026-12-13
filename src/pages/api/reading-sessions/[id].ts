import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getReadingSessionById } from '../../../lib/db';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';

export const GET: APIRoute = async ({ params, locals }) => {
  const userId = getAuthenticatedUserId(locals);
  if (!userId) return unauthorizedResponse();
  const session = params.id ? await getReadingSessionById(params.id, env) : null;
  if (!session || session.userId !== userId) {
    return jsonResponse({ error: 'Reading Session not found' }, 404);
  }
  return jsonResponse(session);
};

export const PUT: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals)
    ? jsonResponse({ error: 'Correct or delete a Reading Session at /api/reading-attempts/{attemptId}/reading-sessions/{sessionId}.' }, 410)
    : unauthorizedResponse();

export const DELETE = PUT;
