import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    alias: {
      "next/link": fileURLToPath(new URL("./embedded/link.tsx", import.meta.url)),
      "next/navigation": fileURLToPath(new URL("./embedded/navigation.ts", import.meta.url)),
    },
  },
});
