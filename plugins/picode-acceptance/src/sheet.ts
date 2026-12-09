import { stripVTControlCharacters } from "node:util";

const isControl = (c: string) => {
  const n = c.charCodeAt(0);
  return n === 127 || (n < 32 && n !== 9 && n !== 10 && n !== 13);
};
export type HostPlatform = "win32" | "darwin" | "linux";
export type TargetPlatform = HostPlatform | "external";
const isHostPlatform = (v: unknown): v is HostPlatform =>
  v === "win32" || v === "darwin" || v === "linux";
export interface Criteria {
  behavior: string;
  counterexample: string;
  scenario: string;
  target: string;
  targetPlatform: TargetPlatform;
}
export type Check =
  | { kind: "manual" | "gap"; assertions: string }
  | {
      kind: "shell";
      assertions: string;
      shell: "bash" | "powershell";
      platform: HostPlatform;
      command: string;
      testName: string;
    };
export interface Receipt {
  callId: string;
  started: string;
  ended: string;
  outcome: "pending" | "unavailable" | "ok" | "unverified" | "error" | "empty";
  caseLine?: string;
  environment: string;
  build: string;
  output: string;
  exitCode: number | null;
  durationMs: number | null;
}
export interface Review {
  verdict: "passed" | "failed" | "skipped";
  observation: string;
  environment: string;
  build: string;
  reference: string;
  at: string;
}
export interface Row extends Criteria {
  markdown: string;
  id: string;
  token: string;
  locked: boolean;
  feedback: string;
  check: Check | null;
  run: Receipt | null;
  review: Review | null;
}
export type Inputs = Record<string, unknown>;
export const MAX_ROWS = 12;

export function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}
export function field(
  value: unknown,
  name: string,
  bytes: number,
  required = true,
  exact = false,
): string {
  if (!required && (value == null || value === "")) return "";
  if (typeof value !== "string" || (required && !value.trim()))
    fail("invalid_field", `${name}: text required`);
  const v = exact ? value : value.trim();
  if (Buffer.byteLength(JSON.stringify(v)) - 2 > bytes || Array.from(v).some(isControl))
    fail("invalid_field", `${name}: too long or invalid control character`);
  return v;
}
export function criteria(p: Inputs): Criteria {
  const targetPlatform = p.targetPlatform;
  if (!isHostPlatform(targetPlatform) && targetPlatform !== "external")
    fail(
      "invalid_target",
      "Choose the platform being tested; use external for manual or remote evidence",
    );
  return {
    targetPlatform,
    behavior: field(p.behavior, "behavior", 650),
    counterexample: field(p.counterexample, "counterexample", 650),
    scenario: field(p.scenario, "scenario", 1000),
    target: field(p.target, "target", 180),
  };
}
export function checkPlan(p: Inputs, targetPlatform: TargetPlatform): Check {
  const assertions = field(p.assertions, "assertions", 950);
  if (p.kind === "gap" || p.kind === "manual") return { kind: p.kind, assertions };
  if (
    p.kind === "shell" &&
    (p.shell === "bash" || p.shell === "powershell") &&
    isHostPlatform(p.platform)
  ) {
    // 命令由工作区主机执行；不能把它的成功回执认作用户已确认的另一台目标机的结果。
    if (p.platform !== targetPlatform)
      fail(
        "target_mismatch",
        "The shell OS must match the confirmed target. Use documented manual evidence for an external target.",
      );
    return {
      kind: "shell",
      assertions,
      shell: p.shell,
      platform: p.platform,
      command: field(p.command, "command", 500, true, true),
      testName: field(p.testName, "testName", 260, false),
    };
  }
  return fail(
    "invalid_check",
    "Choose gap, manual or shell with an explicit host platform, tool and command",
  );
}
export function reviewed(row: Row, p: Inputs, at: string): Review {
  if (!row.locked) fail("not_confirmed", "Confirm the expectation first");
  const verdict = p.verdict;
  if (verdict !== "passed" && verdict !== "failed" && verdict !== "skipped")
    fail("invalid_verdict", "Invalid verdict");
  const measured = verdict !== "skipped";
  if (
    verdict === "passed" &&
    (!row.check ||
      row.check.kind === "gap" ||
      (row.check.kind === "shell" && row.run?.outcome !== "ok"))
  )
    fail(
      "missing_receipt",
      "A passing verdict requires an execution receipt for the named test case or documented manual testing",
    );
  return {
    verdict,
    at,
    observation: field(p.observation, "observation", 800),
    environment: field(p.environment, "environment", 200, measured),
    build: field(p.build, "build", 200, measured),
    reference: field(
      p.reference,
      "reference",
      420,
      measured && !(row.check?.kind === "shell" && row.run?.ended),
    ),
  };
}
export function statusOf(row: Row) {
  if (!row.locked) return "draft" as const;
  if (row.review) return row.review.verdict;
  if (!row.check || row.check.kind === "gap") return "gap" as const;
  if (row.check.kind === "manual") return "manual" as const;
  if (!row.run) return "untested" as const;
  return (
    {
      pending: "running",
      unavailable: "no_receipt",
      ok: "needs_review",
      unverified: "no_case_evidence",
      error: "run_failed",
      empty: "no_tests",
    } as const
  )[row.run.outcome];
}
export type ViewRow = Omit<Row, "markdown"> & {
  hasMarkdown: boolean;
  status: ReturnType<typeof statusOf>;
};
export interface SheetView {
  viewId: string;
  rows: ViewRow[];
  ready: boolean;
  badge: string;
}

// Only categorical empty summaries can veto a receipt. Unrecognized output is never positive proof.
export function noCases(output: string): boolean {
  if (/^(?:0 tests|no tests (?:found|ran)(?: in [\d.]+s)?)[.!]?$/iu.test(output.trim()))
    return true;
  const counts = new Map<string, number>();
  for (const line of output.split(/\r?\n/u)) {
    const match = /^(?:#\s*|ℹ\s*)?(tests|pass|fail|skipped|todo)\s+(\d+)\s*$/u.exec(line.trim());
    if (match) counts.set(match[1], Number(match[2]));
  }
  const total = counts.get("tests");
  return (
    total === 0 ||
    (total !== undefined &&
      counts.get("pass") === 0 &&
      counts.get("fail") === 0 &&
      (counts.get("skipped") ?? 0) + (counts.get("todo") ?? 0) === total)
  );
}

// Keep independent per-row limits even when JSON escaping or emoji expand the encoded size.
export function excerpt(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let tail = "",
    clipped = false;
  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const next = tail + (tail ? "\n" : "") + block.text.slice(-1600);
    clipped ||= block.text.length > 1600 || next.length > 1600;
    tail = next.slice(-1600);
  }
  const chars = Array.from(stripVTControlCharacters(tail)).filter((c) => !isControl(c));
  let bytes = 0,
    i = chars.length;
  while (i > 0) {
    const n = Buffer.byteLength(JSON.stringify(chars[i - 1])) - 2;
    if (bytes + n > 1450) break;
    bytes += n;
    i--;
  }
  return (clipped || i ? "…\n" : "") + chars.slice(i).join("");
}
