import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const rootDir = resolve(import.meta.dirname, "ui-src");
const outDir = resolve(import.meta.dirname, "ui");

function strictCspHtmlPlugin(): Plugin {
  return {
    name: "strict-csp-html",
    transformIndexHtml(html) {
      const cleaned = html.replace(
        /<link([^>]*?)\s+crossorigin(?:="[^"]*")?([^>]*?)>/gi,
        "<link$1$2>",
      );
      if (/<style\b/i.test(cleaned)) {
        throw new Error("CSP violation: inline <style> tag found in built index.html");
      }
      const inlineScripts = [...cleaned.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
        (m) => !/\bsrc=/i.test(m[1] ?? "") || (m[2] ?? "").trim().length > 0,
      );
      if (inlineScripts.length > 0) {
        throw new Error("CSP violation: inline <script> body found in built index.html");
      }
      return cleaned;
    },
  };
}

export default defineConfig({
  root: rootDir,
  base: "./",
  plugins: [tailwindcss(), react(), strictCspHtmlPlugin()],
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    assetsDir: "assets",
    modulePreload: false,
    rollupOptions: {
      input: resolve(rootDir, "index.html"),
      output: {
        entryFileNames: "assets/memory-pane.js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
