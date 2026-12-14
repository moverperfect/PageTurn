import type { APIContext } from 'astro';
import { env } from 'cloudflare:workers';
import { forbiddenResponse, getAuthenticatedUserId, isAdministrator, jsonResponse, unauthorizedResponse } from './api-auth';
import { eraseReader } from './db';

export async function eraseAccount({ locals, request, url }: APIContext, adminTarget?: string) {
  const actor = getAuthenticatedUserId(locals);
  if (!actor) return unauthorizedResponse();
  if (locals.session.Session.impersonatedBy || request.headers.get('Origin') !== url.origin || url.search ||
      (adminTarget !== undefined && (!isAdministrator(locals) || adminTarget === actor))) return forbiddenResponse();

  const displayed = request.headers.get('If-Match');
  if (displayed !== null && displayed !== JSON.stringify(adminTarget ?? actor)) {
    return jsonResponse({ error: 'The signed-in account changed. Reload before deleting.' }, 412);
  }
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || !('confirmation' in body) || body.confirmation !== 'DELETE' || Object.keys(body).length !== 1) {
    return jsonResponse({ error: 'Type DELETE to confirm permanent account deletion.' }, 400);
  }
  try {
    const erased = await eraseReader(adminTarget ?? actor, actor, locals.session.Session.id, env);
    return erased ? new Response(null, { status: 204 }) : jsonResponse({ error: 'Account unavailable.' }, 404);
  } catch {
    return jsonResponse({ error: 'Could not complete account deletion.' }, 500);
  }
}
