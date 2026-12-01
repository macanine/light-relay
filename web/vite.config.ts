import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "next/link": fileURLToPath(new URL("./embedded/link.tsx", import.meta.url)),
      "next/navigation": fileURLToPath(new URL("./embedded/navigation.ts", import.meta.url)),
    },
  },
});
