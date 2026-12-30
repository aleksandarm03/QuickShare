import { DurableObject } from "cloudflare:workers";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  QUOTAS: DurableObjectNamespace<Quota>;
  /** Limits how often one address may connect. */
  CONNECTIONS: RateLimit;
  /** Allowed site origins, comma separated. Empty allows all (development only). */
  ALLOWED_ORIGINS?: string;
  /** How much one address may send through the server per day (UTC). */
  DAILY_RELAY_MB?: string;
}

const MAX_MESSAGE = 64 * 1024;
// Connection setup messages are a few KB; anything bigger is file data.
const MAX_SIGNAL = 16 * 1024;
// Usage is reported to the quota in batches to keep the number of calls low.
const REPORT_EVERY = 16 * 1024 * 1024;
const ROOM_FULL = 4001;
const LIMIT_REACHED = 4002;
const REPLACED = 4003;

/** Kept on each socket, so it survives hibernation. */
interface Usage {
  ip: string;
  unreported: number;
  exhausted: boolean;
  /** Random id of the browser, so it can take over from its own old page. */
  device: string | null;
  replaced?: boolean;
}

const dailyLimit = (env: Env) => Number(env.DAILY_RELAY_MB || 2048) * 1024 * 1024;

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

    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    // A close code rather than an HTTP error, so the page can tell why and stop retrying.
    if (!(await env.CONNECTIONS.limit({ key: ip })).success) return refuse(LIMIT_REACHED, "Too many connections");

    return env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(request);
  },
} satisfies ExportedHandler<Env>;

function refuse(code: number, reason: string): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/** One room holds at most two devices. It only forwards encrypted messages. */
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    // An address over its quota can still pair devices for a direct transfer.
    const exhausted = !(await this.quota(ip).add(0, dailyLimit(this.env)));

    const device = new URL(request.url).searchParams.get("device")?.slice(0, 36) || null;
    // A phone can leave a page without closing its connection, then open the code again.
    if (device) this.replace(device);
    if (this.peers().length >= 2) return refuse(ROOM_FULL, "Room full");

    const { 0: client, 1: server } = new WebSocketPair();
    const waiting = this.peers()[0];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ip, unreported: 0, exhausted, device } satisfies Usage);

    // When the second device arrives, the one that was waiting starts the connection.
    if (waiting) {
      waiting.send(JSON.stringify({ type: "ready", initiator: true }));
      server.send(JSON.stringify({ type: "ready", initiator: false }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (size > MAX_MESSAGE) return ws.close(1009, "Invalid message");

    const usage = ws.deserializeAttachment() as Usage;
    if (usage.exhausted && (typeof message !== "string" || size > MAX_SIGNAL)) {
      return ws.close(LIMIT_REACHED, "Daily limit reached");
    }
    for (const peer of this.peers()) if (peer !== ws) peer.send(message);

    usage.unreported += size;
    const report = usage.unreported >= Math.min(REPORT_EVERY, dailyLimit(this.env) / 8) ? usage.unreported : 0;
    usage.unreported -= report;
    ws.serializeAttachment(usage);
    if (report && !(await this.quota(usage.ip).add(report, dailyLimit(this.env)))) {
      ws.close(LIMIT_REACHED, "Daily limit reached");
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const usage = ws.deserializeAttachment() as Usage;
    // For a replaced page the other device was already told.
    if (!usage.replaced) this.announceLeft(ws);
    if (usage.unreported) await this.quota(usage.ip).add(usage.unreported, dailyLimit(this.env));
  }

  private replace(device: string): void {
    for (const ws of this.peers()) {
      const usage = ws.deserializeAttachment() as Usage;
      if (usage.device !== device) continue;
      ws.serializeAttachment({ ...usage, replaced: true } satisfies Usage);
      this.announceLeft(ws);
      ws.close(REPLACED, "Opened again");
    }
  }

  private announceLeft(gone: WebSocket): void {
    for (const peer of this.peers()) if (peer !== gone) peer.send(JSON.stringify({ type: "left" }));
  }

  private quota(ip: string): DurableObjectStub<Quota> {
    return this.env.QUOTAS.get(this.env.QUOTAS.idFromName(ip));
  }

  private peers(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }
}

/** Bytes sent by one address today. Deleted at midnight UTC. */
export class Quota extends DurableObject<Env> {
  /** Adds usage and tells whether the address is still under the limit. */
  async add(bytes: number, limit: number): Promise<boolean> {
    let used = (await this.ctx.storage.get<number>("used")) ?? 0;
    if (bytes) {
      used += bytes;
      await this.ctx.storage.put("used", used);
      await this.ctx.storage.setAlarm(new Date().setUTCHours(24, 0, 0, 0));
    }
    return used < limit;
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
