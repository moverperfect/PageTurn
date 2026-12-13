import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { backfillReadingUndo } from '../../../../../lib/admin-backfill';

export const POST: APIRoute = ({ request, locals }) => backfillReadingUndo(request, locals, env);
