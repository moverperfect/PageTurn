import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getCostTotals } from '../../../lib/library';
import {
  getAuthenticatedUserId,
  jsonResponse,
  unauthorizedResponse,
} from '../../../lib/api-auth';

/** The Reader's Acquisition Cost totals, one per original currency. */
export const GET: APIRoute = async ({ locals }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) {
    return unauthorizedResponse();
  }
  return jsonResponse(await getCostTotals(readerId, env));
};
