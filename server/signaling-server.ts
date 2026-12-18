import {
  type ClientMessage,
  IDLE_TIMEOUT_MS,
  MAX_ENVELOPE_BYTES,
  type ServerMessage,
} from "../shared/protocol.ts";
import { type PeerLink, RoomRegistry } from "./rooms.ts";
import { SlidingWindowLimiter } from "./rate-limit.ts";
import { type LogAttrs, logEvent, type Severity } from "./log.ts";

/**
 * The only permitted log form of a path token: sha256 hex, first 8 chars
 * (spec §8.2 — never log the raw token).
 */
export async function hashRoomId(roomId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(roomId),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 8);
}

export interface SignalingLimiters {
  wsConn: SlidingWindowLimiter; // per IP
  create: SlidingWindowLimiter; // per IP
  join: SlidingWindowLimiter; // per IP
  message: SlidingWindowLimiter; // per socket
}

/** Spec §8.2 starting values. */
export function createDefaultLimiters(): SignalingLimiters {
  return {
    wsConn: new SlidingWindowLimiter(10, 60_000),
    create: new SlidingWindowLimiter(10, 60_000),
    join: new SlidingWindowLimiter(30, 60_000),
    // A phone with TURN gathers dozens of ICE candidates in under a second
    // (prod logs: 20 signals in 1.3 s tripped the old 20/s cap and ended the
    // chat). Messages are size-capped, so this still bounds a flood.
    message: new SlidingWindowLimiter(200, 1_000),
  };
}

export interface HandlerOptions {
  idleTimeoutMs?: number;
}

/**
 * `outdated`: the client's `?wire=` differs from this server's WIRE_VERSION.
 * It is told `client-outdated` and closed before it can create or join.
 */
export type ConnectionHandler = (
  socket: WebSocket,
  remoteIp: string,
  outdated?: boolean,
) => void;

