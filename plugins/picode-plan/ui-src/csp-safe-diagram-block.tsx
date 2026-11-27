import React from "react";
import { codeBlockClassName } from "./csp-safe-code-highlight";

/**
 * CSP-safe replacement for `@plannotator/ui`'s `MermaidBlock`, `GraphvizBlock`,
 * and `DiagramSourcePane`.
 *
 * PiCode's isolated plugin pages enforce strict `script-src 'self'` (no `'wasm-unsafe-eval'`)
 * and `style-src 'self'` (no `'unsafe-inline'`), which blocks Mermaid inline `<style>`,
 * Graphviz `@viz-js/viz` WASM instantiation, and CodeMirror `style-mod` runtime style tags.
 * Rendering diagram fences as styled `<pre><code>` blocks keeps the bundle compact and
 * preserves text selection / annotation anchors with zero CSP violations.
 */

interface DiagramBlockLikeProps {
  block?: {
    id?: string;
    content?: string;
    language?: string;
    startLine?: number;
    endLine?: number;
  };
}

function renderDiagramSourceBlock(
  props: DiagramBlockLikeProps,
  kind: "mermaid" | "graphviz",
): React.ReactElement | null {
  const block = props?.block;
  if (!block) return null;
  const rawLang = typeof block.language === "string" ? block.language.trim().split(/\s+/, 1)[0] : "";
  const lang = rawLang || kind;
  const content = typeof block.content === "string" ? block.content : "";

  return (
    <div
      className="plan-diagram-fallback my-5"
      data-block-id={block.id}
      data-diagram-block={kind}
    >
      <div className="plan-diagram-fallback-header">
        <span className="plan-diagram-fallback-lang">{lang}</span>
      </div>
      <pre className="plan-diagram-fallback-pre">
        <code className={codeBlockClassName(lang)}>{content}</code>
      </pre>
    </div>
  );
}

export const MERMAID_CONFIG = Object.freeze({ securityLevel: "strict" as const });
export function __setMermaidRuntimeLoaderForTests(): void {}
export function __setVizLoaderForTests(): void {}

export const MermaidBlock: React.FC<DiagramBlockLikeProps> = (props) =>
  renderDiagramSourceBlock(props, "mermaid");

export const GraphvizBlock: React.FC<DiagramBlockLikeProps> = (props) =>
  renderDiagramSourceBlock(props, "graphviz");

export const DiagramSourcePane: React.FC<{ draft?: { draft?: string } }> = ({ draft }) => (
  <pre className="plan-diagram-fallback-pre">
    <code className={codeBlockClassName()}>{draft?.draft ?? ""}</code>
  </pre>
);

export default MermaidBlock;
