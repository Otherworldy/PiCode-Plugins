export interface MathRenderer {
  renderToString(tex: string, options?: Record<string, unknown>): string;
}

export type MathRendererLoader = () => Promise<MathRenderer>;
export type MathRendererSource = "plannotator-math-eager" | "loader" | "host";

export function normalizeMathTex(tex: string): string {
  return typeof tex === "string" ? tex.trim() : "";
}

export function renderMathToHtml(): string | null {
  return null;
}

export function getMathRenderer(): MathRenderer | null {
  return null;
}

export function getMathRendererSource(): MathRendererSource | null {
  return null;
}

export function setMathRenderer(): void {}
export function subscribeMathRenderer(): () => void {
  return () => {};
}
export function setMathRendererLoader(): void {}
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
