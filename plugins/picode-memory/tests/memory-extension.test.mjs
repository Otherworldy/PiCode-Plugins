import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@picode/plugin-sdk") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(`
            const SYM = Symbol.for("picode.plugin.gui");
            export function getPluginGui(pi) {
              if (!pi || (typeof pi !== "object" && typeof pi !== "function")) return undefined;
              return pi[SYM] ?? pi.gui;
            }
          `),
      };
    }
    return nextResolve(specifier, context);
  },
});

const { default: registerMemoryExtension } = await import(
  pathToFileURL(join(ROOT, "extensions/memory.ts")).href
);

const GUI_SYMBOL = Symbol.for("picode.plugin.gui");
const roots = [];
after(async () => {
  for (const r of roots) await rm(r, { force: true, recursive: true });
});

function createFakePi({ cwd, initialConfig, initialBranch = [], onComplete }) {
  const handlers = new Map();
  const commands = new Map();
  const callHandlers = new Map();
  const publishedStates = [];
  const appendedEntries = [];
  const notifications = [];
  let invalidatedCount = 0;
  let config = structuredClone(initialConfig);
  const branch = [...initialBranch];

  const gui = {
    pluginId: "picode-memory@local",
    workspaceKey: cwd,
    sessionId: "sess-1",
    publishState(surfaceId, state) {
      publishedStates.push({ surfaceId, state: structuredClone(state) });
    },
    pushStream() {},
    clearStream() {},
    onCall(method, handler) {
      callHandlers.set(method, handler);
      return () => callHandlers.delete(method);
    },
    openSurface() {},
    closeSurface() {},
    invalidateWorkspace() {
      invalidatedCount += 1;
    },
    readConfig: async () => config,
    withWorkspaceFileLock: async (fn) => fn(),
    completeModel: async (req) => onComplete(req),
  };

  const pi = {
    [GUI_SYMBOL]: gui,
    gui,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    appendEntry(customType, data) {
      const entry = { id: `cust-${appendedEntries.length + 1}`, type: "custom", customType, data };
      appendedEntries.push(entry);
      branch.push(entry);
    },
  };

  const ctx = {
    cwd,
    model: { provider: "glm", id: "glm-4.5-air" },
    modelRegistry: { getAvailable: () => [{ provider: "glm", id: "glm-4.5-air" }] },
    sessionManager: { getBranch: () => branch },
    ui: { notify: (msg, level) => notifications.push({ msg, level }) },
  };

  registerMemoryExtension(pi);

  return {
    ctx,
    branch,
    appendedEntries,
    publishedStates,
    notifications,
    commands,
    callHandlers,
    getInvalidatedCount: () => invalidatedCount,
    setConfig: (next) => {
      config = structuredClone(next);
    },
    async emit(eventName, eventPayload) {
      for (const fn of handlers.get(eventName) ?? []) {
        await fn(eventPayload, ctx);
      }
    },
  };
}

describe("picode-memory Pi extension lifecycle", () => {
  it("injects sections.workspace_memory based on live config, normalizes direct writes, extracts with persisted cursor, and prunes on shutdown", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "picode-mem-ext-"));
    roots.push(cwd);
    const memRoot = join(cwd, ".pi", "memory");
    await mkdir(memRoot, { recursive: true });
    await writeFile(join(memRoot, "MEMORY.md"), "- [Conventions](conventions.md) — Test\n", "utf8");
    await writeFile(join(memRoot, "conventions.md"), "---\nname: Conventions\nlastConfirmed: 2026-11-20\n---\nUse pnpm\n", "utf8");
    await writeFile(join(memRoot, "expired.md"), "---\nname: Old\nexpires: 2020-01-01\n---\nExpired\n", "utf8");

    let completeCalls = 0;
    const fake = createFakePi({
      cwd,
      initialConfig: {
        values: { enabled: true, autoExtract: true, extractModel: "", expiryDays: 90 },
        sources: { enabled: "workspace", autoExtract: "default", extractModel: "default", expiryDays: "default" },
      },
      initialBranch: [
        { id: "u1", type: "message", message: { role: "user", content: "Old message before cursor" } },
        { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Old ack" }] } },
        { id: "c0", type: "custom", customType: "picode-memory-cursor", data: { lastEntryId: "a1" } },
        { id: "u2", type: "message", message: { role: "user", content: "Always verify typecheck and architecture check before commit" } },
        { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Got it, noted." }] } },
      ],
      onComplete: async (req) => {
        completeCalls += 1;
        // Must NOT include old turn before restored cursor a1
        assert.equal(req.prompt.includes("Old message before cursor"), false);
        assert.ok(req.prompt.includes("Always verify typecheck"));
        return {
          providerId: req.providerId,
          modelId: req.modelId,
          text: JSON.stringify({
            writes: [{ file: "checks.md", content: "---\nname: Checks\ndescription: Run typecheck\n---\nRun typecheck\n" }],
          }),
        };
      },
    });

    await fake.emit("session_start", {});

    // 1. before_agent_start injects sections.workspace_memory while enabled, removes when disabled
    const opts1 = { sections: {} };
    await fake.emit("before_agent_start", { systemPromptOptions: opts1 });
    assert.ok(opts1.sections.workspace_memory.includes("Conventions"));

    fake.setConfig({
      values: { enabled: false, autoExtract: true, extractModel: "", expiryDays: 90 },
      sources: { enabled: "workspace" },
    });
    const opts2 = { sections: { workspace_memory: "stale" } };
    await fake.emit("before_agent_start", { systemPromptOptions: opts2 });
    assert.equal(opts2.sections.workspace_memory, undefined);

    // Re-enable for remaining tests
    fake.setConfig({
      values: { enabled: true, autoExtract: true, extractModel: "", expiryDays: 90 },
      sources: { enabled: "workspace" },
    });

    // 2. tool_result normalizes direct write and reconciles MEMORY.md + invalidates workspace
    await writeFile(join(memRoot, "direct.md"), "Raw note without frontmatter\n", "utf8");
    await fake.emit("tool_result", {
      isError: false,
      toolName: "write",
      input: { path: ".pi/memory/direct.md" },
    });
    await new Promise((r) => setTimeout(r, 60));
    const normalizedDirect = await readFile(join(memRoot, "direct.md"), "utf8");
    assert.ok(normalizedDirect.startsWith("---\nname: direct\n"));
    const indexAfterDirect = await readFile(join(memRoot, "MEMORY.md"), "utf8");
    assert.ok(indexAfterDirect.includes("direct.md"));
    assert.ok(fake.getInvalidatedCount() >= 1);

    // 3. Immediate extraction via /memory command extracts after restored cursor and persists new cursor
    await fake.commands.get("memory").handler("", fake.ctx);
    assert.equal(completeCalls, 1);
    assert.equal(existsSync(join(memRoot, "checks.md")), true);
    assert.equal(fake.appendedEntries.at(-1)?.customType, "picode-memory-cursor");
    assert.deepEqual(fake.appendedEntries.at(-1)?.data, { lastEntryId: "a2" });
    assert.ok(fake.publishedStates.some((s) => s.state.badge && s.state.badge.startsWith("+")));

    // 4. agent_end respects 3-turn gate & direct-write skip
    const fakeGated = createFakePi({
      cwd,
      initialConfig: {
        values: { enabled: true, autoExtract: true, extractModel: "", expiryDays: 90 },
        sources: { enabled: "workspace" },
      },
      initialBranch: [
        { id: "u3", type: "message", message: { role: "user", content: "Use vitest for UI unit tests" } },
        { id: "a3", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Noted" }] } },
      ],
      onComplete: async (req) => {
        completeCalls += 1;
        return { providerId: req.providerId, modelId: req.modelId, text: JSON.stringify({}) };
      },
    });
    await fakeGated.emit("session_start", {});
    const callsBeforeGate = completeCalls;
    await fakeGated.emit("agent_end", {}); // turn 1 (< 3)
    await fakeGated.emit("agent_end", {}); // turn 2 (< 3)
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(completeCalls, callsBeforeGate);
    await fakeGated.emit("agent_end", {}); // turn 3 (>= 3) -> runs!
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(completeCalls, callsBeforeGate + 1);

    // 5. session_shutdown prunes expired.md into .expired/
    await fake.emit("session_shutdown", {});
    assert.equal(existsSync(join(memRoot, "expired.md")), false);
    const archived = (await readdir(join(memRoot, ".expired"))).filter(n => /^[a-f0-9]{64}-expired\.md$/.test(n));
    assert.equal(archived.length, 1);
    assert.match(await readFile(join(memRoot, ".expired", archived[0]), "utf8"), /Expired/);
  });
  it("keeps a concurrent manual edit and does not replay a pending append on session restore", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "memory-cas-"));
    roots.push(cwd);
    const root = join(cwd, ".pi", "memory");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "rule.md"), "Original");
    let calls = 0;
    const config = { values: { enabled: true, autoExtract: true, expiryDays: 0 }};
    const onComplete = async () => {
      calls++;
      await writeFile(join(root, "rule.md"), "New manual edit");
      return { text: JSON.stringify({ appends: [{ file: "rule.md", content: "From old snapshot" }] }) };
    };
    const fake = createFakePi({ cwd, initialConfig: config, onComplete, initialBranch: [
      { id: "u", type: "message", message: { role: "user", content: "Remember our release rule" } },
    ] });
    await fake.emit("session_start", {});
    await fake.commands.get("memory").handler("", fake.ctx);
    assert.equal(await readFile(join(root, "rule.md"), "utf8"), "New manual edit");
    assert.equal(fake.appendedEntries.at(-1)?.customType, "picode-memory-review");
    assert.ok(!fake.appendedEntries.some(e => e.customType === "picode-memory-cursor"));
    const restored = createFakePi({ cwd, initialConfig: config, initialBranch: fake.branch, onComplete });
    await restored.emit("session_start", {});
    for (let i = 0; i < 4; i++) await restored.emit("agent_end", {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
  });
});
