import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { forbiddenResponse, getAuthenticatedUserId, isAdministrator, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';
import { pendingProposals } from '../../../lib/db';

export const GET: APIRoute = async ({ locals }) => {
  if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
  if (!isAdministrator(locals)) return forbiddenResponse();
  return jsonResponse(await pendingProposals(env));
};