export function createSignalingHandler(
  registry: RoomRegistry = new RoomRegistry(),
  limiters: SignalingLimiters = createDefaultLimiters(),
  options: HandlerOptions = {},
): ConnectionHandler {
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const encoder = new TextEncoder();

  return (socket, remoteIp, outdated = false) => {
    // Rate-limiter key for this socket; never used in the protocol.
    const socketId = crypto.randomUUID();
    let roomId: string | undefined;
    let peerId: string | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const openedAt = Date.now();
    let signalsIn = 0;
    let signalsRouted = 0;

    /** Structured event; the room id is hashed, never logged raw. */
    const ev = (name: string, attrs: LogAttrs = {}, sev: Severity = "INFO") => {
      const rid = roomId;
      if (rid === undefined) return logEvent(name, attrs, sev);
      void hashRoomId(rid).then((h) =>
        logEvent(name, { "room.id_hash": h, ...attrs }, sev)
      );
    };
    const evFor = (
      rid: string,
      name: string,
      attrs: LogAttrs,
      sev: Severity = "INFO",
    ) =>
      void hashRoomId(rid).then((h) =>
        logEvent(name, { "room.id_hash": h, ...attrs }, sev)
      );

    const send = (msg: ServerMessage) => {
      if (
        msg.type === "room-closed" || msg.type === "peer-left" ||
        msg.type === "peer-joined"
      ) {
        ev("room.notify", {
          "msg.type": msg.type,
          "room.closed_reason": msg.type === "room-closed"
            ? msg.reason
            : undefined,
        });
      }
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(msg));
      }
    };

    const link: PeerLink = {
      send,
      close: () => socket.close(1000),
    };

    const resetIdle = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => socket.close(1001, "idle"), idleTimeoutMs);
    };

    socket.onopen = () => {
      if (!limiters.wsConn.check(remoteIp)) {
        ev("ws.rejected", { "ws.reason": "rate-limited" }, "WARN");
        socket.close(1013, "rate-limited");
        return;
      }
      if (outdated) {
        ev("ws.rejected", { "ws.reason": "client-outdated" }, "WARN");
        send({ type: "error", code: "client-outdated" });
        socket.close(1008, "client-outdated");
        return;
      }
      ev("ws.open");
      resetIdle();
    };

    socket.onmessage = (event) => {
      resetIdle();
      if (
        typeof event.data !== "string" ||
        encoder.encode(event.data).length > MAX_ENVELOPE_BYTES
      ) {
        ev("ws.rejected", { "ws.reason": "message-too-large" }, "WARN");
        socket.close(1009, "message too large");
        return;
      }
      if (!limiters.message.check(socketId)) {
        ev(
          "error.sent",
          { "error.code": "rate-limited", "msg.type": "any" },
          "WARN",
        );
        send({ type: "error", code: "rate-limited" });
        return;
      }

      let msg: ClientMessage;
      try {
        msg = JSON.parse(event.data) as ClientMessage;
      } catch {
        ev("ws.rejected", { "ws.reason": "malformed" }, "WARN");
        socket.close(1008, "malformed message");
        return;
      }

      switch (msg.type) {
        case "ping":
          send({ type: "pong" });
          break;

        case "create": {
          if (peerId !== undefined) {
            ev("error.sent", {
              "error.code": "config-invalid",
              "msg.type": "create",
            }, "WARN");
            send({ type: "error", code: "config-invalid" }); // one room per socket
            break;
          }
          if (!limiters.create.check(remoteIp)) {
            evFor(msg.roomId, "error.sent", {
              "error.code": "rate-limited",
              "msg.type": "create",
            }, "WARN");
            send({ type: "error", code: "rate-limited" });
            break;
          }
          const result = registry.create(
            msg.roomId,
            msg.inviteWindowMs,
            msg.graceDurationMs,
            link,
          );
          if (!result.ok) {
            evFor(msg.roomId, "error.sent", {
              "error.code": result.code,
              "msg.type": "create",
            }, "WARN");
            send({ type: "error", code: result.code });
            break;
          }
          roomId = msg.roomId;
          peerId = result.peerId;
          ev("room.created", {
            "room.recoverable": result.recoveryToken !== undefined,
            "room.invite_window_ms": msg.inviteWindowMs,
          });
          send({
            type: "created",
            peerId: result.peerId,
            ...(result.recoveryToken !== undefined
              ? { recoveryToken: result.recoveryToken }
              : {}),
          });
          break;
        }

        case "join": {
          if (peerId !== undefined) {
            ev("error.sent", {
              "error.code": "config-invalid",
              "msg.type": "join",
            }, "WARN");
            send({ type: "error", code: "config-invalid" });
            break;
          }
          if (!limiters.join.check(remoteIp)) {
            evFor(msg.roomId, "error.sent", {
              "error.code": "rate-limited",
              "msg.type": "join",
            }, "WARN");
            send({ type: "error", code: "rate-limited" });
            break;
          }
          // A miss here that still joins means a recovery token rebuilt the
          // room on this instance (the original instance's map was lost or
          // lives elsewhere) — the signature of a multi-instance split.
          const existed = registry.stateOf(msg.roomId) !== undefined;
          const result = registry.join(msg.roomId, link, msg.recoveryToken);
          if (!result.ok) {
            evFor(msg.roomId, "room.join", {
              "join.result": result.code,
              "join.had_token": msg.recoveryToken !== undefined,
            }, "WARN");
            send({ type: "error", code: result.code });
            if (result.code === "room-full") {
              // Fail-closed (spec §5): a third party gets no handshake metadata.
              socket.close(1008, "room-full");
            }
            break;
          }
          roomId = msg.roomId;
          peerId = result.peerId;
          ev("room.join", {
            "join.result": "ok",
            "join.recovered": !existed,
            "join.had_token": msg.recoveryToken !== undefined,
            "room.participants": result.participants.length,
            "room.state": registry.stateOf(msg.roomId),
          }, !existed && result.participants.length === 0 ? "WARN" : "INFO");
          send({
            type: "joined",
            peerId: result.peerId,
            participants: result.participants,
            graceDurationMs: result.graceDurationMs,
            ...(result.recoveryToken !== undefined
              ? { recoveryToken: result.recoveryToken }
              : {}),
          });
          break;
        }

        case "signal":
          // Opaque relay: route by to/from only, never parse the payload.
          if (
            roomId !== undefined && peerId !== undefined &&
            msg.roomId === roomId
          ) {
            if (registry.signal(roomId, peerId, msg.to, msg.payload)) {
              signalsRouted++;
            }
          }
          signalsIn++;
          break;

        case "leave": {
          if (roomId === undefined || peerId === undefined) break;
          ev("room.leave");
          const r = roomId;
          const p = peerId;
          roomId = undefined;
          peerId = undefined; // so onclose doesn't double-report as a drop
          registry.leave(r, p);
          break;
        }
      }
    };

    socket.onclose = (e) => {
      ev("ws.close", {
        "ws.code": e.code,
        "ws.duration_ms": Date.now() - openedAt,
        "ws.signals_in": signalsIn,
        "ws.signals_routed": signalsRouted,
        "room.state": roomId !== undefined
          ? registry.stateOf(roomId)
          : undefined,
      });
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (roomId !== undefined && peerId !== undefined) {
        registry.disconnect(roomId, peerId);
        roomId = undefined;
        peerId = undefined;
      }
    };

    socket.onerror = () => {
      // onclose always follows; nothing to do (and nothing worth logging
      // that wouldn't risk leaking connection metadata).
    };
  };
}

export function parseOptionalMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Default wiring for main.ts: one process-wide registry and limiter set. */
export const handleConnection: ConnectionHandler = createSignalingHandler(
  new RoomRegistry({
    onEvent: (name, rid, attrs) =>
      void hashRoomId(rid).then((h) =>
        logEvent(name, { "room.id_hash": h, ...attrs })
      ),
    recoverySecret: Deno.env.get("ROOM_RECOVERY_SECRET"),
    recoveryMaxAgeMs: parseOptionalMs(
      Deno.env.get("ROOM_RECOVERY_MAX_AGE_MS"),
    ),
  }),
);
