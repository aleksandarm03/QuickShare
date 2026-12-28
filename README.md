# QuickShare

Send photos and files between a phone and a computer, straight from the browser. No app, no account.

**Live:** https://aleksandarm03.github.io/QuickShare/

## Features

- Pair two devices by scanning a QR code
- Direct device-to-device transfer over WebRTC
- Automatic server relay when a direct connection is not possible, so it also works across different networks
- AES-256-GCM encryption in the browser
- Original files, no recompression

## How it works

1. The first device generates a random 128-bit secret and shows it as a QR code. The secret is in the URL fragment, which browsers never send to a server.
2. Both devices derive a room name and an AES key from the secret (HKDF-SHA-256).
3. A small signaling server pairs the two devices and forwards their encrypted connection messages.
4. Files travel over a WebRTC data channel in 60 KB chunks, each encrypted with AES-256-GCM.
5. If no direct connection is established within 8 seconds, the same encrypted chunks are relayed through the server.

## Security and privacy

- The server never receives the key, so it cannot read file contents or names.
- Relayed data is forwarded and not stored.
- The server can see connection metadata: IP addresses, timing and the amount of data relayed.
- Anyone who has the QR code or link can join, until two devices are paired. Do not share it.
- The server accepts connections only from the origins listed in `ALLOWED_ORIGINS`.

## Tech stack

| Part | Technology |
| --- | --- |
| Web app | TypeScript, Vite, no UI framework |
| Server | Cloudflare Workers with Durable Objects |
| Hosting | GitHub Pages, deployed by GitHub Actions |

## Project structure

```
web/src/crypto.ts       secret, key derivation, encryption
web/src/connection.ts   pairing and WebRTC connection
web/src/relay.ts        server relay fallback
web/src/transfer.ts     sending and receiving files
web/src/main.ts         user interface
server/src/index.ts     signaling and relay server
```

## Development

Requires Node.js 22 or newer.

```sh
npm install
cp server/.dev.vars.example server/.dev.vars
npm run dev
```

Open http://localhost:5173, click **Copy link** and open it in a second window.

| Command | Description |
| --- | --- |
| `npm run dev` | Web app on port 5173 and server on port 8787 |
| `npm run check` | Type-check both packages |
| `npm run build` | Production build into `web/dist` |
| `npm run deploy:server` | Deploy the server to Cloudflare |

### Testing with a phone

Browser encryption requires HTTPS, so a local `http://192.168.x.x` address will not work. With `npm run dev` running, open a temporary tunnel with [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and use the address it prints:

```sh
cloudflared tunnel --url http://localhost:5173
```

## Deployment

**Server**

1. Set `ALLOWED_ORIGINS` in `server/wrangler.jsonc` to the site's origin, without a path.
2. Run `npx -w server wrangler login`, then `npm run deploy:server`.

**Web app**

1. In the GitHub repository, set **Settings → Pages → Source** to **GitHub Actions**.
2. Under **Settings → Secrets and variables → Actions → Variables**, add `VITE_SIGNAL_URL` with the server address.
3. Push to `main`. The workflow type-checks, builds and publishes the site.

## Limitations

- Relayed transfers are slower than direct ones, use internet data on both devices and count against the Cloudflare account limits.
- A received file is held in browser memory until saved, so very large files can fail on phones.
- Interrupted transfers do not resume.
- A code pairs exactly two devices.
