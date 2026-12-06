// @vitest-environment node
// FDY-591 (ADM-1.7i) — the gate decision that runs in proxy.ts before any /academy route renders.
// Open / pass / each denial view / enforce policy / scope / gate-route exclusion / spoofed headers, then
// the proxy function itself (rewrite vs next, headers forwarded) and its matcher.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { clearGateCache, type GateServerConfig } from "@/lib/faraday-gate/server/check.ts";
import type { Entitlement } from "@/lib/faraday-gate/core.ts";
import type { GuardResult } from "@/lib/faraday-gate/server/guard.ts";
import {
  decideGate, decodeGateEmail, denialView, encodeGateEmail, GATE_EMAIL_HEADER, GATE_ROUTE, GATE_VIEW_HEADER,
  isGatedPath,
} from "@/lib/faradayGateProxy";

const URL_ = "https://ycadmmngkdhvpcsrcuaq.supabase.co";
const ent = (e: Partial<Entitlement>): Entitlement => ({ allowed: false, reason: "error", mode: null, role: null, grant_kind: null, expires_at: null, ...e });
const result = (view: GuardResult["view"], e: Partial<Entitlement>, email: string | null = null): GuardResult => ({
  pass: view === "pass", entitlement: ent(e), view, email, identitySource: email ? "gate" : "none",
});
/** A guard stub that records calls and answers `r`. */
function stub(r: GuardResult) {
  const calls: unknown[] = [];
  const guard = (async (opts: unknown) => { calls.push(opts); return r; }) as never;
  return { guard, calls };
}
const req = (extra: Record<string, string> = {}) => new Headers({ accept: "text/html", ...extra });

beforeEach(() => clearGateCache());

describe("scope", () => {
  it("gates /academy and everything under it, nothing else", () => {
    for (const p of ["/academy", "/academy/", "/academy/x", "/academy/a/b"]) expect(isGatedPath(p)).toBe(true);
    for (const p of ["/", "/academyx", "/api/faraday-gate/code", "/api/revalidate", "/_next/static/a.js", "/favicon.ico", GATE_ROUTE, "/robots.txt", "/sitemap.xml"])
      expect(isGatedPath(p)).toBe(false);
  });

  it("an ungated path (carve-out, gate route) is never probed", async () => {
    for (const p of [GATE_ROUTE, "/api/faraday-gate/verify", "/", "/_next/static/chunk.js"]) {
      const s = stub(result("request", { reason: "no_grant", mode: "invite" }));
      const d = await decideGate({ pathname: p, headers: req() }, { guard: s.guard, enforce: true });
      expect(d.action).toBe("next");
      expect(s.calls).toHaveLength(0);
    }
  });
});

