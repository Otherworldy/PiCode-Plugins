import React from "react";
import { codeBlockClassName } from "./csp-safe-code-highlight";

interface DiagramBlockLikeProps {
  block?: {
    id?: string;
    content?: string;
    language?: string;
  };
}

export const MERMAID_CONFIG = Object.freeze({ securityLevel: "strict" as const });
export function __setMermaidRuntimeLoaderForTests(): void {}
export function __setVizLoaderForTests(): void {}

export const MermaidBlock: React.FC<DiagramBlockLikeProps> = ({ block }) =>
  block ? (
    <pre className="p-3 text-xs">
      <code className={codeBlockClassName(block.language || "mermaid")}>{block.content ?? ""}</code>
    </pre>
  ) : null;

export const GraphvizBlock: React.FC<DiagramBlockLikeProps> = ({ block }) =>
  block ? (
    <pre className="p-3 text-xs">
      <code className={codeBlockClassName(block.language || "dot")}>{block.content ?? ""}</code>
    </pre>
  ) : null;

export const DiagramSourcePane: React.FC<{ draft?: { draft?: string } }> = ({ draft }) => (
  <pre className="p-3 text-xs">
    <code className={codeBlockClassName()}>{draft?.draft ?? ""}</code>
  </pre>
);

export default MermaidBlock;
