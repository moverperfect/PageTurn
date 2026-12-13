import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAllReadingSessionsForUser } from '../../lib/db';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../lib/api-auth';

export const GET: APIRoute = async ({ locals }) => {
  const userId = getAuthenticatedUserId(locals);
  if (!userId) return unauthorizedResponse();
  return jsonResponse(await getAllReadingSessionsForUser(userId, env));
};

export const POST: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals)
    ? jsonResponse({ error: 'Record a Reading Session with POST /api/reading-attempts/{attemptId}/reading-sessions.' }, 410)
    : unauthorizedResponse();
