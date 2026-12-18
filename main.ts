import "@std/dotenv/load";
import { handleStaticRequest, withSecurityHeaders } from "./server/static.ts";
import { handleConnection } from "./server/signaling-server.ts";
import { WIRE_VERSION } from "./shared/wire.ts";
import { getIceServers } from "./server/ice-config.ts";
import { logEvent } from "./server/log.ts";

export async function handler(
  req: Request,
  info?: Deno.ServeHandlerInfo,
): Promise<Response> {
  return withSecurityHeaders(await route(req, info));
}

async function route(
  req: Request,
  info?: Deno.ServeHandlerInfo,
): Promise<Response> {
  const url = new URL(req.url);

  if (url.pathname === "/ws") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 400 });
    }
    // Read remoteAddr before upgrading: since Deno 2.9 the getter throws
    // "Request closed" once upgradeWebSocket() has taken the request.
    let hostname = "unknown";
    try {
      hostname = (info?.remoteAddr as Deno.NetAddr | undefined)?.hostname ??
        "unknown";
    } catch {
      // Connection may already be closed (client disconnected mid-handshake).
    }
    const { socket, response } = Deno.upgradeWebSocket(req);
    // No ?wire= is a tab loaded before this check shipped: let it through
    // (the peer-to-peer wire check still catches a real mismatch) rather
    // than cutting off every compatible session on deploy.
    const wire = url.searchParams.get("wire");
    const outdated = wire !== null && wire !== String(WIRE_VERSION);
    handleConnection(socket, hostname, outdated);
    return response;
  }

  if (url.pathname === "/api/ice-servers") {
    const t0 = performance.now();
    try {
      const config = await getIceServers();
      logEvent("ice.servers", {
        "ice.ok": true,
        "ice.latency_ms": Math.round(performance.now() - t0),
        "ice.has_turn": config.iceServers.some((s) =>
          [s.urls].flat().some((u) => u.startsWith("turn"))
        ),
      });
      return new Response(JSON.stringify(config), {
        headers: { "content-type": "application/json" },
      });
    } catch (err) {
      // Without this the client's connect() rejects and the page hangs.
      logEvent("ice.servers", {
        "ice.ok": false,
        "ice.latency_ms": Math.round(performance.now() - t0),
        "error.message": String(err instanceof Error ? err.message : err)
          .slice(0, 200),
      }, "ERROR");
      return new Response("ICE configuration unavailable", { status: 502 });
    }
  }

  const staticResponse = await handleStaticRequest(req);
  if (staticResponse) return staticResponse;

  return new Response("Not found", { status: 404 });
}

if (import.meta.main) {
  const port = Number(Deno.env.get("PORT") ?? "8000");
  Deno.serve({ port }, handler);
  console.log(`Server running on http://localhost:${port}`);
}
