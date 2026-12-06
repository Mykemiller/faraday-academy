#!/usr/bin/env node
// FDY-591 (ADM-1.7i) — end-to-end smoke for the gate-before-render proxy, run against a real `next start`
// of a finished `npm run build`. A local mock answers estate_entitled (and the catalog edge function, with
// a 404, so the lobby renders from its committed snapshot), so nothing touches Supabase and no gate mode
// changes anywhere.
//
//   npm run build && npm run smoke:gate
//
// Mode "invite", no grant, FARADAY_GATE_ENFORCE=1: every gated route, fetched as a normal GET and as an RSC
// request (header RSC: 1), answers 200 with the gate and NONE of the lobby's own markup (its schema.org
// ItemList, rendered only by app/academy/page.tsx). A direct hit on the internal gate route with a spoofed
// view header is a 404; the gate's own API stays reachable. Mode "open": the lobby renders as before.
import http from "node:http";
import { spawn } from "node:child_process";

const MOCK_PORT = 54405;
const APP_PORT = 4105;
const BASE = `http://127.0.0.1:${APP_PORT}`;
let mode = "invite";
let rpcCalls = 0;

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "POST" && req.url?.startsWith("/rest/v1/rpc/estate_entitled")) {
      rpcCalls++;
      const answer = mode === "open"
        ? { allowed: true, reason: "open", mode: "open" }
        : { allowed: false, reason: "no_grant", mode: "invite" };
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(answer));
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startApp() {
  const env = {
    ...process.env,
    PORT: String(APP_PORT),
    SUPABASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    SUPABASE_SERVICE_ROLE_KEY: "smoke-test-not-a-key",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "smoke-test-not-a-key",
    FARADAY_GATE_ENFORCE: "1",
    // the catalog edge function → the mock's 404 → the committed snapshot (no outbound call)
    ACADEMY_PUBLIC_BASE: `http://127.0.0.1:${MOCK_PORT}/functions/v1/academy-public`,
    // the mock is local: keep any outbound proxy away from it
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  try {
    await fetch(`${BASE}/`);
    throw new Error(`port ${APP_PORT} is already in use; stop that server first`);
  } catch (e) {
    if (String(e?.message).includes("already in use")) throw e;
  }
  // Own process group, so stop() takes down next-server too (killing only the launcher leaves it running).
  const child = spawn("node_modules/.bin/next", ["start", "-p", String(APP_PORT)], { env, stdio: "ignore", detached: true });
  const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ } };
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${BASE}/robots.txt`); return { stop }; } catch { await sleep(500); }
  }
  stop();
  throw new Error("next start did not come up");
}

// HTML carries GatePage's rendered text; an RSC payload carries GatePage's props (its text lives in the
// client bundle), so the RSC mark is the gate's own "view" prop.
const GATE_MARK = /Request demo access|Join the waitlist|data-faraday-gate|"view":"(request|expired|waitlist|unavailable)"/;
const PAGE_MARK = /ItemList/; // the lobby's schema.org ItemList: only app/academy/page.tsx renders it
async function probe(path, headers = {}) {
  const r = await fetch(`${BASE}${path}`, { redirect: "manual", headers: { Accept: "text/html", ...headers } });
  const text = await r.text();
  return { status: r.status, gated: GATE_MARK.test(text), page: PAGE_MARK.test(text) };
}

let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
}

// Every gated route: the lobby is the only page under /academy (a deep path shows the gate is prefix-wide).
const GATED = ["/academy", "/academy/no-such-page"];
const AS = [["GET", {}], ["RSC", { RSC: "1" }]];

await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));
try {
  // A fresh server per mode: the gate caches each answer for 60 s, so "invite" must not carry over.
  for (const m of ["invite", "open"]) {
    mode = m;
    const app = await startApp();
    try {
      if (m === "invite") {
        for (const path of GATED) {
          for (const [label, headers] of AS) {
            const p = await probe(path, headers);
            expect(`invite ${label} ${path}: 200, gate, no lobby payload`, p.status === 200 && p.gated && !p.page, `HTTP ${p.status} gate=${p.gated} page=${p.page}`);
          }
        }
        const spoofed = await probe("/_faraday-gate", { "x-faraday-gate-view": "waitlist" });
        expect("invite: direct /_faraday-gate with a spoofed view header is a 404 with no gate", spoofed.status === 404 && !spoofed.gated, `HTTP ${spoofed.status}`);
        const api = await fetch(`${BASE}/api/faraday-gate/code`);
        expect("invite: /api/faraday-gate/code is not rewritten (405 from the gate handler)", api.status === 405, `HTTP ${api.status}`);
        const home = await probe("/");
        expect("invite: / still redirects to /academy", home.status >= 300 && home.status < 400, `HTTP ${home.status}`);
      } else {
        const before = rpcCalls;
        for (const [label, headers] of AS) {
          const p = await probe("/academy", headers);
          expect(`open ${label} /academy: 200, lobby, no gate`, p.status === 200 && p.page && !p.gated, `HTTP ${p.status} gate=${p.gated} page=${p.page}`);
        }
        const deep = await probe("/academy/no-such-page");
        expect("open: /academy/no-such-page is a plain 404, no gate", deep.status === 404 && !deep.gated, `HTTP ${deep.status}`);
        console.log(`info open mode: ${rpcCalls - before} estate_entitled call(s) for 3 requests (mode probe only, cached 60 s per server module)`);
      }
    } finally {
      app.stop();
      await sleep(1500);
    }
  }
} finally {
  mock.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
