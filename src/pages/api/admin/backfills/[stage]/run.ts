import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { backfillRun } from '../../../../../lib/admin-backfill';

/** Runs a backfill stage's next small batch; run repeatedly to finish. */
export const POST: APIRoute = ({ params, request, locals }) => backfillRun(params.stage, request, locals, env);
