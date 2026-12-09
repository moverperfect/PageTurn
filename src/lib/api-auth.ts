export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json'
    }
  });
}

export function getAuthenticatedUserId(locals: App.Locals): string | null {
  return locals.session?.User?.id ?? null;
}

export function unauthorizedResponse(): Response {
  return jsonResponse({ error: 'Unauthorized' }, 401);
}

export function forbiddenResponse(): Response {
  return jsonResponse({ error: 'Forbidden' }, 403);
}

export function isAdministrator(locals: App.Locals): boolean {
  return locals.session?.User?.role === 'admin';
}

/**
 * The legacy combined Library is read-only since the cutover (#269): its
 * writes answer 410 and name the normalized resources that replace them.
 */
export function legacyLibraryRetiredResponse(): Response {
  return jsonResponse(
    {
      error:
        'The legacy Library is read-only. Add Editions with POST /api/library-entries and delete them with DELETE /api/library-entries/{id}; record copies with POST /api/library-entries/{id}/holding-periods, end them with PATCH /api/holding-periods/{id} and correct them with PUT /api/holding-periods/{id}.',
    },
    410
  );
}
