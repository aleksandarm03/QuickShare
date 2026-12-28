import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  server: {
    // Allows a tunnel for testing with a real phone (see README).
    allowedHosts: [".trycloudflare.com"],
    // In development, signaling is proxied through the site's own address.
    proxy: { "/room": { target: "ws://127.0.0.1:8787", ws: true } },
  },
});
