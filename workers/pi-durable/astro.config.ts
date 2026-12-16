import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";
import reylo from "reylo/vite";

export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough", inspectorPort: 9290 }),
  session: false,
  vite: {
    server: { strictPort: true },
    build: { minify: false },
    plugins: [reylo()],
  },
  server: {
    port: 8790,
  },
});
