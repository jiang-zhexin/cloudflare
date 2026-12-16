import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";

export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough", inspectorPort: 9291 }),
  session: false,
  vite: {
    server: { strictPort: true },
    build: { minify: false },
  },
  server: {
    port: 8791,
  },
});
