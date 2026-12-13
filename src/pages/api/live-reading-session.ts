import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../lib/api-auth';
import { getLiveCapture, getLiveReadingChoices } from '../../lib/db';
import { LiveReadingError, updateLiveReading } from '../../lib/live-reading';

const handle: APIRoute = async ({ locals, request, url }) => {
  const readerId = getAuthenticatedUserId(locals);
  if (!readerId) return unauthorizedResponse();
  try {
    if (request.method === 'GET' && url.searchParams.has('choices')) {
      const response = jsonResponse(await getLiveReadingChoices(readerId, env));
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    }
    const capture = request.method === 'POST'
      ? await updateLiveReading(readerId, await request.json().catch(() => null), env)
      : await getLiveCapture(readerId, env);
    const response = jsonResponse(capture, request.method === 'POST' && capture?.version === 1 ? 201 : 200);
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Server-Time', String(Date.now()));
    return response;
  } catch (error) {
    if (error instanceof LiveReadingError) return jsonResponse({ error: error.message }, error.status);
    console.error('Live Reading Session request failed:', error);
    return jsonResponse({ error: 'Check your Live Reading Session before trying again.' }, 500);
  }
};

export const GET = handle;
export const POST = handle;
