import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { findRecommendation } from '../../../lib/recommendations';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

export const GET: APIRoute = async ({ params, locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  // Another Reader's Recommendation is indistinguishable from a missing one.
  const recommendation = params.id ? await findRecommendation(readerId, params.id, env) : null;
  if (!recommendation) {
    return jsonResponse({ error: 'Recommendation not found' }, 404);
  }
  return jsonResponse(recommendation);
};
