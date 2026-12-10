import "@std/dotenv/load";
import { handleStaticRequest, withSecurityHeaders } from "./server/static.ts";
import { handleConnection } from "./server/signaling-server.ts";
import { WIRE_VERSION } from "./shared/wire.ts";
import { getIceServers } from "./server/ice-config.ts";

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
    const config = await getIceServers();
    return new Response(JSON.stringify(config), {
      headers: { "content-type": "application/json" },
    });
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
