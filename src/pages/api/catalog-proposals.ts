import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../lib/api-auth';
import { readerProposals } from '../../lib/db';

export const GET: APIRoute = async ({ locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  return jsonResponse(await readerProposals(readerId, env));
};
