// FDY-591 (ADM-1.7i) — Next 16 proxy (Node runtime). Runs the Academy beta access gate before any /academy
// route renders; see lib/faradayGateProxy.ts for the decision and why it has to happen here.
// Scope: /academy (and below) plus the internal gate route, so a client cannot send its own gate headers
// to it. Everything else in the app (/, /api/*, /_next/*, static files) never reaches this function.
import { NextResponse, type NextRequest } from "next/server";
import { decideGate } from "@/lib/faradayGateProxy";

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const decision = await decideGate({ pathname: request.nextUrl.pathname, headers: request.headers });
  if (decision.action === "rewrite") {
    return NextResponse.rewrite(new URL(decision.pathname, request.url), {
      request: { headers: decision.headers },
    });
  }
  return NextResponse.next({ request: { headers: decision.headers } });
}

export const config = {
  matcher: ["/academy", "/academy/:path*", "/_faraday-gate", "/_faraday-gate/:path*"],
};
