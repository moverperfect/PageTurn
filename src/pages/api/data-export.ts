import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { forbiddenResponse, getAuthenticatedUserId, unauthorizedResponse } from '../../lib/api-auth';
import { getDataExport } from '../../lib/db';

export const GET: APIRoute = async ({ locals, url }) => {
  const reader = getAuthenticatedUserId(locals);
  if (!reader) return unauthorizedResponse();
  if (locals.session.Session.impersonatedBy) return forbiddenResponse();
  if (url.search) return forbiddenResponse();
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  try {
    const data = await getDataExport(reader, env);
    if (!data) return unauthorizedResponse();
    return Response.json(data, {
      headers: { ...headers, 'Content-Disposition': 'attachment; filename="pageturn-data.json"' },
    });
  } catch {
    return Response.json({ error: 'Could not prepare the complete Data Export. Please try again.' }, { status: 500, headers });
  }
};
