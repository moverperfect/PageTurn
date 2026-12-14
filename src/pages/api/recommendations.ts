import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { resolveWorkId } from '../../lib/db';
import {
  listRecommendations,
  recordRecommendation,
  RecommendationNotFoundError,
  RecommendationValidationError,
} from '../../lib/recommendations';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../lib/api-auth';

export const GET: APIRoute = async ({ url, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  const requested = url.searchParams.get('workId')?.trim();
  const workId = requested ? await resolveWorkId(requested, env) : undefined;
  return jsonResponse(await listRecommendations(readerId, env, { workId }));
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
    return jsonResponse({ error: 'Invalid Recommendation data' }, 400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid Recommendation data' }, 400);
  }

  try {
    return jsonResponse(
      await recordRecommendation(readerId, body as Record<string, unknown>, env),
      201
    );
  } catch (error) {
    if (error instanceof RecommendationValidationError) {
      return jsonResponse({ error: error.message }, 400);
    }
    if (error instanceof RecommendationNotFoundError) {
      return jsonResponse({ error: error.message }, 404);
    }
    console.error('Error recording Recommendation:', error);
    return jsonResponse({ error: 'Failed to record Recommendation' }, 500);
  }
};
