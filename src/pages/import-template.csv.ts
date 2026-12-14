import type { APIRoute } from 'astro';
import { columns } from '../lib/import-preview';

export const GET: APIRoute = () => new Response(columns.join(',') + '\r\n', {
  headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="pageturn.csv"' },
});
