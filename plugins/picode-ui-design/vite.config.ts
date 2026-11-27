import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const rootDir = resolve(import.meta.dirname, "ui-src");
const outDir = resolve(import.meta.dirname, "ui");
const bridgeScriptSrc = resolve(
  import.meta.dirname,
  "node_modules/@plannotator/ui/components/html-viewer/bridge-script.asset.js",
);
const bridgeScriptLitePath = resolve(
  import.meta.dirname,
  "node_modules/@plannotator/ui/components/html-viewer/bridge-script.lite.ts",
);
const cspCodeHighlightPath = resolve(rootDir, "csp-safe-code-highlight.ts");
const cspDiagramBlockPath = resolve(rootDir, "csp-safe-diagram-block.tsx");
const cspMathPath = resolve(rootDir, "csp-safe-math.ts");
const emptyEmbedStubPath = resolve(rootDir, "empty-embed-stub.tsx");

/**
 * Ensures the outer plugin page complies with PiCode's strict `script-src 'self'` (no WASM)
 * and `style-src 'self'` (no `'unsafe-inline'`) CSP:
 * - Replaces Shiki/Pierre inline-style code highlighting with a zero-inline-style shim.
 * - Replaces Mermaid / Graphviz / CodeMirror diagram modules with lightweight shims.
 * - Replaces KaTeX / math loaders with a zero-inline-style plain-text shim.
 * - Stubs unused `HtmlEmbedBlock` / `SvgFenceBlock`.
 * - Strips runtime JSX `<style>...</style>` tags in `@plannotator/ui` components
 *   (excluding `HtmlViewer.tsx`, whose only `<style>` occurrence is a string template
 *   injected into the child sandboxed preview iframe, NOT the outer plugin page).
 */
function cspSafePlannotatorPlugin(): Plugin {
  return {
    name: "csp-safe-plannotator",
    enforce: "pre",
    resolveId(source, importer) {
      const normImporter = importer?.replace(/\\/g, "/") ?? "";
      if (
        source === "@plannotator/ui/components/html-viewer/bridge-script" ||
        (normImporter.includes("/@plannotator/ui/") &&
          /(?:^|\/)bridge-script(?:\.ts)?$/.test(source))
      ) {
        return bridgeScriptLitePath;
      }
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
      if (normalized.endsWith("/components/html-viewer/HtmlViewer.tsx")) {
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
 * Copies `@plannotator/ui`'s prebuilt `bridge-script.asset.js` verbatim into
 * `ui/bridge-script.asset.js` so PiCode's preview server can serve the exact
 * matching bridge version to the sandboxed HTML prototype iframe.
 */
function copyPreviewBridgeAssetPlugin(): Plugin {
  return {
    name: "copy-preview-bridge-asset",
    closeBundle() {
      if (!existsSync(bridgeScriptSrc)) {
        throw new Error(`Missing @plannotator/ui bridge script asset at ${bridgeScriptSrc}`);
      }
      mkdirSync(outDir, { recursive: true });
      copyFileSync(bridgeScriptSrc, resolve(outDir, "bridge-script.asset.js"));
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
  plugins: [
    cspSafePlannotatorPlugin(),
    tailwindcss(),
    react(),
    strictCspHtmlPlugin(),
    copyPreviewBridgeAssetPlugin(),
  ],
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
        entryFileNames: "assets/ui-design-review.js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