describe("decision", () => {
  it("mode open → next, no rewrite, no gate headers", async () => {
    const s = stub(result("pass", { allowed: true, reason: "open", mode: "open" }));
    const d = await decideGate({ pathname: "/academy", headers: req({ cookie: "fgate_at=t" }) }, { guard: s.guard, enforce: true });
    expect(d.action).toBe("next");
    expect(d.headers.get(GATE_VIEW_HEADER)).toBeNull();
    expect(s.calls).toEqual([{ app: "academy", appEmail: null, cookieHeader: "fgate_at=t" }]);
  });

  it("an entitled visitor → next", async () => {
    const s = stub(result("pass", { allowed: true, reason: "grant", mode: "invite" }, "a@b.co"));
    const d = await decideGate({ pathname: "/academy", headers: req() }, { guard: s.guard, enforce: true });
    expect(d.action).toBe("next");
    expect(d.headers.get(GATE_EMAIL_HEADER)).toBeNull();
  });

  it.each([
    ["request", { reason: "no_grant", mode: "invite" }],
    ["expired", { reason: "expired", mode: "invite" }],
    ["waitlist", { reason: "waitlist_mode", mode: "waitlist" }],
    ["unavailable", { reason: "unknown_app" }],
  ] as const)("denial view %s → rewrite to the gate route with the view header", async (view, e) => {
    const s = stub(result(view, e));
    const d = await decideGate({ pathname: "/academy", headers: req() }, { guard: s.guard, enforce: false });
    expect(d).toMatchObject({ action: "rewrite", pathname: GATE_ROUTE });
    expect(d.headers.get(GATE_VIEW_HEADER)).toBe(view);
    expect(d.headers.get(GATE_EMAIL_HEADER)).toBeNull();
  });

  it("a known email rides along encoded in its own header, never in the URL", async () => {
    const s = stub(result("expired", { reason: "expired", mode: "invite" }, "Zoë+x@b.co"));
    const d = await decideGate({ pathname: "/academy/x", headers: req() }, { guard: s.guard, enforce: true });
    expect(d.action).toBe("rewrite");
    if (d.action !== "rewrite") return;
    expect(d.pathname).toBe(GATE_ROUTE);
    expect(d.headers.get(GATE_EMAIL_HEADER)).toBe(encodeGateEmail("Zoë+x@b.co"));
    expect(decodeGateEmail(d.headers.get(GATE_EMAIL_HEADER))).toBe("Zoë+x@b.co");
  });

  it("probe error passes through with enforce off, rewrites to unavailable with enforce on", async () => {
    const err = () => stub(result("unavailable", { reason: "error" }));
    expect((await decideGate({ pathname: "/academy", headers: req() }, { guard: err().guard, enforce: false })).action).toBe("next");
    const d = await decideGate({ pathname: "/academy", headers: req() }, { guard: err().guard, enforce: true });
    expect(d.action).toBe("rewrite");
    expect(d.headers.get(GATE_VIEW_HEADER)).toBe("unavailable");
  });

  it("a guard that throws is a probe error (same policy)", async () => {
    const guard = (async () => { throw new Error("boom"); }) as never;
    expect((await decideGate({ pathname: "/academy", headers: req() }, { guard, enforce: false })).action).toBe("next");
    expect((await decideGate({ pathname: "/academy", headers: req() }, { guard, enforce: true })).action).toBe("rewrite");
  });

  it("Supabase env missing: no network call, passes with enforce off (gate stays inert)", async () => {
    const f = vi.fn();
    const cfg: GateServerConfig = { supabaseUrl: "", serviceKey: "", fetchImpl: f as unknown as typeof fetch };
    expect((await decideGate({ pathname: "/academy", headers: req() }, { cfg, enforce: false })).action).toBe("next");
    expect(f).not.toHaveBeenCalled();
  });

  it("end to end through the vendored guard: mode open is one mode probe and no identity call", async () => {
    const calls: unknown[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ allowed: true, reason: "open", mode: "open" }), { status: 200 });
    }) as unknown as typeof fetch;
    const cfg: GateServerConfig = { supabaseUrl: URL_, serviceKey: "svc", fetchImpl: f };
    const d = await decideGate({ pathname: "/academy", headers: req({ cookie: "fgate_at=tok" }) }, { cfg, enforce: true });
    expect(d.action).toBe("next");
    expect(calls).toEqual([{ p_email: null, p_app: "academy" }]);
  });

  it("end to end through the vendored guard: invite mode, no grant → rewrite to request", async () => {
    const f = (async () => new Response(JSON.stringify({ allowed: false, reason: "no_grant", mode: "invite" }), { status: 200 })) as unknown as typeof fetch;
    const cfg: GateServerConfig = { supabaseUrl: URL_, serviceKey: "svc", anonKey: "anon", fetchImpl: f };
    const d = await decideGate({ pathname: "/academy", headers: req() }, { cfg, enforce: true });
    expect(d).toMatchObject({ action: "rewrite", pathname: GATE_ROUTE });
    expect(d.headers.get(GATE_VIEW_HEADER)).toBe("request");
  });
});

