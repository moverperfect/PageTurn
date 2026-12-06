import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  getCatalogBackfillReport,
  recheckCatalogBackfillReview,
} from '../../../../../lib/legacy-backfill';
import {
  forbiddenResponse,
  getAuthenticatedUserId,
  isAdministrator,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../../lib/api-auth';

/** Returns rows in review to the queue, after the catalog has been fixed. */
export const POST: APIRoute = async ({ locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  if (!isAdministrator(locals)) {
    return forbiddenResponse();
  }
  const requeued = await recheckCatalogBackfillReview(env);
  return jsonResponse({ requeued, report: await getCatalogBackfillReport(env) });
};
