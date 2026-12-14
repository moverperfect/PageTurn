import type { APIRoute } from 'astro';
import { getAuthenticatedUserId, jsonResponse, unauthorizedResponse } from '../../../lib/api-auth';

export const GET: APIRoute = ({ locals }) =>
  getAuthenticatedUserId(locals)
    ? jsonResponse({ error: 'Use GET /api/reading-attempts and select Attempts with status currently_reading.' }, 410)
    : unauthorizedResponse();
