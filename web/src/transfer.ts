import { fromBytes, seal, toBytes, unseal, type Bytes } from "./crypto";
import type { Channel } from "./relay";

// A whole packet (chunk + encryption) must fit in 64 KB, which all browsers support.
const CHUNK = 60 * 1024;
const BUFFER_HIGH = 4 * 1024 * 1024;
const BUFFER_LOW = 1024 * 1024;

const CONTROL = 0;
const DATA = 1;

type Control =
  | { type: "start"; id: number; name: string; size: number; mime: string }
  | { type: "end" }
  | { type: "received"; id: number };

export interface TransferItem {
  direction: "in" | "out";
  name: string;
  size: number;
  done: number;
  state: "active" | "complete" | "error";
  file?: File;
}

/** Sends and receives files over one open channel. */
export class Transfer {
  onupdate: (item: TransferItem) => void = () => {};

  private sent = 0;
  private received = 0;
  private nextId = 0;
  private sendTail: Promise<void> = Promise.resolve();
  private receiveTail: Promise<void> = Promise.resolve();
  private awaiting = new Map<number, TransferItem>();
  private incoming?: { id: number; mime: string; parts: Blob[]; item: TransferItem };

  constructor(
    private channel: Channel,
    private key: CryptoKey,
    private initiator: boolean,
  ) {
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.addEventListener("message", (event) => {
      const { data } = event as MessageEvent<ArrayBuffer>;
      this.receiveTail = this.receiveTail.then(() => this.receive(new Uint8Array(data))).catch((error) => {
        console.error("Receiving failed", error);
        channel.close();
      });
    });
    channel.addEventListener("close", () => this.abort());
  }

  /** Marks everything unfinished as interrupted. */
  abort(): void {
    for (const item of this.awaiting.values()) this.finish(item, "error");
    this.awaiting.clear();
    // Process chunks that already arrived first.
    this.receiveTail = this.receiveTail.then(() => {
      if (this.incoming) this.finish(this.incoming.item, "error");
      this.incoming = undefined;
    });
  }

  /** Files are sent one at a time, in order. */
  send(files: Iterable<File>): void {
    for (const file of files) {
      const item: TransferItem = { direction: "out", name: file.name, size: file.size, done: 0, state: "active" };
      const id = this.nextId++;
      this.awaiting.set(id, item);
      this.onupdate(item);
      this.sendTail = this.sendTail.then(() => this.sendFile(id, file, item)).catch((error) => {
        console.error("Sending failed", error);
        this.awaiting.delete(id);
        this.finish(item, "error");
        this.channel.close(); // the peer has half a file, so reconnect
      });
    }
  }

  private async sendFile(id: number, file: File, item: TransferItem): Promise<void> {
    if (item.state === "error") return;
    await this.sendControl({ type: "start", id, name: file.name, size: file.size, mime: file.type });
    for (let offset = 0; offset < file.size; offset += CHUNK) {
      const chunk = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
      await this.sendFrame(DATA, chunk);
      item.done = offset + chunk.length;
      this.onupdate(item);
    }
    await this.sendControl({ type: "end" });
  }

  // Receipts are interleaved with file chunks, so the `sent` counter fixes the order:
  // packets are encrypted in parallel but sent strictly by number.
  private frameTail: Promise<void> = Promise.resolve();

  private sendControl(control: Control): Promise<void> {
    return this.sendFrame(CONTROL, toBytes(control));
  }

  private sendFrame(kind: number, body: Bytes): Promise<void> {
    const frame = new Uint8Array(1 + body.length);
    frame[0] = kind;
    frame.set(body, 1);
    const sealed = seal(this.key, frame, this.context(this.initiator, this.sent++));
    const result = Promise.all([sealed, this.frameTail]).then(async ([data]) => {
      if (this.channel.bufferedAmount > BUFFER_HIGH) await this.drained();
      if (this.channel.readyState !== "open") throw new Error("Connection lost");
      this.channel.send(data);
    });
    this.frameTail = result;
    return result;
  }

  private drained(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.channel.removeEventListener("bufferedamountlow", done);
        this.channel.removeEventListener("close", done);
        resolve();
      };
      this.channel.addEventListener("bufferedamountlow", done);
      this.channel.addEventListener("close", done);
    });
  }

  private async receive(sealed: Bytes): Promise<void> {
    const frame = await unseal(this.key, sealed, this.context(!this.initiator, this.received++));
    const body = frame.subarray(1);

    if (frame[0] === DATA) {
      const current = this.incoming;
      if (!current || current.item.done + body.length > current.item.size) throw new Error("Unexpected chunk");
      current.parts.push(new Blob([body]));
      current.item.done += body.length;
      this.onupdate(current.item);
      return;
    }

    const control: Control = fromBytes(body);
    if (control.type === "start") {
      if (this.incoming) throw new Error("Previous file is not finished");
      const { id, name, size, mime } = control;
      const item: TransferItem = { direction: "in", name, size, done: 0, state: "active" };
      this.incoming = { id, mime, parts: [], item };
      this.onupdate(item);
    } else if (control.type === "end") {
      const current = this.incoming;
      if (!current || current.item.done !== current.item.size) throw new Error("File is incomplete");
      this.incoming = undefined;
      current.item.file = new File(current.parts, current.item.name, { type: safeType(current.mime) });
      this.finish(current.item, "complete");
      await this.sendControl({ type: "received", id: current.id });
    } else if (control.type === "received") {
      const item = this.awaiting.get(control.id);
      this.awaiting.delete(control.id);
      if (item) this.finish(item, "complete");
    }
  }

  private finish(item: TransferItem, state: "complete" | "error"): void {
    item.state = state;
    this.onupdate(item);
  }

  private context(initiator: boolean, counter: number): string {
    return `file/${initiator ? "a" : "b"}/${counter}`;
  }
}

/** HTML or SVG from the other device must never open as part of our site. */
function safeType(mime: string): string {
  return /^(image|video|audio)\/[\w.+-]+$/.test(mime) && !mime.includes("svg") ? mime : "application/octet-stream";
}
