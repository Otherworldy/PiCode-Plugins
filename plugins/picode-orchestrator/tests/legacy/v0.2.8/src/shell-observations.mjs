import { stripVTControlCharacters } from "node:util";

const inspection = /^(?:pwd|ls(?: -[alh]+)?(?: [\w./][\w./-]*)?|git status(?: --short)?)$/;
export function isInspection(command) {
  return typeof command === "string" && inspection.test(command.trim());
}

const cd = /^cd (?:[\w./:-]+|"[\w ./:-]+"|'[\w ./:-]+') *&& */;

// Match from a known command boundary. Never search arbitrary shell text for Node.
function testRun(command) {
  let run = command.replace(cd, "");
  run = run.replace(/^git status --short *\| *grep -v [\w.-]+; *echo "[\w ()-]+"; */, "").replace(cd, "");
  const node = /^node --test(?: --test-reporter=(?:spec|tap))?(?: ((?!-)[\w./*-]+))?(?: *> *[\w./-]+)?(?: 2>&1)? *(?=$|;|&&|\|(?!\|))/.exec(run);
  if (!node) return;
  const rest = run.slice(node[0].length);
  const pipe = /^\| *(?:tail -(?:n *)?\d+|grep -E "[ℹ#\w ^()|]+") *(?=$|;|&&)/.exec(rest);
  if (rest.startsWith("|") && !pipe) return;

  // Only the first pipeline element's status belongs to Node.
  const after = rest.slice(pipe?.[0].length ?? 0);
  const marker = /^; *(?:(\w+)=\$\?; *)?echo ("?)((?:[A-Z_]+_)?EXIT(?:_STATUS)?|PIPE_STATUS)=\$(\?|\w+|\{PIPESTATUS\[0\]\})\2(?:;|$)/.exec(after);
  const key = [command.slice(0, command.length - run.length), node[1] ?? ""];
  if (!marker) return { key };
  const [, saved, , label, value] = marker;
  const direct = pipe ? !saved && value === "{PIPESTATUS[0]}" : value === (saved ?? "?");
  return { key, marker: direct ? label : undefined };
}

export function observedTarget(command) {
  return testRun(command.trim().replace(/[ \t]+/g, " "))?.key;
}

// Advisory only. Shell output must never authorize verification.
export function observeShell(command, result) {
  const line = typeof command === "string" ? command.replace(/[ \t]+/g, " ").replace(/^ | $/g, "") : "";
  const run = !/[\r\n]/.test(line) && testRun(line);
  if (!run) return { test: false, readOnly: isInspection(line), summary: "" };
  const { summary } = nodeOutcome(result, "observe", run.marker);
  return { test: true, readOnly: false, summary };
}

export function nodeOutcome(result, mode, marker) {
  const content = result?.content;
  const text = Array.isArray(content)
    ? content.filter(c => c?.type === "text").map(c => c.text).join("\n")
    : typeof content === "string" ? content : "";
  const counts = {};
  let format, mixed = false, passed = false;
  let failed = result?.isError || (typeof result?.details?.exitCode === "number" && result.details.exitCode !== 0);
  for (const row of stripVTControlCharacters(text).split(/\r?\n/)) {
    const count = /^([ℹ#])\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d{1,9})\s*$/.exec(row);
    if (count) {
      const [, prefix, label, value] = count;
      format ??= prefix;
      if (prefix !== format || label in counts) mixed = true;
      counts[label] = Number(value);
      if ((label === "fail" || label === "cancelled") && counts[label]) failed = true;
    }
    if (/^\s*(?:✖\s+\S|not ok \d+\b(?!.*# (?:TODO|SKIP)\b))/.test(row)) failed = true;
    const exit = /^(\w+)=(\d{1,3})$/.exec(row);
    if (exit && exit[1] === marker) {
      if (Number(exit[2])) failed = true;
      else passed = true;
    }
  }
  const total = counts.pass + (counts.skipped ?? 0) + (counts.todo ?? 0);
  passed ||= counts.pass > 0 && counts.fail === 0 && (counts.tests ?? total) === total;
  const verified = !failed && !mixed && counts.tests !== 0 && (mode === "direct" || (mode === "observe" && passed));
  const status = failed ? "failed" : verified ? "passed" : "inconclusive";
  const summary = [status, ...Object.entries(counts).map(([key, n]) => key + " " + n)].join(", ");
  return { failed: !!failed, verified, summary };
}
