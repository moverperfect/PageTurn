import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../lib/api-auth';

// Both spreadsheet paths wrote legacy rows. Use the private Import Batch preview instead.
export const POST: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals)
    ? jsonResponse({ error: 'Use Import Batches at /import to preview a private CSV file.' }, 410)
    : unauthorizedResponse();
