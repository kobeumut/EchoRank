import { NextResponse, type NextRequest } from "next/server";
import { isApiRequestAuthorized } from "@/lib/api-tokens";
import { apiToken, hasValidSession } from "@/lib/auth";

const PUBLIC_API = new Set(["/api/health", "/api/auth"]);

/**
 * Optional guard (enabled when API_TOKEN is set):
 * - /api/*: API_TOKEN bearer, dashboard session cookie, or a personal token from Settings (src/lib/api-tokens.ts).
 *   /api/health and /api/auth stay public; /api/daemon/* authenticates device tokens in its routes, and
 *   /api/cli/* is the public download of the `echorank` program (open-source code, no secrets).
 * - dashboard pages: redirect to /login without a valid session.
 */
let warnedOpen = false;

export async function proxy(request: NextRequest) {
  const token = apiToken();
  if (!token && process.env.NODE_ENV === "production" && !warnedOpen) {
    warnedOpen = true;
    console.warn("[security] API_TOKEN is not set: every API route and dashboard page is publicly accessible. Set API_TOKEN before exposing this server.");
  }
  const { pathname, search } = request.nextUrl;
  // Nextcloud webhook callbacks authenticate with their own shared-secret header (see the route).
  const publicWebhook = pathname.startsWith("/api/integrations/nextcloud/webhook/");
  // The agent daemon sends its own device token (`erd_…`), which the /api/daemon routes check themselves.
  const daemon = pathname.startsWith("/api/daemon/");
  // A new device fetches the installer and the CLI bundle before it has any credential.
  const cli = pathname.startsWith("/api/cli/");
  if (!token || publicWebhook || daemon || cli || PUBLIC_API.has(pathname) || pathname === "/login") return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    if (await isApiRequestAuthorized(request, token, pathname)) return NextResponse.next();
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (await hasValidSession(request, token)) return NextResponse.next();
  const login = new URL("/login", request.url);
  login.searchParams.set("next", `${pathname}${search}`);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/api/:path*", "/((?!_next/|favicon\\.ico|.*\\.(?:svg|png|ico|txt|webmanifest)$).*)"],
};
