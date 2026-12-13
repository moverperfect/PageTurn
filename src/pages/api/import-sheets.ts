import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../lib/api-auth';

// Both spreadsheet paths wrote legacy rows. Keep this endpoint closed until Import Batches (#285–286).
export const POST: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals)
    ? jsonResponse({ error: 'Spreadsheet import is turned off until Import Batches arrive. Log activity on a Reading Attempt.' }, 410)
    : unauthorizedResponse();
