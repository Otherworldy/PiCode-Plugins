const labels = { plan: "Planner", execute: "Executor", review: "Review" };
const roleOf = phase => labels[phase]?.toLowerCase();

export function createActivity(clock = () => performance.now()) {
  const counters = Object.fromEntries(Object.values(labels).map(label => [label.toLowerCase(), {
    role: label, routes: 0, retries: 0, completed: 0, failed: 0, truncated: 0, aborted: 0, routeErrors: 0, elapsedMs: 0,
  }]));
  let active, since, attempt;
  return {
    phase(phase) {
      const next = roleOf(phase);
      if (next === active) return;
      const now = clock();
      if (active) counters[active].elapsedMs += now - since;
      active = next; since = now;
    },
    route(phase, reason) {
      const role = roleOf(phase);
      if (!role || reason === "direct") return;
      attempt = counters[role];
      attempt.routes++;
      if (reason === "retry") attempt.retries++;
    },
    finish(outcome) {
      if (!attempt) return;
      if (["completed", "failed", "truncated", "aborted", "routeErrors"].includes(outcome)) attempt[outcome]++;
      attempt = undefined;
    },
    snapshot() {
      const now = clock();
      return Object.entries(counters).map(([name, row]) => {
        const elapsedMs = Math.round(row.elapsedMs + (active === name ? now - since : 0));
        return { ...row, elapsedMs, seconds: Math.round(elapsedMs / 100) / 10 };
      });
    },
  };
}

const causes = {
  "handoff-to-executor": ["交付实施", "implementation requested"],
  "executor-finished": ["工作笔记待验收", "work note ready for review"],
  "tool-failures": ["连续工具批次失败", "consecutive failed batches"],
  "check-failed": ["重复验证失败", "repeated verification failure"],
  "execution-stalled": ["同一操作反复失败", "same operation repeatedly failed"],
  "completed": ["提交验收", "completion submitted"],
  "verification_failed": ["验证失败", "verification failed"],
  "unexpected_interface": ["接口与计划不符", "unexpected interface"],
  "design_choice": ["需要设计决策", "design decision required"],
  "blocked": ["实施受阻", "implementation blocked"],
};
const blocks = {
  "handoff-limit": ["已达交接上限", "handoff limit reached"],
  "empty-review": ["验收没有正文", "empty Review response"],
  "missing-handoff": ["缺少规划交接", "missing Planner handoff"],
  "unconfirmed-handoff": ["交接回执不匹配", "handoff receipt did not match"],
  "unresolved-check": ["仍有失败的验收项", "unresolved failed check"],
  "tool-failures": causes["tool-failures"],
  "check-failed": causes["check-failed"],
  "execution-stalled": causes["execution-stalled"],
};

export function activityState(phase, workflow, activity) {
  const roles = activity.snapshot(), v = workflow.verification, hop = workflow.lastTransition;
  const cause = causes[hop?.cause] ?? ["阶段切换", "stage change"];
  const terminal = { done: ["已结束", "Finished"], blocked: ["已暂停", "Blocked"], paused: ["计划模式：编排挂起", "Plan mode: suspended"] }[phase];
  const reason = phase === "blocked" ? blocks[workflow.records.at(-1)?.reason] ?? ["请检查交接记录", "check the handoff history"] : null;
  const hopLabel = (i) => hop ? labels[hop.from] + " → " + labels[hop.to] + " · " + (hop.checkId ? hop.checkId + " " : "") + cause[i] : labels[phase] ?? "";
  const caveat = v.limited ? ["证据记录已达上限", "observation limit reached"] :
    v.caveat === "mixed-batch" ? ["完成时同批有错误", "completion batch contained errors"] :
    v.caveat === "invalid-evidence" ? ["有引用未核实", "unconfirmed reference"] : null;
  const counts = v.checks.length ? [v.supported + " 项有依据，" + v.failed + " 项失败，" + v.pending + " 项待验",
    v.supported + " supported, " + v.failed + " failed, " + v.pending + " unverified"] :
    ["未提供结构化验收项", "No structured checks"];
  return { phase, visible: phase !== "idle", records: workflow.records, lastTransition: hop, verification: v,
    roles, requests: Object.fromEntries(roles.map(r => [r.role.toLowerCase(), r.routes])),
    headlineZh: [terminal?.[0], reason?.[0] ?? (phase === "done" ? counts[0] : !terminal ? hopLabel(0) : "")].filter(Boolean).join(" · "),
    headlineEn: [terminal?.[1], reason?.[1] ?? (phase === "done" ? counts[1] : !terminal ? hopLabel(1) : "")].filter(Boolean).join(" · "),
    evidenceZh: [counts[0], caveat?.[0]].filter(Boolean).join(" · "),
    evidenceEn: [counts[1], caveat?.[1]].filter(Boolean).join(" · "),
  };
}
