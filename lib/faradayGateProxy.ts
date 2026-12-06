// FDY-591 (ADM-1.7i) — the Academy gate decision, run in proxy.ts before any /academy route renders.
//
// Why: the FDY-418 gate lives in app/academy/layout.tsx. In the App Router the layout and the page render
// in parallel, so when the layout returns <GatePage/> the page's server component still runs and its RSC
// payload (the whole catalog) streams to the refused visitor. The proxy decides first: on refusal it
// REWRITES (status 200, same URL in the address bar) to the internal gate route GATE_ROUTE, handing it the
// view (and the gate-verified email, when known) in request headers it sets itself. The page never runs.
// The layout gate stays as defense in depth.
//
// Policy is exactly the layout's, because it is the same function (guardAcademy, lib/faradayGate.ts):
//   - mode "open" → pass, after the one mode probe the layout already makes (no identity lookup);
//   - Supabase env missing / probe error → pass unless FARADAY_GATE_ENFORCE === "1";
//   - a real denial (no_grant, expired, waitlist_mode, unknown_app) → the gate.
//
// Pure apart from the injected guard: no next/* imports, so tests can load it directly.

import type { GateView } from "./faraday-gate/core.ts";
import { guardAcademy, type GuardDeps } from "./faradayGate";

/** The internal route the proxy rewrites a refused visitor to (app/%5Ffaraday-gate/page.tsx). */
export const GATE_ROUTE = "/_faraday-gate";
/** Request headers the proxy sets on a rewrite. Any client-sent copy is stripped first. */
export const GATE_VIEW_HEADER = "x-faraday-gate-view";
export const GATE_EMAIL_HEADER = "x-faraday-gate-email";

const DENIAL_VIEWS = new Set<GateView>(["request", "expired", "waitlist", "unavailable"]);

/** A view the gate route may render, or null (missing, "pass", or anything unknown). */
export function denialView(raw: string | null | undefined): Exclude<GateView, "pass"> | null {
  return raw && DENIAL_VIEWS.has(raw as GateView) ? (raw as Exclude<GateView, "pass">) : null;
}

/** The email header value, encoded so any address is a valid header value. */
export function encodeGateEmail(email: string): string {
  return encodeURIComponent(email);
}

export function decodeGateEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw) || null;
  } catch {
    return null;
  }
}

/** The gated route prefix: /academy and everything under it. Nothing else in the app is gated. */
export function isGatedPath(pathname: string): boolean {
  return pathname === "/academy" || pathname.startsWith("/academy/");
}

export type GateDecision =
  | { action: "next"; headers: Headers }
  | { action: "rewrite"; pathname: string; headers: Headers };

/**
 * Decide one request. Always returns request headers with any client-sent gate headers removed, so the
 * gate route can trust them. Only paths under /academy are probed; the gate route itself (and anything
 * else the matcher hands us) passes through with the stripped headers, so a direct hit on GATE_ROUTE
 * carries no view and the route answers 404.
 */
export async function decideGate(
  input: { pathname: string; headers: Headers },
  deps: GuardDeps = {},
): Promise<GateDecision> {
  const headers = new Headers(input.headers);
  headers.delete(GATE_VIEW_HEADER);
  headers.delete(GATE_EMAIL_HEADER);

  if (!isGatedPath(input.pathname)) return { action: "next", headers };

  const gate = await guardAcademy({ cookieHeader: headers.get("cookie") }, deps);
  if (gate.pass) return { action: "next", headers };

  headers.set(GATE_VIEW_HEADER, gate.view);
  if (gate.email) headers.set(GATE_EMAIL_HEADER, encodeGateEmail(gate.email));
  return { action: "rewrite", pathname: GATE_ROUTE, headers };
}
