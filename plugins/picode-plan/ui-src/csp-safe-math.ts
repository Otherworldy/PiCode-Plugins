/**
 * CSP-safe replacement for `@plannotator/ui/utils/math` and `math-default-loader`.
 *
 * KaTeX's rendered HTML injects inline `style="..."` attributes (violating strict
 * `style-src 'self'` without `'unsafe-inline'`) and inflates the bundle. Returning `null`
 * from the renderer causes `@plannotator/ui`'s `MathBlock` and `InlineMarkdown` to render
 * clean plain-text `.math-block` / `.math-inline` elements with preserved `data-math-tex`
 * and `aria-label` attributes and zero inline styles.
 */

export interface MathRenderer {
  renderToString(tex: string, options?: Record<string, unknown>): string;
}

export type MathRendererLoader = () => Promise<MathRenderer>;
export type MathRendererSource = "plannotator-math-eager" | "loader" | "host";

export function normalizeMathTex(tex: string): string {
  return typeof tex === "string" ? tex.trim() : "";
}

export function renderMathToHtml(
  _tex: string,
  _displayMode: boolean,
  _activeRenderer?: MathRenderer | null,
): string | null {
  return null;
}

export function getMathRenderer(): MathRenderer | null {
  return null;
}

export function getMathRendererSource(): MathRendererSource | null {
  return null;
}

export function setMathRenderer(_next: MathRenderer, _source?: MathRendererSource): void {}

export function subscribeMathRenderer(_listener: () => void): () => void {
  return () => {};
}

export function setMathRendererLoader(_next: MathRendererLoader | null): void {}

export function getMathRendererLoader(): MathRendererLoader | null {
  return null;
}

export function loadMathRenderer(): Promise<MathRenderer | null> {
  return Promise.resolve(null);
}

export function resetMathRenderer(): void {}

export function loadDefaultMathRenderer(): Promise<MathRenderer | null> {
  return Promise.resolve(null);
}

export function hasMermaidMath(): boolean {
  return false;
}

export default {
  renderToString(tex: string): string {
    return normalizeMathTex(tex);
  },
};
