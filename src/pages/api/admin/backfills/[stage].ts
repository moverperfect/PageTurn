import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { backfillReport } from '../../../../lib/admin-backfill';

/** A backfill stage's report: a preview before any run, reconciliation after. */
export const GET: APIRoute = ({ params, url, locals }) => backfillReport(params.stage, url, locals, env);
