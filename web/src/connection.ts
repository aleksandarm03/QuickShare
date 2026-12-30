import { fromBytes, seal, toBytes, unseal, type Bytes, type Session } from "./crypto";
import { RelayChannel, type Channel } from "./relay";

export type Status = "waiting" | "connecting" | "connected" | "relayed" | "full" | "limited" | "replaced" | "failed";

type Signal = { description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit; relay?: true };

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  // Add a TURN server here for networks where devices cannot reach each other directly.
];
const ROOM_FULL = 4001;
const LIMIT_REACHED = 4002;
const REPLACED = 4003;
// How long to wait for a direct connection before falling back to the server relay.
const DIRECT_TIMEOUT = 10_000;
const SIGNAL_CONTEXT = "signal";

function signalUrl(room: string): string {
  const base = import.meta.env.VITE_SIGNAL_URL || location.origin;
  return `${base.replace(/^http/, "ws").replace(/\/$/, "")}/room/${room}`;
}

/** Runs tasks one at a time, in the order they were added. */
function queue(onError: (error: unknown) => void) {
  let tail = Promise.resolve();
  return (task: () => Promise<void>) => {
    tail = tail.then(task).catch(onError);
  };
}

/**
 * Finds the other device through the server, then opens a direct WebRTC channel.
 * The server socket stays open, so a device that comes back can connect again.
 * If a direct channel cannot be opened, encrypted packets are relayed by the server.
 */
export class Connection {
  onstatus: (status: Status) => void = () => {};
  onchannel: (channel: Channel, initiator: boolean) => void = () => {};

  private socket?: WebSocket;
  private pc?: RTCPeerConnection;
  private relay?: RelayChannel;
  private initiator = false;
  private direct = false;
  private relayAsked = false;
  private timer?: ReturnType<typeof setTimeout>;
  private requestRelay: () => void = () => {};
  private afterSend: (task: () => void) => void = () => {};

  constructor(
    private session: Session,
    private device: string,
  ) {}

  start(): void {
    this.closeSocket();
    this.reset();
    this.onstatus("waiting");
    const socket = new WebSocket(`${signalUrl(this.session.room)}?device=${this.device}`);
    this.socket = socket;
    socket.binaryType = "arraybuffer";

    const fail = (error: unknown) => {
      console.error("Connection error", error);
      this.fail();
    };
    const incoming = queue(fail);
    const outgoing = queue(fail);
    const send = (signal: Signal) =>
      outgoing(async () => {
        const sealed = await seal(this.session.key, toBytes(signal), SIGNAL_CONTEXT);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "signal", data: btoa(String.fromCharCode(...sealed)) }));
        }
      });

    this.afterSend = (task) => outgoing(async () => task());
    this.requestRelay = () => {
      if (this.relayAsked || this.relay) return;
      this.relayAsked = true;
      send({ relay: true });
    };

    const ping = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send("ping"), 30_000);

    socket.onmessage = ({ data }) => {
      if (data === "pong") return;
      incoming(async () => {
        if (this.socket !== socket) return;
        if (data instanceof ArrayBuffer) return this.relay?.receive(data);
        const message = JSON.parse(data);
        if (message.type === "ready") await this.connect(message.initiator, send);
        if (message.type === "ack") this.relay?.acked(message.bytes);
        // A direct connection does not depend on the server, so it notices by itself.
        if (message.type === "left" && !this.direct) {
          if (this.relay) return this.relay.close();
          this.reset();
          this.onstatus("waiting");
        }
        if (message.type === "signal") {
          const sealed = Uint8Array.from(atob(message.data), (c) => c.charCodeAt(0)) as Bytes;
          await this.receive(fromBytes(await unseal(this.session.key, sealed, SIGNAL_CONTEXT)), send);
        }
      });
    };

    socket.onclose = ({ code }) => {
      clearInterval(ping);
      if (this.socket !== socket) return; // closed by us
      if (code === ROOM_FULL || code === LIMIT_REACHED || code === REPLACED) {
        // Retrying would not help, so stop here.
        this.socket = undefined;
        const relay = this.relay;
        this.reset();
        relay?.close();
        this.onstatus(code === ROOM_FULL ? "full" : code === REPLACED ? "replaced" : "limited");
      } else if (this.direct) this.socket = undefined;
      else if (this.relay) this.relay.close();
      else setTimeout(() => this.socket === socket && this.start(), 2000);
    };
  }

  close(): void {
    this.closeSocket();
    this.reset();
  }

  private reset(): void {
    clearTimeout(this.timer);
    this.pc?.close();
    this.pc = undefined;
    this.relay = undefined;
    this.relayAsked = false;
    this.direct = false;
  }

  private async connect(initiator: boolean, send: (signal: Signal) => void): Promise<void> {
    this.reset();
    this.initiator = initiator;
    this.onstatus("connecting");
    this.timer = setTimeout(() => this.requestRelay(), DIRECT_TIMEOUT);

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc = pc;
    pc.onicecandidate = ({ candidate }) => candidate && send({ candidate: candidate.toJSON() });

    let opened = false;
    const lost = () => {
      if (this.pc !== pc) return;
      if (!opened) return this.requestRelay();
      this.pc = undefined;
      pc.close();
      this.direct = false;
      this.onstatus("connecting");
      // Wait a moment: if this page was replaced, the server says so and we must not reconnect.
      this.timer = setTimeout(() => this.start(), 1000);
    };
    pc.onconnectionstatechange = () => pc.connectionState === "failed" && lost();

    const use = (channel: RTCDataChannel) => {
      channel.binaryType = "arraybuffer";
      channel.addEventListener("open", () => {
        opened = true;
        this.direct = true;
        clearTimeout(this.timer);
        this.onstatus("connected");
      });
      channel.addEventListener("close", lost);
      this.onchannel(channel, initiator);
    };

    if (initiator) {
      use(pc.createDataChannel("files"));
      await pc.setLocalDescription();
      send({ description: pc.localDescription!.toJSON() });
    } else {
      pc.ondatachannel = ({ channel }) => use(channel);
    }
  }

  private async receive({ description, candidate, relay }: Signal, send: (signal: Signal) => void): Promise<void> {
    if (relay) return this.useRelay();
    const pc = this.pc;
    if (!pc) return;
    if (description) {
      await pc.setRemoteDescription(description);
      if (description.type === "offer") {
        await pc.setLocalDescription();
        send({ description: pc.localDescription!.toJSON() });
      }
    }
    if (candidate) await pc.addIceCandidate(candidate);
  }

  /** Either device asked for the relay: ask for it too and switch over. */
  private useRelay(): void {
    const socket = this.socket;
    if (!socket || this.relay) return;
    this.requestRelay();
    clearTimeout(this.timer);
    this.pc?.close();
    this.pc = undefined;

    const relay = new RelayChannel(socket, () => {
      if (this.relay !== relay) return;
      this.closeSocket();
      this.start();
    });
    this.relay = relay;
    this.onchannel(relay, this.initiator);
    // Our request must be sent before the first packet, so the UI waits for it.
    this.afterSend(() => this.relay === relay && this.onstatus("relayed"));
  }

  private fail(): void {
    if (this.pc?.connectionState === "connected") return;
    this.close();
    this.onstatus("failed");
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }
}
