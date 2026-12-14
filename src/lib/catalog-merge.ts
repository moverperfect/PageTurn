import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { forbiddenResponse, getAuthenticatedUserId, isAdministrator, jsonResponse, unauthorizedResponse } from './api-auth';

export class CatalogMergeError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

interface MergeActions {
  preview(keep: string, retire: string, env: Env): Promise<unknown>;
  merge(keep: string, retire: string, token: string, env: Env): Promise<unknown>;
  history(env: Env): Promise<unknown>;
}

export function catalogMergeRoutes(kind: string, actions: MergeActions) {
  const GET: APIRoute = async ({ locals }) => {
    if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
    if (!isAdministrator(locals)) return forbiddenResponse();
    return jsonResponse(await actions.history(env));
  };

  const POST: APIRoute = async ({ locals, request }) => {
    if (!getAuthenticatedUserId(locals)) return unauthorizedResponse();
    if (!isAdministrator(locals)) return forbiddenResponse();
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ error: 'Send a Catalog Merge request.' }, 400);
    }
    const { action, canonicalId, duplicateId, token } = body as Record<string, unknown>;
    if (typeof canonicalId !== 'string' || !canonicalId || typeof duplicateId !== 'string' || !duplicateId) {
      return jsonResponse({ error: `Choose a canonical ${kind} and a duplicate ${kind}.` }, 400);
    }
    try {
      if (action === 'preview') return jsonResponse(await actions.preview(canonicalId, duplicateId, env));
      if (action === 'merge' && typeof token === 'string' && token) {
        return jsonResponse(await actions.merge(canonicalId, duplicateId, token, env));
      }
      return jsonResponse({ error: 'Preview the Catalog Merge or confirm it with the preview token.' }, 400);
    } catch (error) {
      if (error instanceof CatalogMergeError) return jsonResponse({ error: error.message }, error.status);
      throw error;
    }
  };
  return { GET, POST };
}
