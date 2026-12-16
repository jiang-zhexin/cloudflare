import { cloudflare } from "@cloudflare/vite-plugin";
import reylo from "reylo/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [reylo(), cloudflare({ inspectorPort: 9301 })],
  server: {
    port: 8801,
    strictPort: true,
  },
});
