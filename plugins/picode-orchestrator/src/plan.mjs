import { validCheck, verificationCommands } from "./policy.mjs";

const constraints = { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 512 } };
const maxCharacters = 8192;
const checks = {
  type: "array", maxItems: 12,
  items: {
    type: "object", additionalProperties: false, required: ["command", "required"],
    properties: {
      command: { type: "string", enum: [...verificationCommands] },
      directory: { type: "string", minLength: 1, maxLength: 240, description: "Relative workspace directory. Omit for root." },
      required: { type: "boolean", description: "True for mandatory acceptance checks." },
    },
  },
};

export const planFields = {
  constraints: { ...constraints, description: "Only add new invariants. Prior items are inherited. Keep each concise." },
  checks: { ...checks, description: "List each planned fixed command, including its directory. Inherited automatically. [] if none." },
  supersededConstraints: { ...constraints, description: "Only after a user change: exact prior items explicitly replaced by that change." },
  supersededChecks: { ...checks, description: "Only after a user change: exact checks made obsolete by that change." },
};

const characterCount = items => items.reduce((n, s) => n + [...s].length, 0);
const validConstraint = s => typeof s === "string" && s.trim() && [...s].length <= constraints.items.maxLength;

export function planBudget(plan) {
  const used = characterCount(plan.constraints);
  return "Merged limits (used/max): constraints " + plan.constraints.length + "/" + constraints.maxItems +
    ", characters " + used + "/" + maxCharacters + ", checks " + plan.checks.length + "/" + checks.maxItems +
    ". Max " + constraints.items.maxLength + " characters per constraint. Send only additions, not unchanged items.";
}
function validItem(item) {
  if (!item || typeof item.required !== "boolean") return false;
  const { required, ...input } = item;
  return validCheck(input, "execute");
}

const key = item => JSON.stringify([item.directory ?? ".", item.command]);
const validList = (items, max, validate) => Array.isArray(items) && items.length <= max && items.every(validate);

export function mergePlan(base, { constraints: add = [], checks: tests = [],
  supersededConstraints: remove = [], supersededChecks: drop = [] } = {}, allowRemoval = false, report) {
  const reject = reason => { report?.(reason); return null; };
  if (![add, remove].every(list => validList(list, constraints.maxItems, validConstraint))) {
    return reject("约束须为非空字符串，每组最多 " + constraints.maxItems + " 条，每条最多 " + constraints.items.maxLength + " 字。");
  }
  if (![tests, drop].every(list => validList(list, checks.maxItems, validItem))) {
    return reject("请核对检查命令白名单、相对目录及 required 布尔值，每组最多 " + checks.maxItems + " 项。");
  }
  if (!allowRemoval && (remove.length || drop.length)) return reject("只有用户变更需求后的 Planner 能替代旧条目。");

  const active = new Set(base?.constraints);
  const current = new Map(base?.checks.map(item => [key(item), item]));
  for (const [i, s] of remove.entries()) {
    if (!active.delete(s.trim())) return reject("supersededConstraints[" + i + "] 未匹配，请逐字引用当前约束且不要重复。");
  }
  for (const [i, item] of drop.entries()) {
    if (current.get(key(item))?.required !== item.required) return reject("supersededChecks[" + i + "] 未匹配，请核对原命令、目录和 required。");
    current.delete(key(item));
  }
  for (const s of add) active.add(s.trim());
  for (const item of tests) {
    const id = key(item);
    // An optional duplicate must not weaken a mandatory check.
    if (!current.get(id)?.required) current.set(id, Object.freeze({ ...item }));
  }
  const merged = { constraints: Object.freeze([...active]), checks: Object.freeze([...current.values()]) };
  if (active.size > constraints.maxItems || current.size > checks.maxItems ||
      characterCount(merged.constraints) > maxCharacters) {
    return reject("合并后超限，请只提交增量，把实现细节放入 plan，保留必查项。 " + planBudget(merged));
  }
  return Object.freeze(merged);
}

export function validSavedPlan(plan) {
  if (plan === undefined) return true; // Pre-0.2.3 checkpoint.
  return !!plan && Array.isArray(plan.constraints) && Array.isArray(plan.checks) &&
    Object.keys(plan).every(k => k === "constraints" || k === "checks") && !!mergePlan(null, plan);
}
