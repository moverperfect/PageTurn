import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { forbiddenResponse, getAuthenticatedUserId, isAdministrator, jsonResponse, unauthorizedResponse } from '../../../../lib/api-auth';
import { CatalogConflictError, CatalogNotFoundError, CatalogValidationError } from '../../../../lib/catalog';
import { reviewProposal } from '../../../../lib/catalog-governance';

export const POST: APIRoute = async ({ locals, params, request }) => {
  if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
  if (!isAdministrator(locals)) return forbiddenResponse();
  try {
    return jsonResponse(await reviewProposal(params.id!, await request.json().catch(() => null), env));
  } catch (error) {
    if (error instanceof CatalogValidationError) return jsonResponse({ error: error.message }, 400);
    if (error instanceof CatalogNotFoundError) return jsonResponse({ error: error.message }, 404);
    if (error instanceof CatalogConflictError) return jsonResponse({ error: error.message }, 409);
    throw error;
  }
};
