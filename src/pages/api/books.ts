import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { getAllBooksForUser } from '../../lib/db';
import { getAuthenticatedUserId, legacyLibraryRetiredResponse, unauthorizedResponse } from '../../lib/api-auth';

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.session?.User?.id) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }
  const allBooks = await getAllBooksForUser(locals.session.User.id, env);

  return new Response(
    JSON.stringify(allBooks),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json'
      }
    }
  );
};

/** Retired: the Library is written through Library Entries now (#269). */
export const POST: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals) ? legacyLibraryRetiredResponse() : unauthorizedResponse();
