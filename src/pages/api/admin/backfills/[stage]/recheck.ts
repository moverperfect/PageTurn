import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { backfillRecheck } from '../../../../../lib/admin-backfill';

/** Returns a backfill stage's rows in review to the queue, after their causes are fixed. */
export const POST: APIRoute = ({ params, locals }) => backfillRecheck(params.stage, locals, env);
