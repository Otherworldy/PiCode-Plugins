/**
 * CSP-safe replacement for `@plannotator/ui/utils/codeHighlight`.
 *
 * PiCode's isolated plugin pages enforce `style-src 'self'` without `'unsafe-inline'`,
 * which blocks Shiki's `<span style="color:#...">` inline style attributes.
 * This shim preserves the exact DOM contract (`pre > code.pn-code`) so web-highlighter
 * text selections, annotations, and block targeting continue to work with zero CSP violations.
 */

export const CODE_BLOCK_CLASS = "pn-code";

export function codeBlockClassName(language?: string): string {
  return `${CODE_BLOCK_CLASS} font-mono${language ? ` language-${language}` : ""}`;
}

const ALIGNED_LAYOUT = /[\u2500-\u259F]|\S\t+\S|[^\s.!?] {2,}\S/;

export function codeBlockKeepsLayout(content: string): boolean {
  return ALIGNED_LAYOUT.test(content);
}

const FENCE_LANGUAGE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["patch", "diff"],
  ["env", "dotenv"],
  ["postgresql", "sql"],
  ["mysql", "sql"],
  ["gradle", "groovy"],
  ["hpp", "cpp"],
]);

export function fenceGrammar(lang: string): string {
  return FENCE_LANGUAGE_ALIASES.get(lang) ?? lang;
}

export function highlightToHtml(_code: string, _lang: string, _theme: string): string | null {
  return null;
}

export interface HighlightRun {
  text: string;
  color?: string;
}

export function highlightToRuns(_code: string, _lang: string, _theme: string): HighlightRun[] | null {
  return null;
}

export async function ensureHighlight(_lang: string, _theme: string): Promise<boolean> {
  return false;
}

export function forgetHighlightRejection(_lang: string, _theme: string): void {}

export function highlightRejection(_lang: string, _theme: string): { cause: unknown } | null {
  return null;
}

export function onCodeHighlightSwap(_listener: (el: HTMLElement) => void): () => void {
  return () => {};
}

export function setDeferOffscreenCodeHighlight(_on: boolean): void {}

export interface CodeHighlightWorker {
  highlight(code: string, lang: string, theme: string): Promise<string | null>;
}

export function setCodeHighlightWorker(_next: CodeHighlightWorker | null): void {}

export function flushPendingHighlights(_root?: Node): void {}

export function isHighlightPending(_el: HTMLElement): boolean {
  return false;
}

export function applyHighlight(
  el: HTMLElement | null | undefined,
  code?: string,
  _lang?: string,
  _theme?: string,
): void {
  if (!el) return;
  if (typeof code === "string" && el.textContent !== code) {
    el.textContent = code;
  }
}

export function __resetCodeHighlightCacheForTests(): void {}

export function __setCodeHighlightModuleForTests(_mod: unknown): void {}
