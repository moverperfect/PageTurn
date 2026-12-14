import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';
import { CatalogNotFoundError, CatalogValidationError } from '../../../lib/catalog';
import { submitGender } from '../../../lib/catalog-governance';
import { getContributorById } from '../../../lib/db';
import type { Contributor } from '../../../lib/schema';

function detail(contributor: Contributor | undefined) {
  if (!contributor) return jsonResponse({ error: 'Contributor not found' }, 404);
  const { id, name, gender, genderProvenance } = contributor;
  return jsonResponse({ id, name, gender, genderProvenance });
}

export const GET: APIRoute = async ({ locals, params, redirect, url }) => {
  if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
  const contributor = await getContributorById(params.id!, env);
  if (contributor && contributor.id !== params.id) return redirect(`/api/contributors/${contributor.id}${url.search}`, 308);
  return detail(contributor);
};

export const PATCH: APIRoute = async ({ locals, params, request }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  try {
    const proposal = await submitGender(locals, params.id!, await request.json().catch(() => null), env);
    if (proposal) return jsonResponse(proposal, 202);
    return detail(await getContributorById(params.id!, env));
  } catch (error) {
    if (error instanceof CatalogNotFoundError) return detail(undefined);
    if (error instanceof CatalogValidationError) return jsonResponse({ error: error.message }, 400);
    throw error;
  }
};
