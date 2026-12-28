import { DurableObject } from "cloudflare:workers";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  /** Allowed site origins, comma separated. Empty allows all (development only). */
  ALLOWED_ORIGINS?: string;
}

const MAX_MESSAGE = 64 * 1024;
const ROOM_FULL = 4001;

export default {
  async fetch(request, env): Promise<Response> {
    const match = new URL(request.url).pathname.match(/^\/room\/([0-9a-f]{32})$/);
    if (!match) return new Response("Not found", { status: 404 });

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(request.headers.get("Origin") ?? "")) {
      return new Response("Forbidden", { status: 403 });
    }

    return env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(request);
  },
} satisfies ExportedHandler<Env>;

/** One room holds at most two devices. It only forwards encrypted messages. */
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();

    if (this.peers().length >= 2) {
      server.accept();
      server.close(ROOM_FULL, "Room full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const waiting = this.peers()[0];
    this.ctx.acceptWebSocket(server);

    // When the second device arrives, the one that was waiting starts the connection.
    if (waiting) {
      waiting.send(JSON.stringify({ type: "ready", initiator: true }));
      server.send(JSON.stringify({ type: "ready", initiator: false }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (size > MAX_MESSAGE) {
      ws.close(1009, "Invalid message");
      return;
    }
    for (const peer of this.peers()) if (peer !== ws) peer.send(message);
  }

  webSocketClose(ws: WebSocket): void {
    for (const peer of this.peers()) if (peer !== ws) peer.send(JSON.stringify({ type: "left" }));
  }

  private peers(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }
}
