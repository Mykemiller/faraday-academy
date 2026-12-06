// FDY-591 (ADM-1.7i) — the internal gate route (app/%5Ffaraday-gate/page.tsx) that proxy.ts rewrites a
// refused /academy request to. With a valid view header it renders GatePage alone (no Academy frame, no
// lobby); with none (a direct visit, the proxy strips any client copy) it is a 404.
import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { GATE_EMAIL_HEADER, GATE_VIEW_HEADER } from "@/lib/faradayGateProxy";

const h = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => h.headers }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const { default: FaradayGateRoute, dynamic, metadata } = await import("@/app/%5Ffaraday-gate/page");

describe("gate route", () => {
  it("is per-request and not indexed", () => {
    expect(dynamic).toBe("force-dynamic");
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  it.each(["request", "expired", "waitlist", "unavailable"])("renders GatePage for view %s", async (view) => {
    h.headers = new Headers({ [GATE_VIEW_HEADER]: view });
    const html = renderToStaticMarkup(await FaradayGateRoute());
    expect(html).toContain(`<span class="fm-app">Faraday Academy</span>`);
    if (view === "unavailable") expect(html).toContain("unavailable right now");
    if (view === "request") expect(html).toContain("Request demo access");
    expect(html).not.toContain(`class="fm-appbar"`); // the Academy frame's AppBar: layout never wraps the gate route
  });

  it("shows the gate-verified email from its header", async () => {
    h.headers = new Headers({ [GATE_VIEW_HEADER]: "expired", [GATE_EMAIL_HEADER]: encodeURIComponent("zoë@example.com") });
    const html = renderToStaticMarkup(await FaradayGateRoute());
    expect(html).toContain("zoë@example.com");
  });

  it.each([null, "", "pass", "admin"])("is a 404 with view header %s", async (view) => {
    h.headers = new Headers(view === null ? {} : { [GATE_VIEW_HEADER]: view });
    await expect(FaradayGateRoute()).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
