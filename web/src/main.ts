import { renderSVG } from "uqr";
import { Connection, type Status } from "./connection";
import { isSecret, newSecret, openSession } from "./crypto";
import "./style.css";
import { Transfer, type TransferItem } from "./transfer";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const TEXT: Record<Status, string> = {
  waiting: "Waiting for your other device",
  connecting: "Connecting your devices",
  connected: "Connected",
  relayed: "Connected through the server, encrypted",
  full: "This code is already used by two devices. Open the site again to get a new one.",
  limited: "Server limit reached. Try again later, or put both devices on the same Wi-Fi.",
  replaced: "This code was opened again in another tab. Continue there, or refresh to use this one.",
  failed: "Couldn’t connect. Refresh the page to try again.",
};

let transfer: Transfer | undefined;

async function main(): Promise<void> {
  if (!window.isSecureContext) {
    $("status").textContent = "Open this site over HTTPS to use it.";
    return;
  }

  const fromLink = location.hash.slice(1);
  const joined = isSecret(fromLink);
  const secret = joined ? fromLink : newSecret();
  const session = await openSession(secret);

  if (!joined) {
    const link = `${location.origin}${location.pathname}#${secret}`;
    $("qr").innerHTML = renderSVG(link, { border: 2 });
    $("copy").onclick = async () => {
      await navigator.clipboard.writeText(link);
      $("copy").textContent = "Link copied";
      setTimeout(() => ($("copy").textContent = "Copy link"), 2000);
    };
  }

  const connection = new Connection(session, joined ? guestId(session.room) : crypto.randomUUID());
  connection.onstatus = (status) => {
    document.body.dataset.status = status;
    $("status").textContent = TEXT[status];
    $("pair").hidden = joined || status !== "waiting";
    const ready = status === "connected" || status === "relayed";
    $("send").hidden = !ready;
    if (!ready) {
      transfer?.abort();
      transfer = undefined;
    }
  };
  connection.onchannel = (channel, initiator) => {
    transfer = new Transfer(channel, session.key, initiator);
    transfer.onupdate = render;
  };
  connection.start();

  addEventListener("pagehide", () => connection.close());
  addEventListener("pageshow", (event) => event.persisted && location.reload());
  addEventListener("hashchange", () => location.reload());
  addEventListener("beforeunload", (event) => {
    if ([...rows.keys()].some((item) => item.state === "active")) event.preventDefault();
  });
}

/** The same for every tab that opens this code, so a new tab replaces the old one. */
function guestId(room: string): string {
  const [savedRoom, saved] = localStorage.getItem("guest")?.split(":") ?? [];
  if (savedRoom === room && saved) return saved;
  const id = crypto.randomUUID();
  localStorage.setItem("guest", `${room}:${id}`);
  return id;
}

$<HTMLInputElement>("files").onchange = (event) => {
  const input = event.target as HTMLInputElement;
  transfer?.send([...(input.files ?? [])]);
  input.value = "";
};
addEventListener("dragover", (event) => event.preventDefault());
addEventListener("drop", (event) => {
  event.preventDefault();
  transfer?.send([...(event.dataTransfer?.files ?? [])]);
});

const rows = new Map<TransferItem, { bar: HTMLProgressElement; note: HTMLElement; row: HTMLElement }>();

function render(item: TransferItem): void {
  let view = rows.get(item);
  if (!view) {
    const row = document.createElement("li");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.name;
    const note = document.createElement("span");
    note.className = "note";
    const bar = document.createElement("progress");
    bar.setAttribute("aria-label", item.name);
    row.append(name, note, bar);
    $("list").prepend(row);
    view = { row, note, bar };
    rows.set(item, view);
  }

  const { row, note, bar } = view;
  row.dataset.state = item.state;
  bar.max = item.size || 1;
  bar.value = item.done;
  bar.hidden = item.state !== "active";

  const verb = item.direction === "in" ? "Received" : "Sent";
  if (item.state === "active") note.textContent = `${formatSize(item.done)} of ${formatSize(item.size)}`;
  if (item.state === "error") note.textContent = "Interrupted. Send it again.";
  if (item.state === "complete") {
    note.textContent = `${verb}, ${formatSize(item.size)}`;
    if (item.file) {
      row.append(saveActions(item.file));
      received.push(item.file);
      $("all").hidden = received.length < 2;
    }
  }
}

function saveActions(file: File): HTMLElement {
  const actions = document.createElement("div");
  actions.className = "actions";

  if (canShare([file])) {
    const share = document.createElement("button");
    share.textContent = "Save";
    share.onclick = () => shareFiles([file]);
    actions.append(share);
  } else {
    actions.append(downloadLink(file));
  }
  return actions;
}

// On phones the share sheet is how a photo gets into the gallery. Desktop
// browsers may support it too, but there a plain download is what people expect.
function canShare(files: File[]): boolean {
  return matchMedia("(pointer: coarse)").matches && !!navigator.canShare?.({ files });
}

function shareFiles(files: File[]): void {
  navigator.share({ files }).catch(() => {});
}

function downloadLink(file: File): HTMLAnchorElement {
  const link = document.createElement("a");
  link.textContent = "Download";
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  return link;
}

const received: File[] = [];

$("all").onclick = () => {
  if (canShare(received)) return shareFiles(received);
  for (const file of received) downloadLink(file).click();
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString("en", { maximumFractionDigits: 1 })} ${units[unit]}`;
}

void main();
