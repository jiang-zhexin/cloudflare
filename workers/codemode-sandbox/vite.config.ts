import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare({ inspectorPort: 9300 })],
  server: {
    port: 8800,
    strictPort: true,
  },
});
