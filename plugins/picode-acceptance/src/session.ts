import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkoutBuild } from "./build.ts";
import { matchingCaseLine } from "./case-evidence.ts";
import {
  MAX_ROWS,
  checkPlan,
  criteria,
  excerpt,
  fail,
  field,
  noCases,
  reviewed,
  statusOf,
  type Inputs,
  type Receipt,
  type Row,
  type SheetView,
} from "./sheet.ts";

export interface SessionGui {
  readonly pluginId: string;
  getActiveMode(): { pluginId: string; modeId: string } | null;
  onModeChange(listener: (active: boolean, modeId: string | null) => void): () => void;
  readonly workspaceKey: string;
  readonly sessionId: string;
  publishState(surface: string, state: Record<string, unknown>): void;
  onCall(method: string, handler: (p: Inputs) => unknown): unknown;
  openSurface(surface: string): void;
}
const surface = "acceptance-sheet";
const entry = "picode-acceptance.row.v1";
const string = (description: string) => Type.String({ description });
const name = "acceptance";
const optionalText = (description: string) => Type.Optional(string(description));
const values = (...options: string[]) => Type.String({ enum: options });
const now = () => new Date().toISOString();
const result = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: {},
});
const isObj = (v: unknown): v is Inputs => typeof v === "object" && v !== null && !Array.isArray(v);
const validId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9-]{36}$/u.test(v);

// The branch stores only records written by this plugin, never parses tool output as a state command.
const documentText = (value: unknown) => field(value, "markdown", 16_384, false, true);
function restoreRow(v: Inputs): Row | undefined {
  try {
    if (!validId(v.id) || !validId(v.token) || typeof v.locked !== "boolean") return;
    const row: Row = {
      id: v.id,
      token: v.token,
      locked: v.locked,
      ...criteria(v),
      markdown: documentText(v.markdown),
      feedback: field(v.feedback, "feedback", 420, false),
      check: null,
      run: null,
      review: null,
    };
    if (v.check !== null) {
      if (!isObj(v.check)) return;
      row.check = checkPlan(v.check, row.targetPlatform);
    }
    if (v.run !== null) {
      if (!row.locked || row.check?.kind !== "shell" || !isObj(v.run)) return;
      const r = v.run;
      if (
        !["pending", "unavailable", "ok", "unverified", "error", "empty"].includes(
          String(r.outcome),
        ) ||
        (r.durationMs !== null &&
          !(
            typeof r.durationMs === "number" &&
            Number.isFinite(r.durationMs) &&
            r.durationMs >= 0
          )) ||
        (r.exitCode !== null && !Number.isSafeInteger(r.exitCode))
      )
        return;
      row.run = {
        callId: field(r.callId, "callId", 256),
        started: field(r.started, "started", 40),
        ended: field(r.ended, "ended", 40, r.outcome !== "pending" && r.outcome !== "unavailable"),
        environment: field(r.environment, "env", 100),
        build: field(r.build, "build", 200, false),
        output: field(r.output, "output", 1500, false, true),
        exitCode: r.exitCode as number | null,
        durationMs: r.durationMs as number | null,
        outcome: r.outcome === "pending" ? "unavailable" : (r.outcome as Receipt["outcome"]),
        ...(r.caseLine ? { caseLine: field(r.caseLine, "caseLine", 500) } : {}),
      };
      if (
        row.run.outcome === "ok" &&
        ((row.run.exitCode !== null && row.run.exitCode !== 0) ||
          (row.run.exitCode === null && row.run.durationMs === null))
      )
        return;
      // 旧版仅凭成功退出保存 ok。恢复时保留用户确认的行和旧回执，不恢复无用例证据的通过结论。
      if (row.run.outcome === "ok" && (!row.check.testName || !row.run.caseLine))
        row.run.outcome = "unverified";
    }
    if (v.review !== null) {
      if (!isObj(v.review)) return;
      if (!(v.review.verdict === "passed" && row.run?.outcome === "unverified"))
        row.review = reviewed(row, v.review, field(v.review.at, "at", 40));
    }
    return row;
  } catch {
    return;
  }
}

