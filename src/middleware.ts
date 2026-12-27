import { env } from 'cloudflare:workers';
import { getAuth } from "./lib/auth";
import { jsonResponse } from "./lib/api-auth";
import { defineMiddleware } from "astro:middleware";

function hasSessionCookie(request: Request): boolean {
  const cookie = request.headers.get('cookie');
  return cookie != null && cookie.includes('better-auth.session_token=');
}

export const onRequest = defineMiddleware(async (context, next) => {
  const path = context.url.pathname;
  const isLoginPath = path === "/login";
  const isAuthApiRoute = path === "/api/auth" || path.startsWith("/api/auth/");
  const isApiRoute = path.startsWith("/api/");

  // better-auth checks and renews the session itself where its routes need one.
  // Doing it here first would use up the renewal, or add an old session's cookie
  // to the response that signs the Reader out or in.
  if (isAuthApiRoute) {
    return next();
  }

  // Cookieless requests must not touch D1. Local D1 serializes queries, and
  // getSession racing a page that also reads the database waits out SQLite's
  // 30s busy timeout (the unauthenticated GET /works acceptance flake).
  if (!hasSessionCookie(context.request) && !isLoginPath) {
    if (isApiRoute) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }
    return context.redirect("/login");
  }

  let checked;
  try {
    checked = await getAuth(env, context.request).api
      .getSession({
        headers: context.request.headers,
        returnHeaders: true,
      });
  } catch (error) {
    console.error('Session validation error:', error);
  }

  if (checked?.response) {
    context.locals.session = {
      Session: checked.response.session,
      User: checked.response.user
    };
    const response = await next();
    // Renewing extends the session in the database. Without the new cookie the
    // browser still drops the session 7 days after sign-in.
    for (const cookie of checked.headers.getSetCookie()) {
      response.headers.append('Set-Cookie', cookie);
    }
    return response;
  }

  if (isLoginPath) {
    return next();
  }

  if (isApiRoute) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  return context.redirect("/login");
});
