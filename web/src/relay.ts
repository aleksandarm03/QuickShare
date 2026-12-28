import type { Bytes } from "./crypto";

/** What a transfer needs from a channel. Satisfied by RTCDataChannel and RelayChannel. */
export interface Channel extends EventTarget {
  send(data: Bytes): void;
  close(): void;
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
}

// How many received bytes are acknowledged at once.
const ACK_EVERY = 256 * 1024;

/**
 * Fallback for devices that cannot connect directly: the same encrypted packets
 * go through the server. The receiver acknowledges what arrived, so the sender
 * cannot fill up the server faster than the other side reads.
 */
export class RelayChannel extends EventTarget implements Channel {
  bufferedAmountLowThreshold = 0;
  bufferedAmount = 0; // sent but not yet acknowledged
  readyState: "open" | "closed" = "open";

  private unacked = 0;

  constructor(
    private socket: WebSocket,
    private onclose: () => void,
  ) {
    super();
  }

  send(data: Bytes): void {
    this.socket.send(data);
    this.bufferedAmount += data.byteLength;
  }

  receive(data: ArrayBuffer): void {
    this.unacked += data.byteLength;
    if (this.unacked >= ACK_EVERY) {
      this.socket.send(JSON.stringify({ type: "ack", bytes: this.unacked }));
      this.unacked = 0;
    }
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  acked(bytes: number): void {
    const before = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, before - bytes);
    const low = this.bufferedAmountLowThreshold;
    if (before > low && this.bufferedAmount <= low) this.dispatchEvent(new Event("bufferedamountlow"));
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
    this.onclose();
  }
}