describe("spoofed headers", () => {
  const spoof = { [GATE_VIEW_HEADER]: "waitlist", [GATE_EMAIL_HEADER]: "evil%40x.co" };

  it("are stripped when the visitor passes", async () => {
    const s = stub(result("pass", { allowed: true, reason: "open", mode: "open" }));
    const d = await decideGate({ pathname: "/academy", headers: req(spoof) }, { guard: s.guard });
    expect(d.headers.get(GATE_VIEW_HEADER)).toBeNull();
    expect(d.headers.get(GATE_EMAIL_HEADER)).toBeNull();
    expect(d.headers.get("accept")).toBe("text/html");
  });

  it("are replaced by the real decision on a denial", async () => {
    const s = stub(result("request", { reason: "no_grant", mode: "invite" }));
    const d = await decideGate({ pathname: "/academy", headers: req(spoof) }, { guard: s.guard });
    expect(d.headers.get(GATE_VIEW_HEADER)).toBe("request");
    expect(d.headers.get(GATE_EMAIL_HEADER)).toBeNull();
  });

  it("are stripped on a direct hit of the gate route, which then has no view (404)", async () => {
    const d = await decideGate({ pathname: GATE_ROUTE, headers: req(spoof) }, {});
    expect(d.action).toBe("next");
    expect(d.headers.get(GATE_VIEW_HEADER)).toBeNull();
    expect(denialView(d.headers.get(GATE_VIEW_HEADER))).toBeNull();
  });

  it("the input headers object is never mutated", async () => {
    const h = req(spoof);
    await decideGate({ pathname: "/academy", headers: h }, { guard: stub(result("pass", { allowed: true, reason: "open" })).guard });
    expect(h.get(GATE_VIEW_HEADER)).toBe("waitlist");
  });
});

describe("gate route helpers", () => {
  it("denialView accepts only the four denial views", () => {
    for (const v of ["request", "expired", "waitlist", "unavailable"]) expect(denialView(v)).toBe(v);
    for (const v of [null, undefined, "", "pass", "REQUEST", "admin"]) expect(denialView(v)).toBeNull();
  });

  it("decodeGateEmail tolerates junk", () => {
    expect(decodeGateEmail(null)).toBeNull();
    expect(decodeGateEmail("%E0%A4%A")).toBeNull();
    expect(decodeGateEmail("a%40b.co")).toBe("a@b.co");
  });
});

describe("proxy.ts", () => {
  const RPC_DENY = { allowed: false, reason: "no_grant", mode: "invite" };

  async function loadProxy(answer: unknown, env: Record<string, string>) {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 })));
    const mod = await import("@/proxy");
    (await import("@/lib/faraday-gate/server/check.ts")).clearGateCache();
    return mod;
  }
  const ENV = { SUPABASE_URL: URL_, SUPABASE_SERVICE_ROLE_KEY: "svc", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", FARADAY_GATE_ENFORCE: "1" };

  it("matcher is scoped to /academy and the gate route", async () => {
    const { config } = await import("@/proxy");
    expect(config.matcher).toEqual(["/academy", "/academy/:path*", "/_faraday-gate", "/_faraday-gate/:path*"]);
  });

  it("rewrites a refused /academy request to the gate route, view in a request header", async () => {
    const { proxy } = await loadProxy(RPC_DENY, ENV);
    const r = await proxy(new NextRequest("https://academy.test/academy?x=1", { headers: { [GATE_VIEW_HEADER]: "waitlist", RSC: "1" } }));
    expect(r.status).toBe(200);
    expect(r.headers.get("x-middleware-rewrite")).toBe("https://academy.test/_faraday-gate");
    expect(r.headers.get(`x-middleware-request-${GATE_VIEW_HEADER}`)).toBe("request");
    expect(r.headers.get(`x-middleware-request-rsc`)).toBe("1");
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("passes an open-mode request through untouched, with a spoofed view header removed", async () => {
    const { proxy } = await loadProxy({ allowed: true, reason: "open", mode: "open" }, ENV);
    const r = await proxy(new NextRequest("https://academy.test/academy", { headers: { [GATE_VIEW_HEADER]: "waitlist" } }));
    expect(r.headers.get("x-middleware-rewrite")).toBeNull();
    expect(r.headers.get("x-middleware-next")).toBe("1");
    expect(r.headers.get(`x-middleware-request-${GATE_VIEW_HEADER}`)).toBeNull();
    expect(r.headers.get("x-middleware-override-headers") ?? "").not.toContain(GATE_VIEW_HEADER);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
});
