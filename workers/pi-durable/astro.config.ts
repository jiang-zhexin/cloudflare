import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";
import reylo from "reylo/vite";

export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough", inspectorPort: 9231 }),
  session: false,
  vite: {
    build: { minify: false },
    plugins: [reylo()],
  },
  server: {
    port: 4321,
  },
});
