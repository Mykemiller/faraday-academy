import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import GatePage from "@/lib/faraday-gate/ui/GatePage.tsx";
import {
  ACADEMY_APP,
  ACADEMY_APP_NAME,
  ACADEMY_GATE_COPY,
  ACADEMY_GATE_PRIVACY_URL,
  ACADEMY_GATE_TERMS_URL,
} from "@/lib/faradayGate";
import { decodeGateEmail, denialView, GATE_EMAIL_HEADER, GATE_VIEW_HEADER } from "@/lib/faradayGateProxy";

// FDY-591 (ADM-1.7i): the internal gate route, served at /_faraday-gate (the %5F folder name makes the
// leading underscore a real URL segment). proxy.ts rewrites a refused /academy request here, so the
// visitor keeps the /academy URL, gets HTTP 200 and only this page: the lobby's server component never
// runs. The view and email come from request headers the proxy set after stripping any client copy;
// with no valid view (a direct visit) the route is a 404. Same GatePage props as app/academy/layout.tsx.
// It sits outside app/academy/, so the Academy layout (and its masthead frame) never wraps it.

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: ACADEMY_APP_NAME,
  robots: { index: false, follow: false },
};

export default async function FaradayGateRoute() {
  const h = await headers();
  const view = denialView(h.get(GATE_VIEW_HEADER));
  if (!view) notFound();
  return (
    <GatePage
      app={ACADEMY_APP}
      appName={ACADEMY_APP_NAME}
      copy={ACADEMY_GATE_COPY}
      view={view}
      email={decodeGateEmail(h.get(GATE_EMAIL_HEADER))}
      termsUrl={ACADEMY_GATE_TERMS_URL}
      privacyUrl={ACADEMY_GATE_PRIVACY_URL}
    />
  );
}
