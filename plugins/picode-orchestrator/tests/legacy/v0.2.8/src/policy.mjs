export const DECIDE = "decide_progress";

export const TO_EXECUTOR = "handoff_to_executor";
export const TO_PLANNER = "handoff_to_planner";
export const VERIFY = "record_verification";
export const RUN = "run_verification";
export const OWNED = new Set([TO_EXECUTOR, TO_PLANNER, VERIFY, DECIDE, RUN]);

const readOnly = new Set(["read", "grep", "find", "ls", "outline", "one_search", "get_search_content", "source_check", "ask_user_question"]);
const shells = new Set(["bash", "powershell"]);

// Only fixed test commands, with no shell expansion, redirection, arbitrary switches or scripts.
// Project tests themselves still run with the host's normal permissions.
const tests = new Set([
  "npm test", "npm run test", "npm run lint", "npm run typecheck",
  "pnpm test", "pnpm run test", "pnpm lint", "pnpm typecheck", "yarn test",
  "node --test", "node --test tests/*.test.mjs", "pytest", "python -m pytest",
  "python -m unittest", "go test ./...", "cargo test", "dotnet test", "git diff --check",
]);

export const verificationCommands = Object.freeze([...tests]);
export const reviewCommands = verificationCommands.join(", ");

export function validCheck(input, phase) {
  if (!isTestCommand(input?.command) || !Object.hasOwn(input, "command") || Array.isArray(input) || Object.keys(input).some(k => k !== "command" && k !== "directory")) return false;
  if (input.directory === undefined) return phase === "execute" || phase === "review";
  return phase === "execute" && typeof input.directory === "string" && input.directory.length <= 240 &&
    (input.directory === "." || input.directory.split("/").every(part => /^[\p{L}\p{N}_.][\p{L}\p{N}_. -]*$/u.test(part) &&
      !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.|$)/i.test(part)));
}

export function isTestCommand(command) {
  return typeof command === "string" && tests.has(command);
}

export function stageTools(phase, solo = false, workflow) {
  if (phase === "plan" && workflow?.checking) return [DECIDE];
  if (phase === "plan") return workflow?.canDecide ? [TO_EXECUTOR, DECIDE] : [TO_EXECUTOR];
  if (phase === "review") return [TO_EXECUTOR, VERIFY, RUN];
  if (phase === "execute" && workflow?.reporting) return [TO_PLANNER];
  if (phase === "execute") return solo ? [TO_PLANNER, VERIFY, RUN] : [TO_PLANNER, RUN];
  return [];
}

export function canDeclare(phase, name, solo, workflow) {
  if (OWNED.has(name)) return stageTools(phase, solo, workflow).includes(name);
  if (workflow?.checking || workflow?.reporting) return false;
  if (phase === "paused" || phase === "execute") return true;
  if (phase !== "plan" && phase !== "review") return false;
  return readOnly.has(name) || (phase === "review" && shells.has(name));
}

export function canCall(phase, { toolName, input, parentToolCallId }, solo, workflow) {
  if (!canDeclare(phase, toolName, solo, workflow)) return false;
  if (OWNED.has(toolName)) return !parentToolCallId && (toolName !== RUN || validCheck(input, phase));
  if (phase === "review" && shells.has(toolName)) {
    return isTestCommand(input?.command) && Object.keys(input).every(key => key === "command" || key === "timeout");
  }
  return true;
}

// Keep the common prefix stable on providers with incremental tool declarations.
// Replay removals before additions, then append only the current stage's extras.
export function projectTools(messages, phase, solo, workflow) {
  const extras = new Map();
  const common = tool => phase === "paused" ? !OWNED.has(tool.name) : phase !== "blocked" && !workflow?.reporting && readOnly.has(tool.name);
  const projected = messages.map(message => {
    if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
    const copy = { ...message };
    for (const tool of message.toolsRemoved ?? []) extras.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) {
      if (!common(tool) && canDeclare(phase, tool.name, solo, workflow)) extras.set(tool.name, tool);
    }
    if (message.toolsAdded) copy.toolsAdded = message.toolsAdded.filter(common);
    if (message.toolsRemoved) copy.toolsRemoved = message.toolsRemoved.filter(common);
    return copy;
  });
  if (extras.size) projected.push({ role: "system", content: "", timestamp: Date.now(), toolsAdded: [...extras.values()] });
  return projected;
}

export function guideKind(messages) {
  const users = messages.filter(m => m.role === "user");
  if (!users.length) return "none";
  const minor = /^(?:继续(?:执行)?|好的?|收到|请继续|continue|go ahead|ok(?:ay)?|proceed)[.!。！\s]*$/i;
  const progress = /^(?:(?:现在的?)?进度(?:如何|怎么样)?|汇报(?:一下)?进度|先告诉我现在的进度|status|progress(?: update)?)[?？.!。！\s]*$/i;
  let kind = "continue";
  for (const { content } of users) {
    if (Array.isArray(content) && content.some(p => p.type !== "text")) return "replan";
    const text = (Array.isArray(content) ? content.map(p => p.text).join("\n") : String(content ?? "")).trim();
    if (progress.test(text)) kind = "progress";
    else if (!minor.test(text)) return "replan";
  }
  return kind;
}

// Evidence only. Match the whole invocation, never a test fragment in a script.
const nodeRun = /^(?:cd[ \t]+([\w./:-]+|"[\w ./:-]+"|'[\w ./:-]+')[ \t]*&&[ \t]*)?node[ \t]+--test(?:[ \t]+((?!-)[\w./*-]+))?(?:[ \t]+2>&1)?(?:[ \t]*(\|)[ \t]*tail[ \t]+-(?:n[ \t]*)?[1-9]\d*)?$/;

export function nodeTestRun(command) {
  if (typeof command !== "string" || /[\r\n]/.test(command)) return;
  const match = nodeRun.exec(command.trim());
  if (!match) return;
  const [, directory, target, pipe] = match;
  const cwd = directory?.replace(/^["']|["']$/g, "");
  return {
    command: (cwd ? "cd " + cwd + " && " : "") + "node --test" + (target ? " " + target : ""),
    piped: !!pipe,
  };
}

export function classifyResult(name, input) {
  if (name === RUN) return validCheck(input, "execute") ? "test" : "work";
  if (OWNED.has(name)) return "control";
  if (readOnly.has(name)) return name === "ask_user_question" ? "question" : "read";
  const command = input?.command;
  if (shells.has(name) && typeof command === "string" && (isTestCommand(command) || nodeTestRun(command) ||
      /^(?:(?:python -m )?pytest|go test) [a-zA-Z0-9_./*]+$/.test(command))) return "test";
  return "work";
}
