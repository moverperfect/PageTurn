import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getCatalogBackfillReport, runCatalogBackfill } from '../../../../../lib/legacy-backfill';
import {
  forbiddenResponse,
  getAuthenticatedUserId,
  isAdministrator,
  jsonResponse,
  unauthorizedResponse,
} from '../../../../../lib/api-auth';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 25;

/**
 * Backfills the next batch of legacy rows. Batches stay small so each request
 * stays within D1's per-invocation query limit; run repeatedly to finish.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  if (!isAdministrator(locals)) {
    return forbiddenResponse();
  }
  // An empty body runs the default batch; anything else must be valid JSON.
  const text = await request.text();
  let body: unknown = null;
  try {
    body = text.trim() ? JSON.parse(text) : null;
  } catch {
    return jsonResponse({ error: 'Invalid backfill request' }, 400);
  }
  if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    return jsonResponse({ error: 'Invalid backfill request' }, 400);
  }
  const limit = (body as { limit?: unknown } | null)?.limit ?? DEFAULT_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return jsonResponse({ error: `Limit must be a whole number from 1 to ${MAX_LIMIT}` }, 400);
  }
  try {
    const outcomes = await runCatalogBackfill(limit, env);
    return jsonResponse({ outcomes, report: await getCatalogBackfillReport(env) });
  } catch (error) {
    console.error('Error running the catalog backfill:', error);
    return jsonResponse(
      {
        error:
          'The backfill batch stopped. Rows finished before the failure stay linked. Run again to resume.',
      },
      500
    );
  }
};
