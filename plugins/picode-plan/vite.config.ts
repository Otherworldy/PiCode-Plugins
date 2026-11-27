import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const rootDir = resolve(import.meta.dirname, "ui-src");
const outDir = resolve(import.meta.dirname, "ui");
const cspCodeHighlightPath = resolve(rootDir, "csp-safe-code-highlight.ts");
const cspDiagramBlockPath = resolve(rootDir, "csp-safe-diagram-block.tsx");
const cspMathPath = resolve(rootDir, "csp-safe-math.ts");
const emptyEmbedStubPath = resolve(rootDir, "empty-embed-stub.tsx");

/**
 * Ensures `@plannotator/ui` complies with PiCode's strict `script-src 'self'` (no WASM)
 * and `style-src 'self'` (no `'unsafe-inline'`) CSP:
 * - Replaces Shiki/Pierre inline-style code highlighting with a zero-inline-style shim.
 * - Replaces `MermaidBlock`, `GraphvizBlock`, and `DiagramSourcePane` with plain styled
 *   `<pre><code>` blocks (eliminating Mermaid inline styles, Graphviz WASM, and CodeMirror `style-mod`).
 * - Replaces KaTeX / math loaders with a zero-inline-style plain-text math shim.
 * - Stubs unused `HtmlEmbedBlock` / `SvgFenceBlock` (never enabled without `htmlEmbeds`).
 * - Strips runtime JSX `<style>...</style>` tags in `@plannotator/ui` (the corresponding
 *   keyframes/helper rules live in the static `app.css` stylesheet instead).
 */
function cspSafePlannotatorPlugin(): Plugin {
  return {
    name: "csp-safe-plannotator",
    enforce: "pre",
    resolveId(source, importer) {
      const normImporter = importer?.replace(/\\/g, "/") ?? "";
      if (
        source === "@plannotator/ui/utils/codeHighlight" ||
        (normImporter.includes("/@plannotator/ui/") &&
          /(?:^|\/)codeHighlight(?:\.ts)?$/.test(source))
      ) {
        return cspCodeHighlightPath;
      }
      if (
        source === "@plannotator/ui/components/MermaidBlock" ||
        source === "@plannotator/ui/components/GraphvizBlock" ||
        source === "@plannotator/ui/components/diagram/DiagramSourcePane" ||
        (normImporter.includes("/@plannotator/ui/") &&
          /(?:^|\/)(?:MermaidBlock|GraphvizBlock|DiagramSourcePane)(?:\.tsx)?$/.test(source))
      ) {
        return cspDiagramBlockPath;
      }
      if (
        source === "katex" ||
        source === "@plannotator/ui/utils/math" ||
        source === "@plannotator/ui/utils/math-default-loader" ||
        source === "@plannotator/ui/utils/mermaid-math-slot" ||
        (normImporter.includes("/@plannotator/ui/") &&
          /(?:^|\/)(?:math|math-default-loader|mermaid-math-slot)(?:\.ts)?$/.test(source))
      ) {
        return cspMathPath;
      }
      if (
        normImporter.includes("/@plannotator/ui/") &&
        /(?:HtmlEmbedBlock|SvgFenceBlock)(?:\.tsx)?$/.test(source)
      ) {
        return emptyEmbedStubPath;
      }
      return null;
    },
    transform(code, id) {
      const normalized = id.replace(/\\/g, "/");
      if (!normalized.includes("/@plannotator/ui/") || !normalized.endsWith(".tsx")) {
        return null;
      }
      if (!code.includes("<style")) return null;
      const replaced = code.replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, "<></>");
      if (replaced === code) return null;
      return { code: replaced, map: null };
    },
  };
}

/**
 * Strips `crossorigin` from `<link rel="stylesheet">`, attaches `id="highlight-mengshou-style"`
 * so `@plannotator/web-highlighter` skips runtime `<style>` injection, and fails the build
 * if any inline `<style>` or inline `<script>` body slips into `ui/index.html`.
 */
function strictCspHtmlPlugin(): Plugin {
  return {
    name: "strict-csp-html",
    transformIndexHtml(html) {
      let cleaned = html.replace(
        /<link([^>]*?)\s+crossorigin(?:="[^"]*")?([^>]*?)>/gi,
        "<link$1$2>",
      );
      cleaned = cleaned.replace(
        /<link(\s+rel="stylesheet")/i,
        '<link id="highlight-mengshou-style"$1',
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
  plugins: [cspSafePlannotatorPlugin(), tailwindcss(), react(), strictCspHtmlPlugin()],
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
        entryFileNames: "assets/plan-review.js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
