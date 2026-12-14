import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { forbiddenResponse, getAuthenticatedUserId, isAdministrator, jsonResponse, unauthorizedResponse } from './api-auth';

export class CatalogMergeError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

export async function mergeToken(facts: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(facts));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

interface MergeActions<T = unknown> {
  preview(keep: string, retire: string, env: Env): Promise<T>;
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

export async function mergeForm<T>(request: Request, actions: Pick<MergeActions<T>, 'preview' | 'merge'>) {
  const result = { canonicalId: '', duplicateId: '', preview: undefined as T | undefined, error: '', merged: false };
  if (request.method !== 'POST') return result;
  const data = await request.formData();
  result.canonicalId = String(data.get('canonicalId') ?? '');
  result.duplicateId = String(data.get('duplicateId') ?? '');
  const action = data.get('action');
  const token = data.get('token');
  try {
    if (action === 'merge' && typeof token === 'string' && token) {
      await actions.merge(result.canonicalId, result.duplicateId, token, env);
      result.merged = true;
    } else if (action === 'preview') {
      result.preview = await actions.preview(result.canonicalId, result.duplicateId, env);
    } else result.error = 'Preview the Catalog Merge again before confirming.';
  } catch (cause) {
    if (!(cause instanceof CatalogMergeError)) throw cause;
    result.error = cause.message;
  }
  return result;
}
