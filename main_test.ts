import { assert, assertEquals } from "@std/assert";
import { handler } from "./main.ts";
import { SECURITY_HEADERS } from "./server/static.ts";
import { WIRE_VERSION } from "./shared/wire.ts";

/** Open /ws with `query`, send a ping, and record what comes back. */
function probeWs(
  base: string,
  query: string,
): Promise<{ messages: unknown[]; closeCode: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws${query}`);
    const messages: unknown[] = [];
    ws.onopen = () => ws.send(JSON.stringify({ type: "ping" }));
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      messages.push(msg);
      if (msg.type === "pong") ws.close(1000);
    };
    ws.onclose = (e) => resolve({ messages, closeCode: e.code });
  });
}

function assertSecurityHeaders(res: Response) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assertEquals(res.headers.get(name), value, `missing/wrong header ${name}`);
  }
}

Deno.test("HTTP routes and security headers", async (t) => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, handler);
  const base = `http://127.0.0.1:${server.addr.port}`;

  await t.step("GET / serves the shell with headers", async () => {
    const res = await fetch(`${base}/`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "text/html; charset=utf-8");
    assertSecurityHeaders(res);
    const body = await res.text();
    assert(body.includes(`<div id="app">`));
    assert(body.includes(`<link rel="stylesheet" href="/styles.css">`));
    assert(body.includes(`<script type="module" src="/app.js">`));
    assert(!body.includes("<style"), "CSP forbids inline styles");
  });

  await t.step("GET /r/:pathToken serves the same shell", async () => {
    const res = await fetch(`${base}/r/${"A".repeat(22)}`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "text/html; charset=utf-8");
    assertSecurityHeaders(res);
    assert((await res.text()).includes(`<div id="app">`));
  });

  await t.step("malformed path token is a 404, with headers", async () => {
    for (const path of ["/r/too-short", `/r/${"A".repeat(23)}`, "/r/"]) {
      const res = await fetch(`${base}${path}`);
      assertEquals(res.status, 404, path);
      assertSecurityHeaders(res);
      await res.body?.cancel();
    }
  });

  await t.step("/ws with the current ?wire= is served normally", async () => {
    const { messages } = await probeWs(base, `?wire=${WIRE_VERSION}`);
    assertEquals(messages, [{ type: "pong" }]);
  });

  await t.step("/ws with a different ?wire= gets client-outdated", async () => {
    const { messages, closeCode } = await probeWs(base, "?wire=0");
    assertEquals(messages, [{ type: "error", code: "client-outdated" }]);
    assertEquals(closeCode, 1008);
  });

  await t.step(
    "/ws with no ?wire= (pre-check tab) is still served",
    async () => {
      const { messages } = await probeWs(base, "");
      assertEquals(messages, [{ type: "pong" }]);
    },
  );

  await t.step("PWA manifest and icons are served", async () => {
    const res = await fetch(`${base}/manifest.webmanifest`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "application/manifest+json");
    assertSecurityHeaders(res);
    const manifest = await res.json();
    assertEquals(manifest.start_url, "/");
    assertEquals(manifest.display, "standalone");
    const srcs = manifest.icons.map((i: { src: string }) => i.src);
    for (const src of [...srcs, "/icons/apple-touch-icon.png"]) {
      const icon = await fetch(`${base}${src}`);
      assertEquals(icon.status, 200, src);
      assertEquals(icon.headers.get("content-type"), "image/png", src);
      await icon.body?.cancel();
    }
    const missing = await fetch(`${base}/icons/nope.png`);
    assertEquals(missing.status, 404);
    await missing.body?.cancel();
  });

  await t.step("GET /styles.css serves CSS with headers", async () => {
    const res = await fetch(`${base}/styles.css`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "text/css; charset=utf-8");
    assertSecurityHeaders(res);
    await res.body?.cancel();
  });

  await t.step(
    "GET /api/ice-servers still works and carries headers",
    async () => {
      const res = await fetch(`${base}/api/ice-servers`);
      assertEquals(res.status, 200);
      assertSecurityHeaders(res);
      const body = await res.json();
      assert(Array.isArray(body.iceServers));
    },
  );

  await t.step("unknown path is a 404 with headers", async () => {
    const res = await fetch(`${base}/definitely-not-a-route`);
    assertEquals(res.status, 404);
    assertSecurityHeaders(res);
    await res.body?.cancel();
  });

  await server.shutdown();
});

Deno.test("/api/ice-servers answers 502 (not a hang or 500) when TURN minting fails", async () => {
  const realFetch = globalThis.fetch;
  Deno.env.set("CLOUDFLARE_TURN_KEY_ID", "k");
  Deno.env.set("CLOUDFLARE_TURN_TOKEN", "t");
  globalThis.fetch = () => Promise.reject(new Error("network down"));
  try {
    const res = await handler(new Request("http://x/api/ice-servers"));
    assertEquals(res.status, 502);
    await res.body?.cancel();
  } finally {
    globalThis.fetch = realFetch;
    Deno.env.delete("CLOUDFLARE_TURN_KEY_ID");
    Deno.env.delete("CLOUDFLARE_TURN_TOKEN");
  }
});