export function registerAcceptance(pi: ExtensionAPI, gui: SessionGui, build = checkoutBuild) {
  const rows = new Map<string, Row>();
  const flights = new Map<
    string,
    { callId: string; token: string; shell: string; build: Promise<string> }
  >();
  let scope = "",
    viewId: string = randomUUID();

  let context: ExtensionContext | undefined;
  const inMode = () => {
    const mode = gui.getActiveMode();
    return mode !== null && mode.pluginId === gui.pluginId && mode.modeId === name;
  };
  const publish = () => {
    const list = Array.from(rows.values(), (r) => {
      const { markdown, ...summary } = r;
      return { ...summary, hasMarkdown: Boolean(markdown.trim()), status: statusOf(r) };
    });
    const view: SheetView = {
      ready: !!scope,
      viewId,
      rows: list,
      badge: scope
        ? String(list.filter((r) => r.status !== "passed").length) + "/" + list.length
        : "",
    };
    gui.publishState(surface, { ...view });
  };
  const restoreRows = (ctx: ExtensionContext) => {
    scope = JSON.stringify([gui.workspaceKey, gui.sessionId, ctx.sessionManager.getSessionId()]);
    for (const e of ctx.sessionManager.getBranch()) {
      if (
        e.type !== "custom" ||
        e.customType !== entry ||
        !isObj(e.data) ||
        e.data.scope !== scope ||
        !isObj(e.data.row)
      )
        continue;
      const r = restoreRow(e.data.row);
      if (r && (rows.has(r.id) || rows.size < MAX_ROWS)) rows.set(r.id, r);
      else if (validId(e.data.row.id)) rows.delete(e.data.row.id);
    }
  };
  const refresh = (ctx = context, branchChanged = false) => {
    if (!ctx) return;
    context = ctx;
    const active = inMode();
    const tools = pi.getActiveTools();
    if (active !== tools.includes(name))
      pi.setActiveTools(active ? [...tools, name] : tools.filter((t) => t !== name));
    if (active === Boolean(scope) && !branchChanged) return;
    // 退出模式或切换分支都会结束本次取证；旧面板和迟到回执不得写进新视图。
    viewId = randomUUID();
    rows.clear();
    flights.clear();
    scope = "";
    if (active) restoreRows(ctx);
    publish();
  };
  pi.on("session_start", (_e, ctx) => refresh(ctx, true));
  pi.on("session_tree", (_e, ctx) => refresh(ctx, true));
  pi.on("before_agent_start", (_e, ctx) => refresh(ctx));
  gui.onModeChange(() => refresh());
  pi.on("session_shutdown", () => {
    context = undefined;
    scope = "";
    rows.clear();
    flights.clear();
  });
  const ready = () => {
    if (!scope || !inMode())
      fail("mode_inactive", "Choose Acceptance in the session mode menu first");
  };
  const current = (id: unknown, revision: unknown) => {
    ready();
    const r = typeof id === "string" ? rows.get(id) : undefined;
    if (!r || r.token !== revision)
      fail("stale", "The row has changed. Read the latest sheet first.");
    return r;
  };
  const save = (input: Row) => {
    ready();
    const r = { ...input, token: randomUUID() };
    pi.appendEntry(entry, { scope, row: r });
    rows.set(r.id, r);
    flights.delete(r.id);
    publish();
    return r;
  };
  const brief = (r: Row) => ({ id: r.id, token: r.token, status: statusOf(r) });
  const human = (name: string, fn: (p: Inputs) => void) =>
    gui.onCall(name, (p) => {
      ready();
      if (p.viewId !== viewId) fail("stale", "This view belongs to an earlier session branch");
      fn(p);
      return { ok: true };
    });
  gui.onCall("readDocument", (p) => {
    ready();
    if (p.viewId !== viewId) fail("stale", "This document belongs to an earlier view");
    return { ok: true, markdown: current(p.id, p.rowRevision).markdown };
  });
  human("confirm", (p) => {
    const r = current(p.id, p.rowRevision);
    if (r.locked) fail("already_confirmed", "Already confirmed");
    save({ ...r, locked: true });
  });
  human("revise", (p) => {
    const r = current(p.id, p.rowRevision);
    save({
      ...r,
      locked: false,
      feedback: field(p.feedback, "feedback", 420),
      check: null,
      run: null,
      review: null,
    });
  });
  human("review", (p) => {
    const r = current(p.id, p.rowRevision);
    if (r.run?.outcome === "pending") fail("running", "Wait for the active command to finish");
    save({ ...r, review: reviewed(r, p, now()) });
  });
  human("assist", (p) => {
    const zh = p.locale !== "en";
    const intent = zh
      ? "请协助本会话的需求验收；先读取当前验收单，然后用中文和我厘清分歧、补测或汇报缺口。"
      : "Help me with acceptance for this session. Read the sheet first, then clarify, fill test gaps, or report remaining evidence.";
    pi.sendUserMessage(intent, { deliverAs: "followUp" });
  });

  const propose = (p: Inputs) => {
    const c = criteria(p);
    const old = p.id !== undefined || p.token !== undefined ? current(p.id, p.token) : undefined;
    if (old?.locked) fail("confirmed", "Agent cannot change a confirmed expectation");
    const markdown = p.markdown === undefined ? (old?.markdown ?? "") : documentText(p.markdown);
    if (!old) {
      const duplicate = [...rows.values()].find(
        (r) =>
          r.behavior === c.behavior &&
          r.scenario === c.scenario &&
          r.target === c.target &&
          r.targetPlatform === c.targetPlatform &&
          r.counterexample === c.counterexample,
      );
      if (duplicate) {
        if (p.markdown !== undefined && markdown !== duplicate.markdown)
          fail(
            "duplicate",
            "This criterion exists. List rows and edit its draft with the current id and token.",
          );
        return result(brief(duplicate));
      }
      if (rows.size >= MAX_ROWS)
        fail("sheet_full", `Use at most ${MAX_ROWS} focused examples per session`);
    }
    const row = save({
      id: old?.id ?? randomUUID(),
      token: "",
      ...c,
      markdown,
      locked: false,
      feedback: old?.feedback ?? "",
      check: null,
      run: null,
      review: null,
    });
    if (rows.size === 1 && !old) gui.openSurface(surface);
    return result({
      ...brief(row),
      next: "Link inspected assertions; ask for human confirmation in the panel.",
    });
  };
  const link = (p: Inputs) => {
    const r = current(p.id, p.token),
      check = checkPlan(p, r.targetPlatform);
    if (
      check.kind === "shell" &&
      [...rows.values()].some(
        (other) =>
          other.id !== r.id &&
          other.check?.kind === "shell" &&
          other.check.shell === check.shell &&
          other.check.platform === check.platform &&
          other.check.command === check.command,
      )
    )
      fail(
        "ambiguous_command",
        "This exact check is linked to another row on this OS. Target the specific case or environment in the command.",
      );
    return result(
      brief(
        JSON.stringify(check) === JSON.stringify(r.check)
          ? r
          : save({ ...r, check, run: null, review: null }),
      ),
    );
  };

  pi.registerTool({
    name,
    label: "Acceptance sheet",
    description:
      "propose: draft one falsifiable criterion. link: attach inspected assertions, manual steps or a gap. list: read rows and tokens (id includes output). Only the user can confirm or sign off.",
    defaultActive: false,
    parameters: Type.Object({
      action: values("propose", "link", "list"),
      id: optionalText("Row ID; required for link or editing a draft"),
      token: optionalText("Current row token from list; required with id for writes"),
      markdown: optionalText(
        "propose: optional GFM verification notes, up to 16 KiB; stored with this criterion, locked on confirmation. Not a receipt or verdict.",
      ),
      behavior: optionalText("propose: observable user expectation"),
      counterexample: optionalText("propose: plausible wrong implementation"),
      scenario: optionalText("propose: action and distinguishing assertion"),
      target: optionalText("propose: one target environment"),
      targetPlatform: Type.Optional(values("win32", "darwin", "linux", "external")),
      kind: Type.Optional(values("gap", "manual", "shell")),
      assertions: optionalText(
        "link: inspected file:line and assertion, missing check, or manual steps",
      ),
      platform: Type.Optional(values("win32", "darwin", "linux")),
      shell: Type.Optional(values("bash", "powershell")),
      command: optionalText(
        "shell: exact command; for automatic evidence run node --test --test-reporter=tap or vitest run --reporter=tap",
      ),
      testName: optionalText("shell: exact, unique leaf test title"),
    }),
    async execute(_id, p) {
      ready();
      switch (p.action) {
        case "propose":
          return propose(p);
        case "link":
          return link(p);
        case "list":
          if (p.id !== undefined && !rows.has(p.id)) fail("not_found", "Criterion not found");
          return result(
            [...rows.values()]
              .filter((r) => !p.id || r.id === p.id)
              .map((r) => ({
                ...r,
                markdown: p.id ? r.markdown : undefined,
                hasMarkdown: Boolean(r.markdown.trim()),
                status: statusOf(r),
                run: !p.id && r.run ? { ...r.run, output: undefined } : r.run,
              })),
          );
        default:
          return fail("invalid_action", "Use propose, link, or list");
      }
    },
  });

  pi.on("tool_execution_start", (e, ctx) => {
    if (
      !scope ||
      !inMode() ||
      (e.toolName !== "bash" && e.toolName !== "powershell") ||
      !isObj(e.args) ||
      typeof e.toolCallId !== "string" ||
      !e.toolCallId ||
      Buffer.byteLength(JSON.stringify(e.toolCallId)) > 250
    )
      return;
    const matching = [...rows.values()].filter(
      (r) =>
        r.locked &&
        r.check?.kind === "shell" &&
        r.check.shell === e.toolName &&
        r.check.platform === process.platform &&
        r.check.command === e.args.command,
    );
    if (!matching.length) return;
    const stamp = build(ctx.cwd).catch(() => "");
    for (const r of matching) {
      const next = save({
        ...r,
        review: null,
        run: {
          callId: e.toolCallId,
          started: now(),
          ended: "",
          outcome: "pending",
          environment: process.platform + " / " + process.arch,
          build: "",
          output: "",
          durationMs: null,
          exitCode: null,
        },
      });
      flights.set(r.id, {
        callId: e.toolCallId,
        token: next.token,
        shell: e.toolName,
        build: stamp,
      });
    }
  });
  pi.on("tool_execution_end", async (e) => {
    if (!flights.size || !inMode()) return;
    const active = [...flights].filter(
      ([, f]) => f.callId === e.toolCallId && f.shell === e.toolName,
    );
    for (const [id, f] of active) {
      const version = await f.build,
        r = rows.get(id);
      if (
        !r?.run ||
        r.check?.kind !== "shell" ||
        flights.get(id) !== f ||
        r.token !== f.token ||
        !inMode()
      )
        continue;
      const code = e.result?.structuredContent?.exit_code;
      const exitCode = Number.isSafeInteger(code) ? (code as number) : null;
      const durationMs =
        typeof e.durationMs === "number" && Number.isFinite(e.durationMs) && e.durationMs >= 0
          ? e.durationMs
          : null;
      const output = excerpt(e.result?.content);
      const caseLine = matchingCaseLine(r.check, e.result?.content);
      const outcome: Receipt["outcome"] =
        typeof e.isError !== "boolean" || (durationMs === null && exitCode === null)
          ? "unavailable"
          : e.isError || (exitCode !== null && exitCode !== 0)
            ? "error"
            : noCases(output)
              ? "empty"
              : caseLine
                ? "ok"
                : "unverified";
      save({
        ...r,
        run: {
          ...r.run,
          ended: now(),
          outcome,
          build: version,
          exitCode,
          durationMs,
          output,
          ...(outcome === "ok" ? { caseLine } : {}),
        },
      });
    }
  });
}
