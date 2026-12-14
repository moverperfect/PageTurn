import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { forbiddenResponse, getAuthenticatedUserId, isAdministrator, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';
import { mergeWorks, previewWorkMerge, workMergeHistory, WorkMergeError } from '../../../lib/work-merge';

export const GET: APIRoute = async ({ locals }) => {
  if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
  if (!isAdministrator(locals)) return forbiddenResponse();
  return jsonResponse(await workMergeHistory(env));
};

export const POST: APIRoute = async ({ locals, request }) => {
  if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
  if (!isAdministrator(locals)) return forbiddenResponse();
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Send a Catalog Merge request.' }, 400);
  }
  const { action, canonicalId, duplicateId, token } = body as Record<string, unknown>;
  if (typeof canonicalId !== 'string' || !canonicalId || typeof duplicateId !== 'string' || !duplicateId) {
    return jsonResponse({ error: 'Choose a canonical Work and a duplicate Work.' }, 400);
  }
  try {
    if (action === 'preview') return jsonResponse(await previewWorkMerge(canonicalId, duplicateId, env));
    if (action === 'merge' && typeof token === 'string' && token) {
      return jsonResponse(await mergeWorks(canonicalId, duplicateId, token, env));
    }
    return jsonResponse({ error: 'Preview the Catalog Merge or confirm it with the preview token.' }, 400);
  } catch (error) {
    if (error instanceof WorkMergeError) return jsonResponse({ error: error.message }, error.status);
    throw error;
  }
};
