import { stripVTControlCharacters } from "node:util";
import type { Check } from "./sheet.ts";

// 只识别单次直接运行；打印旧报告、管道和通用脚本同样能退出 0，但不能用来签收自动项。
function runnerOf(command: string, name: string) {
  if (!name || /[;&|<>\x60{}\r\n%]|\$\(/u.test(command)) return;
  const args = (command.trim().match(/(?:[^\s'"]|"[^"]*"|'[^']*')+/gu) ?? []).map((arg) =>
    arg.replace(/['"]/gu, ""),
  );
  if (args[0] === "node" && args[1] === "--test" && args.includes("--test-reporter=tap")) {
    // Node 24 在空文件或名称过滤无匹配时也会产出以文件路径命名的 ok 记录。
    const path = (s: string) => s.replaceAll("\\", "/").replace(/^\.\//u, "");
    if (
      /\.[cm]?[jt]sx?$/iu.test(name) ||
      args.some(
        (arg, i) =>
          i >= 2 &&
          !arg.startsWith("-") &&
          !["--test-name-pattern", "--test-skip-pattern"].includes(args[i - 1]) &&
          path(arg) === path(name),
      )
    )
      return;
    return "node";
  }
  const bin = args[0] === "pnpm" ? (args[1] === "exec" ? 2 : 1) : 0;
  if (args[bin] === "vitest" && args[bin + 1] === "run" && args.includes("--reporter=tap"))
    return "vitest";
}

/** Return the actual TAP line, never a conclusion about the user's requirement. */
export function matchingCaseLine(
  check: Extract<Check, { kind: "shell" }>,
  content: unknown,
): string | undefined {
  const runner = runnerOf(check.command, check.testName);
  if (!runner || !Array.isArray(content)) return;
  const blocks: string[] = [];
  let bytes = 0;
  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    bytes += Buffer.byteLength(block.text) + 1;
    if (bytes > 64 * 1024) return;
    blocks.push(block.text);
  }
  const all = stripVTControlCharacters(blocks.join("\n"))
    .split(/\r?\n/u)
    .map((l) => l.trimEnd());
  const start = all.indexOf("TAP version 13");
  if (start < 0 || start !== all.lastIndexOf("TAP version 13")) return;
  const lines = all.slice(start + 1);
  const plans = lines.filter((l) => /^1\.\.\d+$/u.test(l));
  if (
    plans.length !== 1 ||
    Number(plans[0].slice(3)) !== lines.filter((l) => /^ok \d+ - /u.test(l)).length ||
    lines.some((l) => /^\s*(?:not ok\b|Bail out!)/iu.test(l))
  )
    return;
  if (
    runner === "node" &&
    (!lines.includes("# fail 0") || !lines.some((l) => /^# pass [1-9]\d*$/u.test(l)))
  )
    return;
  if (runner === "vitest" && lines.findLast((l) => l !== "") !== "}") return;

  let matched: string | undefined;
  for (const [index, line] of lines.entries()) {
    const point = /^(\s*)ok \d+ - (.+)$/u.exec(line);
    if (!point) continue;
    const [title, ...annotations] = point[2].split(" # ");
    if (title !== check.testName) continue;
    if (matched || /[\t\r\n]/u.test(title)) return;
    if (runner === "vitest") {
      if (!point[1] || annotations.length !== 1 || !/^time=\d+(?:\.\d+)?ms$/u.test(annotations[0]))
        return;
    } else {
      if (
        annotations.length ||
        lines[index - 1]?.trim() !== "# Subtest: " + title ||
        lines[index + 1]?.trim() !== "---" ||
        !/^duration_ms: [\d.]+$/u.test(lines[index + 2]?.trim() ?? "") ||
        lines[index + 3]?.trim() !== "type: 'test'" ||
        lines[index + 4]?.trim() !== "..."
      )
        return;
    }
    matched = line.trim();
    if (Buffer.byteLength(JSON.stringify(matched)) > 500) return;
  }
  return matched;
}
