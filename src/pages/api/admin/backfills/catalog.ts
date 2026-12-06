import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getCatalogBackfillReport } from '../../../../lib/legacy-backfill';
import {
  forbiddenResponse,
  getAuthenticatedUserId,
  isAdministrator,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../lib/api-auth';

/** The catalog backfill's report: a preview before any run, reconciliation after. */
export const GET: APIRoute = async ({ url, locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  if (!isAdministrator(locals)) {
    return forbiddenResponse();
  }
  const offset = Number(url.searchParams.get('attentionOffset') ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return jsonResponse({ error: 'attentionOffset must be a whole number of at least 0' }, 400);
  }
  return jsonResponse(await getCatalogBackfillReport(env, offset));
};
