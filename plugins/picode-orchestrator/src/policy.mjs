// Read-only tools stay usable while plan mode is on. Everything else is refused
// by the gate with the Antigravity refusal text rather than being hidden, so the
// model learns why it cannot act and hands the plan over.
const READ_ONLY = new Set([
  "read", "grep", "find", "ls", "glob", "outline", "view", "search",
  "one_search", "get_search_content", "source_check", "web_fetch", "fetch", "browse",
  "ask_user_question", "session_recall", "todo_read", "plan_progress", "get_goal",
]);

// Tools that plainly change the workspace.
const MUTATING = new Set([
  "edit", "write", "multiedit", "multi_edit", "apply_patch", "patch", "replace",
  "create", "mkdir", "delete", "remove", "move", "rename", "copy", "chmod",
  "notebook_edit", "str_replace_editor", "picode_subagent", "subagent", "delegate",
]);

const SHELLS = new Set(["bash", "powershell", "shell", "run_command", "execute_command"]);

export function isShell(name) {
  return SHELLS.has(name);
}

export function isReadOnlyTool(name) {
  return READ_ONLY.has(name);
}

// Unknown tools count as workspace changes: refusing them keeps plan mode
// read-only on hosts whose extension tools we cannot classify.
// The two phase tools are control calls, not workspace changes.
const CONTROL = new Set(["exit_plan_mode", "enter_plan_mode"]);

export function isMutatingTool(name, input) {
  if (CONTROL.has(name)) return false;
  if (MUTATING.has(name)) return true;
  if (READ_ONLY.has(name)) return false;
  if (SHELLS.has(name)) {
    const command = input?.command;
    return !isObservationCommand(command);
  }
  return true;
}

// Plan mode allows commands that only observe: builds, tests and queries. Every
// pipeline segment has to qualify, and redirections or in-place edits disqualify
// the whole command.
const OBSERVERS = new Set([
  "pwd", "ls", "cat", "head", "tail", "wc", "find", "grep", "rg", "ag", "fd", "tree",
  "stat", "file", "du", "df", "date", "which", "type", "whereis", "sort", "uniq", "cut",
  "tr", "awk", "jq", "diff", "echo", "printf", "basename", "dirname", "realpath", "readlink",
  "sed", "nl", "column", "git", "npm", "pnpm", "yarn", "node", "npx", "python", "python3",
  "pytest", "go", "cargo", "dotnet", "tsc", "eslint", "prettier", "jest", "vitest", "mocha",
  "deno", "bun", "make", "cmake", "ninja", "gradle", "mvn", "mix", "swift", "ruby", "php",
]);
const DESTRUCTIVE_WORDS = /(?:^|[\s;&|])(?:rm|rmdir|mv|cp|touch|mkdir|tee|chmod|chown|ln|dd|truncate|kill|pkill|git\s+(?:add|commit|checkout|switch|reset|clean|push|pull|merge|rebase|apply|stash|restore|rm)|npm\s+(?:i|install|ci|uninstall)|pnpm\s+(?:i|install|add)|yarn\s+(?:add|install)|pip\s+install|cargo\s+(?:add|build)|go\s+(?:get|install)|make\s+install|sed\s+-i)\b/;

export function isObservationCommand(command) {
  if (typeof command !== "string" || !command.trim() || /[\r\n]/.test(command)) return false;
  // 2>&1 and friends duplicate an existing descriptor; they write no file.
  const text = command.trim().replace(/[0-9]?>&[0-9]|[0-9]?>&-/g, "");
  if (text.includes(">") || text.includes("<(") || text.includes("$(") || text.includes("`")) return false;
  // Inline code ("python -c", "node -e") can write anything.
  if (/(?:^|[\s;&|])(?:python3?|node|deno|bun|ruby|php|perl|osascript)[ \t]+(?:-[a-zA-Z]*[ce]|--eval|--print)(?=[\s]|$)/.test(text)) return false;
  if (DESTRUCTIVE_WORDS.test(text)) return false;
  for (const segment of text.split(/\|\||&&|;|\|/)) {
    const words = segment.trim().split(/[ \t]+/).filter(Boolean);
    if (!words.length) continue;
    const head = words[0] === "sudo" || words[0] === "time" ? words[1] ?? "" : words[0];
    if (!OBSERVERS.has(head)) return false;
  }
  return true;
}
